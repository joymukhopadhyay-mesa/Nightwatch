/**
 * Database access (ADR-002).
 *
 *  - With DATABASE_URL: Neon over its serverless HTTP driver for single-shot queries, a pooled
 *    WebSocket connection only where a real transaction is required, and a dedicated WebSocket
 *    session to hold job advisory locks (an HTTP query is its own session, so it cannot hold one).
 *  - Without DATABASE_URL: PGlite -- real Postgres compiled to WASM, in memory -- running the SAME
 *    migrations, seeded at boot. Zero credentials, identical SQL, identical behaviour.
 */
import { env } from "@/lib/env";
import { log } from "@/lib/log";

export type Row = Record<string, unknown>;

export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  readonly kind: "neon" | "pglite";
  /** Run fn inside BEGIN/COMMIT; rolls back on throw. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** Execute a multi-statement script (migrations). */
  exec(sql: string): Promise<void>;
  /** Non-blocking session advisory lock held for the duration of fn (§12.2 step 2). */
  withAdvisoryLock<T>(key: string, fn: () => Promise<T>): Promise<{ acquired: true; value: T } | { acquired: false }>;
}

// numeric/int8 -> number, date -> 'YYYY-MM-DD' string (never a JS Date: no timezone shifts on trading dates).
const NUMERIC = 1700;
const INT8 = 20;
const DATE = 1082;

// ---------------------------------------------------------------- Neon
async function createNeonDb(url: string): Promise<Db> {
  const mod = await import("@neondatabase/serverless");
  const { neon, Pool, Client, neonConfig, types } = mod;
  types.setTypeParser(NUMERIC, (v: string) => (v === null ? null : parseFloat(v)));
  types.setTypeParser(INT8, (v: string) => (v === null ? null : Number(v)));
  types.setTypeParser(DATE, (v: string) => v);
  if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === "undefined") {
    const ws = await import("ws");
    neonConfig.webSocketConstructor = ws.default as unknown as typeof WebSocket;
  }
  const http = neon(url, { types });
  let pool: InstanceType<typeof Pool> | null = null;
  const getPool = () => (pool ??= new Pool({ connectionString: url }));

  return {
    kind: "neon",
    async query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
      return (await http.query(sql, params)) as T[];
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const client = await getPool().connect();
      try {
        await client.query("BEGIN");
        const q: Queryable = {
          async query<R = Row>(sql: string, params: unknown[] = []) {
            return (await client.query(sql, params)).rows as R[];
          },
        };
        const out = await fn(q);
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    async exec(sql: string) {
      const client = await getPool().connect();
      try {
        await client.query(sql);
      } finally {
        client.release();
      }
    },
    async withAdvisoryLock<T>(key: string, fn: () => Promise<T>) {
      const client = new Client({ connectionString: url });
      await client.connect();
      try {
        const r = await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [key]);
        if (!r.rows[0]?.ok) return { acquired: false as const };
        try {
          return { acquired: true as const, value: await fn() };
        } finally {
          await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]).catch(() => undefined);
        }
      } finally {
        await client.end().catch(() => undefined);
      }
    },
  };
}

// ---------------------------------------------------------------- PGlite
// PGlite is a single session, so a session advisory lock would be re-entrant for concurrent callers in the
// same process. The in-process lock below gives the same "exactly one runs, the other skips" guarantee.
const localLocks = new Set<string>();

async function createPgliteDb(): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite({
    parsers: {
      [NUMERIC]: (v: string) => parseFloat(v),
      [INT8]: (v: string) => Number(v),
      [DATE]: (v: string) => v,
    },
  });
  await pg.waitReady;
  // Serialise transactions: PGlite has one connection, so interleaved BEGINs would nest.
  let txChain: Promise<unknown> = Promise.resolve();
  const db: Db = {
    kind: "pglite",
    async query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
      await txChain.catch(() => undefined);
      return (await pg.query<T>(sql, params)).rows;
    },
    tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const run = txChain.catch(() => undefined).then(() =>
        pg.transaction(async (t) => {
          const q: Queryable = {
            async query<R = Row>(sql: string, params: unknown[] = []) {
              return (await t.query<R>(sql, params)).rows;
            },
          };
          return fn(q);
        }),
      );
      txChain = run.catch(() => undefined);
      return run as Promise<T>;
    },
    async exec(sql: string) {
      await pg.exec(sql);
    },
    async withAdvisoryLock<T>(key: string, fn: () => Promise<T>) {
      if (localLocks.has(key)) return { acquired: false as const };
      localLocks.add(key);
      try {
        return { acquired: true as const, value: await fn() };
      } finally {
        localLocks.delete(key);
      }
    },
  };
  return db;
}

// ---------------------------------------------------------------- singleton
type G = typeof globalThis & { __nwDb?: Promise<Db> };
const g = globalThis as G;

export async function getDb(): Promise<Db> {
  if (!g.__nwDb) {
    g.__nwDb = (async () => {
      const e = env();
      const db = e.databaseUrl ? await createNeonDb(e.databaseUrl) : await createPgliteDb();
      const { migrate } = await import("@/lib/db/migrate");
      await migrate(db);
      if (db.kind === "pglite" && process.env.DEMO_SEED !== "false") {
        const { seedIfEmpty } = await import("@/lib/seed/run");
        await seedIfEmpty(db);
      }
      log.info("db.ready", { kind: db.kind });
      return db;
    })().catch((e) => {
      g.__nwDb = undefined; // allow a retry on the next request rather than caching the failure
      throw e;
    });
  }
  return g.__nwDb;
}

/** Tests: create an isolated, migrated (and optionally seeded) in-memory database. */
export async function createTestDb(opts: { seed?: boolean } = {}): Promise<Db> {
  const db = await createPgliteDb();
  const { migrate } = await import("@/lib/db/migrate");
  await migrate(db);
  if (opts.seed) {
    const { seedIfEmpty } = await import("@/lib/seed/run");
    await seedIfEmpty(db);
  }
  return db;
}

/** Tests / scripts: install a specific db as the process singleton. */
export function setDbForProcess(db: Db): void {
  g.__nwDb = Promise.resolve(db);
}
