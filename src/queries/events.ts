import type { Pool } from "pg";
import type { Tx } from "../db.ts";

export type CommentPayload = { commentId: string; postId: string; text: string };
export type MessagePayload = { text: string };

type EventContent =
  | { kind: "comment"; payload: CommentPayload }
  | { kind: "message"; payload: MessagePayload };

export type InboundEvent = {
  accountId: string;
  platformEventId: string;
  contactId: string;
  sentByAccount: boolean; // true when the customer's own account wrote it
} & EventContent;

export type EventRow = { id: string; account_id: string; contact_id: string } & EventContent;

/** Returns null if the event was already saved. */
export async function insertOnce(pool: Pool, event: InboundEvent): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO inbound_events (account_id, platform_event_id, kind, contact_id, payload)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (account_id, platform_event_id) DO NOTHING
     RETURNING id`,
    [event.accountId, event.platformEventId, event.kind, event.contactId, event.payload],
  );
  return rows[0]?.id ?? null;
}

/** Returns undefined if the event was already processed. */
export async function lockUnprocessed(tx: Tx, eventId: string): Promise<EventRow | undefined> {
  const { rows } = await tx.query<EventRow>(
    `SELECT id, account_id, contact_id, kind, payload FROM inbound_events
     WHERE id = $1 AND processed_at IS NULL
     FOR UPDATE`,
    [eventId],
  );
  return rows[0];
}

export async function markProcessed(tx: Tx, eventId: string): Promise<void> {
  await tx.query(`UPDATE inbound_events SET processed_at = now() WHERE id = $1`, [eventId]);
}

/** Events that were saved but never processed, for example because the server died in between. */
export async function findMissed(pool: Pool, olderThanSeconds: number, limit: number): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM inbound_events
     WHERE processed_at IS NULL AND received_at <= now() - make_interval(secs => $1)
     ORDER BY id LIMIT $2`,
    [olderThanSeconds, limit],
  );
  return rows.map((row) => row.id);
}
