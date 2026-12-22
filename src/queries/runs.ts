import type { Step } from "../automation.ts";
import type { Tx } from "../db.ts";
import type { CommentPayload, EventRow } from "./events.ts";

export type RunStatus = "running" | "waiting" | "completed" | "expired" | "failed";

export type Run = {
  id: string;
  account_id: string;
  contact_id: string;
  status: RunStatus;
  current_step: number;
  context: { commentId: string; email?: string };
  steps: Step[]; // from the version the run started with
};

/** Returns null if this person already has a run for this post and automation. */
export async function insertOnce(
  tx: Tx,
  automation: { id: string; version_id: string },
  event: EventRow,
  comment: CommentPayload,
): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO runs (automation_id, version_id, trigger_event_id, account_id, contact_id, post_id, context)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [automation.id, automation.version_id, event.id, event.account_id, event.contact_id,
      comment.postId, { commentId: comment.commentId }],
  );
  return rows[0]?.id ?? null;
}

export async function lock(tx: Tx, runId: string): Promise<Run> {
  const { rows } = await tx.query<Run>(
    `SELECT r.id, r.account_id, r.contact_id, r.status, r.current_step, r.context, v.steps
     FROM runs r JOIN automation_versions v ON v.id = r.version_id
     WHERE r.id = $1
     FOR UPDATE OF r`,
    [runId],
  );
  if (!rows[0]) throw new Error(`Run ${runId} not found`);
  return rows[0];
}

export async function setStatus(tx: Tx, runId: string, status: RunStatus): Promise<void> {
  await tx.query(`UPDATE runs SET status = $2, updated_at = now() WHERE id = $1`, [runId, status]);
}

export async function moveTo(tx: Tx, runId: string, status: RunStatus, step: number): Promise<void> {
  await tx.query(
    `UPDATE runs SET status = $2, current_step = $3, updated_at = now() WHERE id = $1`,
    [runId, status, step],
  );
}

export async function saveContext(tx: Tx, run: Run): Promise<void> {
  await tx.query(`UPDATE runs SET context = $2 WHERE id = $1`, [run.id, run.context]);
}