// Nobody answered in time.

import type { Pool } from "pg";
import { inTransaction } from "../db.ts";
import * as runs from "../queries/runs.ts";
import * as waits from "../queries/waits.ts";

/** Ends runs that waited too long. Returns how many expired. */
export async function expireWaits(pool: Pool, limit = 100): Promise<number> {
  let count = 0;
  for (const wait of await waits.findOverdue(pool, limit)) {
    await inTransaction(pool, async (tx) => {
      await runs.lock(tx, wait.run_id);

      const expired = await waits.expireIfOverdue(tx, wait.id);
      if (!expired) return; // The reply got there first.

      await runs.setStatus(tx, wait.run_id, "expired");
      count++;
    });
  }
  return count;
}