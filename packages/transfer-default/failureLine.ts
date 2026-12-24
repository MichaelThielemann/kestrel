import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";

/** Writes the line `message` for a failure, answered or thrown, with the ids of `run` when the line is about one. */
export function failureLine(logger: Logger | undefined, message: string, run?: RunEndEvent): (cause: unknown) => void {
  const ids = run === undefined ? {} : { runId: run.runId, ...(run.requestId === undefined ? {} : { requestId: run.requestId }) };
  return (cause) => logger?.error(message, { ...ids, ...errorData(cause) });
}

const isObject = (cause: unknown): cause is object => typeof cause === "object" && cause !== null;

/** The line for a failed advance of the jobs. It says when the jobs are tried again: after `stuckAfterSeconds` for a cause `staysHeld` was told, with the next `transfer.advance` for any other. */
export function advanceLine(logger: Logger | undefined): { staysHeld: (cause: unknown) => void; failed: (cause: unknown) => void } {
  const held = new WeakSet<object>();
  return {
    staysHeld: (cause) => {
      if (isObject(cause)) held.add(cause);
    },
    failed: (cause) => {
      const when = isObject(cause) && held.has(cause) ? "transfer.advance tries again after stuckAfterSeconds" : "the next transfer.advance tries again";
      failureLine(logger, `transfer/default: advancing the jobs failed; ${when}`)(cause);
    },
  };
}
