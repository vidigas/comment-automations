// What the sender needs from the existing platform layer, which knows how to talk to
// Instagram, TikTok, LinkedIn and the others. Each platform's own rules stay on that side.

export type OutgoingMessage = {
  accountId: string; // one connection to one platform
  kind: "reply_comment" | "send_dm";
  text: string;
  commentId: string;
  contactId: string;
  hasReplied: boolean; // some platforms send the first DM differently
};

export type SendResult =
  | { type: "sent"; messageId: string } // also when the platform says it was already sent
  | { type: "rate_limited"; retryAfterSeconds: number }
  | { type: "temporary_error"; error: string } // not sent, worth trying again
  | { type: "permanent_error"; error: string }; // will never work, such as a blocked account

/** Must stop when `signal` aborts. Throwing means we do not know whether it was sent. */
export type SendMessage = (message: OutgoingMessage, signal: AbortSignal) => Promise<SendResult>;