/**
 * Test double for `expo-sqlite`, backed by a REAL SQLite engine (Node's
 * built-in `node:sqlite`). Used to exercise db.ts / catalog.ts against actual
 * SQL semantics — constraints, transactions, migrations — instead of a mock
 * that would happily accept anything.
 *
 * Every call yields to the event loop before touching the database, the way
 * the real native bridge does, so concurrent JS callers interleave exactly as
 * they can on a device. `withTransactionAsync` is copied verbatim from
 * expo-sqlite 16 so its (non-exclusive) behaviour is reproduced faithfully.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require('node:sqlite');

type Params = unknown[];

const yieldToBridge = () => new Promise<void>((resolve) => setImmediate(resolve));

function normaliseParams(params: unknown[]): Params {
  const flat = params.length === 1 && Array.isArray(params[0]) ? (params[0] as unknown[]) : params;
  return flat.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

/** Databases by name, so a test can pre-seed one before the app opens it. */
const registry = new Map<string, InstanceType<typeof DatabaseSync>>();

export function __getRawDatabase(name: string) {
  let raw = registry.get(name);
  if (!raw) {
    raw = new DatabaseSync(':memory:');
    registry.set(name, raw);
  }
  return raw;
}

export function __resetAll(): void {
  for (const raw of registry.values()) raw.close();
  registry.clear();
}

class FakeStatement {
  constructor(private readonly db: FakeDatabase, private readonly source: string) {}

  async executeAsync(...params: unknown[]) {
    await yieldToBridge();
    const result = this.db.raw.prepare(this.source).run(...normaliseParams(params));
    return { lastInsertRowId: Number(result.lastInsertRowid), changes: Number(result.changes) };
  }

  async finalizeAsync(): Promise<void> {
    await yieldToBridge();
  }
}

export class FakeDatabase {
  constructor(public readonly raw: InstanceType<typeof DatabaseSync>) {}

  async execAsync(source: string): Promise<void> {
    await yieldToBridge();
    this.raw.exec(source);
  }

  async runAsync(source: string, ...params: unknown[]) {
    const statement = await this.prepareAsync(source);
    try {
      return await statement.executeAsync(...params);
    } finally {
      await statement.finalizeAsync();
    }
  }

  async getFirstAsync<T>(source: string, ...params: unknown[]): Promise<T | null> {
    await yieldToBridge();
    return (this.raw.prepare(source).get(...normaliseParams(params)) as T) ?? null;
  }

  async getAllAsync<T>(source: string, ...params: unknown[]): Promise<T[]> {
    await yieldToBridge();
    return this.raw.prepare(source).all(...normaliseParams(params)) as T[];
  }

  async prepareAsync(source: string): Promise<FakeStatement> {
    await yieldToBridge();
    this.raw.prepare(source); // surface syntax errors at prepare time, like native
    return new FakeStatement(this, source);
  }

  async isInTransactionAsync(): Promise<boolean> {
    await yieldToBridge();
    return this.raw.isTransaction;
  }

  isInTransactionSync(): boolean {
    return this.raw.isTransaction;
  }

  // Verbatim from expo-sqlite 16.0.10 src/SQLiteDatabase.ts.
  async withTransactionAsync(task: () => Promise<void>): Promise<void> {
    try {
      await this.execAsync('BEGIN');
      await task();
      await this.execAsync('COMMIT');
    } catch (e) {
      await this.execAsync('ROLLBACK');
      throw e;
    }
  }
}

export async function openDatabaseAsync(name: string): Promise<FakeDatabase> {
  await yieldToBridge();
  return new FakeDatabase(__getRawDatabase(name));
}
