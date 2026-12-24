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

/** What a stopped release leaves to a rollback. */
export interface Discarded {
  /** What it wrote; null when that could not be read. */
  written: Written | null;
  /** Whether the operator was asked about it, so a message need not list it again. */
  asked: boolean;
  /** Null when the stopped state is complete; otherwise the time of the last state the replica shows, and why nothing after it is known. */
  unknown: { since: number; why: string } | null;
}

/**
 * What a rollback discarded, as the end of a message: the rows nobody was asked about, with the backup that holds them,
 * and since when it is not known what the release saved. Empty when the operator was asked and the stopped state is complete.
 */
export function discardedText({ written, asked, unknown }: Discarded, backupId: string): string {
  const backup = fixedText`the pre-restore backup ${literal(backupId)} holds`;
  const others = written === null || written.bookkeeping.length === 0 ? literal("") : fixedText` and ${rowsOf(written.loss, written.bookkeeping)}`;
  const rows = asked || written === null ? null : fixedText`discarded nothing but login sessions${others}, and ${backup}`;
  if (unknown === null) return rows === null ? "" : fixedText`; it ${rows} the stopped state`;
  const shown = fixedText`what the replica shows up to ${literal(new Date(unknown.since).toISOString())}`;
  return fixedText`; ${rows === null ? fixedText`${backup} ${shown}` : fixedText`of ${shown} it ${rows} that state`}; ${unknown.why}, so what the release saved after that is not known and in no backup`;
}
