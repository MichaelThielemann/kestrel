import { randomUUID } from "node:crypto";
import type { KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import {
  STORAGE_REASONS,
  storageFailure,
  storageReasonOf,
} from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { hashesOf, pageFileOf, sourceOf } from "./helpers.ts";
import { deliveryReasonOf, storageCauseOf, type DeliveryReason } from "./reasons.ts";
import type { DeliveryError, Failure, PendingRemoval, StatusRow } from "./types.ts";

const REMOVAL_MARK = "removal:";

/** What the status of a re-render says while it waits for the stored paths; it counts no attempt. */
export const WAITS_FOR_PATHS = {
  error:
    "the render waits, because the stored paths are being replaced, by this process or another one; the render goes on by itself once they are stored, and if the process that stores them stopped before it was done, start it again or restart this one",
  reason: "paths-replaced",
} as const satisfies Failure;
const MODULE = "delivery/static: ";
const EARLIER = `${STORAGE_REASONS["storage-unknown"].text}, because an earlier release recorded it`;
const EARLIER_RENDER_ERROR = `the render failed: ${EARLIER}`;

/** Stands for the error of an export that a release before 7.0 stored, for the same reason as in {@link errorsOf}. */
export const EARLIER_EXPORT_ERROR = `the export failed: ${EARLIER}`;

/** The error of an output whose document has no address in its language. */
export const NO_PUBLIC_PATH = "no public path";

/** The fields of a status row without a mark. */
export const UNMARKED = {
  staleToken: null,
  staleAt: null,
  staleRetryAt: null,
  staleAttempts: 0,
  staleError: null,
  staleReason: null,
} as const;

/** A `staleToken` that asks for the removal of files alone: the retry renders nothing and leaves the `version` of the row as it is. */
export function removalMark(): string {
  return `${REMOVAL_MARK}${randomUUID()}`;
}

/** The filters that find together the rows no render is owed for: those without a mark and those marked for the removal of files alone. */
export const WITHOUT_RENDER = [
  { staleToken: null },
  { staleToken: { like: `${REMOVAL_MARK}%` } },
] as const satisfies Filter[];

export function isRemovalMark(token: string | null | undefined): token is string {
  return typeof token === "string" && token.startsWith(REMOVAL_MARK);
}

/** The two errors of a row as a status shows them, each with its reason. */
export interface ShownErrors {
  error: string | null;
  reason: DeliveryReason | null;
  staleError: string | null;
  staleReason: DeliveryReason | null;
  failedPath: string | null;
  failedAsset: string | null;
}

/** What a status says of the errors of a row. Releases before 7.0 stored the text of the blob store as it was, with its keys and accounts, so a text one of them wrote is not shown; they knew no reason, so one that stands beside their text belongs to another. */
export function errorsOf(
  row: Pick<
    StatusRow,
    | "error"
    | "errorReason"
    | "staleError"
    | "staleReason"
    | "staleToken"
    | "version"
    | "sourceRowVersion"
    | "failedPath"
    | "failedAsset"
  >,
): ShownErrors {
  const shown = (text: string | null, isOwn: boolean): string | null =>
    typeof text !== "string" || isOwn || text === NO_PUBLIC_PATH ? text : EARLIER_RENDER_ERROR;
  const reasonOf = (text: string | null, stored: string | null | undefined, isOwn: boolean): DeliveryReason | null =>
    typeof text === "string" && isOwn ? deliveryReasonOf(stored) : null;
  const isOwn = row.sourceRowVersion === row.version;
  const isOwnMark = isOwn || isRemovalMark(row.staleToken);
  const failed = isOwn && (row.error !== null || row.staleError !== null);
  const failedPath = failed ? (row.failedPath ?? null) : null;
  const failedAsset = failed ? (row.failedAsset ?? null) : null;
  return {
    error: shown(row.error, isOwn),
    reason: reasonOf(row.error, row.errorReason, isOwn),
    staleError: shown(row.staleError, isOwnMark),
    staleReason: reasonOf(row.staleError, row.staleReason, isOwnMark),
    failedPath,
    failedAsset,
  };
}

/** The fields that make a row an earlier release wrote one of this release, so that what this release stores on it counts. Write them only while the row has its `version`, and mask or replace its `staleError` before. */
export function adoption(
  row: StatusRow,
): Pick<
  StatusRow,
  "error" | "errorReason" | "failedPath" | "failedAsset" | "writtenHashes" | "sourceUpdatedAt" | "sourceRowVersion"
> {
  const { error, reason, failedPath, failedAsset } = errorsOf(row);
  return {
    error,
    errorReason: reason,
    failedPath,
    failedAsset,
    writtenHashes: hashesOf(row) ?? null,
    sourceUpdatedAt: sourceOf(row),
    sourceRowVersion: row.version,
  };
}

/** The files a row left that are not removed yet, oldest address first. */
export function pendingOf(row: Pick<StatusRow, "pendingRemoval">): PendingRemoval[] | null {
  return row.pendingRemoval === undefined || row.pendingRemoval === null || row.pendingRemoval.length === 0
    ? null
    : row.pendingRemoval;
}

/** Splits pending entries into those to remove at `at` and those whose `notBefore` lies ahead, with the time the first of these is due. */
export function dueOf(
  entries: readonly PendingRemoval[],
  at: number,
): { due: PendingRemoval[]; waiting: PendingRemoval[]; removeAt: number | null } {
  const waiting = entries.filter(({ notBefore }) => notBefore !== undefined && notBefore > at);
  return {
    due: entries.filter((entry) => !waiting.includes(entry)),
    waiting,
    removeAt: waiting.length === 0 ? null : Math.min(...waiting.map(({ notBefore }) => notBefore ?? at)),
  };
}

/** The entries for an output that is delivered no longer: those of a moved page go without their `notBefore` and whatever they hold by now. */
export function atOnce(entries: readonly PendingRemoval[]): PendingRemoval[] {
  return entries.map((entry) => {
    const due = { ...entry };
    if (due.notBefore !== undefined) delete due.expected;
    delete due.notBefore;
    return due;
  });
}

/** The address under which the files of a row lie: its `path`, or that of the files the start found for a page without a row. */
export function filesPathOf(prefix: string, row: Pick<StatusRow, "path" | "writtenKeys">): string | null {
  const [found] = row.path === null ? Object.values(row.writtenKeys ?? {}) : [];
  return found === undefined ? row.path : (pageFileOf(prefix, found)?.path ?? null);
}

/** Whether the document has no output any more, so that a file still stored for it is a page that should be offline. */
export function isWithdrawn(row: Pick<StatusRow, "state">): boolean {
  return row.state === "draft" || row.state === "deleted";
}

/** The failure of a call to the blob store, with the storage reason the store names or `cause` shows. `what` reaches the status, so it names no key; `call` names it and reaches the log alone. */
export function storeFailure(what: string, call: string, cause: unknown): DeliveryError {
  return storageFailure(`${MODULE}${what}`, cause, { call, details: { store: true } });
}

/** Whether the blob store refused, as opposed to the database that is asked who owns a file. */
export function isStoreFailure(error: KestrelError): boolean {
  return error.details?.store === true;
}

function repeated(what: string, error: KestrelError): string {
  return `the ${what} is repeated, the server log ${STORAGE_REASONS[storageReasonOf(error)].hint === undefined ? "has the error" : "names the fix"}`;
}

/** What a status says about a render that the blob store, the database or a read ended: for a failure of the store the storage reason, any other message as it is. */
export function failureOf(error: KestrelError): Failure {
  return {
    error: isStoreFailure(error)
      ? `${error.message.slice(MODULE.length)}; ${repeated("render", error)}`
      : error.message,
    reason: storageCauseOf(error),
  };
}

const LEFT = {
  withdrawn: "the withdrawn page",
  moved: "an earlier file of the page",
  copy: "the compressed copy of the page",
} as const;

/** What a status says about a file that could not be deleted, with the storage reason; the fix and the key stay in the log. */
export function refusedText(left: keyof typeof LEFT, error: DeliveryError): string {
  const failed = isStoreFailure(error)
    ? "could not be deleted from the storage and is still online"
    : "is still online, because the database did not say who owns its files";
  return `${LEFT[left]} ${failed}: ${STORAGE_REASONS[storageReasonOf(error)].text}; ${repeated("deletion", error)}`;
}
