// Delivers queued messages. Delivery is at least once: when we cannot tell whether a message
// was sent, we send it again, because a repeated DM is better than a lost lead.

import type { Pool } from "pg";
import { actionFailed, actionSent } from "./engine/results.ts";
import type { SendMessage, SendResult } from "./platform.ts";
import * as actions from "./queries/actions.ts";
import type { ClaimedAction } from "./queries/actions.ts";

const MAX_ATTEMPTS = 5;
const LEASE_SECONDS = 60;
// Much shorter than the lease, so a slow call ends before another worker can take over.
const SEND_TIMEOUT_MS = 10_000;

/** Sends one message. Returns false when there is nothing to send. */
export async function sendNext(pool: Pool, sendMessage: SendMessage): Promise<boolean> {
  const action = await actions.claimNext(pool, LEASE_SECONDS); // saved before we call the platform
  if (!action) return false;

  if (action.attempts > MAX_ATTEMPTS) {
    await actionFailed(pool, action, "Workers kept dying while sending this message");
    return true;
  }

  const result = await trySend(sendMessage, action);

  switch (result.type) {
    case "sent":
      await actionSent(pool, action.id, result.messageId);
      break;
    case "rate_limited": {
      const seconds = result.retryAfterSeconds;
      // Block first: if we die in between, the lease runs out and the message is still retried.
      await actions.blockAccount(pool, action.account_id, seconds);
      await actions.retryLater(pool, action, { status: "pending", seconds, error: "Rate limited", countAttempt: false });
      break;
    }
    case "temporary_error":
      await retryOrGiveUp(pool, action, "pending", result.error);
      break;
    case "unknown":
      await retryOrGiveUp(pool, action, "unknown", result.error);
      break;
    case "permanent_error":
      await actionFailed(pool, action, result.error);
      break;
  }
  return true;
}

async function trySend(
  sendMessage: SendMessage,
  action: ClaimedAction,
): Promise<SendResult | { type: "unknown"; error: string }> {
  try {
    const message = { accountId: action.account_id, kind: action.kind, ...action.payload };
    return await sendMessage(message, AbortSignal.timeout(SEND_TIMEOUT_MS));
  } catch (error) {
    return { type: "unknown", error: String(error) };
  }
}

async function retryOrGiveUp(
  pool: Pool,
  action: ClaimedAction,
  status: "pending" | "unknown",
  error: string,
): Promise<void> {
  if (action.attempts >= MAX_ATTEMPTS) {
    await actionFailed(pool, action, error);
    return;
  }
  const seconds = 5 * 2 ** action.attempts; // 10s, 20s, 40s, 80s
  await actions.retryLater(pool, action, { status, seconds, error, countAttempt: true });
}