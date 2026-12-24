import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Mounts } from "./routes.ts";
import { all, byIds, need } from "./store.ts";
import { DOCS, META, PathTable, RUNS, type DocRow, type MetaRow, type PathRows, type RunRow } from "./table.ts";

/** How long an announced run stays stored. */
export const RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface PathStock {
  /** Fills memory from every stored row. */
  load(): Promise<void>;
  /** Brings memory up to the newest committed run, whichever process wrote it. Never call it inside a transaction: memory cannot roll back. */
  catchUp(): Promise<void>;
  /** The path rows as the caller's transaction sees them. Memory stays as it is. */
  current(): Promise<PathRows>;
}

export interface PathStockDeps {
  db: Persistence;
  table: PathTable;
  locales: readonly string[];
  readMounts: () => Promise<Mounts>;
  now: () => number;
}

/**
 * Keeps `table` equal to the stored path rows without reading them all. Every change of path rows is stored together
 * with a run that names the documents it touched and carries the next number, so memory that reflects the runs up to a
 * number differs from the store only in documents a later run names.
 */
export function createPathStock({ db, table, locales, readMounts, now }: PathStockDeps): PathStock {
  let reflected = 0;
  let checkedAt = 0;
  let queue: Promise<void> = Promise.resolve();

  const missesPrunedRuns = (): boolean => now() - checkedAt > RUN_RETENTION_MS / 2;

  async function newestRun(): Promise<number> {
    return need(await db.findOne<MetaRow>(META, { id: "seq" }), "persistence@2")?.value ?? 0;
  }

  async function runsAfter(seq: number): Promise<RunRow[]> {
    return need(await db.findMany<RunRow>(RUNS, { seq: { gt: seq } }, { sort: { seq: "asc" } }), "persistence@2").items;
  }

  const touchedBy = (runs: readonly RunRow[]): Set<string> => new Set(runs.flatMap((run) => run.touched));
  const rowsOf = (keys: ReadonlySet<string>): Promise<DocRow[]> => byIds<DocRow>(db, DOCS, [...keys].flatMap((key) => locales.map((locale) => `${key}/${locale}`)));

  async function load(): Promise<void> {
    const at = now();
    const seq = await newestRun();
    const rows = await all<DocRow>(db, DOCS);
    const mounts = await readMounts();
    table.load(rows);
    table.mounts = mounts;
    reflected = seq;
    checkedAt = at;
  }

  async function patch(): Promise<void> {
    if (missesPrunedRuns() || (await newestRun()) < reflected) return load();
    const at = now();
    const runs = await runsAfter(reflected);
    const newest = runs.at(-1);
    if (newest !== undefined) {
      const keys = touchedBy(runs);
      const rows = await rowsOf(keys);
      const mounts = await readMounts();
      table.replace(keys, rows);
      table.mounts = mounts;
      reflected = newest.seq;
    }
    checkedAt = at;
  }

  return {
    load,

    catchUp() {
      const next = queue.then(patch);
      queue = next.catch(() => undefined);
      return next;
    },

    async current() {
      const since = reflected;
      if (missesPrunedRuns() || (await newestRun()) < since) {
        const stored = new PathTable();
        stored.load(await all<DocRow>(db, DOCS));
        return stored;
      }
      const keys = touchedBy(await runsAfter(since));
      if (keys.size === 0) return table;
      const newer = new PathTable();
      newer.load(await rowsOf(keys));
      return withNewer(table, newer, keys);
    },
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
      return { strong: now.strong ?? (kept(old.strong) ? old.strong : undefined), weak: [...old.weak.filter(kept), ...now.weak] };
    },
    childrenOf: (type, parent) => [...base.childrenOf(type, parent).filter((id) => !keys.has(`${type}/${id}`)), ...newer.childrenOf(type, parent)],
    waiting: () => [...base.waiting().filter((key) => !keys.has(key)), ...newer.waiting()],
  };
}
