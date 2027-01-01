import type { RelayEntry } from "@michaelthielemann/kestrel-contracts/events.steps";
import type { QueueRow } from "./impl.ts";

/** The report of a row the relay ran; `error` is `undefined` when the run succeeded. */
export function relayEntryOf(
  row: QueueRow,
  error: string | undefined,
  superseded: boolean,
  maxAttempts: number,
): RelayEntry {
  if (error === undefined)
    return {
      event: row.name,
      pipeline: row.pipeline ?? "",
      status: "done",
      attempts: row.attempts,
      dead: false,
      error: null,
    };
  const attempts = row.attempts + 1;
  return {
    event: row.name,
    pipeline: row.pipeline ?? "",
    status: "error",
    attempts,
    dead: !superseded && attempts >= maxAttempts,
    error,
  };
}

/** The report of a row the relay leaves to the worker. */
export function pendingEntryOf(row: QueueRow): RelayEntry {
  return {
    event: row.name,
    pipeline: row.pipeline ?? "",
    status: "pending",
    attempts: row.attempts,
    dead: false,
    error: null,
  };
}
