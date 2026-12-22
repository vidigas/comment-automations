import type { Pool } from "pg";
import type { SendStep } from "../automation.ts";
import type { Tx } from "../db.ts";
import type { Run } from "./runs.ts";

export type ActionPayload = {
  text: string;
  commentId: string;
  contactId: string;
  hasReplied: boolean; // some platforms send the first DM differently
};

export async function queue(tx: Tx, run: Run, stepIndex: number, step: SendStep): Promise<void> {
  const payload: ActionPayload = {
    text: step.text,
    commentId: run.context.commentId,
    contactId: run.contact_id,
    hasReplied: run.context.email !== undefined,
  };
  await tx.query(
    `INSERT INTO actions (run_id, step_index, account_id, kind, payload)
     VALUES ($1, $2, $3, $4, $5)`,
    [run.id, stepIndex, run.account_id, step.type, payload],
  );
}

export async function find(tx: Tx, actionId: string): Promise<{ run_id: string; step_index: number }> {
  const { rows } = await tx.query<{ run_id: string; step_index: number }>(
    `SELECT run_id, step_index FROM actions WHERE id = $1`,
    [actionId],
  );
  if (!rows[0]) throw new Error(`Action ${actionId} not found`);
  return rows[0];
}

/** Returns false if the result was already recorded. */
export async function markSentOnce(tx: Tx, actionId: string, platformMessageId: string): Promise<boolean> {
  const result = await tx.query(
    `UPDATE actions SET status = 'sent', platform_message_id = $2, last_error = NULL
     WHERE id = $1 AND status NOT IN ('sent', 'failed')`,
    [actionId, platformMessageId],
  );
  return result.rowCount === 1;
}

/** Returns false if another worker has taken over or the result was already recorded. */
export async function markFailedIfClaimed(tx: Tx, claimed: ClaimedAction, error: string): Promise<boolean> {
  const result = await tx.query(
    `UPDATE actions SET status = 'failed', last_error = $2
     WHERE id = $1 AND claim_id = $3 AND status NOT IN ('sent', 'failed')`,
    [claimed.id, error, claimed.claim_id],
  );
  return result.rowCount === 1;
}

export type ClaimedAction = {
  id: string;
  claim_id: string;
  account_id: string;
  kind: SendStep["type"];
  payload: ActionPayload;
  attempts: number;
};

/**
 * Takes the next message to send, or one whose worker died before finishing.
 * Skips messages that no longer matter: the run ended, moved on, or its automation is paused.
 */
export async function claimNext(pool: Pool, leaseSeconds: number): Promise<ClaimedAction | undefined> {
  const { rows } = await pool.query<ClaimedAction>(
    `UPDATE actions
     SET status = 'sending', attempts = attempts + 1, claim_id = gen_random_uuid(),
         claimed_at = now(), maybe_sent_at = coalesce(maybe_sent_at, now()),
         lease_expires_at = now() + make_interval(secs => $1)
     WHERE id = (
       SELECT a.id
       FROM actions a
       JOIN runs r ON r.id = a.run_id
       JOIN automations m ON m.id = r.automation_id
       WHERE ((a.status IN ('pending', 'unknown') AND a.next_attempt_at <= now())
           OR (a.status = 'sending' AND a.lease_expires_at <= now()))
         AND ((r.status = 'running' AND r.current_step = a.step_index)
           OR (r.status = 'waiting' AND r.current_step = a.step_index + 1))
         AND m.status = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM account_limits l
           WHERE l.account_id = a.account_id AND l.expires_at > now()
         )
       ORDER BY a.next_attempt_at
       LIMIT 1
       FOR UPDATE OF a SKIP LOCKED
     )
     RETURNING id, claim_id, account_id, kind, payload, attempts`,
    [leaseSeconds],
  );
  return rows[0];
}

/** Does nothing if another worker has taken the action over since we claimed it. */
export async function retryLater(
  pool: Pool,
  action: ClaimedAction,
  retry: { status: "pending" | "unknown"; seconds: number; error: string; countAttempt: boolean },
): Promise<void> {
  await pool.query(
    `UPDATE actions
     SET status = $3, last_error = $4, attempts = attempts - $5,
         next_attempt_at = now() + make_interval(secs => $6),
         maybe_sent_at = CASE WHEN $3 = 'pending' AND maybe_sent_at = claimed_at THEN NULL ELSE maybe_sent_at END
     WHERE id = $1 AND claim_id = $2 AND status = 'sending'`,
    [action.id, action.claim_id, retry.status, retry.error, retry.countAttempt ? 0 : 1, retry.seconds],
  );
}

/** Blocks all actions for the account until the cooldown expires. */
export async function blockAccount(pool: Pool, accountId: string, seconds: number): Promise<void> {
  await pool.query(
    `INSERT INTO account_limits (account_id, expires_at)
     VALUES ($1, now() + make_interval(secs => $2))
     ON CONFLICT (account_id) DO UPDATE SET
       blocked_at = now(),
       expires_at = GREATEST(account_limits.expires_at, now() + make_interval(secs => $2))`,
    [accountId, seconds],
  );
}