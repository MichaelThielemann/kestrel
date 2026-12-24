import { fixedText, literal } from "../redact.ts";
import { AUDIT_TABLE, lossReport, SESSIONS_TABLE, sharedTables, type LossReport } from "../sqlite.ts";
import { contentTables } from "./instanceStateTables.ts";

/** What a release wrote since the generation it started on, which a rollback discards. */
export interface Written {
  /** Every table that differs, login sessions included. */
  loss: LossReport;
  /** The tables that differ in stored content. One is enough to hold an automatic rollback and to make `update rollback` ask. */
  content: string[];
  /** The other tables that differ, without login sessions: instance state, and audit entries that were only added or removed. */
  bookkeeping: string[];
}

/**
 * Compares the database `current` with `start`, the state a release started on at `since`, for every rollback alike. A
 * table counts as stored content unless it holds login sessions, or both databases have it and `instanceState` names
 * it while the content model of `current` records no content type of that name, or both have it, it is the audit log and
 * no entry was changed: an entry changes only when a person is made anonymous, which a rollback would undo.
 */
export function compareWritten(current: string, start: string, since: number, instanceState: readonly string[]): Written {
  const loss = lossReport(current, start, since);
  const shared = sharedTables(current, start);
  const types = contentTables(current);
  const written: Written = { loss, content: [], bookkeeping: [] };
  for (const [table, diff] of Object.entries(loss.tables)) {
    if (table === SESSIONS_TABLE) continue;
    const kept = shared.has(table) && ((instanceState.includes(table) && !types.has(table)) || (table === AUDIT_TABLE && diff.changed === 0));
    written[kept ? "bookkeeping" : "content"].push(table);
  }
  return written;
}

const listed = (parts: readonly string[]): string => parts.reduce((text, part) => (text === "" ? part : fixedText`${text}, ${part}`), "");

/** `tables` of `loss` with the number of rows that were added, changed and removed. */
export function rowsOf(loss: LossReport, tables: readonly string[]): string {
  return listed(tables.map((table) => {
    const diff = loss.tables[table] ?? { added: 0, changed: 0, removed: 0 };
    const counts = (["added", "changed", "removed"] as const).filter((what) => diff[what] > 0);
    return fixedText`${table} (${listed(counts.map((what) => fixedText`${diff[what]} ${literal(what)}`))})`;
  }));
}

/**
 * What the `pre-restore` backup of a rollback holds of the stopped release: everything (`complete`), the state the
 * replica shows up to `since`, after which nothing is known because the stop left no seal (`unsealed`) or the replica
 * could not be read again after it (`unread`), or no database (`none`), since the replica could not be read at all.
 */
export type BackupHolds = { state: "complete" } | { state: "until"; since: number; cause: "unsealed" | "unread" } | { state: "none" };

/** What a journal records as {@link BackupHolds}, null when `value` is none. */
export function backupHoldsFrom(value: unknown): BackupHolds | null {
  if (typeof value !== "object" || value === null) return null;
  const state: unknown = Reflect.get(value, "state");
  if (state === "complete" || state === "none") return { state };
  const since: unknown = Reflect.get(value, "since");
  const cause: unknown = Reflect.get(value, "cause");
  if (state !== "until" || typeof since !== "number" || Number.isNaN(new Date(since).getTime()) || (cause !== "unsealed" && cause !== "unread")) return null;
  return { state, since, cause };
}

const shownUntil = (since: number): string => fixedText`what the replica shows up to ${literal(new Date(since).toISOString())}`;

const unknownAfter = (cause: "unsealed" | "unread"): string => fixedText`; ${cause === "unsealed" ? literal("the stop left no seal") : literal("the replica could not be read again after the stop")}, so what the release saved after that is not known and in no backup`;

/** The `pre-restore` backup of a rollback and what it holds, as the end of a message that says nothing about what was discarded; only the backup when that is not known (`holds` null). */
export function backupText(holds: BackupHolds | null, backupId: string): string {
  if (holds === null) return fixedText`; the pre-restore backup of the stopped app is ${literal(backupId)}`;
  const backup = fixedText`; the pre-restore backup ${literal(backupId)} holds`;
  if (holds.state === "complete") return fixedText`${backup} the stopped state`;
  if (holds.state === "none") return fixedText`${backup} the originals and delivery keys but no database, since the replica could not be read`;
  return fixedText`${backup} ${shownUntil(holds.since)}${unknownAfter(holds.cause)}`;
}

/**
 * What a finished rollback discarded, as the end of a message: the rows nobody was `asked` about, with the backup that
 * holds them, and since when it is not known what the release saved. Without such rows it is the unknown part with the
 * backup, or empty when the stopped state is complete or its database could not be read, which the operator accepted.
 */
export function discardedText(written: Written | null, asked: boolean, holds: BackupHolds, backupId: string): string {
  if (asked || written === null) return holds.state === "until" ? backupText(holds, backupId) : "";
  const others = written.bookkeeping.length === 0 ? literal("") : fixedText` and ${rowsOf(written.loss, written.bookkeeping)}`;
  const rows = fixedText`discarded nothing but login sessions${others}, and the pre-restore backup ${literal(backupId)} holds`;
  return holds.state === "until" ? fixedText`; of ${shownUntil(holds.since)} it ${rows} that state${unknownAfter(holds.cause)}` : fixedText`; it ${rows} the stopped state`;
}
