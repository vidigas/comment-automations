// The sender delivered a message, or gave up on it.

import type { Pool } from "pg";
import { inTransaction } from "../db.ts";
import * as actions from "../queries/actions.ts";
import * as runs from "../queries/runs.ts";
import * as waits from "../queries/waits.ts";
import { enterStep } from "./steps.ts";

/** Called by the sender when a message was delivered. */
export async function actionSent(pool: Pool, actionId: string, platformMessageId: string): Promise<void> {
  await inTransaction(pool, async (tx) => {
    const action = await actions.find(tx, actionId);
    const run = await runs.lock(tx, action.run_id);
    if (!(await actions.markSentOnce(tx, actionId, platformMessageId))) return;

    const nextIndex = action.step_index + 1;
    if (run.status === "running" && run.current_step === action.step_index) {
      await enterStep(tx, run, nextIndex);
      return;
    }

    // The wait after this DM is already open. The DM may have sat behind the rate limit,
    // so the person's time to answer starts now, when it was actually sent.
    const nextStep = run.steps[nextIndex];
    if (nextStep?.type === "wait_for_input") await waits.startDeadline(tx, run.id, nextIndex, nextStep);
  });
}

/** Called by the sender when it gives up on a message. */
export async function actionFailed(pool: Pool, claimed: actions.ClaimedAction, error: string): Promise<void> {
  await inTransaction(pool, async (tx) => {
    const action = await actions.find(tx, claimed.id);
    const run = await runs.lock(tx, action.run_id);
    if (!(await actions.markFailedIfClaimed(tx, claimed, error))) return;

    // If the person already replied, the message did arrive, so the run carries on.
    const isSending = run.status === "running" && run.current_step === action.step_index;
    const isWaitingForReply = run.status === "waiting" && run.current_step === action.step_index + 1;
    if (!isSending && !isWaitingForReply) return;

    await waits.closeOpen(tx, run.id);
    await runs.setStatus(tx, run.id, "failed");
  });
}