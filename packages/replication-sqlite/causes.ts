import type { BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { isKestrelError, type KestrelError } from "@michaelthielemann/kestrel/errors";

function rootOf(error: object): object {
  const seen = new Set<object>([error]);
  let root = error;
  for (let next: unknown = Reflect.get(root, "cause"); typeof next === "object" && next !== null && !seen.has(next); next = Reflect.get(root, "cause")) {
    seen.add(next);
    root = next;
  }
  return root;
}

/** Tells failures with different causes apart, for a log that names each once: the message with the result code, the error code or the text of the last link of the `cause` chain. */
export function causeKey(error: KestrelError): string {
  const root = rootOf(error);
  return JSON.stringify([error.message, Reflect.get(root, "errcode") ?? Reflect.get(root, "code") ?? Reflect.get(root, "message")]);
}

/** `cause` as a failure an answer can name: itself when it is one, else `what` with the storage reason, and `cause` for the log only. */
export function asFailure(what: string, cause: unknown): KestrelError | BlobstoreError {
  return isKestrelError(cause) ? cause : storageFailure(what, cause);
}
