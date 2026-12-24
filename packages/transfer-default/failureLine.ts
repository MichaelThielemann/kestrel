import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";

/** Writes the line `message` for a failure, answered or thrown, with the ids of `run` when the line is about one. */
export function failureLine(logger: Logger | undefined, message: string, run?: RunEndEvent): (cause: unknown) => void {
  const ids = run === undefined ? {} : { runId: run.runId, ...(run.requestId === undefined ? {} : { requestId: run.requestId }) };
  return (cause) => logger?.error(message, { ...ids, ...errorData(cause) });
}
