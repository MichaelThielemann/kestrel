import type { Logger } from "@michaelthielemann/kestrel/logger";
import { rowData } from "./deadLetter.ts";
import type { RunningRun } from "./runTimeout.ts";

/** Waits for `work` of the worker, `timeoutMs` at most when given, and logs what is still running after that. */
export async function endWorker(
  work: readonly unknown[],
  timeoutMs: number | undefined,
  running: () => readonly RunningRun[],
  logger: Logger,
  now: () => number,
): Promise<void> {
  const ended = Promise.all(work).then(() => true);
  if (timeoutMs === undefined) return void (await ended);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const over = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const inTime = await Promise.race([ended, over]).finally(() => clearTimeout(timer));
  if (inTime) return;
  const left = running().filter((run) => run.lane !== null);
  for (const { row, lane, since } of left)
    logger.error("events/queue: a run was still going when the shutdown deadline ran out and is left behind", {
      ...rowData(row),
      lane,
      runningMs: now() - since,
      reason: "run-unfinished-at-shutdown",
      hint: "the run counts as a failed attempt once a process takes its row back, and the row is dead when that was the last one; give a call to the outside that does not end a timeout; for a run that is only slow, raise shutdownTimeoutMs and the grace period of the environment with it, or split the pipeline",
    });
  if (left.length === 0)
    logger.error("events/queue: the worker was still waiting for the database when the shutdown deadline ran out", {
      reason: "worker-unfinished-at-shutdown",
      hint: "a call of the worker to the database does not return; check the database and what it logged",
    });
}
