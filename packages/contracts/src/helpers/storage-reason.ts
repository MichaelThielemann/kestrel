import { isKestrelError, STATUS_OF } from "@michaelthielemann/kestrel/errors";
import { errorCodeOf } from "@michaelthielemann/kestrel/logger";
import { customFailure, type KestrelError } from "../errors.ts";
import { isRecord } from "./guards.ts";

/** What one storage reason means for a program and for the operator. */
export interface StorageReasonInfo {
  /** Whether the same call can succeed later without a change by the operator. */
  readonly retryable: boolean;
  /** The cause as it stands in a message, with what it means for the stored data where that is known; free of paths, addresses and exception text. */
  readonly text: string;
  /** The fix alone, as only the log line shows it; absent when no fix is known. */
  readonly hint?: string;
}

/** The stable reasons a store can fail for, as `details.reason` of a failure carries them. A reason is never renamed. */
export type StorageReason =
  | "storage-access-denied"
  | "storage-credentials-rejected"
  | "storage-credentials-expired"
  | "storage-full"
  | "storage-name-too-long"
  | "storage-read-only"
  | "storage-unreachable"
  | "storage-missing"
  | "storage-misconfigured"
  | "storage-unsupported"
  | "storage-busy"
  | "storage-io-failed"
  | "storage-damaged"
  | "storage-unknown";

/** Every {@link StorageReason} with its text, its hint and whether a retry can help. */
export const STORAGE_REASONS: Readonly<Record<StorageReason, StorageReasonInfo>> = {
  "storage-access-denied": {
    retryable: false,
    text: "access denied",
    hint: "give the server's account or access key the right to read, write, list and delete there",
  },
  "storage-credentials-rejected": {
    retryable: false,
    text: "credentials rejected",
    hint: "enter a valid access key and check the server's clock",
  },
  "storage-credentials-expired": {
    retryable: true,
    text: "credentials expired",
    hint: "enter a valid access key, check the server's clock and the rotation of the key",
  },
  "storage-full": { retryable: false, text: "no space left", hint: "free space or raise the quota" },
  "storage-name-too-long": {
    retryable: false,
    text: "name or path longer than the storage allows",
    hint: "shorten the address of the page or the name of the file or folder",
  },
  "storage-read-only": { retryable: false, text: "storage is read-only", hint: "mount the storage writable" },
  "storage-unreachable": { retryable: true, text: "storage unreachable", hint: "check the endpoint and the network" },
  "storage-missing": {
    retryable: false,
    text: "bucket or folder missing",
    hint: "create the bucket or folder, or correct the setting that names it",
  },
  "storage-misconfigured": {
    retryable: false,
    text: "wrong region, endpoint or TLS setup",
    hint: "correct the region, the endpoint and the TLS setup of the store",
  },
  "storage-unsupported": {
    retryable: false,
    text: "operation not supported by the storage",
    hint: "use a storage that supports the operation this line names",
  },
  "storage-busy": { retryable: true, text: "storage busy", hint: "wait" },
  "storage-io-failed": {
    retryable: false,
    text: "read or write failed; the stored data may be intact",
    hint: "free space or raise the quota; check the disk; run PRAGMA integrity_check on a database",
  },
  "storage-damaged": {
    retryable: false,
    text: "storage damaged; part of the stored data may be unreadable",
    hint: "check the disk; run PRAGMA integrity_check on a database",
  },
  "storage-unknown": { retryable: false, text: "cause unknown" },
};

const BY_CODE: ReadonlyMap<unknown, StorageReason> = new Map<unknown, StorageReason>([
  ["EACCES", "storage-access-denied"],
  ["EPERM", "storage-access-denied"],
  ["ENOSPC", "storage-full"],
  ["EDQUOT", "storage-full"],
  ["ENAMETOOLONG", "storage-name-too-long"],
  ["EROFS", "storage-read-only"],
  ["ECONNREFUSED", "storage-unreachable"],
  ["ECONNRESET", "storage-unreachable"],
  ["ECONNABORTED", "storage-unreachable"],
  ["EPIPE", "storage-unreachable"],
  ["ETIMEDOUT", "storage-unreachable"],
  ["ENOTFOUND", "storage-unreachable"],
  ["EAI_AGAIN", "storage-unreachable"],
  ["EHOSTUNREACH", "storage-unreachable"],
  ["ENETUNREACH", "storage-unreachable"],
  ["ENOENT", "storage-missing"],
  ["ENOTDIR", "storage-missing"],
  ["EPROTO", "storage-misconfigured"],
  ["CERT_HAS_EXPIRED", "storage-misconfigured"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "storage-misconfigured"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "storage-misconfigured"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "storage-misconfigured"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "storage-misconfigured"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "storage-misconfigured"],
  ["EBUSY", "storage-busy"],
  ["EAGAIN", "storage-busy"],
  ["EMFILE", "storage-busy"],
  ["ENFILE", "storage-busy"],
  ["EIO", "storage-io-failed"],
]);

const BY_NAME: ReadonlyMap<unknown, StorageReason> = new Map<unknown, StorageReason>([
  ["AccessDenied", "storage-access-denied"],
  ["InvalidAccessKeyId", "storage-credentials-rejected"],
  ["SignatureDoesNotMatch", "storage-credentials-rejected"],
  ["ExpiredToken", "storage-credentials-expired"],
  ["InvalidToken", "storage-credentials-rejected"],
  ["RequestTimeTooSkewed", "storage-credentials-rejected"],
  ["CredentialsProviderError", "storage-credentials-rejected"],
  ["QuotaExceeded", "storage-full"],
  ["XMinioAdminBucketQuotaExceeded", "storage-full"],
  ["TimeoutError", "storage-unreachable"],
  ["RequestTimeout", "storage-unreachable"],
  ["NetworkingError", "storage-unreachable"],
  ["AbortError", "storage-unreachable"],
  ["KeyTooLongError", "storage-name-too-long"],
  ["NoSuchBucket", "storage-missing"],
  ["PermanentRedirect", "storage-misconfigured"],
  ["AuthorizationHeaderMalformed", "storage-misconfigured"],
  ["NotImplemented", "storage-unsupported"],
  ["SlowDown", "storage-busy"],
  ["OperationAborted", "storage-busy"],
]);

const BY_SQLITE_RESULT: ReadonlyMap<number, StorageReason> = new Map([
  [3, "storage-access-denied"],
  [5, "storage-busy"],
  [6, "storage-busy"],
  [8, "storage-read-only"],
  [10, "storage-io-failed"],
  [11, "storage-damaged"],
  [13, "storage-full"],
  [26, "storage-damaged"],
]);

const BY_SQLITE_EXTENDED_RESULT: ReadonlyMap<number, StorageReason> = new Map([
  [8202, "storage-damaged"],
  [8458, "storage-damaged"],
]);

const BY_STATUS: ReadonlyMap<number, StorageReason> = new Map([
  [301, "storage-misconfigured"],
  [401, "storage-credentials-rejected"],
  [403, "storage-access-denied"],
  [429, "storage-busy"],
  [501, "storage-unsupported"],
  [502, "storage-unreachable"],
  [504, "storage-unreachable"],
  [507, "storage-full"],
]);

function byStatus(status: number): StorageReason | undefined {
  return BY_STATUS.get(status) ?? (status >= 500 ? "storage-busy" : undefined);
}

function chainOf(cause: unknown): object[] {
  const chain: object[] = [];
  let next: unknown = cause;
  while (typeof next === "object" && next !== null && !chain.includes(next)) {
    chain.push(next);
    next = Reflect.get(next, "cause");
  }
  return chain;
}

function namedReason(link: object): StorageReason | undefined {
  const details: unknown = Reflect.get(link, "details");
  const reason = isRecord(details) ? details.reason : undefined;
  return typeof reason === "string" && isStorageReason(reason) ? reason : undefined;
}

function isStorageReason(value: string): value is StorageReason {
  return Object.hasOwn(STORAGE_REASONS, value);
}

function signOf(link: object): StorageReason | undefined {
  const errcode: unknown = Reflect.get(link, "errcode");
  if (typeof errcode === "number")
    return BY_SQLITE_EXTENDED_RESULT.get(errcode) ?? BY_SQLITE_RESULT.get(errcode & 0xff);
  const known = BY_CODE.get(errorCodeOf(link)) ?? BY_NAME.get(Reflect.get(link, "name"));
  if (known !== undefined) return known;
  const metadata: unknown = Reflect.get(link, "$metadata");
  const status = isRecord(metadata) ? metadata.httpStatusCode : undefined;
  const answered = typeof status === "number" ? byStatus(status) : undefined;
  return answered ?? (Reflect.get(link, "$retryable") ? "storage-busy" : undefined);
}

/**
 * Why a store failed. A `details.reason` that is a {@link StorageReason} wins, wherever it stands in the `cause` chain,
 * so a provider can name the reason itself; otherwise the first link of the chain that shows a sign decides: a system
 * error code, the error number of an exhausted quota, the name or status of an S3 answer, or the result code of SQLite.
 */
export function storageReasonOf(cause: unknown): StorageReason {
  const chain = chainOf(cause);
  for (const read of [namedReason, signOf]) {
    for (const link of chain) {
      const reason = read(link);
      if (reason !== undefined) return reason;
    }
  }
  return "storage-unknown";
}

/**
 * The message of a thrown value or of a `KestrelError`, or the text of any other value. The message of a system error
 * Node has no name for says nothing about the cause; where the reason is known, its text stands in front:
 * `no space left (UNKNOWN: unknown error, write)`.
 */
export function storageErrorText(thrown: unknown): string {
  if (!(thrown instanceof Error)) return isKestrelError(thrown) ? thrown.message : String(thrown);
  const code = errorCodeOf(thrown);
  const reason =
    code === undefined || code === Reflect.get(thrown, "code") ? "storage-unknown" : storageReasonOf(thrown);
  return reason === "storage-unknown" ? thrown.message : `${STORAGE_REASONS[reason].text} (${thrown.message})`;
}

/** What {@link storageFailure} takes beside the text and the cause. */
export interface StorageFailureOptions {
  /** The failed call with the object it was for, such as `PutObject "media/a.jpg"`. It reaches the log line only. */
  readonly call?: string;
  /** Values for a program; they reach the answer as `message` does, so they name no path and no object. */
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * The failure a store answers when an IO call failed: `what`, such as `blobstore/s3: could not write the file`, with the
 * reason as text and as `details.reason` beside the other `details`, and the hint for the operator. `retryable` follows
 * the reason: `false` means that the same call fails until the operator changed something. The message goes out in an
 * answer, so `what` names no key and no path; `call` names them, as the first link of the `cause` chain before `cause`.
 */
export function storageFailure(
  what: string,
  cause: unknown,
  { call, details = {} }: StorageFailureOptions = {},
): KestrelError<"TRANSIENT"> {
  const reason = storageReasonOf(cause);
  const { retryable, text, hint } = STORAGE_REASONS[reason];
  return customFailure("TRANSIENT", STATUS_OF.TRANSIENT, `${what}: ${text}`, {
    retryable,
    details: { ...details, reason },
    cause: call === undefined ? cause : new Error(call, { cause }),
    ...(hint === undefined ? {} : { hint }),
  });
}

const NOTHING_WRITTEN: ReadonlySet<StorageReason> = new Set([
  "storage-access-denied",
  "storage-credentials-rejected",
  "storage-read-only",
  "storage-missing",
  "storage-name-too-long",
]);

function attemptsOf(link: object): number | "unknown" | undefined {
  const metadata: unknown = Reflect.get(link, "$metadata");
  if (isRecord(metadata)) return typeof metadata.attempts === "number" ? metadata.attempts : "unknown";
  return BY_CODE.has(Reflect.get(link, "code")) && typeof Reflect.get(link, "path") === "string" ? 1 : undefined;
}

/**
 * Whether a failed write of a store left nothing behind for certain: the store refused its only attempt before it took a
 * byte. A client that repeats a call by itself reports the last answer, while an attempt before it may have written, so
 * the chain has to show a single attempt: `$metadata.attempts` of an S3 client, or a system error of a call on a file.
 * After any other failure, a permanent one included, the object may exist and its writer has to account for it.
 */
export function wroteNothing(error: unknown): boolean {
  const attempts = chainOf(error).flatMap((link) => attemptsOf(link) ?? []);
  return NOTHING_WRITTEN.has(storageReasonOf(error)) && attempts.length > 0 && attempts.every((count) => count === 1);
}
