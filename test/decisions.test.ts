// One test for each product decision in the README.

import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { saveEvent } from "../src/engine/events.ts";
import { expireWaits } from "../src/engine/timeouts.ts";
import type { SendMessage } from "../src/platform.ts";
import { sendNext } from "../src/sender.ts";
import {
  comment, createAutomation, createTestPool, getRuns, message, receive, resetDatabase, saveVersion,
} from "./helpers.ts";

const pool = createTestPool();
let sent: string[] = [];

beforeEach(async () => {
  sent = [];
  await resetDatabase(pool);
});
after(() => pool.end());

const deliver: SendMessage = async ({ text }) => {
  sent.push(text);
  return { type: "sent", messageId: `platform-${sent.length}` };
};

/** Receives an event and sends everything it causes. */
async function handle(event: Parameters<typeof receive>[1]): Promise<void> {
  await receive(pool, event);
  while (await sendNext(pool, deliver));
}

const statuses = async () => (await getRuns(pool, "ana")).map((run) => run.status);

test("an email answers the newest question", async () => {
  await createAutomation(pool, { keyword: "pricing", link: "pricing link" });
  await createAutomation(pool, { keyword: "guide", link: "guide link" });
  await handle(comment("ana", { text: "pricing" }));
  await handle(comment("ana", { text: "guide" }));

  await handle(message("ana", "ana@test.com"));
  assert.equal(sent.at(-1), "guide link");
  assert.deepEqual(await statuses(), ["waiting", "completed"]);
});

test("one run per person, per post", async () => {
  await createAutomation(pool);
  await handle(comment("ana", { postId: "post-1" }));
  await handle(comment("ana", { postId: "post-1" }));
  assert.equal((await statuses()).length, 1);

  await handle(comment("ana", { postId: "post-2" }));
  assert.equal((await statuses()).length, 2);
});

test("a new comment starts again after the first run expired", async () => {
  await createAutomation(pool);
  await handle(comment("ana"));
  await pool.query("UPDATE waits SET expires_at = now()");
  await expireWaits(pool);

  await handle(comment("ana"));
  assert.deepEqual(await statuses(), ["expired", "waiting"]);
});

test("an answer without an email is ignored and the run keeps waiting", async () => {
  await createAutomation(pool);
  await handle(comment("ana"));
  const before = sent.length;

  await handle(message("ana", "how much is it?"));
  assert.equal(sent.length, before);
  assert.deepEqual(await statuses(), ["waiting"]);

  await handle(message("ana", "ok, ana@test.com"));
  assert.deepEqual(await statuses(), ["completed"]);
});

test("a run keeps the version it started with", async () => {
  const automationId = await createAutomation(pool, { link: "old link" });
  await handle(comment("ana"));
  await saveVersion(pool, automationId, { link: "new link" });

  await handle(message("ana", "ana@test.com"));
  assert.equal(sent.at(-1), "old link");
});

test("one comment starts one automation, and a rule for that post wins", async () => {
  await createAutomation(pool, { postId: null, link: "any post" });
  await createAutomation(pool, { postId: "post-1", link: "this post" });
  await handle(comment("ana", { postId: "post-1" }));
  await handle(message("ana", "ana@test.com"));

  assert.equal((await statuses()).length, 1);
  assert.equal(sent.at(-1), "this post");
});

test("pausing an automation stops new runs, answers and queued messages", async () => {
  await createAutomation(pool);
  await handle(comment("ana"));
  await receive(pool, comment("bob")); // queued, not sent yet
  const before = sent.length;
  await pool.query("UPDATE automations SET status = 'paused'");

  await handle(message("ana", "ana@test.com"));
  await handle(comment("carol"));
  assert.equal(sent.length, before);
  assert.deepEqual(await statuses(), ["waiting"]);
  assert.equal((await getRuns(pool, "carol")).length, 0);
});

test("our own comments never start a run", async () => {
  await createAutomation(pool);
  assert.equal(await saveEvent(pool, { ...comment("shop"), sentByAccount: true }), null);
});