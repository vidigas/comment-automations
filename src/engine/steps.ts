// What each step does. The engine never calls a platform: it only queues actions.
// The sender delivers them later, using the rules of the account's platform.

import type { Tx } from "../db.ts";
import * as actions from "../queries/actions.ts";
import * as runs from "../queries/runs.ts";
import type { Run } from "../queries/runs.ts";
import * as waits from "../queries/waits.ts";

/** The heart of the engine: does what the step says. The caller must hold the lock on the run. */
export async function enterStep(tx: Tx, run: Run, index: number): Promise<void> {
  const step = run.steps[index];

  if (!step) {
    await runs.moveTo(tx, run.id, "completed", index);
    return;
  }

  if (step.type === "wait_for_input") {
    await waits.open(tx, run, index, step);
    await runs.moveTo(tx, run.id, "waiting", index);
    return;
  }

  await actions.queue(tx, run, index, step);

  // If a wait comes next, open it now, before the message goes out.
  // Otherwise a fast reply could arrive while nothing is waiting for it.
  if (run.steps[index + 1]?.type === "wait_for_input") {
    await enterStep(tx, run, index + 1);
  } else {
    await runs.moveTo(tx, run.id, "running", index);
  }
}