import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import type { Step } from "../src/automation.ts";
import { createPool } from "../src/db.ts";
import { processEvent, saveEvent } from "../src/engine/events.ts";
import type { InboundEvent } from "../src/queries/events.ts";

const SCHEMA = "automation_test";
const ACCOUNT = "shop";

/** Uses its own Postgres schema, so running the tests never touches other data. */
export function createTestPool(): Pool {
  return createPool({ options: `-c search_path=${SCHEMA}` });
}

export async function resetDatabase(pool: Pool): Promise<void> {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
  await pool.query(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
}

type AutomationOptions = { keyword?: string; postId?: string | null; link?: string };

/** Creates the automation from the brief. Returns its ID. */
export async function createAutomation(pool: Pool, options: AutomationOptions = {}): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO automations (account_id, name) VALUES ($1, 'Test') RETURNING id`,
    [ACCOUNT],
  );
  const automationId = rows[0]!.id;
  await saveVersion(pool, automationId, options);
  return automationId;
}

/** What happens when a customer edits an automation: a new version becomes the current one. */
export async function saveVersion(pool: Pool, automationId: string, options: AutomationOptions = {}) {
  const { keyword = "pricing", postId = null, link = "link" } = options;
  const steps: Step[] = [
    { type: "reply_comment", text: "Sent you a DM!" },
    { type: "send_dm", text: "What's your email?" },
    { type: "wait_for_input", expects: "email", timeoutHours: 72 },
    { type: "send_dm", text: link },
  ];
  await pool.query(
    `WITH new_version AS (
       INSERT INTO automation_versions (automation_id, version, trigger, steps)
       SELECT $1, count(*) + 1, $2, $3 FROM automation_versions WHERE automation_id = $1
       RETURNING id
     )
     UPDATE automations SET current_version_id = new_version.id FROM new_version WHERE automations.id = $1`,
    [automationId, { keyword, postId }, JSON.stringify(steps)],
  );
}

let nextId = 1;

/** Each call is a different comment, unless you pass the same `id`. */
export function comment(
  contactId: string,
  { id = `comment-${nextId++}`, postId = "post-1", text = "pricing" } = {},
): InboundEvent {
  return {
    accountId: ACCOUNT, platformEventId: id, contactId, sentByAccount: false,
    kind: "comment", payload: { commentId: id, postId, text },
  };
}

export function message(contactId: string, text: string): InboundEvent {
  return {
    accountId: ACCOUNT, platformEventId: `message-${nextId++}`, contactId, sentByAccount: false,
    kind: "message", payload: { text },
  };
}

/** What the webhook endpoint and the event worker do together. */
export async function receive(pool: Pool, event: InboundEvent): Promise<void> {
  const eventId = await saveEvent(pool, event);
  if (eventId) await processEvent(pool, eventId);
}

export async function getRuns(pool: Pool, contactId: string) {
  const { rows } = await pool.query<{ id: string; status: string; context: { email?: string } }>(
    `SELECT id, status, context FROM runs WHERE contact_id = $1 ORDER BY id`,
    [contactId],
  );
  return rows;
}

export async function getActions(pool: Pool, runId: string) {
  const { rows } = await pool.query<{ id: string; kind: string; status: string; payload: { text: string } }>(
    `SELECT id, kind, status, payload FROM actions WHERE run_id = $1 ORDER BY step_index`,
    [runId],
  );
  return rows;
}

/** Simulates what the sender does: claims the action (increments attempts, sets maybe_sent_at) then marks it as sent. */
export async function simulateSend(pool: Pool, actionId: string, platformMessageId: string): Promise<void> {
  const { actionSent } = await import("../src/engine/results.ts");
  await pool.query(`UPDATE actions SET attempts = attempts + 1, maybe_sent_at = coalesce(maybe_sent_at, now()) WHERE id = $1`, [actionId]);
  await actionSent(pool, actionId, platformMessageId);
}

/** Locks one row until `release` is called. Calling `release` twice is fine. */
export async function holdRow(pool: Pool, table: "inbound_events" | "runs", id: string) {
  const client = await pool.connect();
  await client.query("BEGIN");
  await client.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
  let held = true;
  return {
    release: async () => {
      if (!held) return;
      held = false;
      await client.query("COMMIT");
      client.release();
    },
  };
}

/** Waits until `count` database sessions are blocked on a lock, on a query containing `sql`. */
export async function untilBlocked(pool: Pool, count: number, sql = ""): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query<{ blocked: number }>(
      `SELECT count(*)::int AS blocked FROM pg_stat_activity
       WHERE wait_event_type = 'Lock' AND datname = current_database() AND strpos(query, $1) > 0`,
      [sql],
    );
    if (rows[0]!.blocked >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Expected ${count} blocked sessions`);
}

/** A pool that fails on the first query containing `sql`, like a worker dying at that point. */
export function crashingPool(pool: Pool, sql: string): Pool {
  return {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (text: string, values?: unknown[]) => {
          if (text.includes(sql)) throw new Error("worker crashed");
          return client.query(text, values);
        },
        release: () => client.release(),
      };
    },
  } as unknown as Pool;
}