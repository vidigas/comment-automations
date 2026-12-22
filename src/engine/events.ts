// A comment or a message arrived.

import type { Pool } from "pg";
import { extractEmail, matchesTrigger } from "../automation.ts";
import { inTransaction, type Tx } from "../db.ts";
import * as automations from "../queries/automations.ts";
import * as events from "../queries/events.ts";
import type { CommentPayload, EventRow, InboundEvent, MessagePayload } from "../queries/events.ts";
import * as runs from "../queries/runs.ts";
import * as waits from "../queries/waits.ts";
import { enterStep } from "./steps.ts";

/** Saves an event. Returns null if there is nothing to do. */
export async function saveEvent(pool: Pool, event: InboundEvent): Promise<string | null> {
  // Our own replies can come back as events. Reacting to them could cause a loop.
  if (event.sentByAccount) return null;
  return events.insertOnce(pool, event);
}

/** Starts or resumes a run. Safe to call again: a processed event is skipped. */
export async function processEvent(pool: Pool, eventId: string): Promise<void> {
  await inTransaction(pool, async (tx) => {
    const event = await events.lockUnprocessed(tx, eventId);
    if (!event) return;

    if (event.kind === "comment") await startRun(tx, event, event.payload);
    else await resumeRun(tx, event, event.payload);

    await events.markProcessed(tx, event.id);
  });
}

/** Run this on a schedule. Picks up events that were saved but never processed. */
export async function processMissedEvents(pool: Pool, olderThanSeconds = 60, limit = 100): Promise<void> {
  for (const eventId of await events.findMissed(pool, olderThanSeconds, limit)) {
    try {
      await processEvent(pool, eventId);
    } catch (error) {
      // One broken event must not stop the others. It stays unprocessed, so we will try it again.
      console.error(`Event ${eventId} failed`, error);
    }
  }
}

/** Starts at most one run: one comment is one request, so it gets one answer. */
async function startRun(tx: Tx, event: EventRow, comment: CommentPayload): Promise<void> {
  const active = await automations.findActive(tx, event.account_id);
  const automation = active.find((candidate) => matchesTrigger(candidate.trigger, comment));
  if (!automation) return;

  const runId = await runs.insertOnce(tx, automation, event, comment);
  if (!runId) return; // This person already has a run for this post.

  await enterStep(tx, await runs.lock(tx, runId), 0);
}

/** Gives the answer to the newest open wait: people answer the last question they saw. */
async function resumeRun(tx: Tx, event: EventRow, message: MessagePayload): Promise<void> {
  const email = extractEmail(message.text);
  if (!email) return; // Not an answer. Leave it for the customer and keep waiting.

  for (const wait of await waits.findOpen(tx, event)) {
    const run = await runs.lock(tx, wait.run_id);

    const claimed = await waits.claimIfOpen(tx, wait.id, event.id);
    if (!claimed) continue; // The timeout got there first.

    run.context.email = email;
    await runs.saveContext(tx, run);
    await enterStep(tx, run, run.current_step + 1);
    return; // One message resumes one run.
  }
}