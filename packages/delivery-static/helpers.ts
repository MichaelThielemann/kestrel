import { randomInt } from "node:crypto";
import { failure, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { STORAGE_REASONS, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import type { ObservedRead } from "@michaelthielemann/kestrel/reads";
import type { IndexEntry } from "./entries.ts";
import { statusIdOf, type OutputRef } from "./keys.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { CONTENDED, storageCauseOf } from "./reasons.ts";
import type { Change, DeliveryError, ExportOutcome, SetPlan, StatusRow, WithheldReason } from "./types.ts";
import { MARKDOWN_GROWTH_LIMIT } from "./markdownwriter.ts";
import { INDEX_FILE, MOVED_CHANGE, PATH_CHANGE, SEQUENCE_WIDTH, WITHHELD_CHANGE } from "./constants.ts";

export function isTransientError(error: KestrelError): error is DeliveryError {
  return error.code === "TRANSIENT";
}

export function transientOnly(error: KestrelError, source: string): DeliveryError {
  if (!isTransientError(error))
    throw new Error(`delivery/static: unexpected ${source} failure ${error.code}: ${error.message}`);
  return error;
}

/** The text of the reason a store named in `error`, behind a colon; empty when none is named. */
export function reasonText(error: KestrelError): string {
  const reason = storageReasonOf(error);
  return reason === "storage-unknown" ? "" : `: ${STORAGE_REASONS[reason].text}`;
}

/** What the log says about a page whose stored HTML an export cannot use, with its fix as the `hint`. */
export function unusableHtml(
  entry: Pick<IndexEntry, "type" | "docId" | "locale" | "path">,
  found: "missing" | "foreign" | "too-deep",
  effect: string,
): [message: string, data: Record<string, unknown>] {
  const cause = {
    missing: "is missing from the blob store",
    foreign: "is not what the last render of the page stored",
    "too-deep": `nests its elements so deep that the indents of its Markdown would have more than ${MARKDOWN_GROWTH_LIMIT} characters`,
  }[found];
  const hint =
    found === "too-deep"
      ? "take out levels of the lists, quotes or formatted texts inside each other, then publish the page again"
      : `publish the page again, or run delivery.publishAll:${entry.type}`;
  return [
    `delivery/static: the stored HTML of ${entry.path} ${cause}, so ${effect}`,
    { type: entry.type, id: entry.docId, locale: entry.locale, path: entry.path, hint },
  ];
}

/** The failure that `what` could not be read, with the one `source` answered as its cause. */
export function unread(error: KestrelError, source: string, what: string): DeliveryError {
  return failure("TRANSIENT", `delivery/static: could not read ${what} (${source})${reasonText(error)}`, {
    cause: transientOnly(error, source),
  });
}

export function transient(message: string, cause?: unknown): DeliveryError {
  return failure("TRANSIENT", message, cause === undefined ? {} : { cause });
}

/** The failure of an output whose status row other writes changed before each of the `UNPUBLISH_TRIES` attempts. */
export function contended({ type, docId, locale }: OutputRef, what: string): DeliveryError {
  return failure(
    "TRANSIENT",
    `delivery/static: ${type}/${docId}${locale === "" ? "" : `/${locale}`} kept changing while ${what} – try again`,
    { details: { reason: CONTENDED } },
  );
}

/** Whether the failure is one of {@link contended}, which concerns a single output. */
export function isContended(error: KestrelError): boolean {
  return error.details?.reason === CONTENDED;
}

export function failedOutcome(at: number, error: KestrelError): ExportOutcome {
  const reason = storageCauseOf(error);
  return { at, entries: 0, error: error.message, ...(reason === null ? {} : { reason }), skipped: false };
}

export function thrownExport(cause: unknown): DeliveryError {
  const reason = storageCauseOf(cause);
  return failure("TRANSIENT", "delivery/static: the export stopped on an unexpected error", {
    cause,
    ...(reason === null ? {} : { details: { reason } }),
  });
}

export function waitsForPaths(error: KestrelError): boolean {
  return error.details?.reason === "site-paths-building";
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function bytes(data: Uint8Array | string): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : data;
}

export function readsOf(plan: SetPlan): readonly ObservedRead[] {
  return plan.kind === "known" || plan.kind === "failure" ? plan.reads : [];
}

export function sequenceId(n: number): string {
  return String(n).padStart(SEQUENCE_WIDTH, "0");
}

export function touches(
  reads: readonly ObservedRead[] | null,
  change: Change,
  self: OutputRef,
  livePath: string | null,
  withheld: WithheldReason | null,
): boolean {
  if (change.type === PATH_CHANGE) return livePath !== null && change.ids.includes(livePath);
  if (change.type === WITHHELD_CHANGE) return withheld !== null && change.ids.includes(withheld);
  if (change.type.startsWith(MOVED_CHANGE))
    return change.type === `${MOVED_CHANGE}${self.type}` && change.ids.includes(self.docId);
  const ids = change.type === self.type ? change.ids.filter((id) => id !== self.docId) : change.ids;
  if (change.ids.length > 0 && ids.length === 0) return false;
  if (reads === null) return true;
  return reads.some(
    (read) =>
      read.type === change.type &&
      (read.kind === "type" || read.kind === "query" || ids.length === 0 || ids.includes(read.id)),
  );
}

export function chunks<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

export function keyFor(prefix: string, path: string, extension: string): string {
  const dir = path === "/" ? "" : `${path.slice(1)}/`;
  return `${prefix}${dir}index.${extension}`;
}

/** The address and the extension of a page file that `keyFor` names, or of its gzip copy; `null` for any other key. */
export function pageFileOf(prefix: string, key: string): { path: string; extension: string } | null {
  if (!key.startsWith(prefix)) return null;
  const parts = key.slice(prefix.length).split("/");
  const extension = INDEX_FILE.exec(parts.pop() ?? "")?.[1];
  return extension === undefined ? null : { path: `/${parts.join("/")}`, extension };
}

/** The reserved path `path` equals or lies under, if any. */
export function reservedMatch(path: string, reservedPaths: readonly string[]): string | undefined {
  return reservedPaths.find((reserved) => path === reserved || path.startsWith(`${reserved}/`));
}

/** Why `value` cannot name a delivered path and everything below it, or `null` when it can: a delivered path starts with `/`, has no trailing slash and is written unencoded. */
export function unlistedPathProblem(value: string): string | null {
  const says = (reason: string): string => `unlistedPaths: ${JSON.stringify(value)} ${reason}`;
  if (value === "/") return says("would leave out every page; name the folders to leave out");
  if (!value.startsWith("/")) return says("must start with /");
  if (/[?#]/.test(value)) return says("must be a path without a query or a fragment");
  if (value.endsWith("/"))
    return says(
      `must not end in /; ${JSON.stringify(value.replace(/(?<!\/)\/+$/, ""))} covers the page and everything below it`,
    );
  if (value.includes("%")) return says("must be written as the path is delivered, not percent-encoded");
  if (/[\s\\*\p{Cc}]/u.test(value))
    return says("must not contain spaces, backslashes, * or control characters; a path covers everything below it");
  if (
    value
      .slice(1)
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  )
    return says('must not contain an empty segment, "." or ".."');
  return null;
}

export function idExcludes(filter: Record<string, unknown>, id: string): boolean {
  const condition = filter.id;
  if (condition === undefined) return false;
  if (typeof condition === "string") return condition !== id;
  if (isRecord(condition)) {
    if (typeof condition.eq === "string") return condition.eq !== id;
    if (Array.isArray(condition.in)) return !condition.in.includes(id);
  }
  return false;
}

export function filesKept(row: Pick<StatusRow, "writtenKeys">): boolean {
  return Object.keys(row.writtenKeys ?? {}).length > 0;
}

/** The stored `writtenHashes`, or `undefined` when the row was written again without them. Unpublishing raises the version of a row by one and stores no file, so it leaves them valid. */
export function hashesOf(
  row: Pick<StatusRow, "writtenHashes" | "sourceRowVersion" | "version" | "state">,
): Record<string, string[]> | undefined {
  if (typeof row.version !== "number" || typeof row.sourceRowVersion !== "number") return undefined;
  const valid =
    row.sourceRowVersion === row.version || (row.state === "deleted" && row.sourceRowVersion === row.version - 1);
  return valid ? (row.writtenHashes ?? undefined) : undefined;
}

/** Whether the row recorded what it wrote for every one of `keys`. */
export function hashesKnown(row: Parameters<typeof hashesOf>[0], keys: readonly string[]): boolean {
  const hashes = hashesOf(row);
  return keys.every((key) => (hashes?.[key]?.length ?? 0) > 0);
}

/** A withheld row, or the tombstone of one, that stores no file: it owns nothing under its path. */
export function withheldWithoutFiles(row: Pick<StatusRow, "writtenKeys" | "withheld">): boolean {
  return row.withheld !== undefined && row.withheld !== null && row.writtenKeys !== null && !filesKept(row);
}

/** The stored `sourceUpdatedAt`, or `null` when the row was written again without it. */
export function sourceOf(row: StatusRow): number | null {
  return row.sourceRowVersion === row.version ? (row.sourceUpdatedAt ?? null) : null;
}

/** The `version` a new status row starts with: random, so that a render that read an earlier row of the same output never takes the new row for that one. */
export function firstVersion(): number {
  return randomInt(1, 2 ** 45);
}

/** The status row of an output nothing has been rendered for. */
export function unrendered(output: OutputRef, at: number): StatusRow {
  const version = firstVersion();
  return {
    id: statusIdOf(output.type, output.docId, output.locale),
    type: output.type,
    docId: output.docId,
    locale: output.locale,
    state: "draft",
    path: null,
    writtenKeys: null,
    writtenHashes: null,
    error: null,
    errorReason: null,
    failedPath: null,
    failedAsset: null,
    withheld: null,
    publishedAt: null,
    updatedAt: at,
    sourceUpdatedAt: null,
    sourceRowVersion: version,
    version,
    depSet: null,
    depCount: null,
    staleAt: null,
    staleToken: null,
    staleRetryAt: null,
    staleAttempts: 0,
    staleError: null,
    staleReason: null,
    claimedBy: null,
    claimedAt: null,
    pendingRemoval: null,
  };
}

/** Finds the rows of {@link isOpened}. */
export const OPENED = {
  state: "draft",
  writtenKeys: null,
  staleToken: null,
  sourceRowVersion: { ne: null },
} as const satisfies Filter;

/** Whether a render stored the row before it read the document and has written nothing to it since. A draft without `writtenKeys` that a release without `sourceRowVersion` stored is none. */
export function isOpened(row: Pick<StatusRow, "state" | "writtenKeys" | "staleToken" | "sourceRowVersion">): boolean {
  return (
    row.state === OPENED.state &&
    row.writtenKeys === null &&
    row.staleToken === null &&
    typeof row.sourceRowVersion === "number"
  );
}
