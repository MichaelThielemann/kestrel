import { databaseLossState } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";

export function unusableError(): PersistenceError {
  return failure("TRANSIENT", "persistence/sqlite: the store is unusable after a failed rollback; restart the process", {
    details: { reason: "a rollback failed and the connection's state can no longer be proven; the process must be restarted", retryAfterSeconds: 30 },
  });
}

/** Why every call on the store of `file` is refused at once, or null while none is. */
export function refusalsOf(file: string, unusable: () => boolean): () => PersistenceError | null {
  const loss = databaseLossState(file);
  return () => {
    if (loss.lost !== null) return failure("TRANSIENT", "persistence/sqlite: the database files were removed or replaced under this process, so nothing is read or written until it restarts; see its health report", { details: { reason: "database-lost" } });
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
