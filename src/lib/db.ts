/**
 * Local SQLite connection used by the catalog cache, sync state, and the
 * offline-sale queue. The database lives in the app's documents directory
 * and is opened once per app lifetime — callers get the same connection
 * back from `openDatabase()`.
 *
 * Schema changes go in `MIGRATIONS`. Each entry is a string of one or
 * more statements; on startup we read `PRAGMA user_version` and run only
 * the migrations newer than the stored version, then bump it.
 */

import * as SQLite from 'expo-sqlite';
import type { SQLiteBindParams, SQLiteDatabase } from 'expo-sqlite';

export const DATABASE_NAME = 'popcraft_pos.db';

const MIGRATIONS: string[] = [
  // v1 — initial schema
  `
    CREATE TABLE IF NOT EXISTS renters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      synced_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      renter_id TEXT NOT NULL,
      price_centavos INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      synced_at TEXT NOT NULL,
      FOREIGN KEY (renter_id) REFERENCES renters(id)
    );

    CREATE INDEX IF NOT EXISTS idx_items_code ON items(code);
    CREATE INDEX IF NOT EXISTS idx_items_renter ON items(renter_id);
    CREATE INDEX IF NOT EXISTS idx_items_active ON items(is_active);

    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pending_sales (
      id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );
  `,

  // v2 — store the raw numeric barcode so hardware-scanner lookups
  // resolve. Karl's API returns both `sku` (used as the friendly `code`)
  // and `barcode_value` (the actual scanned digits); we need both
  // columns to satisfy manual entry AND scanner input.
  `
    ALTER TABLE items ADD COLUMN barcode_value TEXT;
    CREATE INDEX IF NOT EXISTS idx_items_barcode ON items(barcode_value);
  `,

  // v3 — cache on-hand stock from the catalog sync so the cart can cap
  // quantities at what's available. Nullable: rows synced before this
  // migration (and any sync from a server that predates the `stock` field)
  // stay NULL, which the cart treats as "unknown — don't cap" until the
  // next catalog sync populates a real number.
  `
    ALTER TABLE items ADD COLUMN stock INTEGER;
  `,

  // v4 — cache bulk / quantity-break tiers ("2+ pcs at ₱75 each" pricing) as a
  // JSON array of { min_quantity, unit_price_centavos } where min_quantity is
  // the threshold and the price is PER PIECE at or above it. Denormalised
  // on the item row because tiers are small, always read together with their
  // item, and arrive embedded in the catalog-sync payload. NULL/absent means
  // "no tiers" — the cart falls back to the base price_centavos.
  `
    ALTER TABLE items ADD COLUMN price_tiers_json TEXT;
  `,

  // v5 — cache an active "on sale" markdown as a JSON object of
  // { percentage, date_from, date_to }. Denormalised on the item row for the
  // same reasons as price_tiers: small, always read with the item, and
  // embedded in the catalog-sync payload. NULL/absent means "not on sale" —
  // the cart charges the full price_centavos. The date window is evaluated at
  // sale time against the register's local date, so a cached markdown expires
  // on its own even offline.
  `
    ALTER TABLE items ADD COLUMN markdown_json TEXT;
  `,

  // v6 — drop UNIQUE(items.code). The server can legitimately return two
  // items sharing a SKU (e.g. the same product consigned by two renters),
  // and the constraint made the whole catalog sync fail with
  // "UNIQUE constraint failed: items.code". `id` stays the primary key;
  // lookups by code resolve to the most recently updated row. SQLite can't
  // drop a constraint in place, so rebuild the table (items is a leaf — no
  // other table references it — so this is safe with foreign_keys ON).
  `
    CREATE TABLE items_v6 (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      renter_id TEXT NOT NULL,
      price_centavos INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      synced_at TEXT NOT NULL,
      barcode_value TEXT,
      stock INTEGER,
      price_tiers_json TEXT,
      markdown_json TEXT,
      FOREIGN KEY (renter_id) REFERENCES renters(id)
    );
    INSERT INTO items_v6
      (id, code, name, description, renter_id, price_centavos, is_active,
       updated_at, synced_at, barcode_value, stock, price_tiers_json, markdown_json)
    SELECT id, code, name, description, renter_id, price_centavos, is_active,
           updated_at, synced_at, barcode_value, stock, price_tiers_json, markdown_json
      FROM items;
    DROP TABLE items;
    ALTER TABLE items_v6 RENAME TO items;
    CREATE INDEX IF NOT EXISTS idx_items_code ON items(code);
    CREATE INDEX IF NOT EXISTS idx_items_renter ON items(renter_id);
    CREATE INDEX IF NOT EXISTS idx_items_active ON items(is_active);
    CREATE INDEX IF NOT EXISTS idx_items_barcode ON items(barcode_value);
  `,
];

let dbPromise: Promise<SQLiteDatabase> | null = null;

/** Open (or reuse) the local SQLite connection, running migrations first. */
export function openDatabase(): Promise<SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DATABASE_NAME);
      await db.execAsync('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      await runMigrations(db);
      return db;
    })();
  }
  return dbPromise;
}

/**
 * Apply every migration newer than the database's current `user_version`.
 * Each migration and its version bump run in one transaction, so a crash
 * mid-migration (e.g. during the v6 table rebuild) leaves the database at
 * the previous version instead of half-migrated.
 */
export async function runMigrations(db: SQLiteDatabase): Promise<void> {
  const row = await db.getFirstAsync<{ user_version: number }>(
    'PRAGMA user_version;',
  );
  const current = row?.user_version ?? 0;
  for (let v = current + 1; v <= MIGRATIONS.length; v++) {
    const sql = MIGRATIONS[v - 1];
    if (!sql) continue;
    await runTransactionOn(db, async () => {
      await db.execAsync(sql);
      // PRAGMA user_version doesn't support parameter binding.
      await db.execAsync(`PRAGMA user_version = ${v};`);
    });
  }
}

/**
 * Every write goes through one shared connection, and SQLite transactions
 * are per-connection. Without serialisation, two overlapping
 * `withTransactionAsync` calls (manual "Sync catalog now" + the background
 * catalog refetch, or a post-sale stock decrement) interleave: the second
 * BEGIN fails, its catch issues ROLLBACK — which silently rolls back the
 * FIRST caller's transaction — and the first caller later dies with
 * "cannot rollback - no transaction is active", masking the real error.
 * Stray single-statement writes landing mid-transaction would also be
 * swept into (and rolled back with) someone else's transaction.
 *
 * `withWriteLock` queues writers in JS so only one touches the connection
 * at a time. Do NOT call it re-entrantly (it would deadlock).
 */
let writeQueue: Promise<unknown> = Promise.resolve();

export function withWriteLock<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task);
  // Keep the chain alive regardless of this task's outcome.
  writeQueue = run.catch(() => undefined);
  return run;
}

async function runTransactionOn(
  db: SQLiteDatabase,
  task: () => Promise<void>,
): Promise<void> {
  await db.execAsync('BEGIN');
  try {
    await task();
    await db.execAsync('COMMIT');
  } catch (err) {
    // SQLite may already have rolled back on its own (e.g. some constraint
    // or I/O errors). Only roll back if a transaction is still open, and
    // never let a rollback failure replace the original error.
    try {
      if (await db.isInTransactionAsync()) await db.execAsync('ROLLBACK');
    } catch {
      /* keep the original error */
    }
    throw err;
  }
}

/**
 * Run `task` inside a serialised transaction on the shared connection.
 * Use this instead of `db.withTransactionAsync` for every write batch.
 */
export async function runTransaction(
  task: (db: SQLiteDatabase) => Promise<void>,
): Promise<void> {
  const db = await openDatabase();
  return withWriteLock(() => runTransactionOn(db, () => task(db)));
}

/** Run a single write statement, serialised against open transactions. */
export async function runWrite(
  source: string,
  params: SQLiteBindParams = [],
): Promise<void> {
  const db = await openDatabase();
  await withWriteLock(() => db.runAsync(source, params));
}

/**
 * Test-only escape hatch — clears the singleton so the next `openDatabase`
 * call returns a fresh connection. Production code should never call this.
 */
export function resetDatabaseHandleForTests(): void {
  dbPromise = null;
  writeQueue = Promise.resolve();
}
