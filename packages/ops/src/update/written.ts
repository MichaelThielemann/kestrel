import { fixedText, literal } from "../redact.ts";
import { AUDIT_TABLE, lossReport, SESSIONS_TABLE, sharedTables, type LossReport } from "../sqlite.ts";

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
 * it, or both have it, it is the audit log and no entry was changed: an entry changes only when a person is made
 * anonymous, which a rollback would undo.
 */
export function compareWritten(current: string, start: string, since: number, instanceState: readonly string[]): Written {
  const loss = lossReport(current, start, since);
  const shared = sharedTables(current, start);
  const written: Written = { loss, content: [], bookkeeping: [] };
  for (const [table, diff] of Object.entries(loss.tables)) {
    if (table === SESSIONS_TABLE) continue;
    const kept = shared.has(table) && (instanceState.includes(table) || (table === AUDIT_TABLE && diff.changed === 0));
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

/** What a rollback that needed no answer discarded, with the backup that holds it, as the end of a message. */
export function discardedText(written: Written, backupId: string): string {
  const rows = written.bookkeeping.length === 0 ? literal("") : fixedText` and ${rowsOf(written.loss, written.bookkeeping)}`;
  return fixedText`; it discarded nothing but login sessions${rows}, and the pre-restore backup ${literal(backupId)} holds the stopped state`;
}
