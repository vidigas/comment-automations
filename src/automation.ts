// What an automation is. Pure functions only: no database and no network.

export type Trigger = {
  keyword: string;
  postId: string | null; // null means any post
};

export type SendStep =
  | { type: "reply_comment"; text: string }
  | { type: "send_dm"; text: string };

export type WaitStep = { type: "wait_for_input"; expects: "email"; timeoutHours: number };

export type Step = SendStep | WaitStep;

/** Matches whole words, so "pricing" does not match "repricing". */
export function matchesTrigger(trigger: Trigger, comment: { text: string; postId: string }): boolean {
  if (trigger.postId !== null && trigger.postId !== comment.postId) return false;
  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const keyword = words(trigger.keyword).join(" ");
  return keyword !== "" && ` ${words(comment.text).join(" ")} `.includes(` ${keyword} `);
}

/** Finds an email inside a longer message, such as "sure, it's ana@test.com!". */
export function extractEmail(text: string): string | null {
  return text.match(/[\w.+-]+@[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,}/i)?.[0].toLowerCase() ?? null;
}