import { Pool, type PoolClient } from 'pg';

export type { Pool, PoolClient };

export const SERVICE_SCHEMAS = [
  'application',
  'payment',
  'examination',
  'admit_card',
  'scanning',
  'scoring',
  'result',
  'notification',
] as const;

export type ServiceSchema = (typeof SERVICE_SCHEMAS)[number];

const SCHEMA_IDENTIFIER_RE = /^[a-z][a-z0-9_]{0,62}$/;

export function assertValidSchemaName(schema: string): string {
  if (!SCHEMA_IDENTIFIER_RE.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema identifier: "${schema}"`);
  }
  return schema;
}

export function createPgPool(connectionString: string, maxConnections: number = 15): Pool {
  const pool = new Pool({
    connectionString,
    max: maxConnections,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 60_000,
    idle_in_transaction_session_timeout: 60_000,
    lock_timeout: 15_000,
  });
  pool.on('error', (error) => {
    process.emitWarning(`PostgreSQL pool idle client error: ${error.message}`);
  });
  return pool;
}

export async function checkPostgresHealth(
  pool: Pool,
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const start = performance.now();
  try {
    await pool.query('SELECT 1');
    return { ok: true, latencyMs: Math.round((performance.now() - start) * 100) / 100 };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors if connection already dropped
    }
    throw err;
  } finally {
    client.release();
  }
}
