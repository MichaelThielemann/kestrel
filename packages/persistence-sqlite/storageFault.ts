/** The SQLite failures that say the storage itself is at fault, by primary result code. */
export type StorageFaultClass = "FULL" | "IOERR" | "CORRUPT" | "NOTADB" | "READONLY";

export interface StorageFault {
  class: StorageFaultClass;
  message: string;
}

const STORAGE_FAULT_CLASS: Readonly<Record<number, StorageFaultClass>> = { 13: "FULL", 10: "IOERR", 11: "CORRUPT", 26: "NOTADB", 8: "READONLY" };

export function storageFaultOf(cause: unknown): StorageFault | null {
  if (!(cause instanceof Error) || !("errcode" in cause) || typeof cause.errcode !== "number") return null;
  const faultClass = STORAGE_FAULT_CLASS[cause.errcode & 0xff];
  return faultClass === undefined ? null : { class: faultClass, message: cause.message };
}
