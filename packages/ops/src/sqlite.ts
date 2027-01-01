import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { describeFailure, LocalDiskFull, OpsError } from "./errors.ts";
import { fixedText } from "./redact.ts";

/** The persistence collection that holds login sessions; a restore empties it. */
export const SESSIONS_TABLE = "authn_sessions";
/** The persistence collection that holds the user accounts. */
export const USERS_TABLE = "authn_users";
/** The persistence collection that holds the second factors. */
export const FACTORS_TABLE = "mfa_factors";
/** The table the audit log lives in. */
export const AUDIT_TABLE = "audit_entries";
/** The table the content migrations record each applied migration in. */
export const CONTENT_LEDGER = "content_migrations";
const QUEUE_TABLE = "events_queue";
const RECOVERY_TABLES = ["authn_recoveries", "mfa_recoveries"];

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

function withDb<T>(file: string, readOnly: boolean, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const FAILED_WRITE_HINT = fixedText`free space on this machine, or raise its quota; check its disk`;

/** Writes a compact, self-contained copy of `source` to `target` (no `-wal`); `target` must not exist. */
export function vacuumInto(source: string, target: string): void {
  try {
    withDb(source, false, (db) => db.prepare("VACUUM INTO ?").run(target));
  } catch (cause) {
    if (storageReasonOf(cause) === "storage-full")
      throw new LocalDiskFull(`could not write a compact copy of the database to ${target}: no space left`, { cause });
    throw new OpsError(
      `the database ${source} cannot be copied: ${describeFailure(cause, "VACUUM INTO")}`,
      1,
      "db.sqlite",
      { cause, hint: storageReasonOf(cause) === "storage-io-failed" ? FAILED_WRITE_HINT : undefined },
    );
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(target + suffix, { force: true });
}

const integrityVerdict = (file: string): string =>
  withDb(file, true, (db) =>
    boundaryCast<Array<{ integrity_check: string }>>(db.prepare("PRAGMA integrity_check").all(), "host")
      .map((r) => r.integrity_check)
      .join("; "),
  );

/** The full `PRAGMA integrity_check` verdict: `"ok"`, the problems it found, or why it could not run. */
export function integrityCheck(file: string): string {
  try {
    return integrityVerdict(file);
  } catch (cause) {
    return describeFailure(cause, "PRAGMA integrity_check");
  }
}

/** Why a database did not pass `PRAGMA integrity_check`. */
export interface IntegrityProblem {
  /** What follows the name of the database in a message: that it is damaged, or that the check could not run. */
  text: string;
  /** SQLite found damage or cannot read the file as a database; `false` when the check itself failed, which says nothing about the database. */
  damaged: boolean;
  /** What the check failed with. */
  cause?: unknown;
}

/** Runs `PRAGMA integrity_check` on `file`; null when it is sound. */
export function integrityProblem(file: string): IntegrityProblem | null {
  try {
    const verdict = integrityVerdict(file);
    return verdict === "ok" ? null : { text: `fails integrity_check, so it is damaged: ${verdict}`, damaged: true };
  } catch (cause) {
    const reason = describeFailure(cause, "PRAGMA integrity_check");
    if (storageReasonOf(cause) === "storage-damaged")
      return { text: `fails integrity_check, so it is damaged: ${reason}`, damaged: true, cause };
    return { text: `could not be checked, so it is not known whether it is damaged: ${reason}`, damaged: false, cause };
  }
}

/** Names of the tables a database holds, without SQLite's own. */
export function tables(db: DatabaseSync, schema = "main"): string[] {
  return boundaryCast<Array<{ name: string }>>(
    db
      .prepare(
        `SELECT name FROM ${schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all(),
    "host",
  ).map((r) => r.name);
}

function columns(db: DatabaseSync, table: string, schema = "main"): string[] {
  return boundaryCast<Array<{ name: string }>>(
    db.prepare(`PRAGMA ${schema}.table_info(${quote(table)})`).all(),
    "host",
  ).map((r) => r.name);
}

const count = (db: DatabaseSync, sql: string): number => boundaryCast<{ n: number }>(db.prepare(sql).get(), "host").n;

/** Rows per table. */
export function tableCounts(file: string): Record<string, number> {
  return withDb(file, true, (db) =>
    Object.fromEntries(tables(db).map((t) => [t, count(db, `SELECT count(*) AS n FROM ${quote(t)}`)])),
  );
}

/** Hex sha256 of a file's bytes. */
export function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Hex sha256 of bytes. */
export function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Deletes the database `file` with the files SQLite and a release that ran on it leave beside it; a missing one is fine. */
export function discardDatabase(file: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal", ".instance", ".instance-lock", ".instance-lock.info"])
    rmSync(file + suffix, { force: true });
}

/** Writes the write-ahead log of `file` into it and leaves one file without `-wal` and `-shm` beside it. */
export function settleDatabase(file: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("PRAGMA journal_mode = DELETE");
  } finally {
    db.close();
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(file + suffix, { force: true });
}

/** Deletes every login session; returns how many there were. */
export function deleteSessions(file: string): number {
  return withDb(file, false, (db) => {
    if (!tables(db).includes(SESSIONS_TABLE)) return 0;
    const n = count(db, `SELECT count(*) AS n FROM ${quote(SESSIONS_TABLE)}`);
    db.exec(`DELETE FROM ${quote(SESSIONS_TABLE)}`);
    return n;
  });
}

/** Rows `scrubAccounts` removed, by table. */
export interface ScrubbedRows {
  authn_users: number;
  mfa_factors: number;
  audit_entries: number;
  events_queue: number;
}

/** Empties the user accounts, their second factors, the audit entries and the event queue, which hold password hashes, factor secrets, client addresses and usernames; a missing table counts 0. The rows of applied recoveries stay, without their account id and with nothing left to send. */
export function scrubAccounts(file: string): ScrubbedRows {
  return withDb(file, false, (db) => {
    const present = tables(db);
    const empty = (table: string): number => {
      if (!present.includes(table)) return 0;
      const n = count(db, `SELECT count(*) AS n FROM ${quote(table)}`);
      db.exec(`DELETE FROM ${quote(table)}`);
      return n;
    };
    for (const table of RECOVERY_TABLES) {
      if (present.includes(table) && columns(db, table).includes("userId"))
        db.exec(`UPDATE ${quote(table)} SET "userId" = NULL, "announced" = 1 WHERE "userId" IS NOT NULL`);
    }
    return {
      authn_users: empty(USERS_TABLE),
      mfa_factors: empty(FACTORS_TABLE),
      audit_entries: empty(AUDIT_TABLE),
      events_queue: empty(QUEUE_TABLE),
    };
  });
}

/** Where the rows of the media collection keep an original's blob key and checksum. */
export interface MediaRows {
  collection: string;
  keyField: string;
  checksumField: string;
}

/** One original a media row references. */
export interface ReferencedBlob {
  key: string;
  sha256: string | null;
}

/** The originals the media rows reference, without duplicates; a database without the collection references none. */
export function referencedBlobs(file: string, media: MediaRows): ReferencedBlob[] {
  return withDb(file, true, (db) => {
    if (!tables(db).includes(media.collection)) return [];
    const cols = columns(db, media.collection);
    if (!cols.includes(media.keyField)) return [];
    const checksum = cols.includes(media.checksumField) ? quote(media.checksumField) : "NULL";
    const rows = boundaryCast<Array<{ key: unknown; sha: unknown }>>(
      db
        .prepare(
          `SELECT ${quote(media.keyField)} AS key, ${checksum} AS sha FROM ${quote(media.collection)} ORDER BY 1`,
        )
        .all(),
      "host",
    );
    const out = new Map<string, ReferencedBlob>();
    for (const row of rows) {
      if (typeof row.key !== "string" || row.key === "") continue;
      out.set(row.key, {
        key: row.key,
        sha256: typeof row.sha === "string" && /^[0-9a-f]{64}$/.test(row.sha) ? row.sha : null,
      });
    }
    return [...out.values()];
  });
}

/** Differences of one table between the current database and a backup, counted from the backup's point of view. */
export interface TableDiff {
  /** Rows only the current database has: written after the backup, gone after a restore. */
  added: number;
  /**
   * Rows both hold with different values; a restore sets the backup's values. A column that only one of the databases
   * has differs where it holds something other than its constant default, or than null when it has no such default.
   */
  changed: number;
  /** Rows only the backup has: deleted after the backup, back after a restore. */
  removed: number;
}

/** Access that a restore would change back, by username. */
export interface AccessChanges {
  /** False when neither database has the users table, so no access change could be compared (a site without login). */
  checked: boolean;
  /** Users created after the backup; a restore removes them. */
  created: string[];
  /** Users deleted after the backup; a restore brings them back. */
  deleted: string[];
  /** Users deactivated after the backup; a restore makes them active again. */
  deactivated: string[];
  /** Users whose roles differ from the backup's; a restore sets the backup's roles. */
  rolesChanged: string[];
  /** Users whose second factor differs from the backup's or is gone; a restore brings the backup's factor back. */
  mfaReset: string[];
}

/** What a restore of a backup would discard or bring back, compared with the current database. */
export interface LossReport {
  since: number;
  tables: Record<string, TableDiff>;
  auditEntriesAfter: number;
  access: AccessChanges;
  /** True when the databases differ in nothing but login sessions. */
  identical: boolean;
}

/** True when `report` lists any access change. */
export function hasAccessChanges(report: LossReport): boolean {
  const a = report.access;
  return a.created.length + a.deleted.length + a.deactivated.length + a.rolesChanged.length + a.mfaReset.length > 0;
}

const LITERAL = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|x?'(?:[^']|'')*'|null)$/i;
const BOOLEANS: Readonly<Record<string, string>> = { true: "1", false: "0" };

function defaults(db: DatabaseSync, table: string, schema: string): Map<string, string> {
  const rows = boundaryCast<Array<{ name: string; dflt_value: string | null }>>(
    db.prepare(`PRAGMA ${schema}.table_info(${quote(table)})`).all(),
    "host",
  );
  const constant = (value: string): string => BOOLEANS[value.toLowerCase()] ?? (LITERAL.test(value) ? value : "NULL");
  return new Map(rows.map((row) => [row.name, constant(row.dflt_value ?? "NULL")]));
}

function tableDiff(db: DatabaseSync, table: string): TableDiff {
  const main = defaults(db, table, "main");
  const backup = defaults(db, table, "backup");
  const shared = [...main.keys()].filter((c) => backup.has(c));
  const list = shared.map(quote).join(", ");
  const key = shared.includes("id") ? quote("id") : list;
  const filled = (own: ReadonlyMap<string, string>, other: ReadonlyMap<string, string>): string =>
    ["0", ...[...own].filter(([c]) => !other.has(c)).map(([c, value]) => `${quote(c)} IS NOT ${value}`)].join(" OR ");
  const keys = (schema: string, where = "1"): string => `SELECT ${key} FROM ${schema}.${quote(table)} WHERE ${where}`;
  const rows = (query: string): number => count(db, `SELECT count(*) AS n FROM (${query})`);
  const differing = `SELECT ${key} FROM (SELECT ${list} FROM main.${quote(table)} EXCEPT SELECT ${list} FROM backup.${quote(table)})`;
  return {
    added: rows(`${keys("main")} EXCEPT ${keys("backup")}`),
    changed: rows(
      `${differing} UNION ${keys("main", filled(main, backup))} UNION ${keys("backup", filled(backup, main))} INTERSECT ${keys("main")} INTERSECT ${keys("backup")}`,
    ),
    removed: rows(`${keys("backup")} EXCEPT ${keys("main")}`),
  };
}

interface UserRow {
  id: string;
  username: string;
  active: unknown;
  roles: unknown;
}

function accessChanges(db: DatabaseSync, current: string[], backup: string[]): AccessChanges {
  const out: AccessChanges = {
    checked: current.includes(USERS_TABLE) || backup.includes(USERS_TABLE),
    created: [],
    deleted: [],
    deactivated: [],
    rolesChanged: [],
    mfaReset: [],
  };
  if (!out.checked) return out;
  const read = (schema: string, present: string[]): Map<string, UserRow> =>
    present.includes(USERS_TABLE)
      ? new Map(
          boundaryCast<UserRow[]>(
            db.prepare(`SELECT "id", "username", "active", "roles" FROM ${schema}.${quote(USERS_TABLE)}`).all(),
            "host",
          ).map((u) => [u.id, u]),
        )
      : new Map<string, UserRow>();
  const now = read("main", current);
  const then = read("backup", backup);
  for (const [id, user] of now) {
    const old = then.get(id);
    if (!old) out.created.push(user.username);
    else {
      if (Number(old.active) === 1 && Number(user.active) !== 1) out.deactivated.push(user.username);
      if (String(old.roles) !== String(user.roles)) out.rolesChanged.push(user.username);
    }
  }
  for (const [id, user] of then) if (!now.has(id)) out.deleted.push(user.username);
  if (backup.includes(FACTORS_TABLE)) {
    const factors = (schema: string, present: string[]): Map<string, string> =>
      present.includes(FACTORS_TABLE)
        ? new Map(
            boundaryCast<Array<{ userId: string; secret: string }>>(
              db.prepare(`SELECT "userId", "secret" FROM ${schema}.${quote(FACTORS_TABLE)}`).all(),
              "host",
            ).map((f) => [f.userId, f.secret]),
          )
        : new Map<string, string>();
    const nowFactors = factors("main", current);
    for (const [userId, secret] of factors("backup", backup)) {
      if (nowFactors.get(userId) === secret) continue;
      const user = then.get(userId) ?? now.get(userId);
      out.mfaReset.push(user?.username ?? userId);
    }
  }
  for (const list of [out.created, out.deleted, out.deactivated, out.rolesChanged, out.mfaReset]) list.sort();
  return out;
}

function requireAuthPair(current: string[]): void {
  const users = current.includes(USERS_TABLE);
  if (users === current.includes(SESSIONS_TABLE)) return;
  const missing = users ? SESSIONS_TABLE : USERS_TABLE;
  throw new OpsError(
    `the current database has no ${missing} table although the login module creates it together with ${users ? USERS_TABLE : SESSIONS_TABLE}, so its accounts cannot be compared`,
  );
}

/** The names of the tables in the database `file`. */
export function tableNames(file: string): ReadonlySet<string> {
  return new Set(withDb(file, true, (db) => tables(db)));
}

/** The names of the tables that both databases have. */
export function sharedTables(currentFile: string, backupFile: string): ReadonlySet<string> {
  const backup = tableNames(backupFile);
  return new Set([...tableNames(currentFile)].filter((table) => backup.has(table)));
}

/**
 * Compares the current database with a backup's and reports what a restore of the backup would discard or bring
 * back. Audit entries after the backup are the ones the backup does not hold by id, or, without an id column, the
 * ones later than `since`. A users or factors table that only one side has counts as empty on the other. Throws an
 * `OpsError` naming the missing table when the current database has only one of the users and sessions tables, and
 * the SQLite error when a table lacks a column the comparison reads.
 */
export function lossReport(currentFile: string, backupFile: string, since: number): LossReport {
  return withDb(currentFile, true, (db) => {
    db.prepare("ATTACH DATABASE ? AS backup").run(backupFile);
    try {
      const current = tables(db, "main");
      const backup = tables(db, "backup");
      requireAuthPair(current);
      const report: LossReport = {
        since,
        tables: {},
        auditEntriesAfter: 0,
        access: accessChanges(db, current, backup),
        identical: true,
      };
      for (const table of [...new Set([...current, ...backup])].sort()) {
        let diff: TableDiff;
        if (!backup.includes(table))
          diff = { added: count(db, `SELECT count(*) AS n FROM main.${quote(table)}`), changed: 0, removed: 0 };
        else if (!current.includes(table))
          diff = { added: 0, changed: 0, removed: count(db, `SELECT count(*) AS n FROM backup.${quote(table)}`) };
        else diff = tableDiff(db, table);
        if (diff.added + diff.changed + diff.removed === 0) continue;
        report.tables[table] = diff;
        if (table !== SESSIONS_TABLE) report.identical = false;
      }
      const audit = quote(AUDIT_TABLE);
      if (
        current.includes(AUDIT_TABLE) &&
        backup.includes(AUDIT_TABLE) &&
        columns(db, AUDIT_TABLE, "main").includes("id") &&
        columns(db, AUDIT_TABLE, "backup").includes("id")
      )
        report.auditEntriesAfter = count(
          db,
          `SELECT count(*) AS n FROM main.${audit} m WHERE NOT EXISTS (SELECT 1 FROM backup.${audit} b WHERE b."id" = m."id")`,
        );
      else if (current.includes(AUDIT_TABLE) && columns(db, AUDIT_TABLE).includes("at"))
        report.auditEntriesAfter = boundaryCast<{ n: number }>(
          db.prepare(`SELECT count(*) AS n FROM main.${audit} WHERE "at" > ?`).get(since),
          "host",
        ).n;
      return report;
    } finally {
      db.exec("DETACH DATABASE backup");
    }
  });
}
