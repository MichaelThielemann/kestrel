import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { fixedText, literal } from "../redact.ts";
import {
  AUDIT_TABLE,
  CONTENT_LEDGER,
  lossReport,
  SESSIONS_TABLE,
  sharedTables,
  tableNames,
  type LossReport,
} from "../sqlite.ts";
import { contentTables } from "./instanceStateTables.ts";

/** What a release wrote since the generation it started on, which a rollback discards. */
export interface Written {
  /** Every table that differs, login sessions included. */
  loss: LossReport;
  /** The tables that differ in stored content. One is enough to hold an automatic rollback and to make `update rollback` ask. */
  content: string[];
  /** The other tables that differ, without login sessions: instance state, audit entries that were only added or removed, and content migrations whose event was only noted as raised. */
  bookkeeping: string[];
}

function appliedMigrations(file: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return boundaryCast<Array<Record<string, unknown>>>(
      db.prepare(`SELECT * FROM "${CONTENT_LEDGER}" ORDER BY "id"`).all(),
      "host",
    ).map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => column !== "announced")));
  } finally {
    db.close();
  }
}

/**
 * Compares the database `current` with `start`, the state a release started on at `since`, for every rollback alike. A
 * table counts as stored content unless it holds login sessions, or `current` has it and `instanceState` names it while
 * the content model of `current` records no content type of that name, or both databases have it, it is the audit log and
 * no entry was changed: an entry changes only when a person is made anonymous, which a rollback would undo. The content
 * migrations do not count either when both databases have them and their rows differ in no column but `announced`, in
 * which a start notes that it raised `migrations.applied`: a rollback returns to a database without these migrations. A named
 * table that only `current` has is one the release added; one that only `start` has lost its rows and counts as content.
 */
export function compareWritten(
  current: string,
  start: string,
  since: number,
  instanceState: readonly string[],
): Written {
  const loss = lossReport(current, start, since);
  const [present, shared] = [tableNames(current), sharedTables(current, start)];
  const types = contentTables(current);
  const written: Written = { loss, content: [], bookkeeping: [] };
  for (const [table, diff] of Object.entries(loss.tables)) {
    if (table === SESSIONS_TABLE) continue;
    const kept =
      (present.has(table) && instanceState.includes(table) && !types.has(table)) ||
      (shared.has(table) && table === AUDIT_TABLE && diff.changed === 0) ||
      (shared.has(table) &&
        table === CONTENT_LEDGER &&
        isDeepStrictEqual(appliedMigrations(current), appliedMigrations(start)));
    written[kept ? "bookkeeping" : "content"].push(table);
  }
  return written;
}

const listed = (parts: readonly string[]): string =>
  parts.reduce((text, part) => (text === "" ? part : fixedText`${text}, ${part}`), "");

/** `tables` of `loss` with the number of rows that were added, changed and removed. */
export function rowsOf(loss: Pick<LossReport, "tables">, tables: readonly string[]): string {
  return listed(
    tables.map((table) => {
      const diff = loss.tables[table] ?? { added: 0, changed: 0, removed: 0 };
      const counts = (["added", "changed", "removed"] as const).filter((what) => diff[what] > 0);
      return fixedText`${table} (${listed(counts.map((what) => fixedText`${diff[what]} ${literal(what)}`))})`;
    }),
  );
}

/**
 * What the `pre-restore` backup of a rollback holds of the stopped release: everything (`complete`), the state the
 * replica shows up to `since`, after which nothing is known because the stop left no seal (`unsealed`), the replica
 * could not be read again after it (`unread`) or no instance ran any more after the release had stopped in order at that
 * time (`ended`), or no database (`none`), since the replica could not be read at all.
 */
export type BackupHolds =
  { state: "complete" } | { state: "until"; since: number; cause: "unsealed" | "unread" | "ended" } | { state: "none" };

/** What a journal records as {@link BackupHolds}, null when `value` is none. */
export function backupHoldsFrom(value: unknown): BackupHolds | null {
  if (typeof value !== "object" || value === null) return null;
  const state: unknown = Reflect.get(value, "state");
  if (state === "complete" || state === "none") return { state };
  const since: unknown = Reflect.get(value, "since");
  const cause: unknown = Reflect.get(value, "cause");
  if (
    state !== "until" ||
    typeof since !== "number" ||
    Number.isNaN(new Date(since).getTime()) ||
    (cause !== "unsealed" && cause !== "unread" && cause !== "ended")
  )
    return null;
  return { state, since, cause };
}

/** The row counts of each table in {@link Written}, split like there into `content` and `bookkeeping`. */
export interface WrittenRows {
  content: LossReport["tables"];
  bookkeeping: LossReport["tables"];
}

/** The rows of `written` as the journal records them. */
export function writtenRows({ loss, content, bookkeeping }: Written): WrittenRows {
  const of = (tables: readonly string[]): LossReport["tables"] =>
    Object.fromEntries(Object.entries(loss.tables).filter(([table]) => tables.includes(table)));
  return { content: of(content), bookkeeping: of(bookkeeping) };
}

function tablesFrom(value: unknown): LossReport["tables"] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const tables: LossReport["tables"] = {};
  const entries: Array<[string, unknown]> = Object.entries(value);
  for (const [table, diff] of entries) {
    if (typeof diff !== "object" || diff === null) return null;
    const [added, changed, removed] = ["added", "changed", "removed"].map((what): unknown => Reflect.get(diff, what));
    if (typeof added !== "number" || typeof changed !== "number" || typeof removed !== "number") return null;
    tables[table] = { added, changed, removed };
  }
  return tables;
}

/** What a journal records as {@link WrittenRows}, null when `value` is none. */
export function writtenRowsFrom(value: unknown): WrittenRows | null {
  if (typeof value !== "object" || value === null) return null;
  const content = tablesFrom(Reflect.get(value, "content"));
  const bookkeeping = tablesFrom(Reflect.get(value, "bookkeeping"));
  return content === null || bookkeeping === null ? null : { content, bookkeeping };
}

/** The app as one attempt of a rollback found it once it was stopped. */
export interface StoppedApp {
  /** The `pre-restore` backup the attempt took of it. */
  backupId: string;
  /** What that backup holds, null when it is not known. */
  holds: BackupHolds | null;
  /** What the release wrote since its start, null when it is not known. */
  rows: WrittenRows | null;
}

const unknownAfter = (cause: "unsealed" | "unread" | "ended", earlier: boolean): string => {
  if (cause === "ended") {
    const saved = fixedText`what an instance that started after that saved before its first sync`;
    return fixedText`; the release had stopped in order at that time and no instance ran, so ${earlier ? fixedText`this backup lacks ${saved}` : fixedText`${saved} is not known and in no backup`}`;
  }
  const why =
    cause === "unsealed"
      ? fixedText`${literal(earlier ? "that" : "the")} stop left no seal`
      : fixedText`the replica could not be read again after ${literal(earlier ? "that" : "the")} stop`;
  return earlier
    ? fixedText`; ${why}, so this backup lacks what the release saved between that time and the stop`
    : fixedText`; ${why}, so what the release saved after that is not known and in no backup`;
};

function heldBy({ backupId, holds }: StoppedApp, earlier: boolean): string {
  if (holds === null)
    return fixedText`; the pre-restore backup of ${literal(earlier ? "an earlier attempt" : "the stopped app")} is ${literal(backupId)}`;
  const backup = fixedText`; the pre-restore backup ${literal(backupId)}${literal(earlier ? " of an earlier attempt" : "")} holds`;
  if (holds.state === "complete")
    return fixedText`${backup} the ${literal(earlier ? "state at its stop" : "stopped state")}`;
  if (holds.state === "none")
    return fixedText`${backup} the originals and delivery keys but no database, since the replica could not be read`;
  return fixedText`${backup} what the replica ${literal(earlier ? "showed" : "shows")} up to ${literal(new Date(holds.since).toISOString())}${unknownAfter(holds.cause, earlier)}`;
}

function discardedOf(app: StoppedApp, earlier: boolean, only: boolean): string {
  const { backupId, holds, rows } = app;
  if (holds === null || holds.state === "none" || rows === null) return heldBy(app, earlier);
  const content = Object.keys(rows.content);
  const tables = [...content, ...Object.keys(rows.bookkeeping)];
  const discarded = fixedText`${literal(content.length === 0 ? "nothing but login sessions" : "login sessions")}${tables.length === 0 ? literal("") : fixedText` and ${rowsOf({ tables: { ...rows.content, ...rows.bookkeeping } }, tables)}`}`;
  const backup = fixedText`and the pre-restore backup ${literal(backupId)} holds`;
  if (holds.state === "complete") {
    if (only) return fixedText`; it discarded ${discarded}, ${backup} the stopped state`;
    return fixedText`; of the ${literal(earlier ? "state at the stop of an earlier attempt" : "stopped state")} it discarded ${discarded}, ${backup} that state`;
  }
  const until = literal(new Date(holds.since).toISOString());
  const shown = earlier
    ? fixedText`what the replica showed up to ${until}, before the stop of an earlier attempt,`
    : fixedText`what the replica shows up to ${until}`;
  return fixedText`; of ${shown} it discarded ${discarded}, ${backup} that state${unknownAfter(holds.cause, earlier)}`;
}

const joined = (parts: readonly string[]): string => parts.reduce((text, part) => fixedText`${text}${part}`, "");

/**
 * The end of the message of a rollback that did not finish: the backup of every attempt in `stopped`, oldest first, and
 * what it holds. It says nothing about what was discarded, since that may be nothing yet.
 */
export const heldText = (stopped: readonly StoppedApp[]): string =>
  joined(stopped.map((app, i) => heldBy(app, i < stopped.length - 1)));

/**
 * The end of the message of a finished rollback: for every attempt in `stopped`, oldest first, the rows the rollback
 * discarded of what the attempt found, the backup that holds them, and since when it is not known what the release
 * saved. An attempt whose rows are not known has its backup named as in {@link heldText}. With `reported`, the operator
 * saw what the only attempt discards in the same command, so the text names only the unknown part.
 */
export function discardedText(stopped: readonly StoppedApp[], reported: boolean): string {
  const [first] = stopped;
  if (reported && stopped.length === 1) return first?.holds?.state === "until" ? heldText(stopped) : "";
  return joined(stopped.map((app, i) => discardedOf(app, i < stopped.length - 1, stopped.length === 1)));
}
