import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { OutgoingMessage, SendResult } from "../src/platform.ts";
import { sendNext } from "../src/sender.ts";
import { processEvent, saveEvent } from "../src/engine/events.ts";
import { expireWaits } from "../src/engine/timeouts.ts";
import {
  comment, createAutomation, createTestPool, getActions, getRuns, message, receive, resetDatabase,
} from "./helpers.ts";

const pool = createTestPool();
let delivered: OutgoingMessage[] = [];

beforeEach(async () => {
  delivered = [];
  await resetDatabase(pool);
  await createAutomation(pool);
});
after(() => pool.end());

/** A platform that delivers everything. */
async function deliver(outgoing: OutgoingMessage): Promise<SendResult> {
  delivered.push(outgoing);
  return { type: "sent", messageId: `platform-${delivered.length}` };
}

const texts = () => delivered.map((outgoing) => outgoing.text);
const retryNow = () => pool.query("UPDATE actions SET next_attempt_at = now(), lease_expires_at = now()");

test("the whole automation, from comment to link", async () => {
  await receive(pool, comment("ana"));
  while (await sendNext(pool, deliver));
  await receive(pool, message("ana", "ana@test.com"));
  while (await sendNext(pool, deliver));

  assert.deepEqual(texts(), ["Sent you a DM!", "What's your email?", "link"]);
  assert.equal((await getRuns(pool, "ana"))[0]!.status, "completed");
});

test("two workers never send the same message at the same time", async () => {
  await receive(pool, comment("ana"));
  const results = await Promise.all([sendNext(pool, deliver), sendNext(pool, deliver)]);
  assert.equal(texts().filter((text) => text === "Sent you a DM!").length, 1);
  assert.ok(results.includes(true));
});

test("a message that may have been sent is sent again", async () => {
  await receive(pool, comment("ana"));
  await sendNext(pool, async (outgoing) => {
    await deliver(outgoing);
    throw new Error("connection lost"); // delivered, but we never hear back
  });
  const runId = (await getRuns(pool, "ana"))[0]!.id;
  assert.equal((await getActions(pool, runId))[0]!.status, "unknown");
  assert.equal(await sendNext(pool, deliver), false); // not before the backoff

  await retryNow();
  await sendNext(pool, deliver);
  assert.deepEqual(texts(), ["Sent you a DM!", "Sent you a DM!"]);
});

test("a question is not asked again after the person answered it", async () => {
  await receive(pool, comment("ana"));
  await sendNext(pool, deliver);
  await sendNext(pool, async (outgoing) => {
    await deliver(outgoing);
    throw new Error("connection lost");
  });
  await receive(pool, message("ana", "ana@test.com"));
  await retryNow();
  while (await sendNext(pool, deliver));
  assert.deepEqual(texts(), ["Sent you a DM!", "What's your email?", "link"]);
});

test("another worker takes over when one dies while sending", async () => {
  await receive(pool, comment("ana"));
  await pool.query("UPDATE actions SET status = 'sending', attempts = 1, lease_expires_at = now() + interval '1 minute'");
  assert.equal(await sendNext(pool, deliver), false);
  await retryNow();
  assert.equal(await sendNext(pool, deliver), true);
});

test("a rate limit holds back the whole account and does not use up attempts", async () => {
  await receive(pool, comment("ana"));
  await receive(pool, comment("bob"));
  await sendNext(pool, async () => ({ type: "rate_limited", retryAfterSeconds: 600 }));
  assert.equal(await sendNext(pool, deliver), false);
  const { rows } = await pool.query("SELECT DISTINCT attempts FROM actions");
  assert.deepEqual(rows, [{ attempts: 0 }]);
});

test("the run fails after too many errors, and a new comment can start again", async () => {
  await receive(pool, comment("ana"));
  let tries = 0;
  for (let i = 0; i < 10; i++) {
    await sendNext(pool, async () => (tries++, { type: "temporary_error", error: "503" }));
    await retryNow();
  }
  assert.equal(tries, 5);
  await receive(pool, comment("ana"));
  assert.deepEqual((await getRuns(pool, "ana")).map((run) => run.status), ["failed", "running"]);
});

test("an email sent before we asked for it does not count as the answer", async () => {
  await receive(pool, comment("ana"));
  // Ana sends her email after commenting, but before we ask
  const earlyMessageId = await saveEvent(pool, message("ana", "ana@test.com"));
  while (await sendNext(pool, deliver));
  // Now process the early message
  if (earlyMessageId) await processEvent(pool, earlyMessageId);
  // The run should still be waiting, because the email arrived before the question
  assert.equal((await getRuns(pool, "ana"))[0]!.status, "waiting");
});

test("a slow worker cannot fail a message that another worker took over", async () => {
  await receive(pool, comment("ana"));
  let finishSecond = () => {};
  let second: Promise<boolean> | undefined;

  await sendNext(pool, async () => {
    // This worker is stuck for so long that its lease runs out and another one takes over.
    await pool.query("UPDATE actions SET lease_expires_at = now()");
    await new Promise<void>((started) => {
      second = sendNext(pool, async (outgoing) => {
        started();
        await new Promise<void>((resolve) => (finishSecond = resolve));
        return deliver(outgoing);
      });
    });
    return { type: "permanent_error", error: "too late" };
  });
  finishSecond();
  await second;
  assert.equal((await getRuns(pool, "ana"))[0]!.status, "waiting");
});

test("the time to answer starts when the question is sent, not when it is queued", async () => {
  await receive(pool, comment("ana"));
  await sendNext(pool, deliver);
  await pool.query("UPDATE waits SET created_at = now() - interval '4 days', expires_at = expires_at - interval '4 days'");
  assert.equal(await expireWaits(pool), 0);

  await sendNext(pool, deliver);
  const { rows } = await pool.query("SELECT expires_at > now() + interval '71 hours' AS full_time FROM waits");
  assert.equal(rows[0].full_time, true);
});

test("a rate limit also holds back messages queued after it", async () => {
  await receive(pool, comment("ana"));
  // Ana's first message gets rate limited
  await sendNext(pool, async () => ({ type: "rate_limited", retryAfterSeconds: 600 }));
  // Bob comments while Ana is blocked
  await receive(pool, comment("bob"));
  // Bob's message should also be blocked (same account)
  assert.equal(await sendNext(pool, deliver), false);
});

test("an email does not count as the answer if the question failed to send", async () => {
  await receive(pool, comment("ana"));
  await sendNext(pool, deliver);
  await sendNext(pool, async () => ({ type: "temporary_error", error: "503" })); // surely not sent

  await receive(pool, message("ana", "ana@test.com"));
  assert.equal((await getRuns(pool, "ana"))[0]!.status, "waiting");
});

test("an email received before the question does not count, even if we process it later", async () => {
  await receive(pool, comment("ana"));
  await sendNext(pool, deliver); // Send public reply
  // Ana sends her email before the question is sent
  const earlyMessageId = await saveEvent(pool, message("ana", "ana@test.com"));
  // Now send the question
  await sendNext(pool, deliver);
  // Process the early message after the question was sent
  if (earlyMessageId) await processEvent(pool, earlyMessageId);
  // The run should still be waiting because the email arrived before the question
  assert.equal((await getRuns(pool, "ana"))[0]!.status, "waiting");
});

test("an answer counts if any attempt may have delivered the question", async () => {
  await receive(pool, comment("ana"));
  await sendNext(pool, deliver); // Send public reply
  // First attempt: unknown error (may have sent)
  await sendNext(pool, async (outgoing) => {
    await deliver(outgoing);
    throw new Error("connection lost");
  });
  // Second attempt: temporary error (definite non-send)
  await retryNow();
  await sendNext(pool, async () => ({ type: "temporary_error", error: "503" }));
  // Ana sends her email
  await receive(pool, message("ana", "ana@test.com"));
  // The email should count because the first attempt may have delivered
  while (await sendNext(pool, deliver));
  assert.equal((await getRuns(pool, "ana"))[0]!.status, "completed");
});