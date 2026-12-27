import { notesOf } from "../errors.ts";
import { readUpdateRun, reportOf } from "./journal.ts";
import type { UpdateContext, UpdateExitCode, UpdateOutcome } from "./types.ts";

/** The outcome of a command on run `ctx.run.id`, with its state and report read back from the journal; the command line prints its message. */
export async function outcomeOf(
  ctx: UpdateContext,
  exitCode: UpdateExitCode,
  message: string,
  cause?: unknown,
): Promise<UpdateOutcome> {
  const run = await readUpdateRun(ctx, ctx.run.id);
  return {
    exitCode,
    runId: run.runId,
    state: run.state,
    message,
    report: reportOf(run),
    ...(cause === undefined ? {} : { notes: notesOf(cause) }),
  };
}
