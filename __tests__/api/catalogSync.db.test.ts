/**
 * Catalog sync against a real SQLite engine (see jest/fakeExpoSqlite.ts).
 *
 * Regression coverage for two on-device failures from the Settings →
 * "Sync catalog now" button:
 *   1. "UNIQUE constraint failed: items.code" — duplicate SKUs from the server.
 *   2. "cannot rollback - no transaction is active" — the manual sync and the
 *      5-minute background sync (or a post-sale stock decrement) opening
 *      transactions on the same shared connection at the same time.
 */

import type { Item, Renter } from '@/types';

jest.mock('expo-sqlite', () => require('../../jest/fakeExpoSqlite'));

const mockApiGet = jest.fn();
jest.mock('@/api/client', () => ({
  apiGet: (...args: unknown[]) => mockApiGet(...args),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fake = require('../../jest/fakeExpoSqlite');

import {
  clearCatalog,
  decrementItemStock,
  getCatalogStats,
  getItemByCode,
  getLastSyncTime,
} from '@/api/catalog';
import { enqueueSale } from '@/api/syncQueue';
import { syncCatalog } from '@/api/sync';
import { DATABASE_NAME, openDatabase, resetDatabaseHandleForTests } from '@/lib/db';

const RENTER: Renter = {
  id: 'R1',
  name: 'Renter One',
  is_active: true,
  created_at: '2026-01-01T00:00:00Z',
};

function makeItem(i: number, overrides: Partial<Item> = {}): Item {
  return {
    id: `I${i}`,
    code: `SKU-${i}`,
    barcode_value: `48000${i}`,
    name: `Item ${i}`,
    description: null,
    renter_id: 'R1',
    price_centavos: 10000 + i,
    stock: 10,
    is_active: true,
    updated_at: '2026-11-01T00:00:00Z',
    ...overrides,
  } as Item;
}

function catalog(items: Item[], serverTime = '2026-11-12T03:00:00Z') {
  return { renters: [RENTER], items, server_time: serverTime };
}

beforeEach(() => {
  fake.__resetAll();
  resetDatabaseHandleForTests();
  mockApiGet.mockReset();
});

describe('catalog sync on a real SQLite engine', () => {
  it('accepts duplicate SKUs from the server (was: UNIQUE constraint failed: items.code)', async () => {
    mockApiGet.mockResolvedValue(
      catalog([
        makeItem(1, { code: 'DUP', updated_at: '2026-11-01T00:00:00Z' }),
        makeItem(2, { code: 'DUP', updated_at: '2026-11-05T00:00:00Z' }),
        makeItem(3),
      ]),
    );

    await expect(syncCatalog({ full: true })).resolves.toMatchObject({ items: 3, renters: 1 });
    expect((await getCatalogStats()).items).toBe(3);
    // Most recently updated row wins the lookup.
    expect((await getItemByCode('DUP'))?.id).toBe('I2');
  });

  it('survives a manual full sync overlapping the background sync', async () => {
    const items = Array.from({ length: 300 }, (_, i) => makeItem(i));
    mockApiGet.mockResolvedValue(catalog(items));

    const results = await Promise.allSettled([
      syncCatalog({ full: true }), // "Sync catalog now"
      syncCatalog(), // useCatalogSync's interval / focus refetch
      syncCatalog(),
    ]);

    for (const r of results) {
      expect(r).toEqual(expect.objectContaining({ status: 'fulfilled' }));
    }
    expect((await getCatalogStats()).items).toBe(300);
    expect(await getLastSyncTime()).toBe('2026-11-12T03:00:00Z');
  });

  it('survives a post-sale stock decrement landing mid-sync', async () => {
    const items = Array.from({ length: 200 }, (_, i) => makeItem(i));
    mockApiGet.mockResolvedValue(catalog(items));
    await syncCatalog({ full: true });

    const results = await Promise.allSettled([
      syncCatalog({ full: true }),
      decrementItemStock([{ itemId: 'I5', quantity: 3 }]),
    ]);
    for (const r of results) {
      expect(r).toEqual(expect.objectContaining({ status: 'fulfilled' }));
    }
  });

  it('never lets a failed sync roll back a sale queued while it was running', async () => {
    const items = Array.from({ length: 100 }, (_, i) => makeItem(i));
    // Force the sync to fail partway: an item whose renter doesn't exist
    // violates the renters foreign key.
    items.push(makeItem(999, { renter_id: 'NO-SUCH-RENTER' }));
    mockApiGet.mockResolvedValue(catalog(items));
    await openDatabase();

    const sale = { id: 'S1', created_at: '2026-11-12T03:00:00Z' } as never;
    const [syncResult] = await Promise.allSettled([
      syncCatalog({ full: true }),
      enqueueSale(sale),
    ]);

    // The sync reports the REAL cause, not a masking rollback error...
    expect(syncResult.status).toBe('rejected');
    expect(String((syncResult as PromiseRejectedResult).reason)).toMatch(/FOREIGN KEY/i);
    expect(String((syncResult as PromiseRejectedResult).reason)).not.toMatch(/no transaction/i);
    // ...rolls back cleanly (nothing half-written)...
    expect((await getCatalogStats()).items).toBe(0);
    // ...and the queued sale survived.
    const db = await openDatabase();
    const row = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM pending_sales');
    expect(row?.n).toBe(1);
  });

  it('clear catalog during a sync does not corrupt either operation', async () => {
    const items = Array.from({ length: 200 }, (_, i) => makeItem(i));
    mockApiGet.mockResolvedValue(catalog(items));

    const results = await Promise.allSettled([syncCatalog({ full: true }), clearCatalog()]);
    for (const r of results) {
      expect(r).toEqual(expect.objectContaining({ status: 'fulfilled' }));
    }
  });
});

describe('v6 migration on an existing v5 database', () => {
  it('drops UNIQUE(items.code) and keeps existing rows', async () => {
    // Build a device-shaped v5 database (UNIQUE still on code) with data.
    const raw = fake.__getRawDatabase(DATABASE_NAME);
    raw.exec(`
      CREATE TABLE renters (id TEXT PRIMARY KEY, name TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, synced_at TEXT NOT NULL);
      CREATE TABLE items (id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        description TEXT, renter_id TEXT NOT NULL, price_centavos INTEGER NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, synced_at TEXT NOT NULL,
        FOREIGN KEY (renter_id) REFERENCES renters(id));
      CREATE INDEX idx_items_code ON items(code);
      CREATE INDEX idx_items_renter ON items(renter_id);
      CREATE INDEX idx_items_active ON items(is_active);
      CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE pending_sales (id TEXT PRIMARY KEY, payload TEXT NOT NULL,
        created_at TEXT NOT NULL, retry_count INTEGER NOT NULL DEFAULT 0, last_error TEXT);
      ALTER TABLE items ADD COLUMN barcode_value TEXT;
      CREATE INDEX idx_items_barcode ON items(barcode_value);
      ALTER TABLE items ADD COLUMN stock INTEGER;
      ALTER TABLE items ADD COLUMN price_tiers_json TEXT;
      ALTER TABLE items ADD COLUMN markdown_json TEXT;
      INSERT INTO renters VALUES ('R1', 'Renter One', 1, '2026-01-01', '2026-01-01');
      INSERT INTO items (id, code, name, renter_id, price_centavos, updated_at, synced_at, stock)
        VALUES ('OLD', 'DUP', 'Old', 'R1', 100, '2026-10-01', '2026-10-01', 4);
      INSERT INTO pending_sales VALUES ('S0', '{}', '2026-11-11', 0, NULL);
      PRAGMA user_version = 5;
    `);

    mockApiGet.mockResolvedValue(catalog([makeItem(7, { code: 'DUP' })]));
    await expect(syncCatalog({ full: true })).resolves.toMatchObject({ items: 1 });

    const db = await openDatabase();
    expect((await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))?.user_version)
      .toBeGreaterThanOrEqual(6);
    expect((await getCatalogStats()).items).toBe(2); // old row kept, new dup added
    expect((await db.getFirstAsync<{ stock: number }>("SELECT stock FROM items WHERE id = 'OLD'"))?.stock)
      .toBe(4);
    expect((await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM pending_sales'))?.n)
      .toBe(1);
  });
});
