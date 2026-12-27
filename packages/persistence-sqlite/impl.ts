import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { StatementSync } from "node:sqlite";
import type { AtomicOutcome, AtomicScopeInfo, AtomicVerdict } from "@michaelthielemann/kestrel/atomic";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ModuleHealth, ModuleUsage } from "@michaelthielemann/kestrel/defineModule";
import { logWarn, silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { createDirectorySync } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import {
  createDatabaseFile,
  discardFile,
  recreatePrivateFile,
} from "@michaelthielemann/kestrel-contracts/helpers/private-file";
import {
  checkedIndexes,
  checkedRetiredFields,
  fieldDefinition,
  unstorableText,
} from "@michaelthielemann/kestrel-contracts/helpers/persistence";
import { STORAGE_REASONS, type StorageReason } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { openWalDatabase } from "@michaelthielemann/kestrel-contracts/helpers/wal-database";
import type {
  CollectionOptions,
  Document,
  FieldDefinition,
  FieldType,
  Filter,
  FindManyOptions,
  NewDocument,
  Page,
  PageWithoutTotal,
  Persistence,
  PersistenceError,
  Schema,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import { addMissingColumns, columnsOf } from "./columns.ts";
import {
  beginGroup,
  commitGroup,
  commitOwn,
  groupTimedOut,
  groupUnusable,
  rollback,
  ROLLBACK_LEFT_UNUSABLE,
  rollbackData,
  runReporting,
  waitedTooLong,
  type FaultReporter,
} from "./failures.ts";
import { quote, uniqueIndexName } from "./identifiers.ts";
import { reconcileIndexes } from "./indexes.ts";
import { Meter } from "./meter.ts";
import { isCondition, isOperator, OPERATORS } from "./operators.ts";
import { refusalsOf, StoreRefused, unusableError } from "./refusal.ts";
import {
  incompatibleColumns,
  incompatibleError,
  warnSchemaDrift,
  type IncompatibleColumn,
  type TableColumn,
} from "./schemaDrift.ts";
import { RESTART_REASONS, storageFaultOf } from "./storageFault.ts";
import { undeclaredCalls } from "./undeclared.ts";

export { incompatibleColumns, type IncompatibleColumn, type TableColumn };
export { persistenceFailure } from "./failures.ts";
export { declaredIndexName } from "./indexes.ts";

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

class AcquireTimeout extends Error {}

interface ScopeStore {
  state: "open" | "committed" | "rolled-back";
}

type Row = Record<string, unknown>;
type SqlValue = string | number | null;

const STATEMENT_CACHE_LIMIT = 256;
/** The SQLite column type `ensureCollection` declares for each field type. */
export const COLUMN_TYPE: Readonly<Record<FieldType, string>> = {
  string: "TEXT",
  number: "REAL",
  boolean: "INTEGER",
  json: "TEXT",
};

/** `acquireTimeoutMs` when the config sets it, otherwise `busyTimeoutMs` (or its own 5000 default) plus a 10 second margin. */
export function resolveAcquireTimeoutMs(config: Pick<Config, "acquireTimeoutMs" | "busyTimeoutMs">): number {
  return config.acquireTimeoutMs ?? (config.busyTimeoutMs ?? 5000) + 10000;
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
  /**
   * `busyMs` is the time from the start of a call's turn to its end, so it holds building the statement and decoding the rows;
   * `BEGIN`, `COMMIT`, `ROLLBACK`, `checkpoint()` and `snapshot()` count too. `waits` counts every call outside a group.
   */
  usage(): ModuleUsage;
}

export interface PersistenceSqliteDeps {
  logger?: Logger;
  /** Milliseconds that never go back, for `usage()`; `performance.now` by default. */
  now?: () => number;
}

export function createPersistenceSqlite(config: Config, deps: PersistenceSqliteDeps = {}): PersistenceSqlite {
  const logger = deps.logger ?? silentLogger;
  if (config.file !== ":memory:") createDirectorySync(dirname(config.file));
  createDatabaseFile(config.file);
  const busyTimeoutMs = config.busyTimeoutMs ?? 5000;
  const db = openWalDatabase(config.file, {
    module: "persistence/sqlite",
    waitMs: busyTimeoutMs,
    statementWaitMs: busyTimeoutMs,
    setting: "busyTimeoutMs",
  });
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA synchronous = NORMAL");
  if (config.cacheSizeMiB !== undefined) db.exec(`PRAGMA cache_size = -${Math.trunc(config.cacheSizeMiB) * 1024}`);
  const schemas = new Map<string, Record<string, FieldDefinition>>();
  const acquireTimeoutMs = resolveAcquireTimeoutMs(config);
  const defaultScopeTimeoutMs = config.scopeTimeoutMs ?? 5000;
  if (acquireTimeoutMs <= defaultScopeTimeoutMs + busyTimeoutMs) {
    logWarn(
      logger,
      "persistence/sqlite: acquireTimeoutMs does not exceed scopeTimeoutMs + busyTimeoutMs, so a call queued behind one group, whose BEGIN may first wait busyTimeoutMs for another connection, can answer TRANSIENT while that group still holds the connection",
      { acquireTimeoutMs, scopeTimeoutMs: defaultScopeTimeoutMs, busyTimeoutMs },
    );
  }
  const als = new AsyncLocalStorage<ScopeStore>();
  const meter = new Meter(deps.now);
  let unusable = false;
  const refusal = refusalsOf(config.file, () => unusable);
  let storageFault: StorageReason | null = null;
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

  const routed = <T>(
    collection: string,
    fn: () => Result<T, PersistenceError>,
    reads = false,
  ): Promise<Result<T, PersistenceError>> => {
    const store = als.getStore();
    if (store?.state === "rolled-back") {
      throw new Error(
        `persistence/sqlite: the atomic scope was rolled back; this call was not executed (collection "${collection}")`,
      );
    }
    if (store?.state === "open") return Promise.resolve(meter.busy(fn));
    const refused = refusal(reads);
    if (refused !== null) return Promise.resolve(err(refused));
    if (store?.state === "committed")
      logWarn(
        logger,
        "persistence/sqlite: call after the atomic scope committed; it runs on its own, so the group is stored even if this call fails",
        { collection, hint: "await the call inside its step" },
      );
    const queued = meter.now();
    const turn = (): Result<T, PersistenceError> => {
      const late = refusal(reads);
      return late === null ? fn() : err(late);
    };
    return enqueue(() => meter.turn(queued, turn), acquireTimeoutMs).catch((cause: unknown) => {
      if (!(cause instanceof AcquireTimeout)) throw cause;
      meter.gaveUp(queued);
      return err(waitedTooLong(acquireTimeoutMs));
    });
  };
  const rollbackOrFail = (): PersistenceError | null => {
    const rollbackError = rollback(db);
    if (rollbackError === null) return null;
    unusable = true;
    logger.error(ROLLBACK_LEFT_UNUSABLE, rollbackData(rollbackError));
    return unusableError();
  };

  const schemaOf = (collection: string): Record<string, FieldDefinition> => {
    const schema = schemas.get(collection);
    if (!schema)
      throw new Error(`persistence/sqlite: unknown collection "${collection}" (call ensureCollection first)`);
    return schema;
  };
  const fieldType = (collection: string, field: string): FieldType | "id" => {
    if (field === "id") return "id";
    const schema = schemaOf(collection);
    const def = Object.hasOwn(schema, field) ? schema[field] : undefined;
    if (!def) throw new Error(`persistence/sqlite: unknown field "${field}" in collection "${collection}"`);
    return def.type;
  };

  const writing = <T>(
    collection: string,
    documents: readonly Row[],
    write: () => Result<T, PersistenceError>,
  ): Promise<Result<T, PersistenceError>> =>
    routed(collection, () => {
      const refused = unstorableText("persistence/sqlite", collection, schemaOf(collection), documents);
      return refused === null ? write() : err(refused);
    });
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
    const row = run(
      () => prepare(`SELECT * FROM ${quote(collection, "collection")} WHERE "id" = ?`).get(id) as Row | undefined,
    );
    if (isErr(row)) return row;
    return ok(row.value ? decode<Document>(collection, row.value) : null);
  };

  const insert = (collection: string, data: NewDocument<Document>): Result<Document, PersistenceError> => {
    const schema = schemaOf(collection);
    const { id: givenId, ...fields } = data;
    for (const field of Object.keys(fields)) fieldType(collection, field);
    const id = givenId ?? randomUUID();
    const columns = ["id", ...Object.keys(schema)];
    const values: SqlValue[] = [
      id,
      ...Object.entries(schema).map(([f, def]) => encode(def.type, Object.hasOwn(fields, f) ? fields[f] : undefined)),
    ];
    const inserted = run(() =>
      prepare(
        `INSERT INTO ${quote(collection, "collection")} (${columns.map((c) => quote(c, "field")).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...values),
    );
    if (isErr(inserted)) {
      if (inserted.error.code !== "CONFLICT" || inserted.error.details?.field !== "id") return inserted;
      return err(
        failure("CONFLICT", `persistence/sqlite: "${collection}/${id}" already exists`, {
          cause: inserted.error.cause,
        }),
      );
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
    const refused = refusal();
    if (refused !== null) return { kind: "failed", phase: "begin", error: refused };
    const beginError = meter.busy(() => beginGroup(db, noteFault));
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
      const commitError = meter.busy(() => commitGroup(db, noteFault));
      if (commitError === null) {
        store.state = "committed";
        return { kind: "settled", verdict: "commit" };
      }
      const rollbackError = meter.busy(() => rollback(db));
      store.state = "rolled-back";
      if (rollbackError) {
        unusable = true;
        logger.error(ROLLBACK_LEFT_UNUSABLE, rollbackData(rollbackError, commitError));
        return { kind: "failed", phase: "rollback", error: groupUnusable(rollbackError), original: commitError };
      }
      return { kind: "failed", phase: "commit", error: commitError };
    }

    const rollbackError = meter.busy(() => rollback(db));
    store.state = "rolled-back";
    if (rollbackError) {
      unusable = true;
      logger.error(ROLLBACK_LEFT_UNUSABLE, rollbackData(rollbackError));
      return { kind: "failed", phase: "rollback", error: groupUnusable(rollbackError) };
    }
    if (timedOut)
      return { kind: "failed", phase: "timeout", error: groupTimedOut(info.pipeline, defaultScopeTimeoutMs) };
    if (didThrow) throw thrown;
    return { kind: "settled", verdict: "rollback" };
  };

  const scope = async (info: AtomicScopeInfo, body: () => Promise<AtomicVerdict>): Promise<AtomicOutcome> => {
    const refused = refusal();
    if (refused !== null) return { kind: "failed", phase: "begin", error: refused };
    if (als.getStore() !== undefined) {
      return {
        kind: "failed",
        phase: "begin",
        error: failure("INTERNAL", "persistence/sqlite: an atomic scope is already open in this call chain"),
      };
    }
    return enqueue(() => runScope(info, body), acquireTimeoutMs).catch((cause: unknown): AtomicOutcome => {
      if (cause instanceof AcquireTimeout)
        return { kind: "failed", phase: "begin", error: waitedTooLong(acquireTimeoutMs) };
      throw cause;
    });
  };

  const maintain = (work: () => void): Promise<void> => {
    if (als.getStore()?.state === "open") {
      meter.busy(work);
      return Promise.resolve();
    }
    const refused = refusal();
    if (refused !== null) return Promise.reject(new StoreRefused(refused));
    const queued = meter.now();
    const turn = (): void => {
      const late = refusal();
      if (late !== null) throw new StoreRefused(late);
      work();
    };
    return enqueue(() => meter.turn(queued, turn));
  };

  function findMany<T extends Document>(
    collection: string,
    filter: Filter,
    options: FindManyOptions & { withTotal: true },
  ): Promise<Result<Page<T>, PersistenceError>>;
  function findMany<T extends Document>(
    collection: string,
    filter: Filter,
    options?: FindManyOptions & { withTotal?: false | undefined },
  ): Promise<Result<PageWithoutTotal<T>, PersistenceError>>;
  function findMany<T extends Document>(
    collection: string,
    filter: Filter,
    options?: FindManyOptions,
  ): Promise<Result<PageWithoutTotal<T> & { total?: number }, PersistenceError>>;
  async function findMany<T extends Document>(
    collection: string,
    filter: Filter,
    options: FindManyOptions = {},
  ): Promise<Result<PageWithoutTotal<T> & { total?: number }, PersistenceError>> {
    return routed(
      collection,
      () => {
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
          const total = whole
            ? rows.length
            : boundaryCast<{ n: number }>(
                prepare(`SELECT COUNT(*) AS n FROM ${table}${w.sql}`).get(...w.params),
                "host",
              ).n;
          return { items, total };
        });
      },
      true,
    );
  }

  return {
    checkpoint: () =>
      maintain(() => {
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch (cause) {
          noteFault(cause);
          throw cause;
        }
      }),
    snapshot: (file) =>
      maintain(() => {
        try {
          createDirectorySync(dirname(file));
          recreatePrivateFile(file);
          db.prepare("VACUUM INTO ?").run(file);
        } catch (cause) {
          discardFile(file);
          if (storageFaultOf(cause) !== "storage-full") noteFault(cause);
          throw cause;
        }
      }),
    usage: () => meter.usage(),
    close() {
      statements.clear();
      db.close();
    },
    scope,
    health(): ModuleHealth {
      if (unusable)
        return {
          ok: false,
          reason: "persistence/sqlite: the store is unusable after a failed rollback",
          restartRequired: true,
        };
      if (config.reportStorageFaults !== false && storageFault !== null) {
        const restartRequired = config.restartOnStorageFault === true && RESTART_REASONS.has(storageFault);
        return {
          ok: false,
          reason: `persistence/sqlite: storage fault ${storageFault}: ${STORAGE_REASONS[storageFault].text}`,
          restartRequired,
        };
      }
      return { ok: true };
    },

    async ensureCollection(name: string, schema: Schema, options?: CollectionOptions) {
      if (als.getStore()?.state === "open")
        throw new Error("persistence/sqlite: ensureCollection must not run inside an atomic scope");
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
          db.exec(
            `CREATE TABLE IF NOT EXISTS ${table} ("id" TEXT PRIMARY KEY${columns.map((c) => `, ${c}`).join("")})`,
          );
          let existing: TableColumn[] = [];
          for (
            let changed = true;
            changed;
            changed = addMissingColumns(db, table, definitions, existing, COLUMN_TYPE)
          ) {
            existing = columnsOf(db, table);
            if (config.incompatibleColumns !== "warn")
              refused = incompatibleColumns(definitions, existing, COLUMN_TYPE);
            if (refused.length > 0) return;
          }
          warnSchemaDrift(db, logger, name, table, definitions, existing, COLUMN_TYPE, retired);
          const indexes = new Set(
            boundaryCast<Array<{ name: string }>>(db.prepare(`PRAGMA index_list(${table})`).all(), "host").map(
              (i) => i.name,
            ),
          );
          for (const [field, { unique }] of Object.entries(definitions)) {
            const index = uniqueIndexName(name, field);
            if (unique) {
              const duplicate = boundaryCast<{ value: SqlValue; n: number } | undefined>(
                db
                  .prepare(
                    `SELECT ${quote(field, "field")} AS value, COUNT(*) AS n FROM ${table} WHERE ${quote(field, "field")} IS NOT NULL GROUP BY ${quote(field, "field")} HAVING n > 1 LIMIT 1`,
                  )
                  .get(),
                "host",
              );
              if (duplicate)
                throw new Error(
                  `persistence/sqlite: cannot make "${name}.${field}" unique: value ${JSON.stringify(duplicate.value)} is stored ${duplicate.n} times`,
                );
              db.exec(
                `CREATE UNIQUE INDEX IF NOT EXISTS ${quote(index, "index")} ON ${table} (${quote(field, "field")})`,
              );
            } else if (indexes.has(index)) {
              db.exec(`DROP INDEX IF EXISTS ${quote(index, "index")}`);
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

    async createOne<T extends Document>(
      collection: string,
      data: NewDocument<T>,
    ): Promise<Result<T, PersistenceError>> {
      return writing(collection, [data], () => {
        const created = insert(collection, data);
        if (isErr(created)) return created;
        return ok(boundaryCast<T>(created.value, "host"));
      });
    },

    async createMany<T extends Document>(
      collection: string,
      data: NewDocument<T>[],
    ): Promise<Result<T[], PersistenceError>> {
      return writing(collection, data, () => {
        if (als.getStore()?.state === "open") return insertAll<T>(collection, data);
        const begun = run(() => db.exec("BEGIN IMMEDIATE"));
        if (isErr(begun)) return begun;
        let failed: PersistenceError;
        try {
          const out = insertAll<T>(collection, data);
          if (isErr(out)) {
            failed = out.error;
          } else {
            const commitError = commitOwn(db, noteFault);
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
      return routed(
        collection,
        () => {
          const w = where(collection, filter);
          const row = run(
            () =>
              prepare(`SELECT * FROM ${quote(collection, "collection")}${w.sql} LIMIT 1`).get(...w.params) as
                Row | undefined,
          );
          if (isErr(row)) return row;
          return ok(row.value ? decode<T>(collection, row.value) : null);
        },
        true,
      );
    },

    findMany,

    async count(collection, filter) {
      return routed(
        collection,
        () => {
          const w = where(collection, filter);
          return run(
            () =>
              boundaryCast<{ n: number }>(
                prepare(`SELECT COUNT(*) AS n FROM ${quote(collection, "collection")}${w.sql}`).get(...w.params),
                "host",
              ).n,
          );
        },
        true,
      );
    },

    async updateOne<T extends Document>(
      collection: string,
      id: string,
      patch: Partial<Omit<T, "id">>,
    ): Promise<Result<T, PersistenceError>> {
      return writing(collection, [patch], () => {
        const set = setClause(collection, patch);
        if (set.sql !== "") {
          const updated = run(() =>
            prepare(`UPDATE ${quote(collection, "collection")} SET ${set.sql} WHERE "id" = ?`).run(...set.params, id),
          );
          if (isErr(updated)) return updated;
        }
        const doc = selectById(collection, id);
        if (isErr(doc)) return doc;
        if (doc.value === null)
          return err(failure("NOT_FOUND", `persistence/sqlite: "${collection}/${id}" does not exist`));
        return ok(boundaryCast<T>(doc.value, "host"));
      });
    },

    async updateMany(collection, filter, patch) {
      return writing(collection, [patch], () => {
        const set = setClause(collection, patch);
        if (set.sql === "") return ok(0);
        const w = where(collection, filter);
        return run(() =>
          Number(
            prepare(`UPDATE ${quote(collection, "collection")} SET ${set.sql}${w.sql}`).run(...set.params, ...w.params)
              .changes,
          ),
        );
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
        return run(() =>
          Number(prepare(`DELETE FROM ${quote(collection, "collection")}${w.sql}`).run(...w.params).changes),
        );
      });
    },

    ...undeclaredCalls({ prepare, run }, routed, schemaOf),
  };
}
