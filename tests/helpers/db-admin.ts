import { createPgPool } from '@pariksha/database';

const MIGRATION_DB_URL =
  process.env.DATABASE_URL_MIGRATION ??
  'postgresql://pariksha_migrator:dev_migrator_change_me@localhost:5433/pariksha_hub';

/**
 * Executes destructive test-fixture cleanup (TRUNCATE TABLE) using the schema-owner
 * migrator role so services/workers under test stay strictly on least-privilege svc_* roles.
 */
export async function truncateAsMigrator(sql: string): Promise<void> {
  const pool = createPgPool(MIGRATION_DB_URL, 1);
  try {
    await pool.query(sql);
  } finally {
    await pool.end();
  }
}
