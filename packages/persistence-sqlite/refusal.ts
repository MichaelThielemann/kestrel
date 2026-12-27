import { databaseLossState } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";

/** The fix for a store that is unusable, for the log. */
export const UNUSABLE = { hint: "restart the process" } as const;

/** The answer of every call after a rollback failed while its transaction stayed open. */
export function unusableError(): PersistenceError {
  return failure(
    "TRANSIENT",
    "persistence/sqlite: the store refuses every call after a failed rollback until the process restarts",
    {
      details: { reason: "store-unusable", retryAfterSeconds: 30 },
      ...UNUSABLE,
    },
  );
}

/**
 * Why a call on the store of `file` is refused at once, or null while it is not. Once files of the
 * database are lost, a write is refused, and a read too when the database file itself is.
 */
export function refusalsOf(file: string, unusable: () => boolean): (reads?: boolean) => PersistenceError | null {
  const loss = databaseLossState(file);
  return (reads = false) => {
    if (loss.lost !== null && (!reads || loss.replaced))
      return failure(
        "TRANSIENT",
        "persistence/sqlite: the database files were removed or replaced under this process, so this call is refused until it restarts; see its health report",
        { details: { reason: "database-lost" } },
      );
    return unusable() ? unusableError() : null;
  };
}

/** Thrown where a method has no result to answer {@link refusalsOf} with. */
export class StoreRefused extends Error {
  readonly error: PersistenceError;

  constructor(error: PersistenceError) {
    super(error.message);
    this.error = error;
  }
}
