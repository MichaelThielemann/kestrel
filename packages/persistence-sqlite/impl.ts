import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AtomicOutcome, AtomicScopeInfo, AtomicVerdict } from "@michaelthielemann/kestrel/atomic";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ModuleHealth } from "@michaelthielemann/kestrel/defineModule";
import { logWarn, silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { checkedIndexes, checkedRetiredFields, fieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/persistence";
import type { CollectionOptions, Document, FieldDefinition, FieldType, Filter, FindManyOptions, NewDocument, Page, PageWithoutTotal, Persistence, PersistenceError, Schema } from "@michaelthielemann/kestrel-contracts/persistence2";

import { reconcileIndexes } from "./indexes.ts";
import { incompatibleColumns, incompatibleError, warnSchemaDrift, type IncompatibleColumn, type TableColumn } from "./schemaDrift.ts";

export { incompatibleColumns, type IncompatibleColumn, type TableColumn };
export { declaredIndexName } from "./indexes.ts";
import { storageFaultOf, type StorageFault, type StorageFaultClass } from "./storageFault.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

export interface Config {
  file: string;
  busyTimeoutMs?: number | undefined;
  cacheSizeMiB?: number | undefined;
  acquireTimeoutMs?: number | undefined;
  scopeTimeoutMs?: number | undefined;
  reportStorageFaults?: boolean | undefined;
  restartOnStorageFault?: boolean | undefined;
  /**
   * What `ensureCollection` does with an existing column whose stored type SQLite compares as text while the field is
   * declared as a number or boolean, or the other way round: `"refuse"` (default) answers `CONFLICT` before it changes
   * the table; `"warn"` logs it and goes on, for a tool that reads a copy of the database with partial schemas.
   */
  incompatibleColumns?: "refuse" | "warn" | undefined;
}

type FaultReporter = (cause: unknown) => void;

const RESTART_CLASSES: ReadonlySet<StorageFaultClass> = new Set(["IOERR", "CORRUPT", "NOTADB"]);

class AcquireTimeout extends Error {}

class UnusableStore extends Error {
  constructor() {
    super("persistence/sqlite: the store is unusable after a failed rollback; restart the process");
  }
}

function unusableError(): PersistenceError {
  return failure("TRANSIENT", "persistence/sqlite: the store is unusable after a failed rollback; restart the process", {
    details: { reason: "a rollback failed and the connection's state can no longer be proven; the process must be restarted", retryAfterSeconds: 30 },
  });
}

interface ScopeStore {
  state: "open" | "committed" | "rolled-back";
}

type Row = Record<string, unknown>;
type SqlValue = string | number | null;
type Op = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "in" | "like";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPERATORS: Record<Op, string> = { eq: "=", ne: "!=", gt: ">", gte: ">=", lt: "<", lte: "<=", in: "IN", like: "LIKE" };

const STATEMENT_CACHE_LIMIT = 256;
/** The SQLite column type `ensureCollection` declares for each field type. */
export const COLUMN_TYPE: Readonly<Record<FieldType, string>> = { string: "TEXT", number: "REAL", boolean: "INTEGER", json: "TEXT" };

function quote(identifier: string, what: string): string {
  if (!IDENTIFIER.test(identifier)) throw new Error(`persistence/sqlite: invalid ${what} "${identifier}"`);
  return `"${identifier}"`;
}

export function persistenceFailure(cause: unknown): PersistenceError | null {
  if (cause instanceof UnusableStore) return unusableError();
  const errcode = isRecord(cause) && typeof cause.errcode === "number" ? cause.errcode : 0;
  const primary = errcode & 0xff;
  if (primary === 5 || primary === 6) return failure("TRANSIENT", "persistence/sqlite: database is busy", { cause, details: { retryAfterSeconds: 1 } });
  if (primary === 19 && cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
    const hit = /UNIQUE constraint failed: ([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)/.exec(cause.message);
    const details = hit ? { collection: hit[1], field: hit[2] } : undefined;
    return failure("CONFLICT", hit ? `persistence/sqlite: "${hit[1]}.${hit[2]}" must be unique` : cause.message, { cause, ...(details === undefined ? {} : { details }) });
  }
  return null;
}

function isSqliteError(cause: unknown): cause is Error & { errcode: number } {
  return cause instanceof Error && "errcode" in cause && typeof cause.errcode === "number";
}

function uniqueIndexName(collection: string, field: string): string {
  return `${collection}_${field}_unique`;
}

/** `acquireTimeoutMs` when the config sets it, otherwise `busyTimeoutMs` (or its own 5000 default) plus a 10 second margin. */
export function resolveAcquireTimeoutMs(config: Pick<Config, "acquireTimeoutMs" | "busyTimeoutMs">): number {
  return config.acquireTimeoutMs ?? (config.busyTimeoutMs ?? 5000) + 10000;
}

function runReporting<T>(fn: () => T, onFault: FaultReporter): Result<T, PersistenceError> {
  try {
    return ok(fn());
  } catch (cause) {
    onFault(cause);
    const error = persistenceFailure(cause);
    if (error === null) throw cause;
    return err(error);
  }
}

function scopeFailure(cause: unknown, phase: string, onFault?: FaultReporter): KestrelError {
  onFault?.(cause);
  return persistenceFailure(cause) ?? failure("INTERNAL", `persistence/sqlite: ${phase} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
}

function execOrFail(db: DatabaseSync, sql: string, phase: string, onFault?: FaultReporter): KestrelError | null {
  try {
    db.exec(sql);
    return null;
  } catch (cause) {
    return scopeFailure(cause, phase, onFault);
  }
}

function rollback(db: DatabaseSync): KestrelError | null {
  const rollbackError = execOrFail(db, "ROLLBACK", "rollback");
  if (rollbackError === null) return null;
  return db.isOpen && !db.isTransaction ? null : rollbackError;
}

export interface PersistenceSqlite extends Persistence {
  /** Routed through the same mutex as every other call: it waits for an open scope and holds the connection while it runs. */
  checkpoint(): Promise<void>;
  snapshot(file: string): Promise<void>;
  close(): void;
  /** Runs `body` inside `BEGIN IMMEDIATE` … `COMMIT`/`ROLLBACK`, holding the single connection for its duration. */
  scope(info: AtomicScopeInfo, body: () => Promise<AtomicVerdict>): Promise<AtomicOutcome>;
  /**
   * Synchronous, no I/O: `ok: false` with `restartRequired: true` once a `ROLLBACK` has failed while a transaction stayed open, or on a closed connection, so the connection's state is unprovable; never reports lock contention.
   * Unless `reportStorageFaults` is `false`, also `ok: false` for the rest of the process after a call failed with a full disk, an I/O error, a corrupt or foreign file or a read-only database; `restartRequired` is `true` for an I/O error or a corrupt or foreign file with `restartOnStorageFault`, `false` otherwise.
   */
  health(): ModuleHealth;
}

export interface PersistenceSqliteDeps {
  logger?: Logger;
}

export function createPersistenceSqlite(config: Config, deps: PersistenceSqliteDeps = {}): PersistenceSqlite {
  const logger = deps.logger ?? silentLogger;
  if (config.file !== ":memory:") mkdirSync(dirname(config.file), { recursive: true });
  const db = new DatabaseSync(config.file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`PRAGMA busy_timeout = ${Math.trunc(config.busyTimeoutMs ?? 5000)}`);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA synchronous = NORMAL");
  if (config.cacheSizeMiB !== undefined) db.exec(`PRAGMA cache_size = -${Math.trunc(config.cacheSizeMiB) * 1024}`);
  const schemas = new Map<string, Record<string, FieldDefinition>>();
  const acquireTimeoutMs = resolveAcquireTimeoutMs(config);
  const defaultScopeTimeoutMs = config.scopeTimeoutMs ?? 5000;
  const busyTimeoutMs = config.busyTimeoutMs ?? 5000;
  if (acquireTimeoutMs <= defaultScopeTimeoutMs + busyTimeoutMs) {
    logWarn(
      logger,
      "persistence/sqlite: acquireTimeoutMs does not exceed scopeTimeoutMs + busyTimeoutMs, so a call queued behind one group, whose BEGIN may first wait busyTimeoutMs for another connection, can answer TRANSIENT while that group still holds the connection",
      { acquireTimeoutMs, scopeTimeoutMs: defaultScopeTimeoutMs, busyTimeoutMs },
    );
  }
  const als = new AsyncLocalStorage<ScopeStore>();
  let unusable = false;
  let storageFault: StorageFault | null = null;
  const noteFault: FaultReporter = (cause) => {
    storageFault ??= storageFaultOf(cause);
  };
  const run = <T>(fn: () => T): Result<T, PersistenceError> => runReporting(fn, noteFault);

  const statements = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    const cached = statements.get(sql);
    if (cached !== undefined) {
      statements.delete(sql);
      statements.set(sql, cached);
      return cached;
    }
    const statement = db.prepare(sql);
    statements.set(sql, statement);
    if (statements.size > STATEMENT_CACHE_LIMIT) {
      const oldest = statements.keys().next();
      if (!oldest.done) statements.delete(oldest.value);
    }
    return statement;
  };

  let tail: Promise<void> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T> | T, acquireMs?: number): Promise<T> => {
    let turn: "waiting" | "started" | "abandoned" = "waiting";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const handOff = (): Promise<T> | T => {
      if (turn === "abandoned") return Promise.reject(new AcquireTimeout());
      turn = "started";
      clearTimeout(timer);
      return fn();
    };
    const run = tail.then(handOff, handOff);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    if (acquireMs === undefined) return run;
    const abandoned = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        turn = "abandoned";
        reject(new AcquireTimeout());
      }, acquireMs);
      timer.unref?.();
    });
    return Promise.race([run, abandoned]);
  };
  const timedOutWaiting = (): PersistenceError => failure("TRANSIENT", "persistence/sqlite: timed out waiting for the connection");

  const routed = <T>(collection: string, fn: () => Result<T, PersistenceError> | Promise<Result<T, PersistenceError>>): Promise<Result<T, PersistenceError>> => {
    const store = als.getStore();
    if (store?.state === "rolled-back") {
      throw new Error(`persistence/sqlite: the atomic scope was rolled back; this call was not executed (collection "${collection}")`);
    }
    if (store?.state === "open") return Promise.resolve(fn());
    if (unusable) return Promise.resolve(err(unusableError()));
    if (store?.state === "committed") logWarn(logger, "persistence/sqlite: call after the atomic scope committed", { collection });
    return enqueue(() => (unusable ? err(unusableError()) : fn()), acquireTimeoutMs).catch((cause: unknown) => {
      if (cause instanceof AcquireTimeout) return err(timedOutWaiting());
      throw cause;
    });
  };
  const commitFailure = (): PersistenceError | null => {
    try {
      db.exec("COMMIT");
      return null;
    } catch (cause) {
      if (!isSqliteError(cause)) throw cause;
      noteFault(cause);
      return persistenceFailure(cause) ?? failure("TRANSIENT", `persistence/sqlite: commit failed: ${cause.message}`, { cause });
    }
  };
  const rollbackOrFail = (): PersistenceError | null => {
    const rollbackError = rollback(db);
    if (rollbackError === null) return null;
    unusable = true;
    logger.error("persistence/sqlite: rollback failed; the store is now unusable", { cause: rollbackError });
    return unusableError();
  };

  const schemaOf = (collection: string): Record<string, FieldDefinition> => {
    const schema = schemas.get(collection);
    if (!schema) throw new Error(`persistence/sqlite: unknown collection "${collection}" (call ensureCollection first)`);
    return schema;
  };
  const fieldType = (collection: string, field: string): FieldType | "id" => {
    if (field === "id") return "id";
    const schema = schemaOf(collection);
    const def = Object.hasOwn(schema, field) ? schema[field] : undefined;
    if (!def) throw new Error(`persistence/sqlite: unknown field "${field}" in collection "${collection}"`);
    return def.type;
  };

  const encode = (type: FieldType | "id", value: unknown): SqlValue => {
    if (value === null || value === undefined) return null;
    switch (type) {
      case "id":
      case "string":
        if (typeof value === "string") return value;
        if (typeof value === "number" || typeof value === "boolean") return String(value);
        throw new Error(`persistence/sqlite: expected a string, got ${typeof value}`);
      case "number":
        return Number(value);
      case "boolean":
        return value ? 1 : 0;
      case "json":
        return JSON.stringify(value);
    }
  };
  const decode = <T extends Document>(collection: string, row: Row): T => {
    const out: Row = { id: row.id };
    for (const [field, { type }] of Object.entries(schemaOf(collection))) {
      const v = row[field];
      if (v === null || v === undefined) out[field] = null;
      else if (type === "boolean") out[field] = v === 1;
      else if (type === "json") out[field] = JSON.parse(boundaryCast<string>(v, "host")) as unknown;
      else out[field] = v;
    }
    return boundaryCast<T>(out, "host");
  };

  const where = (collection: string, filter: Filter): { sql: string; params: SqlValue[] } => {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    for (const [field, expected] of Object.entries(filter)) {
      const type = fieldType(collection, field);
      const column = quote(field, "field");
      const condition = isCondition(expected) ? expected : { eq: expected };
      for (const [op, value] of Object.entries(condition)) {
        if (op === "in") {
          const list = Array.isArray(value) ? value : [];
          if (list.length === 0) {
            clauses.push("0");
            continue;
          }
          clauses.push(`${column} IN (${list.map(() => "?").join(", ")})`);
          params.push(...list.map((v) => encode(type, v)));
        } else if ((op === "eq" || op === "ne") && (value === null || value === undefined)) {
          clauses.push(`${column} IS ${op === "eq" ? "" : "NOT "}NULL`);
        } else {
          clauses.push(`${column} ${isOperator(op) ? OPERATORS[op] : op} ?`);
          params.push(encode(op === "like" ? "string" : type, value));
        }
      }
    }
    return { sql: clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`, params };
  };

  const selectById = (collection: string, id: string): Result<Document | null, PersistenceError> => {
    const row = run(() => prepare(`SELECT * FROM ${quote(collection, "collection")} WHERE "id" = ?`).get(id) as Row | undefined);
    if (isErr(row)) return row;
    return ok(row.value ? decode<Document>(collection, row.value) : null);
  };

  const insert = (collection: string, data: NewDocument<Document>): Result<Document, PersistenceError> => {
    const schema = schemaOf(collection);
    const { id: givenId, ...fields } = data;
    for (const field of Object.keys(fields)) fieldType(collection, field);
    const id = givenId ?? randomUUID();
    const columns = ["id", ...Object.keys(schema)];
    const values: SqlValue[] = [id, ...Object.entries(schema).map(([f, def]) => encode(def.type, Object.hasOwn(fields, f) ? fields[f] : undefined))];
    const inserted = run(() => prepare(`INSERT INTO ${quote(collection, "collection")} (${columns.map((c) => quote(c, "field")).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...values));
    if (isErr(inserted)) {
      if (inserted.error.code !== "CONFLICT" || inserted.error.details?.field !== "id") return inserted;
      return err(failure("CONFLICT", `persistence/sqlite: "${collection}/${id}" already exists`, { cause: inserted.error.cause }));
    }
    const row = selectById(collection, id);
    if (isErr(row)) return row;
    return ok(boundaryCast<Document>(row.value, "host"));
  };

  const setClause = (collection: string, patch: Row): { sql: string; params: SqlValue[] } => {
    const entries = Object.entries(patch).filter(([field]) => field !== "id");
    if (entries.length === 0) return { sql: "", params: [] };
    return {
      sql: entries.map(([field]) => `${quote(field, "field")} = ?`).join(", "),
      params: entries.map(([field, value]) => encode(fieldType(collection, field), value)),
    };
  };

  const insertAll = <T extends Document>(collection: string, data: NewDocument<T>[]): Result<T[], PersistenceError> => {
    const out: T[] = [];
    for (const d of data) {
      const created = insert(collection, d);
      if (isErr(created)) return created;
      out.push(boundaryCast<T>(created.value, "host"));
    }
    return ok(out);
  };

  const runScope = async (info: AtomicScopeInfo, body: () => Promise<AtomicVerdict>): Promise<AtomicOutcome> => {
    if (unusable) return { kind: "failed", phase: "begin", error: unusableError() };
    const beginError = execOrFail(db, "BEGIN IMMEDIATE", "begin", noteFault);
    if (beginError) return { kind: "failed", phase: "begin", error: beginError };

    const store: ScopeStore = { state: "open" };
    let timedOut = false;
    const timer = new Promise<"rollback">((resolve) => {
      const t = setTimeout(() => {
        timedOut = true;
        resolve("rollback");
      }, defaultScopeTimeoutMs);
      t.unref?.();
    });
    let verdict: AtomicVerdict;
    let thrown: unknown;
    let didThrow = false;
    try {
      verdict = await Promise.race([als.run(store, body), timer]);
    } catch (caught) {
      didThrow = true;
      thrown = caught;
      verdict = "rollback";
    }

    if (verdict === "commit") {
      const commitError = execOrFail(db, "COMMIT", "commit", noteFault);
      if (commitError === null) {
        store.state = "committed";
        return { kind: "settled", verdict: "commit" };
      }
      const rollbackError = rollback(db);
      store.state = "rolled-back";
      if (rollbackError) {
        unusable = true;
        logger.error("persistence/sqlite: rollback after a failed commit also failed; the store is now unusable", { cause: rollbackError, original: commitError });
        return { kind: "failed", phase: "rollback", error: failure("INTERNAL", "persistence/sqlite: rollback after a failed commit also failed", { cause: rollbackError }), original: commitError };
      }
      return { kind: "failed", phase: "commit", error: commitError };
    }

    const rollbackError = rollback(db);
    store.state = "rolled-back";
    if (rollbackError) {
      unusable = true;
      logger.error("persistence/sqlite: rollback failed; the store is now unusable", { cause: rollbackError });
      return { kind: "failed", phase: "rollback", error: failure("INTERNAL", "persistence/sqlite: rollback failed", { cause: rollbackError }) };
    }
    if (timedOut) return { kind: "failed", phase: "timeout", error: failure("TRANSIENT", "persistence/sqlite: atomic scope timed out", { details: { reason: "scope-timeout", pipeline: info.pipeline } }) };
    if (didThrow) throw thrown;
    return { kind: "settled", verdict: "rollback" };
  };

  const scope = async (info: AtomicScopeInfo, body: () => Promise<AtomicVerdict>): Promise<AtomicOutcome> => {
    if (unusable) return { kind: "failed", phase: "begin", error: unusableError() };
    if (als.getStore() !== undefined) {
      return { kind: "failed", phase: "begin", error: failure("INTERNAL", "persistence/sqlite: an atomic scope is already open in this call chain") };
    }
    return enqueue(() => runScope(info, body), acquireTimeoutMs).catch((cause: unknown): AtomicOutcome => {
      if (cause instanceof AcquireTimeout) return { kind: "failed", phase: "begin", error: timedOutWaiting() };
      throw cause;
    });
  };

  const whenUsable = (fn: () => void) => (): void => {
    if (unusable) throw new UnusableStore();
    fn();
  };

  function findMany<T extends Document>(collection: string, filter: Filter, options: FindManyOptions & { withTotal: true }): Promise<Result<Page<T>, PersistenceError>>;
  function findMany<T extends Document>(collection: string, filter: Filter, options?: FindManyOptions & { withTotal?: false | undefined }): Promise<Result<PageWithoutTotal<T>, PersistenceError>>;
  function findMany<T extends Document>(collection: string, filter: Filter, options?: FindManyOptions): Promise<Result<PageWithoutTotal<T> & { total?: number }, PersistenceError>>;
  async function findMany<T extends Document>(collection: string, filter: Filter, options: FindManyOptions = {}): Promise<Result<PageWithoutTotal<T> & { total?: number }, PersistenceError>> {
    return routed(collection, () => {
      const table = quote(collection, "collection");
      const w = where(collection, filter);
      const order = Object.entries(options.sort ?? {}).map(([field, dir]) => {
        fieldType(collection, field);
        return `${quote(field, "field")} ${dir === "desc" ? "DESC" : "ASC"}`;
      });
      const params = [...w.params];
      let sql = `SELECT * FROM ${table}${w.sql}`;
      if (order.length > 0) sql += ` ORDER BY ${order.join(", ")}`;
      if (options.limit !== undefined || options.offset !== undefined) {
        sql += " LIMIT ? OFFSET ?";
        params.push(options.limit ?? -1, options.offset ?? 0);
      }
      return run(() => {
        const rows = prepare(sql).all(...params) as Row[];
        const items = rows.map((r) => decode<T>(collection, r));
        if (options.withTotal !== true) return { items };
        const whole = (options.offset ?? 0) === 0 && (options.limit === undefined || rows.length < options.limit);
        const total = whole ? rows.length : boundaryCast<{ n: number }>(prepare(`SELECT COUNT(*) AS n FROM ${table}${w.sql}`).get(...w.params), "host").n;
        return { items, total };
      });
    });
  }

  return {
    checkpoint() {
      const run = () => {
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch (cause) {
          noteFault(cause);
          throw cause;
        }
      };
      const store = als.getStore();
      if (store?.state === "open") {
        run();
        return Promise.resolve();
      }
      if (unusable) return Promise.reject(new UnusableStore());
      return enqueue(whenUsable(run));
    },
    snapshot(file) {
      const run = () => {
        try {
          mkdirSync(dirname(file), { recursive: true });
          rmSync(file, { force: true });
          db.prepare("VACUUM INTO ?").run(file);
        } catch (cause) {
          if (storageFaultOf(cause)?.class !== "FULL") noteFault(cause);
          throw cause;
        }
      };
      const store = als.getStore();
      if (store?.state === "open") {
        run();
        return Promise.resolve();
      }
      if (unusable) return Promise.reject(new UnusableStore());
      return enqueue(whenUsable(run));
    },
    close() {
      statements.clear();
      db.close();
    },
    scope,
    health(): ModuleHealth {
      if (unusable) return { ok: false, reason: "persistence/sqlite: the store is unusable after a failed rollback", restartRequired: true };
      if (config.reportStorageFaults !== false && storageFault !== null) {
        const restartRequired = config.restartOnStorageFault === true && RESTART_CLASSES.has(storageFault.class);
        return { ok: false, reason: `persistence/sqlite: storage fault ${storageFault.class}: ${storageFault.message}`, restartRequired };
      }
      return { ok: true };
    },

    async ensureCollection(name: string, schema: Schema, options?: CollectionOptions) {
      if (als.getStore()?.state === "open") throw new Error("persistence/sqlite: ensureCollection must not run inside an atomic scope");
      return routed(name, () => {
        const table = quote(name, "collection");
        const declared = checkedIndexes("persistence/sqlite", name, schema, options?.indexes);
        const retired = checkedRetiredFields("persistence/sqlite", name, schema, options?.retiredFields);
        const definitions: Record<string, FieldDefinition> = {};
        for (const [field, raw] of Object.entries(schema)) {
          if (field === "id") throw new Error(`persistence/sqlite: field "id" is implicit in collection "${name}"`);
          quote(field, "field");
          definitions[field] = fieldDefinition(raw);
        }
        const columns = Object.entries(definitions).map(([f, { type }]) => `${quote(f, "field")} ${COLUMN_TYPE[type]}`);
        let refused: IncompatibleColumn[] = [];
        const created = run(() => {
          db.exec(`CREATE TABLE IF NOT EXISTS ${table} ("id" TEXT PRIMARY KEY${columns.map((c) => `, ${c}`).join("")})`);
          const existing = boundaryCast<TableColumn[]>(db.prepare(`PRAGMA table_info(${table})`).all(), "host");
          if (config.incompatibleColumns !== "warn") refused = incompatibleColumns(definitions, existing, COLUMN_TYPE);
          if (refused.length > 0) return;
          const existingNames = new Set(existing.map((c) => c.name));
          for (const [field, { type }] of Object.entries(definitions)) {
            if (!existingNames.has(field)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${quote(field, "field")} ${COLUMN_TYPE[type]}`);
          }
          warnSchemaDrift(db, logger, name, table, definitions, existing, COLUMN_TYPE, retired);
          const indexes = new Set(boundaryCast<Array<{ name: string }>>(db.prepare(`PRAGMA index_list(${table})`).all(), "host").map((i) => i.name));
          for (const [field, { unique }] of Object.entries(definitions)) {
            const index = uniqueIndexName(name, field);
            if (unique) {
              const duplicate = boundaryCast<{ value: SqlValue; n: number } | undefined>(db.prepare(`SELECT ${quote(field, "field")} AS value, COUNT(*) AS n FROM ${table} WHERE ${quote(field, "field")} IS NOT NULL GROUP BY ${quote(field, "field")} HAVING n > 1 LIMIT 1`).get(), "host");
              if (duplicate) throw new Error(`persistence/sqlite: cannot make "${name}.${field}" unique: value ${JSON.stringify(duplicate.value)} is stored ${duplicate.n} times`);
              db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${quote(index, "index")} ON ${table} (${quote(field, "field")})`);
            } else if (indexes.has(index)) {
              db.exec(`DROP INDEX ${quote(index, "index")}`);
            }
          }
          if (declared !== null) reconcileIndexes(db, logger, name, table, definitions, declared);
        });
        statements.clear();
        if (isErr(created)) return created;
        if (refused.length > 0) return err(incompatibleError(name, refused));
        schemas.set(name, definitions);
        return ok();
      });
    },

    async createOne<T extends Document>(collection: string, data: NewDocument<T>): Promise<Result<T, PersistenceError>> {
      return routed(collection, () => {
        const created = insert(collection, data);
        if (isErr(created)) return created;
        return ok(boundaryCast<T>(created.value, "host"));
      });
    },

    async createMany<T extends Document>(collection: string, data: NewDocument<T>[]): Promise<Result<T[], PersistenceError>> {
      return routed(collection, () => {
        if (als.getStore()?.state === "open") return insertAll<T>(collection, data);
        const begun = run(() => db.exec("BEGIN IMMEDIATE"));
        if (isErr(begun)) return begun;
        let failed: PersistenceError;
        try {
          const out = insertAll<T>(collection, data);
          if (isErr(out)) {
            failed = out.error;
          } else {
            const commitError = commitFailure();
            if (commitError === null) return out;
            failed = commitError;
          }
        } catch (cause) {
          rollbackOrFail();
          throw cause;
        }
        return err(rollbackOrFail() ?? failed);
      });
    },

    async findOne<T extends Document>(collection: string, filter: Filter): Promise<Result<T | null, PersistenceError>> {
      return routed(collection, () => {
        const w = where(collection, filter);
        const row = run(() => prepare(`SELECT * FROM ${quote(collection, "collection")}${w.sql} LIMIT 1`).get(...w.params) as Row | undefined);
        if (isErr(row)) return row;
        return ok(row.value ? decode<T>(collection, row.value) : null);
      });
    },

    findMany,

    async count(collection, filter) {
      return routed(collection, () => {
        const w = where(collection, filter);
        return run(() => boundaryCast<{ n: number }>(prepare(`SELECT COUNT(*) AS n FROM ${quote(collection, "collection")}${w.sql}`).get(...w.params), "host").n);
      });
    },

    async updateOne<T extends Document>(collection: string, id: string, patch: Partial<Omit<T, "id">>): Promise<Result<T, PersistenceError>> {
      return routed(collection, () => {
        const set = setClause(collection, patch);
        if (set.sql !== "") {
          const updated = run(() => prepare(`UPDATE ${quote(collection, "collection")} SET ${set.sql} WHERE "id" = ?`).run(...set.params, id));
          if (isErr(updated)) return updated;
        }
        const doc = selectById(collection, id);
        if (isErr(doc)) return doc;
        if (doc.value === null) return err(failure("NOT_FOUND", `persistence/sqlite: "${collection}/${id}" does not exist`));
        return ok(boundaryCast<T>(doc.value, "host"));
      });
    },

    async updateMany(collection, filter, patch) {
      return routed(collection, () => {
        const set = setClause(collection, patch);
        if (set.sql === "") return ok(0);
        const w = where(collection, filter);
        return run(() => Number(prepare(`UPDATE ${quote(collection, "collection")} SET ${set.sql}${w.sql}`).run(...set.params, ...w.params).changes));
      });
    },

    async deleteOne(collection, id) {
      return routed(collection, () => {
        const deleted = run(() => prepare(`DELETE FROM ${quote(collection, "collection")} WHERE "id" = ?`).run(id));
        if (isErr(deleted)) return deleted;
        return ok();
      });
    },

    async deleteMany(collection, filter) {
      return routed(collection, () => {
        const w = where(collection, filter);
        return run(() => Number(prepare(`DELETE FROM ${quote(collection, "collection")}${w.sql}`).run(...w.params).changes));
      });
    },
  };
}

function isOperator(key: string): key is Op {
  return Object.hasOwn(OPERATORS, key);
}

function isCondition(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] !== undefined && isOperator(keys[0]);
}
