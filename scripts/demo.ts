// Runs the "pricing" automation from comment to link, with a fake platform that prints.

import { readFileSync } from "node:fs";
import type { Step } from "../src/automation.ts";
import { createPool } from "../src/db.ts";
import { processEvent, saveEvent } from "../src/engine/events.ts";
import type { SendMessage } from "../src/platform.ts";
import type { InboundEvent } from "../src/queries/events.ts";
import { sendNext } from "../src/sender.ts";

const pool = createPool({ options: "-c search_path=automation_demo" });
await pool.query("DROP SCHEMA IF EXISTS automation_demo CASCADE; CREATE SCHEMA automation_demo");
await pool.query(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));

const steps: Step[] = [
  { type: "reply_comment", text: "Sent you a DM!" },
  { type: "send_dm", text: "What's your email?" },
  { type: "wait_for_input", expects: "email", timeoutHours: 72 },
  { type: "send_dm", text: "Here you go: https://example.com/pricing" },
];
await pool.query(`INSERT INTO automations (account_id, name) VALUES ('shop', 'Pricing')`);
await pool.query(
  `INSERT INTO automation_versions (automation_id, version, trigger, steps) VALUES (1, 1, $1, $2)`,
  [{ keyword: "pricing", postId: null }, JSON.stringify(steps)],
);
await pool.query(`UPDATE automations SET current_version_id = 1`);

const sendMessage: SendMessage = async (message) => {
  const channel = message.kind === "send_dm" ? "DM" : "comment";
  console.log(`  shop -> ana (${channel}): ${message.text}`);
  return { type: "sent", messageId: crypto.randomUUID() };
};

/** Ana does something, then the workers handle everything it causes. */
async function ana(text: string, event: Pick<InboundEvent, "kind" | "payload" | "platformEventId">) {
  console.log(`\n${text}`);
  const inbound = { accountId: "shop", contactId: "ana", sentByAccount: false, ...event } as InboundEvent;
  const eventId = await saveEvent(pool, inbound);
  if (!eventId) console.log("  already received, ignored");
  else await processEvent(pool, eventId);

  while (await sendNext(pool, sendMessage));

  const { rows } = await pool.query("SELECT status, current_step, context->>'email' AS email FROM runs");
  console.log(`  run: ${rows[0].status}, step ${rows[0].current_step}, email ${rows[0].email ?? "unknown"}`);
}

const comment = { commentId: "c1", postId: "p1", text: "pricing please!" };
await ana('Ana comments "pricing please!"', { kind: "comment", platformEventId: "c1", payload: comment });
await ana("The platform sends the same comment again", { kind: "comment", platformEventId: "c1", payload: comment });
await ana('Ana sends "how much is it?"', { kind: "message", platformEventId: "m1", payload: { text: "how much is it?" } });
await ana('Ana sends "ok, ana@test.com"', { kind: "message", platformEventId: "m2", payload: { text: "ok, ana@test.com" } });

await pool.end();