import type { Database } from '@lumibase/database';
import { sql } from 'drizzle-orm';

/** Columns migration `0096_agent_run_contract` adds. */
const COLUMNS = [
  'lumibase_api_keys.agent_scope',
  'lumibase_agent_goals.owner_agent',
  'lumibase_agent_goals.dispatch_key',
  'lumibase_agent_runs.principal_agent_scope',
] as const;

/** Whether the database has the columns of the agent run contract. Reads the catalog only. */
export async function agentRunSchemaReady(db: Database): Promise<boolean> {
  const result = await db.execute<{ name: string }>(
    sql`SELECT table_name || '.' || column_name AS name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND column_name IN ('agent_scope', 'owner_agent', 'dispatch_key', 'principal_agent_scope')`,
  );
  // The driver returns the rows themselves, or an object that holds them.
  const rows = (result as unknown as { rows?: { name: string }[] }).rows ?? [...result];
  const present = new Set(rows.map((row) => row.name));
  return COLUMNS.every((column) => present.has(column));
}
