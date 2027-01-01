import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type { Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { LOCK_ID, lockStateOf, type LockState } from "./buildLock.ts";
import type { Mounts } from "./routes.ts";
import { all, byIds, CHUNK, createQueue, need } from "./store.ts";
import { DOCS, META, PathTable, RUNS, type DocRow, type MetaRow, type PathRows, type RunRow } from "./table.ts";

/** How long an announced run stays stored. */
export const RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The id of the row that names the configuration of the stored paths. */
export const ROUTES_ID = "routes";

const PATCHED_AT_ONCE = 2_000;

export interface PathStock {
  /** Fills memory from every stored row, in one step once all are read. `false` when a rebuild is replacing them, so memory stays as it is. */
  load(pace: Pace): Promise<boolean>;
  /**
   * Brings memory up to the newest committed run, whichever process wrote it. Never call it inside a transaction: memory
   * cannot roll back. `false` when a rebuild is replacing the stored rows, so memory stays with the complete ones before
   * it; the holder of the lock names itself before it writes the first one.
   */
  catchUp(pace: Pace, options?: { isHolder: boolean }): Promise<boolean>;
  /**
   * The path rows as the caller's transaction sees them, and whether another configuration than `wanted` stored them;
   * `null` while a rebuild is replacing them. Memory stays as it is.
   */
  current(): Promise<{ rows: PathRows; isForeign: boolean } | null>;
  /** Whether the last read of the stored state found the paths of another configuration than `wanted`. */
  foundForeign(): boolean;
  /** Puts the rows a rebuild has just stored with run `seq` in the place of the ones in memory. */
  adopt(rows: PathTable, seq: number): Promise<void>;
}

export interface PathStockDeps {
  db: Persistence;
  table: PathTable;
  locales: readonly string[];
  readMounts: () => Promise<Mounts>;
  /** The hash of the routes this process runs with. */
  wanted: string;
  now: () => number;
}

/** Whether `routes`, the row that names the configuration of the stored paths, names another one than `wanted`; an empty hash names none. */
export function isForeignTo(wanted: string, routes: MetaRow | null | undefined): boolean {
  return typeof routes?.hash === "string" && routes.hash !== wanted;
}

/**
 * Keeps `table` equal to the stored path rows without reading them all. Every change of path rows is stored together
 * with a run that names the documents it touched and carries the next number, so memory that reflects the runs up to a
 * number differs from the store only in documents a later run names.
 */
export function createPathStock({ db, table, locales, readMounts, wanted, now }: PathStockDeps): PathStock {
  let reflected = 0;
  let checkedAt = 0;
  let isForeign = false;
  const queued = createQueue();

  const missesPrunedRuns = (): boolean => now() - checkedAt > RUN_RETENTION_MS / 2;

  async function stored(): Promise<{ seq: number; lock: LockState; isForeign: boolean }> {
    const rows = need(
      await db.findMany<MetaRow>(META, { id: { in: ["seq", LOCK_ID, ROUTES_ID] } }, { limit: 3 }),
      "persistence@2",
    ).items;
    isForeign = isForeignTo(
      wanted,
      rows.find(({ id }) => id === ROUTES_ID),
    );
    return { seq: rows.find(({ id }) => id === "seq")?.value ?? 0, lock: lockStateOf(rows), isForeign };
  }

  async function untouched({ version }: LockState): Promise<boolean> {
    const { lock } = await stored();
    return !lock.held && lock.version === version;
  }

  async function runsAfter(seq: number): Promise<RunRow[]> {
    return need(await db.findMany<RunRow>(RUNS, { seq: { gt: seq } }, { sort: { seq: "asc" } }), "persistence@2").items;
  }

  const touchedBy = (runs: readonly RunRow[]): Set<string> => new Set(runs.flatMap((run) => run.touched));
  const rowsOf = (keys: ReadonlySet<string>): Promise<DocRow[]> =>
    byIds<DocRow>(
      db,
      DOCS,
      [...keys].flatMap((key) => locales.map((locale) => `${key}/${locale}`)),
    );

  async function read(pace: Pace, isHolder = false): Promise<boolean> {
    for (;;) {
      const at = now();
      const { seq, lock } = await stored();
      if (lock.held && !isHolder) return false;
      const fresh = new PathTable();
      const walked = await eachPage<DocRow>(db, DOCS, { pageSize: CHUNK }, async (rows) => {
        fresh.add(rows);
        await pace();
        return ok();
      });
      need(walked, "persistence@2");
      fresh.mounts = await readMounts();
      const runs = await runsAfter(seq);
      const keys = touchedBy(runs);
      if (keys.size > 0) fresh.replace(keys, await rowsOf(keys));
      if (!isHolder && !(await untouched(lock))) continue;
      table.adopt(fresh);
      reflected = runs.at(-1)?.seq ?? seq;
      checkedAt = at;
      return true;
    }
  }

  async function patch(pace: Pace, isHolder: boolean): Promise<boolean> {
    for (;;) {
      const at = now();
      const { seq, lock } = await stored();
      if (lock.held && !isHolder) return false;
      if (missesPrunedRuns() || seq < reflected) return read(pace, isHolder);
      const runs = await runsAfter(reflected);
      const newest = runs.at(-1);
      if (newest !== undefined) {
        const keys = touchedBy(runs);
        if (keys.size > PATCHED_AT_ONCE) return read(pace, isHolder);
        const rows = await rowsOf(keys);
        const mounts = await readMounts();
        if (!isHolder && !(await untouched(lock))) continue;
        table.replace(keys, rows);
        table.mounts = mounts;
        reflected = newest.seq;
      }
      checkedAt = at;
      return true;
    }
  }

  return {
    load: (pace) => queued(() => read(pace)),

    catchUp: (pace, { isHolder } = { isHolder: false }) => queued(() => patch(pace, isHolder)),

    async current() {
      const since = reflected;
      const { seq, lock, isForeign } = await stored();
      if (lock.held) return null;
      if (missesPrunedRuns() || seq < since) {
        const every = new PathTable();
        every.add(await all<DocRow>(db, DOCS));
        return { rows: every, isForeign };
      }
      const keys = touchedBy(await runsAfter(since));
      if (keys.size === 0) return { rows: table, isForeign };
      const newer = new PathTable();
      newer.add(await rowsOf(keys));
      return { rows: withNewer(table, newer, keys), isForeign };
    },

    foundForeign: () => isForeign,

    adopt: (rows, seq) =>
      queued(async () => {
        table.adopt(rows);
        reflected = seq;
        checkedAt = now();
        isForeign = false;
      }),
  };
}

function withNewer(base: PathRows, newer: PathRows, keys: ReadonlySet<string>): PathRows {
  const kept = (row: DocRow | undefined): row is DocRow => row !== undefined && !keys.has(`${row.type}/${row.docId}`);
  return {
    byId: (id) => (keys.has(id.slice(0, id.lastIndexOf("/"))) ? newer.byId(id) : base.byId(id)),
    row: (type, docId, locale) => (keys.has(`${type}/${docId}`) ? newer : base).row(type, docId, locale),
    rowsOf: (type, docId) => (keys.has(`${type}/${docId}`) ? newer : base).rowsOf(type, docId),
    claim(locale, tail) {
      const old = base.claim(locale, tail);
      const now = newer.claim(locale, tail);
      return {
        strong: now.strong ?? (kept(old.strong) ? old.strong : undefined),
        weak: [...old.weak.filter(kept), ...now.weak],
      };
    },
    childrenOf: (type, parent) => [
      ...base.childrenOf(type, parent).filter((id) => !keys.has(`${type}/${id}`)),
      ...newer.childrenOf(type, parent),
    ],
    waiting: () => [...base.waiting().filter((key) => !keys.has(key)), ...newer.waiting()],
  };
}
