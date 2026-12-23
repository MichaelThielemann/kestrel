import { randomUUID } from "node:crypto";
import { failure, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import type { DeliveryError, PendingRemoval, StatusRow } from "./types.ts";

const REMOVAL_MARK = "removal:";
const MODULE = "delivery/static: ";
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{2,40}$/;
const CAUSE_DEPTH = 10;
const UNTOLD = new Set(["Error", "TRANSIENT"]);

/** The fields of a status row without a mark. */
export const UNMARKED = { staleToken: null, staleAt: null, staleRetryAt: null, staleAttempts: 0, staleError: null } as const;

/** A `staleToken` that asks for the removal of files alone: the retry renders nothing and leaves the `version` of the row as it is. */
export function removalMark(): string {
  return `${REMOVAL_MARK}${randomUUID()}`;
}

export function isRemovalMark(token: string | null | undefined): token is string {
  return typeof token === "string" && token.startsWith(REMOVAL_MARK);
}

/** The files a row left that are not removed yet, oldest address first. */
export function pendingOf(row: Pick<StatusRow, "pendingRemoval">): PendingRemoval[] | null {
  return row.pendingRemoval === undefined || row.pendingRemoval === null || row.pendingRemoval.length === 0 ? null : row.pendingRemoval;
}

/** Whether the document has no output any more, so that a file still stored for it is a page that should be offline. */
export function isWithdrawn(row: Pick<StatusRow, "state">): boolean {
  return row.state === "draft" || row.state === "deleted";
}

function causeName(error: unknown): string {
  let found = "cause unknown, the server log has the error";
  let link: unknown = error;
  for (let depth = 0; typeof link === "object" && link !== null && depth < CAUSE_DEPTH; depth++) {
    const told = [Reflect.get(link, "code"), Reflect.get(link, "name")].filter((value): value is string => typeof value === "string" && IDENTIFIER.test(value) && !UNTOLD.has(value));
    found = told[0] ?? found;
    link = Reflect.get(link, "cause");
  }
  return found;
}

/** The failure of a call to the blob store. `what` reaches the status, so it names no key; `call` names it and reaches the log alone, as the first link of the `cause` chain. */
export function storeFailure(what: string, call: string, cause: unknown): DeliveryError {
  return failure("TRANSIENT", `${MODULE}${what}: ${causeName(cause)}`, { cause: new Error(call, { cause }), details: { store: true }, hint: "Check that the blob store answers and that the server may read, write and delete files in it." });
}

/** Whether the blob store refused, as opposed to the database that is asked who owns a file. */
export function isStoreFailure(error: KestrelError): boolean {
  return error.details?.store === true;
}

/** What a status says about a render that failed: for a failure of the store the cause and the fix, for an editor; any other message as it is. */
export function failureText(error: KestrelError): string {
  return isStoreFailure(error) ? `${error.message.slice(MODULE.length)}. Let the server reach the storage, and write and delete files there; the render is repeated` : error.message;
}

const LEFT = { withdrawn: "the withdrawn page", moved: "an earlier file of the page", copy: "the compressed copy of the page" } as const;

/** What a status says about a file that could not be deleted: what failed, the cause and the fix, for an editor. The cause is the code or name of the innermost error that has one, such as `AccessDenied`; an error message can name a key, a path or a bucket and stays in the log. */
export function refusedText(left: keyof typeof LEFT, error: DeliveryError): string {
  const what = `${LEFT[left]} could not be deleted from the storage and is still online`;
  const fix = isStoreFailure(error) ? "Let the server reach the storage and delete files there" : "Let the server reach its database";
  return `${what}: ${causeName(error)}. ${fix}; the deletion is repeated`;
}
