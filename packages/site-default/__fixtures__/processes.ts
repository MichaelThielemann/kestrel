import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { isErr, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite, type PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createSitePaths, type SitePaths } from "../paths.ts";
import type { Move, RoutesConfig } from "../routes.ts";
import { claimOf, derive, DOCS, PATHS, type Base, type ClaimRow, type DocRow } from "../table.ts";
import { recordingEvents } from "./routed.ts";

export interface LogLine {
  level: "info" | "warn" | "error";
  message: string;
  data: Record<string, unknown> | undefined;
}

/** One process of a site: its own connection to the database file and its own memory. */
export interface SiteProcess {
  db: PersistenceSqlite;
  raw: Content;
  paths: SitePaths;
  emitted: Move[][];
  log: LogLine[];
}

export interface ProcessOptions {
  file: string;
  model: ContentModel;
  config: RoutesConfig;
  leaseMs?: number;
  /** The limit of an atomic group of this process. */
  scopeTimeoutMs?: number;
  /** Stands between the module and its store. */
  wrap?: (db: Persistence) => Persistence;
  /** Stands between the module and the content. */
  read?: (content: Content) => Content;
  /** Whether other processes work on the same database. */
  shared?: boolean;
  now?: () => number;
}

/** The parts of a process that exist before its start is over. */
export type Starting = Omit<SiteProcess, "paths"> & { started: Promise<SiteProcess> };

export async function startingProcess({ file, model, config, leaseMs, scopeTimeoutMs, wrap, read, shared, now }: ProcessOptions, opened: PersistenceSqlite[]): Promise<Starting> {
  const db = createPersistenceSqlite({ file, scopeTimeoutMs });
  opened.push(db);
  const raw = await createContentDefault(model, db);
  const emitted: Move[][] = [];
  const log: LogLine[] = [];
  const line = (level: LogLine["level"]) => (message: string, data?: Record<string, unknown>) => void log.push({ level, message, data });
  const parts = { db, raw, emitted, log };
  const logger = { debug: () => {}, step: () => {}, info: line("info"), warn: line("warn"), error: line("error") };
  const started = createSitePaths(config, { content: read?.(raw) ?? raw, db: wrap?.(db) ?? db, events: recordingEvents(emitted), logger, ...(leaseMs === undefined ? {} : { leaseMs }), ...(shared === undefined ? {} : { shared }), ...(now === undefined ? {} : { now }) }).then((paths) => ({ ...parts, paths }));
  return { ...parts, started };
}

/** Runs `write` and the path index in one atomic group, then announces, as a pipeline does. */
export async function saveIn(p: SiteProcess, type: string, write: () => Promise<string>, locale?: string): Promise<KestrelError | null> {
  const runId = randomUUID();
  let refused: KestrelError | null = null;
  const outcome = await p.db.scope({ pipeline: "save", group: 1 }, async () => {
    const indexed = await p.paths.index(type, await write(), runId, locale);
    if (isErr(indexed)) refused = indexed.error;
    return refused === null ? "commit" : "rollback";
  });
  if (outcome.kind === "failed") throw new Error(outcome.error.message);
  if (refused === null) await p.paths.announce(runId);
  return refused;
}

export async function rowsOf<T extends Document>(db: Persistence, collection: string): Promise<T[]> {
  return expectOk(await db.findMany<T>(collection, {}, { sort: { id: "asc" } })).items;
}

/** Path rows by id, without the times a rebuild copies from the documents. */
export const byRow = (rows: readonly DocRow[]): Record<string, unknown> => Object.fromEntries([...rows].sort((a, b) => (a.id < b.id ? -1 : 1)).map((row) => [row.id, row]));

/** The rows a derivation over all content gives, with the stored holders kept. */
export async function derivedRows({ db, raw, paths }: SiteProcess): Promise<DocRow[]> {
  const bases: Base[] = [];
  const { config, format, table } = paths;
  for (const type of Object.keys(config.routes)) {
    for (const locale of format.locales) {
      for (const doc of expectOk(await raw.list(type, {}, { locale })).items) {
        const own = typeof doc.slug === "string" && doc.slug !== "" ? doc.slug : null;
        bases.push({ type, docId: doc.id, locale, own, slug: own, live: doc.status === "published", parent: typeof doc.parent === "string" ? doc.parent : null, createdAt: doc.createdAt, updatedAt: doc.updatedAt });
      }
    }
  }
  return derive(format, bases, await rowsOf<DocRow>(db, DOCS), table.mounts).rows;
}

/** Expects the stored rows and claims, and the rows in memory, to be what a derivation over all content gives. */
export async function expectComplete(p: SiteProcess): Promise<void> {
  const stored = await rowsOf<DocRow>(p.db, DOCS);
  expect(byRow(stored)).toEqual(byRow(await derivedRows(p)));
  expect((await rowsOf<ClaimRow>(p.db, PATHS)).map(({ id }) => id).sort()).toEqual(
    stored.flatMap((row) => claimOf(row)?.id ?? []).sort(),
  );
  const documents = [...new Map(stored.map((row) => [`${row.type}/${row.docId}`, row])).values()];
  expect(byRow(documents.flatMap((row) => p.paths.table.rowsOf(row.type, row.docId)))).toEqual(byRow(stored));
}

/** A call that stands still at a point a test chooses. */
export interface Gate {
  /** Resolves once a call stands still. */
  reached: Promise<void>;
  /** Stands still until `open`. */
  stand: () => Promise<void>;
  open: () => void;
}

export function gate(): Gate {
  let arrive = (): void => {};
  let open = (): void => {};
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    reached,
    open,
    stand: () => {
      arrive();
      return opened;
    },
  };
}
