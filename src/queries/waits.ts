// Functions ending in "IfOpen" or "IfOverdue" return whether they changed the row.
// The condition is in the SQL, so when a reply and a timeout race, Postgres lets only one succeed.

import type { Pool } from "pg";
import type { WaitStep } from "../automation.ts";
import type { Tx } from "../db.ts";
import type { EventRow } from "./events.ts";
import type { Run } from "./runs.ts";

type WaitRef = { id: string; run_id: string };

export async function open(tx: Tx, run: Run, stepIndex: number, step: WaitStep): Promise<void> {
  await tx.query(
    `INSERT INTO waits (run_id, step_index, account_id, contact_id, expects)
     VALUES ($1, $2, $3, $4, $5)`,
    [run.id, stepIndex, run.account_id, run.contact_id, step.expects],
  );
}

/** Newest first. Paused automations are left out, so their runs do not resume. */
export async function findOpen(tx: Tx, event: EventRow): Promise<WaitRef[]> {
  const { rows } = await tx.query<WaitRef>(
    `SELECT w.id, w.run_id
     FROM waits w
     JOIN runs r ON r.id = w.run_id
     JOIN automations a ON a.id = r.automation_id
     JOIN actions q ON q.run_id = w.run_id AND q.step_index = w.step_index - 1
     JOIN inbound_events answer ON answer.id = $3
     WHERE w.account_id = $1 AND w.contact_id = $2
       AND w.status = 'open' AND (w.expires_at IS NULL OR w.expires_at > now())
       AND a.status = 'active' AND q.maybe_sent_at <= answer.received_at
     ORDER BY w.id DESC`,
    [event.account_id, event.contact_id, event.id],
  );
  return rows;
}

export async function claimIfOpen(tx: Tx, waitId: string, eventId: string): Promise<boolean> {
  const result = await tx.query(
    `UPDATE waits SET status = 'claimed', claimed_by_event_id = $2
     WHERE id = $1 AND status = 'open'`,
    [waitId, eventId],
  );
  return result.rowCount === 1;
}

export async function findOverdue(pool: Pool, limit: number): Promise<WaitRef[]> {
  const { rows } = await pool.query<WaitRef>(
    `SELECT id, run_id FROM waits
     WHERE status = 'open' AND expires_at <= now()
     ORDER BY expires_at LIMIT $1`,
    [limit],
  );
  return rows;
}

export async function expireIfOverdue(tx: Tx, waitId: string): Promise<boolean> {
  const result = await tx.query(
    `UPDATE waits SET status = 'expired'
     WHERE id = $1 AND status = 'open' AND expires_at <= now()`,
    [waitId],
  );
  return result.rowCount === 1;
}

export async function startDeadline(tx: Tx, runId: string, stepIndex: number, step: WaitStep): Promise<void> {
  await tx.query(
    `UPDATE waits SET expires_at = now() + make_interval(hours => $3)
     WHERE run_id = $1 AND step_index = $2 AND status = 'open'`,
    [runId, stepIndex, step.timeoutHours],
  );
}

export async function closeOpen(tx: Tx, runId: string): Promise<void> {
  await tx.query(`UPDATE waits SET status = 'expired' WHERE run_id = $1 AND status = 'open'`, [runId]);
}