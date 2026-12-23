import { storageReasonOf, type StorageReason } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";

export interface StorageFault {
  reason: StorageReason;
  message: string;
}

const FAULTS: ReadonlySet<StorageReason> = new Set(["storage-full", "storage-read-only", "storage-io-failed", "storage-damaged"]);

/** The faults a restart can end where it rebuilds the database. */
export const RESTART_REASONS: ReadonlySet<StorageReason> = new Set(["storage-io-failed", "storage-damaged"]);

/** The SQLite failures that say the storage itself is at fault; null for every other error, such as a busy database. */
export function storageFaultOf(cause: unknown): StorageFault | null {
  if (!(cause instanceof Error) || !("errcode" in cause)) return null;
  const reason = storageReasonOf(cause);
  return FAULTS.has(reason) ? { reason, message: cause.message } : null;
}
