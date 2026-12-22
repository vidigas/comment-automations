import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { processEvent, processMissedEvents, saveEvent } from "../src/engine/events.ts";
import { actionSent } from "../src/engine/results.ts";
import { expireWaits } from "../src/engine/timeouts.ts";
import {
  comment, crashingPool, createAutomation, createTestPool, getActions, getRuns,
  holdRow, message, receive, resetDatabase, simulateSend, untilBlocked,
} from "./helpers.ts";

const pool = createTestPool();

beforeEach(async () => {
  await resetDatabase(pool);
  await createAutomation(pool);
});
after(() => pool.end());

/** Brings a run to the point where it is waiting for Ana's email. Both messages have been sent. */
async function startWaitingRun(): Promise<string> {
  await receive(pool, comment("ana"));
  const runId = (await getRuns(pool, "ana"))[0]!.id;
  const [publicReply] = await getActions(pool, runId);
  await simulateSend(pool, publicReply!.id, "platform-1");
  const askForEmail = (await getActions(pool, runId))[1]!;
  await simulateSend(pool, askForEmail.id, "platform-2");
  return runId;
}

test("the same event delivered many times starts one run", async () => {
  const event = comment("ana");
  await Promise.all(Array.from({ length: 8 }, () => receive(pool, event)));

  const runs = await getRuns(pool, "ana");
  assert.equal(runs.length, 1);
  assert.equal((await getActions(pool, runs[0]!.id)).length, 1);
});

test("a reply before the DM is attempted is ignored", async () => {
  await receive(pool, comment("ana"));
  const runId = (await getRuns(pool, "ana"))[0]!.id;
  const [publicReply] = await getActions(pool, runId);
  await simulateSend(pool, publicReply!.id, "platform-1");

  // DM is now queued but not attempted
  const askForEmail = (await getActions(pool, runId))[1]!;
  assert.equal(askForEmail.status, "pending");

  // Ana replies before the DM was even attempted - should be ignored
  await receive(pool, message("ana", "sure, it's ana@test.com"));
  let [run] = await getRuns(pool, "ana");
  assert.equal(run!.status, "waiting");
  assert.equal(run!.context.email, undefined);
  assert.equal((await getActions(pool, runId)).length, 2);

  // Now the DM goes out and Ana replies again
  await simulateSend(pool, askForEmail.id, "platform-2");
  await receive(pool, message("ana", "ana@test.com"));

  const actions = await getActions(pool, runId);
  assert.equal(actions.length, 3);
  assert.equal(actions[2]!.payload.text, "link");

  await simulateSend(pool, actions[2]!.id, "platform-3");
  [run] = await getRuns(pool, "ana");
  assert.equal(run!.status, "completed");
  assert.equal(run!.context.email, "ana@test.com");
});

for (const winner of ["reply", "timeout"] as const) {
  test(`a reply and a timeout collide and only the ${winner} wins`, async () => {
    const runId = await startWaitingRun();
    const eventId = (await saveEvent(pool, message("ana", "ana@test.com")))!;

    // Hold both rows, so that we choose the order in which the two queue up for the run.
    const eventLock = await holdRow(pool, "inbound_events", eventId);
    const runLock = await holdRow(pool, "runs", runId);
    let expired: number;
    try {
      // The reply starts before the deadline, which then passes while it is being processed.
      const reply = processEvent(pool, eventId);
      await untilBlocked(pool, 1);

      if (winner === "reply") {
        await eventLock.release();
        await untilBlocked(pool, 1, "FOR UPDATE OF r");
      }
      await pool.query("UPDATE waits SET expires_at = clock_timestamp() WHERE run_id = $1", [runId]);
      const timeout = expireWaits(pool);
      await untilBlocked(pool, 2);
      if (winner === "timeout") {
        await eventLock.release();
        await untilBlocked(pool, 2, "FOR UPDATE OF r");
      }

      await runLock.release();
      [expired] = await Promise.all([timeout, reply]);
    } finally {
      await eventLock.release();
      await runLock.release();
    }

    const [run] = await getRuns(pool, "ana");
    const actions = await getActions(pool, runId);
    if (winner === "reply") {
      assert.deepEqual([expired, run!.status, actions.length], [0, "running", 3]);
    } else {
      assert.deepEqual([expired, run!.status, actions.length], [1, "expired", 2]);
    }
  });
}

test("a worker that crashes halfway leaves nothing behind, and a retry finishes the work", async () => {
  const eventId = (await saveEvent(pool, comment("ana")))!;

  // Dies after creating the run and queueing the reply, just before marking the event as done.
  const dying = crashingPool(pool, "SET processed_at");
  await assert.rejects(processEvent(dying, eventId), /worker crashed/);
  assert.equal((await getRuns(pool, "ana")).length, 0);

  await processEvent(pool, eventId);
  const runs = await getRuns(pool, "ana");
  assert.equal(runs.length, 1);
  assert.equal((await getActions(pool, runs[0]!.id)).length, 1);
});

test("an event that was saved but never processed is picked up later", async () => {
  await saveEvent(pool, comment("ana")); // the server dies here

  await processMissedEvents(pool);
  assert.equal((await getRuns(pool, "ana")).length, 0); // too recent, someone may be working on it

  await processMissedEvents(pool, 0);
  assert.equal((await getRuns(pool, "ana")).length, 1);
});