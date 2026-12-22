import type { Trigger } from "../automation.ts";
import type { Tx } from "../db.ts";

/** Rules for a specific post come before "any post" rules, then oldest first. */
export async function findActive(tx: Tx, accountId: string) {
  const { rows } = await tx.query<{ id: string; version_id: string; trigger: Trigger }>(
    `SELECT a.id, v.id AS version_id, v.trigger
     FROM automations a JOIN automation_versions v ON v.id = a.current_version_id
     WHERE a.account_id = $1 AND a.status = 'active'
     ORDER BY (v.trigger->>'postId') IS NULL, a.id`,
    [accountId],
  );
  return rows;
}