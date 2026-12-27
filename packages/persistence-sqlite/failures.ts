import type { DatabaseSync } from "node:sqlite";
import { errorData, type ErrorData } from "@michaelthielemann/kestrel/logger";
import { failure, err, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { storageFailure, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import type { PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { StoreRefused, UNUSABLE } from "./refusal.ts";

/** Is told every error a statement throws, before it is mapped. */
export type FaultReporter = (cause: unknown) => void;

const BEGIN_FAILED = "persistence/sqlite: could not begin the atomic group, so none of its changes are stored";
const COMMIT_FAILED = "persistence/sqlite: commit failed, so none of its changes are stored";
const COMMIT_OPEN =
  "persistence/sqlite: commit failed; its changes are not stored, but a crash before the next successful write can bring them back";
const CHECK_COMMIT = "after a crash, check whether the changes are stored before making them again";
const ROLLBACK_FAILED = "persistence/sqlite: rollback failed";
/** The log line and the answer once a rollback left the store unusable. */
export const ROLLBACK_LEFT_UNUSABLE = `${ROLLBACK_FAILED}; the store refuses every call until the process restarts`;

/** The answer for an error of a statement: a busy database, a value that must be unique, or a call the store refused; null for every other error, which the call throws. */
export function persistenceFailure(cause: unknown): PersistenceError | null {
  if (cause instanceof StoreRefused) return cause.error;
  const errcode = isRecord(cause) && typeof cause.errcode === "number" ? cause.errcode : 0;
  const primary = errcode & 0xff;
  if (primary === 5 || primary === 6)
    return failure("TRANSIENT", "persistence/sqlite: database is busy", { cause, details: { retryAfterSeconds: 1 } });
  if (primary === 19 && cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
    const hit = /UNIQUE constraint failed: ([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)/.exec(cause.message);
    const details = hit ? { collection: hit[1], field: hit[2] } : undefined;
    return failure(
      "CONFLICT",
      hit
        ? `persistence/sqlite: "${hit[1]}.${hit[2]}" must be unique`
        : "persistence/sqlite: a value that must be unique is already stored",
      { cause, ...(details === undefined ? {} : { details }) },
    );
  }
  return null;
}

/** Whether `cause` carries a result code of SQLite. */
export function isSqliteError(cause: unknown): cause is Error & { errcode: number } {
  return cause instanceof Error && "errcode" in cause && typeof cause.errcode === "number";
}

/** Runs `fn`; an error that {@link persistenceFailure} knows is the answer, every other one is thrown. */
export function runReporting<T>(fn: () => T, onFault: FaultReporter): Result<T, PersistenceError> {
  try {
    return ok(fn());
  } catch (cause) {
    onFault(cause);
    const error = persistenceFailure(cause);
    if (error === null) throw cause;
    return err(error);
  }
}

function transactionFailure(
  cause: unknown,
  what: string,
  answer: (what: string, cause: unknown) => KestrelError = storageFailure,
): KestrelError {
  return (
    persistenceFailure(cause) ??
    (storageReasonOf(cause) === "storage-unknown" ? failure("INTERNAL", what, { cause }) : answer(what, cause))
  );
}

function commitFailure(what: string, cause: unknown): KestrelError<"TRANSIENT"> {
  if (storageReasonOf(cause) !== "storage-io-failed") return storageFailure(what, cause);
  const error = storageFailure(COMMIT_OPEN, cause);
  return { ...error, hint: error.hint === undefined ? CHECK_COMMIT : `${CHECK_COMMIT}; ${error.hint}` };
}

function execOrFail(
  db: DatabaseSync,
  sql: string,
  failed: (cause: unknown) => KestrelError,
  onFault?: FaultReporter,
): KestrelError | null {
  try {
    db.exec(sql);
    return null;
  } catch (cause) {
    onFault?.(cause);
    return failed(cause);
  }
}

/** Opens the transaction of an atomic group; answers why it could not. */
export function beginGroup(db: DatabaseSync, onFault: FaultReporter): KestrelError | null {
  return execOrFail(db, "BEGIN IMMEDIATE", (cause) => transactionFailure(cause, BEGIN_FAILED), onFault);
}

/** Commits the transaction of an atomic group; answers why it could not. */
export function commitGroup(db: DatabaseSync, onFault: FaultReporter): KestrelError | null {
  return execOrFail(db, "COMMIT", (cause) => transactionFailure(cause, COMMIT_FAILED, commitFailure), onFault);
}

/** Commits a transaction the store opened itself; throws an error that did not come from SQLite. */
export function commitOwn(db: DatabaseSync, onFault: FaultReporter): PersistenceError | null {
  try {
    db.exec("COMMIT");
    return null;
  } catch (cause) {
    if (!isSqliteError(cause)) throw cause;
    onFault(cause);
    return persistenceFailure(cause) ?? commitFailure(COMMIT_FAILED, cause);
  }
}

/** Rolls the open transaction back; null also when SQLite had already done so and no transaction is open. */
export function rollback(db: DatabaseSync): KestrelError | null {
  const rollbackError = execOrFail(db, "ROLLBACK", (cause) => transactionFailure(cause, ROLLBACK_FAILED));
  if (rollbackError === null) return null;
  return db.isOpen && !db.isTransaction ? null : rollbackError;
}

/** What the log line of a failed rollback carries: its cause, and the one of the commit before it. */
export function rollbackData(
  rollbackError: KestrelError,
  commitError?: KestrelError,
): ErrorData & { commit?: ErrorData } {
  return {
    ...errorData(rollbackError),
    ...UNUSABLE,
    ...(commitError === undefined ? {} : { commit: errorData(commitError) }),
  };
}

/** The outcome of a group whose rollback failed. */
export function groupUnusable(rollbackError: KestrelError): KestrelError {
  return failure("INTERNAL", ROLLBACK_LEFT_UNUSABLE, {
    cause: rollbackError,
    details: { reason: "store-unusable" },
    ...UNUSABLE,
  });
}

/** The outcome of a group that held the connection longer than `scopeTimeoutMs`. */
export function groupTimedOut(pipeline: string, scopeTimeoutMs: number): KestrelError {
  return failure(
    "TRANSIENT",
    `persistence/sqlite: the atomic group of pipeline "${pipeline}" ran longer than ${scopeTimeoutMs} ms (scopeTimeoutMs) and was rolled back`,
    {
      details: { reason: "scope-timeout", pipeline },
      hint: "move slow work out of the group or raise scopeTimeoutMs",
    },
  );
}

/** The answer for a call or a group that waited longer than `acquireTimeoutMs` for its turn. */
export function waitedTooLong(acquireTimeoutMs: number): PersistenceError {
  return failure(
    "TRANSIENT",
    `persistence/sqlite: the connection was not free within ${acquireTimeoutMs} ms (acquireTimeoutMs), so the call did not run`,
    { hint: "shorten the atomic groups or raise acquireTimeoutMs" },
  );
}
