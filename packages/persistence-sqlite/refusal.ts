import { databaseLossState } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";

export function unusableError(): PersistenceError {
  return failure("TRANSIENT", "persistence/sqlite: the store is unusable after a failed rollback; restart the process", {
    details: { reason: "a rollback failed and the connection's state can no longer be proven; the process must be restarted", retryAfterSeconds: 30 },
  });
}

/**
 * Why a call on the store of `file` is refused at once, or null while it is not. Once files of the
 * database are lost, a write is refused, and a read too when the database file itself is.
 */
export function refusalsOf(file: string, unusable: () => boolean): (reads?: boolean) => PersistenceError | null {
  const loss = databaseLossState(file);
  return (reads = false) => {
    if (loss.lost !== null && (!reads || loss.replaced)) return failure("TRANSIENT", "persistence/sqlite: the database files were removed or replaced under this process, so this call is refused until it restarts; see its health report", { details: { reason: "database-lost" } });
    return unusable() ? unusableError() : null;
  };
}

export class StoreRefused extends Error {
  readonly error: PersistenceError;

  constructor(error: PersistenceError) {
    super(error.message);
    this.error = error;
  }
}
