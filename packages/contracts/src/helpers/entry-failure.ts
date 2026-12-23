import type { KestrelError } from "../errors.ts";

/**
 * Whether the cause of a failure lies outside the entry a loop just handled: the code is `TRANSIENT`, or the same call
 * can succeed later. Such a loop stops there, keeps its place and counts no attempt against the entry, since the next
 * entry would meet the same cause. Any other failure belongs to the entry, which the loop records and passes.
 */
export function causedOutsideEntry(error: KestrelError): boolean {
  return error.code === "TRANSIENT" || error.retryable;
}
