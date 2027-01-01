import type { EventData } from "@michaelthielemann/kestrel-contracts/events";
import { eventOrigin, type FailedRun } from "@michaelthielemann/kestrel-contracts/helpers/events.envelope";
import { fixedWord } from "@michaelthielemann/kestrel-contracts/helpers/fixed-word";
import type { QueueRow } from "./impl.ts";

/** The error of a row whose process ended while its handler ran. */
export const PROCESS_ENDED = "process ended while the handler ran";
/** The error of a row an administrator gave up. */
export const ABANDONED = "abandoned by an administrator";

export type DeadReason = "abandoned" | "crashed" | "failed";

/** What a dead letter keeps of the run that failed last, besides its error text. */
export interface DeadFailure {
  /** The failed run, under which the log has the causes; absent when no run began or the run left no id. */
  runId?: string;
  step?: string;
  /** Absent when it is no {@link fixedWord}. */
  code?: string;
  /**
   * The `details.reason` of the failure, absent when it is no {@link fixedWord}. Without a `runId` it names why no run
   * answered: `run-threw`, the run threw, or `pipeline-unknown`, the process has no pipeline of the row's name.
   */
  reason?: string;
}

/** The stored `failure` of a row. It belongs to the row's current error only while `at` is the row's `finishedAt`. */
export interface StoredFailure extends DeadFailure {
  at: number;
}

export interface DeadEntry {
  id: string;
  name: string;
  /** The pipeline this row failed to deliver to; `""` when the row names no pipeline. */
  pipeline: string;
  attempts: number;
  error: string;
  /** Why the row is dead: an administrator gave it up, the process ended while its handler ran, or its handler failed. */
  reason: DeadReason;
  /** What failed last; absent when no attempt failed this way and for a row a release before 7.0 gave up. */
  failure?: DeadFailure;
  createdAt: number;
  availableAt: number;
  /** The run this row's event came from; `""` when the row names none. */
  runId: string;
  /** The request that run goes back to; absent when there is none. */
  requestId?: string;
}

/** The row a log line is about: its id, event and pipeline, and the run and the request the event came from. */
export function rowData(row: {
  id: string;
  name: string;
  pipeline: string | null;
  payload: EventData;
}): Record<string, unknown> {
  return { id: row.id, event: row.name, pipeline: row.pipeline, ...eventOrigin(row.payload) };
}

/** The `failure` to store with a row that dies at `at`, `null` when there is neither a run nor a reason to name. */
export function storedFailure(failed: Partial<FailedRun>, at: number): StoredFailure | null {
  const { runId, step } = failed;
  const code = fixedWord(failed.code);
  const reason = fixedWord(failed.reason);
  if (runId === undefined && reason === undefined) return null;
  return {
    at,
    ...(runId === undefined ? {} : { runId }),
    ...(step === undefined ? {} : { step }),
    ...(code === undefined ? {} : { code }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function failureOf(row: QueueRow): DeadFailure | undefined {
  if (!row.failure || row.failure.at !== row.finishedAt) return undefined;
  const { at, ...failure } = row.failure;
  void at;
  return failure;
}

/** The entry `events.listDead` answers for a dead row. */
export function deadEntryOf(row: QueueRow): DeadEntry {
  const failure = failureOf(row);
  const { requestId } = eventOrigin(row.payload);
  return {
    id: row.id,
    name: row.name,
    pipeline: row.pipeline ?? "",
    attempts: row.attempts,
    error: row.error ?? "",
    reason: row.error === ABANDONED ? "abandoned" : row.error === PROCESS_ENDED ? "crashed" : "failed",
    ...(failure === undefined ? {} : { failure }),
    createdAt: row.createdAt,
    availableAt: row.availableAt,
    runId: row.runId ?? "",
    ...(requestId === undefined ? {} : { requestId }),
  };
}
