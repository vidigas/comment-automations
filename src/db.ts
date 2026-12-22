import pg from "pg";

export type Tx = pg.PoolClient;

export function createPool(options: pg.PoolConfig = {}): pg.Pool {
  return new pg.Pool({
    connectionString:
      process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5433/postgres",
    ...options,
  });
}

/** Runs `work` in one transaction: everything in it is saved, or nothing is. */
export async function inTransaction<T>(pool: pg.Pool, work: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    const result = await work(tx);
    await tx.query("COMMIT");
    return result;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}