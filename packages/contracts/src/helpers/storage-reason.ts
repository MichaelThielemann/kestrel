import { STATUS_OF } from "@michaelthielemann/kestrel/errors";
import { customFailure, type KestrelError } from "../errors.ts";
import { isRecord } from "./guards.ts";

/** What one storage reason means for a program and for the operator. */
export interface StorageReasonInfo {
  /** Whether the same call can succeed later without a change by the operator. */
  readonly retryable: boolean;
  /** The cause as it stands in a message, free of paths, addresses and exception text. */
  readonly text: string;
  /** What the operator can do about it; absent when no fix is known. */
  readonly hint?: string;
}

/** The stable reasons a store can fail for, as `details.reason` of a failure carries them. A reason is never renamed. */
export type StorageReason =
  | "storage-access-denied"
  | "storage-credentials-rejected"
  | "storage-full"
  | "storage-read-only"
  | "storage-unreachable"
  | "storage-missing"
  | "storage-busy"
  | "storage-damaged"
  | "storage-unknown";

/** Every {@link StorageReason} with its text, its hint and whether a retry can help. */
export const STORAGE_REASONS: Readonly<Record<StorageReason, StorageReasonInfo>> = {
  "storage-access-denied": { retryable: false, text: "access denied", hint: "give the server's account or access key the right to read, write, list and delete there" },
  "storage-credentials-rejected": { retryable: false, text: "credentials rejected", hint: "enter a valid access key and check the server's clock" },
  "storage-full": { retryable: false, text: "no space left", hint: "free space or raise the quota" },
  "storage-read-only": { retryable: false, text: "storage is read-only", hint: "mount the storage writable" },
  "storage-unreachable": { retryable: true, text: "storage unreachable", hint: "check the endpoint and the network" },
  "storage-missing": { retryable: false, text: "bucket or folder missing", hint: "create the bucket or folder, or correct the setting that names it" },
  "storage-busy": { retryable: true, text: "storage busy", hint: "wait; background work is repeated" },
  "storage-damaged": { retryable: false, text: "storage damaged", hint: "check the disk and restore a backup" },
  "storage-unknown": { retryable: false, text: "cause unknown" },
};

const BY_ERRNO: ReadonlyMap<unknown, StorageReason> = new Map<unknown, StorageReason>([
  ["EACCES", "storage-access-denied"],
  ["EPERM", "storage-access-denied"],
  ["ENOSPC", "storage-full"],
  ["EDQUOT", "storage-full"],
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
  ["EBUSY", "storage-busy"],
  ["EAGAIN", "storage-busy"],
  ["EMFILE", "storage-busy"],
  ["ENFILE", "storage-busy"],
  ["EIO", "storage-damaged"],
]);

const BY_NAME: ReadonlyMap<unknown, StorageReason> = new Map<unknown, StorageReason>([
  ["AccessDenied", "storage-access-denied"],
  ["InvalidAccessKeyId", "storage-credentials-rejected"],
  ["SignatureDoesNotMatch", "storage-credentials-rejected"],
  ["ExpiredToken", "storage-credentials-rejected"],
  ["InvalidToken", "storage-credentials-rejected"],
  ["RequestTimeTooSkewed", "storage-credentials-rejected"],
  ["CredentialsProviderError", "storage-credentials-rejected"],
  ["QuotaExceeded", "storage-full"],
  ["TimeoutError", "storage-unreachable"],
  ["RequestTimeout", "storage-unreachable"],
  ["NetworkingError", "storage-unreachable"],
  ["AbortError", "storage-unreachable"],
  ["NoSuchBucket", "storage-missing"],
  ["SlowDown", "storage-busy"],
]);

const BY_SQLITE_RESULT: ReadonlyMap<number, StorageReason> = new Map([
  [3, "storage-access-denied"],
  [5, "storage-busy"],
  [6, "storage-busy"],
  [8, "storage-read-only"],
  [10, "storage-damaged"],
  [11, "storage-damaged"],
  [13, "storage-full"],
  [26, "storage-damaged"],
]);

const BY_STATUS: ReadonlyMap<number, StorageReason> = new Map([
  [401, "storage-credentials-rejected"],
  [403, "storage-access-denied"],
  [429, "storage-busy"],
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
  if (typeof errcode === "number") return BY_SQLITE_RESULT.get(errcode & 0xff);
  const known = BY_ERRNO.get(Reflect.get(link, "code")) ?? BY_NAME.get(Reflect.get(link, "name"));
  if (known !== undefined) return known;
  const metadata: unknown = Reflect.get(link, "$metadata");
  const status = isRecord(metadata) ? metadata.httpStatusCode : undefined;
  const answered = typeof status === "number" ? byStatus(status) : undefined;
  return answered ?? (Reflect.get(link, "$retryable") ? "storage-busy" : undefined);
}

/**
 * Why a store failed. A `details.reason` that is a {@link StorageReason} wins, wherever it stands in the `cause` chain,
 * so a provider can name the reason itself; otherwise the first link of the chain that shows a sign decides: a system
 * error code, the name or status of an S3 answer, or the result code of SQLite.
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
 * The failure a store answers when an IO call failed: `what`, such as `blobstore/s3: could not write "a.txt"`, with the
 * reason as text and as `details.reason` beside the other `details`, the hint for the operator and `cause` unchanged.
 * `retryable` follows the reason: `false` means that the same call fails until the operator changed something.
 */
export function storageFailure(what: string, cause: unknown, details: Readonly<Record<string, unknown>> = {}): KestrelError<"TRANSIENT"> {
  const reason = storageReasonOf(cause);
  const { retryable, text, hint } = STORAGE_REASONS[reason];
  return customFailure("TRANSIENT", STATUS_OF.TRANSIENT, `${what}: ${text}`, { retryable, details: { ...details, reason }, cause, ...(hint === undefined ? {} : { hint }) });
}

const NOTHING_WRITTEN: ReadonlySet<StorageReason> = new Set(["storage-access-denied", "storage-credentials-rejected", "storage-read-only", "storage-missing"]);

/**
 * Whether a failed write of a store left nothing behind for certain: the store refused it before it took a byte. After
 * any other failure, a permanent one included, the object may exist and its writer has to account for it.
 */
export function wroteNothing(error: unknown): boolean {
  return NOTHING_WRITTEN.has(storageReasonOf(error));
}
