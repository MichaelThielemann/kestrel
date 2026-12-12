import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { publishedLocale } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { omitHiddenBlocksIn } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import type { Renderer, RenderInput, RenderOutput, RendererError } from "@michaelthielemann/kestrel-contracts/renderer";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { observeReads, type ObservedRead } from "@michaelthielemann/kestrel/reads";
import { copyKeyOf, gzipBytes, isCompressible } from "./compress.ts";
import { canonicalJson, normalizeReads, type DependencySpec } from "./dependencies.ts";
import { dependencyPrefix, dependencyRowId, scan, setIdOf, statusIdOf, type DependencyKind, type OutputRef } from "./keys.ts";
import { createIndexFiles, INDEX_FILE_NAMES, isIndexFileName, readIndexFile, ROBOTS_KEY, SITEMAP_KEY, type ExportCount, type IndexCandidate, type IndexFile, type IndexFileName } from "./indexes.ts";
import { LLMS_KEY, validateLlmsConfig } from "./llms.ts";
import { normalizeSiteUrl } from "./site-url.ts";
import { createBackgroundLoop, type BackgroundLoop, type PassOutcome } from "./loop.ts";
import type { configSchema } from "./module.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

export const STATUS = "delivery_publish_status";
export const DEPENDENCIES = "delivery_dependencies";
export const DEPENDENCY_SETS = "delivery_dependency_sets";
export const STATE = "delivery_state";
export const CHANGES = "delivery_changes";

/** Raised through `events@1` for every marked output with `dependencies.render: "events"`; its data carries `coalesceKey`. */
export const OUTPUT_STALE = "delivery.outputStale";
/** Raised through `events@1` by `delivery.requestIndexes` and `delivery.resumeStale` with `dependencies.render: "events"`; its data carries `coalesceKey: "indexes"`. */
export const INDEXES_STALE = "delivery.indexesStale";
/** Raised through `events@1` with `dependencies.render: "events"` and `llms.full`, by `delivery.requestIndexes` and after a re-render; its data carries `coalesceKey: "llms"`. */
export const LLMS_STALE = "delivery.llmsStale";
export { normalizeSiteUrl, pageUrl } from "./site-url.ts";
export { INDEX_FILE_NAMES, INDEX_FILE_TYPES, isIndexFileName, type IndexFile, type IndexFileName } from "./indexes.ts";

export type Config = z.output<typeof configSchema>;
export type TypeConfig = Config["types"][string];
export type DependenciesConfig = Config["dependencies"];

export type State = "live" | "error" | "draft";
export type RowState = State | "deleted";

export type DeliveryError = KestrelError<"TRANSIENT">;

/** A status row as stored. `version` is compared on every status write; `deleted` rows are tombstones and never leave this module. */
export interface StatusRow extends Document {
  type: string;
  docId: string;
  locale: string;
  state: RowState;
  path: string | null;
  /** The blob key each format wrote for this row's live or error output; `null` when they are not recorded yet. */
  writtenKeys: Record<string, string> | null;
  error: string | null;
  publishedAt: number | null;
  updatedAt: number;
  version: number | null;
  depSet: string | null;
  depCount: number | null;
  staleAt: number | null;
  staleToken: string | null;
  staleRetryAt: number | null;
  staleAttempts: number | null;
  staleError: string | null;
  claimedBy: string | null;
  claimedAt: number | null;
  /** Files this output left that are not removed yet: the keys under `path`, with `own` when the output's own row is left out of the check that no other output serves `path`; `null` when none are pending. */
  pendingRemoval?: Array<{ path: string; keys: string[]; own: boolean }> | null;
}

type PendingRemoval = NonNullable<StatusRow["pendingRemoval"]>[number];

/** The publish status of one output (document × locale) as `readStatus` and `_delivery` report it. */
export interface PublishStatus {
  id: string;
  type: string;
  docId: string;
  locale: string;
  state: State;
  path: string | null;
  error: string | null;
  publishedAt: number | null;
  updatedAt: number;
  /** Marked for a re-render because something its last render read changed. */
  stale: boolean;
  staleSince: number | null;
  /** Marked, and the re-render failed `dependencies.maxAttempts` times. */
  staleFailed: boolean;
  staleError: string | null;
  /** How many dependencies the last render recorded; `null` when they are unknown. */
  dependencies: number | null;
}

/** The last run of one export: when it ended, how many entries it wrote, and its error or `null`. */
export interface ExportOutcome {
  at: number;
  entries: number;
  error: string | null;
  /** The export wrote neither sitemap.xml nor llms.txt (or llms-full.txt), because published documents exist but none has a rendered output yet. */
  skipped: boolean;
}

/** How many served outputs of one type and locale were unpublished because the type or the locale is no longer delivered; `locale` is `""` on a site without locales. */
export interface UndeliveredCount {
  type: string;
  locale: string;
  count: number;
}

interface DeliveredSet {
  types: string[];
  locales: string[];
  struckTypes: string[];
  struckLocales: string[];
  at: number;
  outputs: UndeliveredCount[];
}

export interface StaleStatus {
  stale: number;
  failed: number;
  rendering: number;
  unknown: number;
  oldestStaleAt: number | null;
  abandoned: number;
  /** The last index export (sitemap.xml, robots.txt, llms.txt) and the last llms-full.txt export; `null` before the first run. */
  exports: { indexes: ExportOutcome | null; llmsFull: ExportOutcome | null };
  /** The outputs unpublished since the delivered types or locales last changed, and when; `null` when that change unpublished none. */
  undelivered: { at: number; outputs: UndeliveredCount[] } | null;
}

export interface OutputTarget {
  type: string;
  docId: string;
  locale: string;
}

export interface Delivery {
  publish(type: string, id: string): Promise<Result<PublishStatus[], DeliveryError>>;
  unpublish(type: string, id: string): Promise<Result<number, DeliveryError>>;
  status(type: string, id: string): Promise<Result<PublishStatus[], DeliveryError>>;
  publishAll(type: string): Promise<Result<{ documents: number; live: number; errors: number }, DeliveryError>>;
  /** Writes sitemap.xml, robots.txt and llms.txt from the status rows and the published documents, and records the outcome. */
  exportIndexes(): Promise<Result<{ entries: number }, DeliveryError>>;
  /** Writes llms-full.txt from the stored HTML when `llms.full` is set, and records the outcome. */
  exportLlmsFull(): Promise<Result<{ entries: number }, DeliveryError>>;
  /** Marks every `live` or `error` output whose last render read one of `ids` of `type`, a list `type`'s store now puts one of them in, a link whose path changed, or nothing known. */
  markDependents(type: string, ids: readonly string[]): Promise<Result<{ marked: number }, DeliveryError>>;
  /** Marks the outputs of every delivered locale of every moved document, whichever of its locales moved, since each output embeds the paths of all locales; then marks every output whose last render linked to one of them at a path that changed. A move costs one render per delivered locale of each moved document. */
  markMoved(moves: readonly MovedPath[]): Promise<Result<{ marked: number }, DeliveryError>>;
  /** Marks every output of a delivered type, creating a marked `draft` row for each document and locale without one. */
  markAll(type: string): Promise<Result<{ marked: number }, DeliveryError>>;
  /** Marks every output of every delivered type when `build` differs from the stored one or `databaseRestoredAt` names a restore not handled yet, then stores both. */
  checkBuild(build: string, databaseRestoredAt?: number | null): Promise<Result<{ changed: boolean; restored: boolean; marked: number }, DeliveryError>>;
  /** Renders one marked output under a claim; a failed render answers `Err` after recording the attempt on the row. */
  republishOutput(target: OutputTarget): Promise<Result<{ rendered: boolean; state: State | null }, DeliveryError>>;
  /** Asks for an index export and, with `llms.full`, an llms-full.txt export, without running either here. */
  requestIndexes(): Promise<Result<void, DeliveryError>>;
  /** The recovery pass; it also asks for an index export every time, and for llms-full.txt while its last export failed. `undelivered` lists the outputs this pass unpublished because their type or locale is no longer delivered. */
  resumeStale(): Promise<Result<{ released: number; swept: number; dispatched: number; aged: number; orphans: number; undelivered: UndeliveredCount[] }, DeliveryError>>;
  retryStale(): Promise<Result<{ retried: number }, DeliveryError>>;
  readStaleStatus(): Promise<Result<StaleStatus, DeliveryError>>;
  /** Reads one index file under the prefix as the last export stored it, `null` when none is there; it never starts an export. */
  readIndexFile(name: IndexFileName): Promise<Result<IndexFile | null, DeliveryError>>;
  /** Stops the background loop; exports that start afterwards answer `TRANSIENT`. */
  close(): Promise<void>;
}

/** A document's reachable path in one locale before and after a run, as `site.pathsMoved` reports it. */
export interface MovedPath {
  type: string;
  id: string;
  locale: string;
  from: string | null;
  to: string | null;
}

export interface DeliveryDeps {
  content: Content;
  site: Site;
  renderer: Renderer;
  blobs: Blobstore;
  db: Persistence;
  logger: Logger;
  /** Required with `dependencies.render: "events"`. */
  events?: Events | undefined;
  /** Picks the robots.txt policy when `robots.policy` is not set: `allow` for `production`, otherwise `disallow`. Defaults to `process.env.NODE_ENV`. */
  nodeEnv?: string | undefined;
}

interface DependencyRow extends Document {
  type: string;
  docId: string;
  locale: string;
  output: string;
  kind: DependencyKind;
  depType: string;
  depId: string | null;
  depLocale: string | null;
  filter: Record<string, unknown> | null;
  rules: Record<string, unknown> | null;
  path: string | null;
}

type SetState = "pending" | "current" | "retired";

interface DependencySet extends Document {
  output: string;
  keys: string[];
  createdAt: number;
  state: SetState | null;
  replaces: string | null;
}

interface ChangeRow extends Document {
  type: string;
  ids: string[];
}

interface StateRow extends Document {
  value: string | null;
  seq: number | null;
  updatedAt: number | null;
}

interface Target {
  state: State;
  path: string | null;
  error: string | null;
}

type SetPlan = { kind: "none" } | { kind: "empty" } | { kind: "known"; reads: ObservedRead[]; rendererReads: ObservedRead[] } | { kind: "failure"; reads: ObservedRead[] };

interface Work {
  renderPath: string | null;
  written: Record<string, string>;
  set: SetPlan;
  failure: string | null;
}

interface Change {
  type: string;
  ids: readonly string[];
}

interface Flight {
  since: number;
}

interface RenderOutcome {
  status: PublishStatus | null;
  failure: string | null;
}

const PAGE = 100;
const MARK_CHUNK = 200;
const ROW_PAGE = 500;
const LOOP_BATCH = 5;
const RESUME_MIN_AGE_MS = 60_000;
const UNPUBLISH_TRIES = 5;
const LLMS_COALESCE_KEY = "llms";
const INDEXES_COALESCE_KEY = "indexes";
const BUILD = "build";
const ORPHANS = "orphans";
const COPIES = "precompress";
const COPY_SUFFIX = ".gz";
const COPY_SOURCE = /\.(?:html?|css|m?js|json|xml|svg|txt|md)$/;
const RESTORE = "restore";
const ORPHAN_CANDIDATES = "orphans:candidates";
const INDEXES_OUTCOME = "export:indexes";
const LLMS_FULL_OUTCOME = "export:llmsFull";
const DELIVERED_CONFIG = "delivered-config";
const INDEX_FILE = /^index\.([A-Za-z0-9]+)(?:\.gz)?$/;
const SITE_FILES = new Set([ROBOTS_KEY, SITEMAP_KEY, LLMS_KEY]);
const SEQUENCE = "changes";
const SEQUENCE_WIDTH = 16;
const SEQUENCE_TRIES = 100;
const CHANGE_PAGE = 200;
const CHANGE_KEEP = 10_000;
const CHANGE_PRUNE_EVERY = 100;
const PATH_CHANGE = "/";
const MARKABLE: RowState[] = ["live", "error"];
const ALL_OUTPUTS: RowState[] = ["live", "error", "draft"];

function isTransientError(error: KestrelError): error is DeliveryError {
  return error.code === "TRANSIENT";
}

function transientOnly(error: KestrelError, source: string): DeliveryError {
  if (!isTransientError(error)) throw new Error(`delivery/static: unexpected ${source} failure ${error.code}: ${error.message}`);
  return error;
}

function transient(message: string): DeliveryError {
  return failure("TRANSIENT", message);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bytes(data: Uint8Array | string): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : data;
}

function readsOf(plan: SetPlan): readonly ObservedRead[] {
  return plan.kind === "known" || plan.kind === "failure" ? plan.reads : [];
}

function sequenceId(n: number): string {
  return String(n).padStart(SEQUENCE_WIDTH, "0");
}

function touches(reads: readonly ObservedRead[] | null, change: Change, self: OutputRef, livePath: string | null): boolean {
  if (change.type === PATH_CHANGE) return livePath !== null && change.ids.includes(livePath);
  const ids = change.type === self.type ? change.ids.filter((id) => id !== self.docId) : change.ids;
  if (change.ids.length > 0 && ids.length === 0) return false;
  if (reads === null) return true;
  return reads.some((read) => read.type === change.type && (read.kind === "type" || read.kind === "query" || ids.length === 0 || ids.includes(read.id)));
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

export function keyFor(prefix: string, path: string, extension: string): string {
  const dir = path === "/" ? "" : `${path.slice(1)}/`;
  return `${prefix}${dir}index.${extension}`;
}

/** The reserved path `path` equals or lies under, if any. */
export function reservedMatch(path: string, reservedPaths: readonly string[]): string | undefined {
  return reservedPaths.find((reserved) => path === reserved || path.startsWith(`${reserved}/`));
}

function idExcludes(filter: Record<string, unknown>, id: string): boolean {
  const condition = filter.id;
  if (condition === undefined) return false;
  if (typeof condition === "string") return condition !== id;
  if (isRecord(condition)) {
    if (typeof condition.eq === "string") return condition.eq !== id;
    if (Array.isArray(condition.in)) return !condition.in.includes(id);
  }
  return false;
}

export async function createDeliveryStatic(config: Config, deps: DeliveryDeps, now: () => number = Date.now): Promise<Delivery> {
  const { content, site, renderer, blobs, db, logger } = deps;
  const dependencies = config.dependencies;
  const model = content.model();
  const locales = model.locales ?? [];
  for (const [type, tc] of Object.entries(config.types)) {
    const fields = model.types[type]?.fields;
    if (!fields) throw new Error(`delivery/static: unknown content type "${type}"`);
    for (const f of [tc.slugField, tc.statusField]) if (!(f in fields)) throw new Error(`delivery/static: field "${f}" does not exist on "${type}"`);
    for (const f of tc.omitHiddenBlocks ?? []) {
      const definition = Object.hasOwn(fields, f) ? fields[f] : undefined;
      if (definition === undefined || contentFieldDefinition(definition).type !== "json") throw new Error(`delivery/static: types.${type}.omitHiddenBlocks names "${f}", which is not a json field of "${type}"`);
    }
  }
  const supported = new Set(renderer.formats());
  for (const f of config.formats) if (!supported.has(f)) throw new Error(`delivery/static: renderer does not support format "${f}" (has ${[...supported].join(", ") || "none"})`);
  validateLlmsConfig(config.llms, model, config.formats);
  if (dependencies.render === "events" && deps.events === undefined) throw new Error('delivery/static: dependencies.render "events" needs an events@1 provider');
  const events = deps.events;
  const siteUrl = config.siteUrl === undefined ? undefined : normalizeSiteUrl(config.siteUrl);
  if (siteUrl === undefined && config.sitemap) logWarn(logger, "delivery/static: no siteUrl is set, so no sitemap.xml is written and llms.txt lists paths instead of URLs");
  const nodeEnv = "nodeEnv" in deps ? deps.nodeEnv : process.env.NODE_ENV;
  const robots = config.robots === false ? null : { policy: config.robots.policy ?? (nodeEnv === "production" ? "allow" : "disallow"), extra: config.robots.extra };
  if (config.robots !== false && config.robots.policy === undefined) logWarn(logger, `delivery/static: robots.policy is not set, robots.txt uses "${robots?.policy}" because NODE_ENV is ${nodeEnv === undefined ? "not set" : JSON.stringify(nodeEnv)}`);
  const basePath = siteUrl === undefined ? "" : new URL(siteUrl).pathname.replace(/\/+$/, "");
  if (robots !== null && basePath !== "") logWarn(logger, `delivery/static: siteUrl has the base path ${basePath}, so robots.txt is served at ${siteUrl}/robots.txt, where crawlers do not look; serve a robots.txt at the root of the host`);

  const prepared = [
    await db.ensureCollection(STATUS, {
      type: "string",
      docId: "string",
      locale: "string",
      state: "string",
      path: "string",
      writtenKeys: "json",
      error: "string",
      publishedAt: "number",
      updatedAt: "number",
      version: "number",
      depSet: "string",
      depCount: "number",
      staleAt: "number",
      staleToken: "string",
      staleRetryAt: "number",
      staleAttempts: "number",
      staleError: "string",
      claimedBy: "string",
      claimedAt: "number",
      pendingRemoval: "json",
    }),
    await db.ensureCollection(DEPENDENCIES, { type: "string", docId: "string", locale: "string", output: "string", kind: "string", depType: "string", depId: "string", depLocale: "string", filter: "json", rules: "json", path: "string" }),
    await db.ensureCollection(DEPENDENCY_SETS, { output: "string", keys: "json", createdAt: "number", state: "string", replaces: "string" }),
    await db.ensureCollection(STATE, { value: "string", seq: "number", updatedAt: "number" }),
    await db.ensureCollection(CHANGES, { type: "string", ids: "json" }),
  ];
  for (const p of prepared) if (isErr(p)) throw new Error(`delivery/static: cannot prepare its collections: ${p.error.message}`);
  const versioned = await db.updateMany<StatusRow>(STATUS, { version: null }, { version: 0 });
  if (isErr(versioned)) throw new Error(`delivery/static: cannot give older status rows a version: ${versioned.error.message}`);
  const heldOutputs = await db.count(STATUS, {});
  if (isErr(heldOutputs)) throw new Error(`delivery/static: cannot count its status rows: ${heldOutputs.error.message}`);
  if (heldOutputs.value === 0) {
    const fresh = await db.createOne<StateRow>(STATE, { id: ORPHANS, value: JSON.stringify({ at: now(), removed: 0 }), seq: null, updatedAt: now() });
    if (isErr(fresh) && fresh.error.code !== "CONFLICT") throw new Error(`delivery/static: cannot record that a new database has no orphaned output files: ${fresh.error.message}`);
  }

  const uploadedAssets = new Set<string>();
  const warnedUnread = new Set<string>();
  const claimTtlMs = dependencies.claimTtlSeconds * 1000;
  let abandoned = 0;
  let stopping = false;
  let indexesWindowAt: number | null = null;
  let indexesRetryAt: number | null = null;
  let indexesFailures = 0;
  let llmsFullRequested = false;
  let llmsFullRetryAt: number | null = null;
  let llmsFullFailures = 0;
  let renderStarts = 0;
  let rendersInFlight = 0;
  let buildChecked = false;
  let orphansDone = false;
  let orphansSkipLogged = false;
  let undeliveredWaitLogged = false;
  let loop: BackgroundLoop | undefined;
  const deliveredTypes = Object.keys(config.types);
  const deliveredLocales = locales.length > 0 ? [...locales] : [""];

  const typeConfig = (type: string): TypeConfig => {
    const tc = config.types[type];
    if (!tc) throw new Error(`delivery/static: type "${type}" is not configured for delivery`);
    return tc;
  };
  const dbFailure = (error: KestrelError): DeliveryError => transientOnly(error, "persistence@1");
  const attemptsOf = (row: StatusRow): number => row.staleAttempts ?? 0;
  const backoffMs = (attempts: number): number => (dependencies.backoffSeconds[Math.min(attempts - 1, dependencies.backoffSeconds.length - 1)] ?? 0) * 1000;

  const toPublic = (row: StatusRow): PublishStatus => {
    const marked = row.staleToken !== null;
    return {
      id: row.id,
      type: row.type,
      docId: row.docId,
      locale: row.locale,
      state: row.state === "deleted" ? "draft" : row.state,
      path: row.state === "deleted" ? null : row.path,
      error: row.error,
      publishedAt: row.publishedAt,
      updatedAt: row.updatedAt,
      stale: marked,
      staleSince: marked ? row.staleAt : null,
      staleFailed: marked && attemptsOf(row) >= dependencies.maxAttempts,
      staleError: marked ? row.staleError : null,
      dependencies: row.depSet === null ? null : (row.depCount ?? null),
    };
  };

  const readRow = async (type: string, docId: string, locale: string): Promise<Result<StatusRow | null, DeliveryError>> => {
    const found = await db.findOne<StatusRow>(STATUS, { type, docId, locale });
    if (isErr(found)) return err(dbFailure(found.error));
    return ok(found.value);
  };

  const pagedRows = async (filter: Filter, visit: (rows: StatusRow[]) => Promise<Result<void, DeliveryError>> | Result<void, DeliveryError>): Promise<Result<void, DeliveryError>> => {
    const walked = await eachPage<StatusRow, DeliveryError>(db, STATUS, { filter, pageSize: ROW_PAGE }, visit);
    return isErr(walked) ? err(dbFailure(walked.error)) : ok();
  };

  const removeKeys = async (keys: readonly string[]): Promise<Result<void, DeliveryError>> => {
    for (const key of keys) {
      const removed = await blobs.remove(key);
      if (isErr(removed)) return err(transientOnly(removed.error, "blobstore@1"));
    }
    return ok();
  };
  const afterRemoval = async (path: string): Promise<Result<void, DeliveryError>> => {
    const recorded = await recordChange(PATH_CHANGE, [path]);
    const marked = await markOwners(path);
    if (isErr(recorded)) return recorded;
    return marked;
  };
  const legacyKeysFor = (path: string): Record<string, string> => Object.fromEntries(config.formats.map((format) => [format, keyFor(config.prefix, path, format)]));
  const underPath = (key: string, path: string): boolean => key.startsWith(keyFor(config.prefix, path, ""));

  const pathOwned = async (path: string, excludeId?: string): Promise<Result<boolean, DeliveryError>> => {
    const filter: Filter = excludeId === undefined ? { path, state: { in: MARKABLE } } : { path, state: { in: MARKABLE }, id: { ne: excludeId } };
    const owners = await db.count(STATUS, filter);
    if (isErr(owners)) return err(dbFailure(owners.error));
    return ok(owners.value > 0);
  };

  const keysUnderOwnPath = (row: Pick<StatusRow, "path" | "writtenKeys">): Record<string, string> | null => {
    const path = row.path;
    if (path === null || row.writtenKeys === null) return null;
    return Object.values(row.writtenKeys).some((key) => underPath(key, path)) ? row.writtenKeys : null;
  };
  const recordedKeys = (row: Pick<StatusRow, "path" | "writtenKeys">): Record<string, string> => (row.path === null ? {} : (keysUnderOwnPath(row) ?? legacyKeysFor(row.path)));

  const ownedKeys = async (row: Pick<StatusRow, "id" | "path" | "writtenKeys">): Promise<Record<string, string>> => {
    const path = row.path;
    if (path === null) return {};
    const own = keysUnderOwnPath(row);
    if (own !== null) return own;
    const derived = legacyKeysFor(path);
    const recorded = await db.updateMany<StatusRow>(STATUS, { id: row.id, path, writtenKeys: row.writtenKeys }, { writtenKeys: derived });
    if (isErr(recorded)) logger.error("delivery/static: could not record the keys derived for an output with no keys recorded under its own path, the next removal derives them again", { id: row.id, error: recorded.error.message });
    return derived;
  };

  const removeStaleKeys = async (path: string, keys: readonly string[], options: { excludeId?: string; recordChange?: boolean } = {}): Promise<Result<void, DeliveryError>> => {
    const scoped = keys.filter((key) => underPath(key, path));
    if (scoped.length === 0) return ok();
    const owned = await pathOwned(path, options.excludeId);
    if (isErr(owned)) return owned;
    if (owned.value) return ok();
    return options.recordChange === false ? removeKeys(scoped) : removeFiles(path, scoped);
  };

  const removeFiles = async (path: string, keys: readonly string[]): Promise<Result<void, DeliveryError>> => {
    const removed = await removeKeys(keys);
    if (isErr(removed)) return removed;
    return afterRemoval(path);
  };

  const pendingOf = (row: Pick<StatusRow, "pendingRemoval">): PendingRemoval[] | null => (row.pendingRemoval === undefined || row.pendingRemoval === null || row.pendingRemoval.length === 0 ? null : row.pendingRemoval);

  const leftBehind = (path: string, keys: readonly string[], own: boolean): PendingRemoval[] => {
    const scoped = keys.filter((key) => underPath(key, path));
    return scoped.length === 0 ? [] : [{ path, keys: scoped, own }];
  };

  const removePending = async (rowId: string, rowPath: string | null, entries: readonly PendingRemoval[], kept: Record<string, string> | null): Promise<Array<{ entry: PendingRemoval; error: DeliveryError }>> => {
    const keep = new Set(Object.values(kept ?? {}));
    const failed: Array<{ entry: PendingRemoval; error: DeliveryError }> = [];
    for (const entry of entries) {
      const keys = entry.keys.filter((key) => !keep.has(key));
      const removed = entry.own || entry.path === rowPath ? await removeStaleKeys(entry.path, keys, { excludeId: rowId, recordChange: false }) : await removeStaleKeys(entry.path, keys);
      if (isErr(removed)) failed.push({ entry, error: removed.error });
    }
    return failed;
  };

  const resumePending = async (at: number): Promise<Result<void, DeliveryError>> =>
    pagedRows({ pendingRemoval: { ne: null }, updatedAt: { lte: at - claimTtlMs } }, async (rows) => {
      for (const row of rows) {
        const entries = pendingOf(row);
        if (entries === null) continue;
        const served = row.state !== "deleted";
        const failed = await removePending(row.id, served ? row.path : null, entries, served ? row.writtenKeys : null);
        for (const { entry, error } of failed) logger.error("delivery/static: could not remove the files an output left, the next recovery pass tries again", { type: row.type, docId: row.docId, locale: row.locale, path: entry.path, error: error.message });
        if (failed.length > 0) continue;
        const cleared = await db.updateMany<StatusRow>(STATUS, { id: row.id, version: row.version }, { pendingRemoval: null });
        if (isErr(cleared)) logger.error("delivery/static: could not record that the files an output left are removed, the next recovery pass removes them again", { id: row.id, error: cleared.error.message });
      }
      return ok();
    });

  const deleteDependencyRows = async (ids: readonly string[]): Promise<Result<void, DeliveryError>> => {
    for (const chunk of chunks(ids, MARK_CHUNK)) {
      const deleted = await db.deleteMany(DEPENDENCIES, { id: { in: chunk } });
      if (isErr(deleted)) return err(dbFailure(deleted.error));
    }
    return ok();
  };

  const deleteSet = async (setId: string, keepRows: boolean): Promise<Result<void, DeliveryError>> => {
    if (!keepRows) {
      const set = await db.findOne<DependencySet>(DEPENDENCY_SETS, { id: setId });
      if (isErr(set)) return err(dbFailure(set.error));
      if (set.value) {
        const rows = await deleteDependencyRows(set.value.keys);
        if (isErr(rows)) return rows;
      }
    }
    const deleted = await db.deleteMany(DEPENDENCY_SETS, { id: setId });
    if (isErr(deleted)) return err(dbFailure(deleted.error));
    return ok();
  };

  const setState = async (setId: string, state: SetState): Promise<Result<void, DeliveryError>> => {
    const updated = await db.updateMany<DependencySet>(DEPENDENCY_SETS, { id: setId }, { state });
    if (isErr(updated)) return err(dbFailure(updated.error));
    return ok();
  };

  const retireSet = async (setId: string, keepRows: boolean): Promise<Result<void, DeliveryError>> => {
    const retired = await setState(setId, "retired");
    if (isErr(retired)) return retired;
    return deleteSet(setId, keepRows);
  };

  const readSequence = async (): Promise<Result<number, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: SEQUENCE });
    if (isErr(row)) return err(dbFailure(row.error));
    return ok(row.value?.seq ?? 0);
  };

  const nextSequence = async (): Promise<Result<number, DeliveryError>> => {
    for (let tries = 0; tries < SEQUENCE_TRIES; tries++) {
      const row = await db.findOne<StateRow>(STATE, { id: SEQUENCE });
      if (isErr(row)) return err(dbFailure(row.error));
      if (row.value === null) {
        const created = await db.createOne<StateRow>(STATE, { id: SEQUENCE, value: null, seq: 1, updatedAt: null });
        if (!isErr(created)) return ok(1);
        if (created.error.code !== "CONFLICT") return err(dbFailure(created.error));
        continue;
      }
      const current = row.value.seq;
      const bumped = await db.updateMany<StateRow>(STATE, { id: SEQUENCE, seq: current }, { seq: (current ?? 0) + 1 });
      if (isErr(bumped)) return err(dbFailure(bumped.error));
      if (bumped.value === 1) return ok((current ?? 0) + 1);
    }
    return err(transient("delivery/static: the change sequence kept moving – try again"));
  };

  const pruneChanges = async (newest: number): Promise<Result<void, DeliveryError>> => {
    if (newest <= CHANGE_KEEP) return ok();
    const pruned = await db.deleteMany(CHANGES, { id: { lte: sequenceId(newest - CHANGE_KEEP) } });
    if (isErr(pruned)) return err(dbFailure(pruned.error));
    return ok();
  };

  const recordChange = async (type: string, ids: readonly string[]): Promise<Result<void, DeliveryError>> => {
    const seq = await nextSequence();
    if (isErr(seq)) return seq;
    const written = await db.createOne<ChangeRow>(CHANGES, { id: sequenceId(seq.value), type, ids: [...ids] });
    if (isErr(written)) return err(dbFailure(written.error));
    if (seq.value % CHANGE_PRUNE_EVERY === 0) {
      const pruned = await pruneChanges(seq.value);
      if (isErr(pruned)) logger.error("delivery/static: could not prune the change log, the next prune removes the rows", { error: pruned.error.message });
    }
    return ok();
  };

  const logged = (what: string, data: object) => (outcome: Result<void, DeliveryError>): void => {
    if (isErr(outcome)) logger.error(`delivery/static: ${what}`, { ...data, error: outcome.error.message });
  };

  const dispatch = async (rows: readonly StatusRow[]): Promise<Result<void, DeliveryError>> => {
    if (rows.length === 0) return ok();
    if (dependencies.render === "background") {
      loop?.wake();
      return ok();
    }
    for (const row of rows) {
      try {
        await events?.emit(OUTPUT_STALE, { type: row.type, docId: row.docId, locale: row.locale, coalesceKey: statusIdOf(row.type, row.docId, row.locale) });
      } catch (error) {
        return err(transient(`delivery/static: could not queue the re-render of ${row.type}/${row.docId}/${row.locale} (${errorText(error)})`));
      }
    }
    return ok();
  };

  const dispatchToken = async (token: string): Promise<Result<number, DeliveryError>> => {
    let count = 0;
    const walked = await pagedRows({ staleToken: token }, async (rows) => {
      count += rows.length;
      return dispatch(rows);
    });
    if (isErr(walked)) return walked;
    return ok(count);
  };

  const writeMarks = async (ids: readonly string[], states: RowState[]): Promise<Result<string, DeliveryError>> => {
    const token = randomUUID();
    const at = now();
    for (const chunk of chunks([...new Set(ids)], MARK_CHUNK)) {
      const marked = await db.updateMany<StatusRow>(STATUS, { id: { in: chunk }, state: { in: states }, type: { in: deliveredTypes }, locale: { in: deliveredLocales } }, { staleAt: at, staleToken: token, staleRetryAt: at, staleAttempts: 0, staleError: null });
      if (isErr(marked)) return err(dbFailure(marked.error));
    }
    return ok(token);
  };

  const markRows = async (ids: readonly string[], states: RowState[]): Promise<Result<number, DeliveryError>> => {
    if (ids.length === 0) return ok(0);
    const token = await writeMarks(ids, states);
    if (isErr(token)) return token;
    return dispatchToken(token.value);
  };

  const remark = async (rowId: string, output: OutputRef, why: string): Promise<Result<void, DeliveryError>> => {
    const token = await writeMarks([rowId], MARKABLE);
    if (isErr(token)) {
      logger.error(`delivery/static: could not mark an output ${why}`, { ...output, error: token.error.message });
      return err(transient(`delivery/static: could not mark ${output.type}/${output.docId}/${output.locale} ${why} – try again (${token.error.message})`));
    }
    const dispatched = await dispatchToken(token.value);
    if (isErr(dispatched)) logger.error(`delivery/static: marked an output ${why} but could not raise its job; it stays marked and the recovery pass raises it`, { ...output, error: dispatched.error.message });
    return ok();
  };

  const markOwners = async (path: string): Promise<Result<void, DeliveryError>> => {
    const owners = await db.findMany<StatusRow>(STATUS, { path, state: { in: MARKABLE } }, { limit: 10 });
    if (isErr(owners)) return err(dbFailure(owners.error));
    if (owners.value.items.length === 0) return ok();
    const marked = await markRows(owners.value.items.map((row) => row.id), MARKABLE);
    if (isErr(marked)) return marked;
    return ok();
  };

  const writeSet = async (output: OutputRef, outputId: string, renderId: string, specs: DependencySpec[], inherited: string[], replaces: string | null): Promise<{ setId: string; created: string[]; count: number } | null> => {
    const rows: DependencyRow[] = specs.map((spec, n) => ({ id: dependencyRowId(spec, output, renderId, n), type: output.type, docId: output.docId, locale: output.locale, output: outputId, ...spec }));
    const created = rows.map((row) => row.id);
    const setId = setIdOf(output.type, output.docId, output.locale, renderId);
    const keys = [...inherited, ...created];
    const set = await db.createOne<DependencySet>(DEPENDENCY_SETS, { id: setId, output: outputId, keys, createdAt: now(), state: "pending", replaces });
    if (isErr(set)) {
      logger.error("delivery/static: could not record the dependencies of a render, the output is marked by every change until its next render", { ...output, error: set.error.message });
      return null;
    }
    if (rows.length > 0) {
      const written = await db.createMany<DependencyRow>(DEPENDENCIES, rows);
      if (isErr(written)) {
        logger.error("delivery/static: could not record the dependencies of a render, the output is marked by every change until its next render", { ...output, error: written.error.message });
        const rowsGone = await deleteDependencyRows(created);
        if (isErr(rowsGone)) logger.error("delivery/static: could not remove a partly written dependency set, the sweep removes it", { ...output, error: rowsGone.error.message });
        else logged("could not remove a partly written dependency set, the sweep removes it", output)(await deleteSet(setId, true));
        return null;
      }
    }
    return { setId, created, count: keys.length };
  };

  const recordSet = async (output: OutputRef, before: StatusRow | null, renderId: string, plan: SetPlan): Promise<{ setId: string; created: string[]; count: number; inheritsPrevious: boolean } | null> => {
    const outputId = before?.id ?? statusIdOf(output.type, output.docId, output.locale);
    switch (plan.kind) {
      case "none":
        return null;
      case "empty": {
        const written = await writeSet(output, outputId, renderId, [], [], before?.depSet ?? null);
        return written === null ? null : { ...written, inheritsPrevious: false };
      }
      case "known": {
        if (dependencies.rendererReadsDocument && !plan.rendererReads.some((r) => r.kind === "document" && r.type === output.type && r.id === output.docId)) {
          if (!warnedUnread.has(output.type)) {
            warnedUnread.add(output.type);
            logWarn(logger, `delivery/static: a render of ${output.type} did not read its own document through this instance, so what it read was not observed; such outputs are re-rendered on every change`, { type: output.type, docId: output.docId, locale: output.locale });
          }
          return null;
        }
        const specs = normalizeReads(plan.reads, output, dependencies.maxPerRender);
        if (specs === null) return null;
        const written = await writeSet(output, outputId, renderId, specs, [], before?.depSet ?? null);
        return written === null ? null : { ...written, inheritsPrevious: false };
      }
      case "failure": {
        if (before?.depSet === null || before?.depSet === undefined) return null;
        const previous = await db.findOne<DependencySet>(DEPENDENCY_SETS, { id: before.depSet });
        if (isErr(previous) || previous.value === null) return null;
        const specs = normalizeReads(plan.reads, output, dependencies.maxPerRender);
        if (specs === null) return null;
        const written = await writeSet(output, outputId, renderId, specs, previous.value.keys, before.depSet);
        return written === null ? null : { ...written, inheritsPrevious: true };
      }
    }
  };

  const commit = async (flight: Flight, output: OutputRef, before: StatusRow | null, renderId: string, target: Target, work: Work): Promise<Result<RenderOutcome, DeliveryError>> => {
    const set = await recordSet(output, before, renderId, work.set);
    const dropOwnSet = async (): Promise<void> => {
      if (set === null) return;
      const rowsGone = await deleteDependencyRows(set.created);
      if (isErr(rowsGone)) {
        logger.error("delivery/static: could not remove the dependencies of a render that lost, the sweep removes them", { ...output, error: rowsGone.error.message });
        return;
      }
      const removed = await db.deleteMany(DEPENDENCY_SETS, { id: set.setId });
      if (isErr(removed)) logger.error("delivery/static: could not remove the dependency set of a render that lost, the sweep removes it", { ...output, error: removed.error.message });
    };
    const at = now();
    const version = (before?.version ?? 0) + 1;
    const newKeys: Record<string, string> | null = target.state === "live" ? work.written : target.path === null ? {} : null;
    const oldPath = before === null ? null : before.path;
    const leftPath = before !== null && oldPath !== null && oldPath !== target.path ? leftBehind(oldPath, Object.values(recordedKeys(before)), false) : [];
    const currentKeys = new Set(Object.values(work.written));
    const leftFormats = before !== null && oldPath !== null && oldPath === target.path && target.state === "live" ? leftBehind(oldPath, Object.values(recordedKeys(before)).filter((key) => !currentKeys.has(key)), true) : [];
    const leftPartway = work.renderPath !== null && work.renderPath !== target.path ? leftBehind(work.renderPath, Object.values(work.written), false) : [];
    const carried = before === null ? null : pendingOf(before);
    const pendingList = [...(carried ?? []), ...leftPath, ...leftFormats, ...leftPartway];
    const pending = pendingList.length === 0 ? null : pendingList;
    const fields: Partial<Omit<StatusRow, "id">> = {
      state: target.state,
      path: target.path,
      error: target.error,
      updatedAt: at,
      version,
      depSet: set?.setId ?? null,
      depCount: set?.count ?? null,
      ...(target.state === "live" ? { publishedAt: at } : {}),
      ...(newKeys === null ? {} : { writtenKeys: newKeys }),
      pendingRemoval: pending,
    };
    let won: boolean;
    if (before) {
      const swapped = await db.updateMany<StatusRow>(STATUS, { id: before.id, version: before.version }, fields);
      if (isErr(swapped)) {
        await dropOwnSet();
        return err(dbFailure(swapped.error));
      }
      won = swapped.value === 1;
    } else {
      const created = await db.createOne<StatusRow>(STATUS, {
        id: statusIdOf(output.type, output.docId, output.locale),
        type: output.type,
        docId: output.docId,
        locale: output.locale,
        state: target.state,
        path: target.path,
        writtenKeys: newKeys,
        error: target.error,
        publishedAt: target.state === "live" ? at : null,
        updatedAt: at,
        version: 1,
        depSet: set?.setId ?? null,
        depCount: set?.count ?? null,
        staleAt: null,
        staleToken: null,
        staleRetryAt: null,
        staleAttempts: 0,
        staleError: null,
        claimedBy: null,
        claimedAt: null,
        pendingRemoval: pending,
      });
      if (isErr(created) && created.error.code !== "CONFLICT") {
        await dropOwnSet();
        return err(dbFailure(created.error));
      }
      won = !isErr(created);
    }

    if (won) {
      const ownId = before?.id ?? statusIdOf(output.type, output.docId, output.locale);
      if (pending !== null) {
        const failed = await removePending(ownId, target.path, pending, newKeys ?? before?.writtenKeys ?? null);
        for (const { entry, error } of failed) {
          const what = entry.own ? "files a re-render no longer writes" : leftPartway.includes(entry) ? "the files of a render that failed partway" : "the files of a path this output left";
          logger.error(`delivery/static: could not remove ${what}, the recovery pass removes them`, { ...output, path: entry.path, error: error.message });
        }
        if (failed.length === 0) {
          const cleared = await db.updateMany<StatusRow>(STATUS, { id: ownId, version }, { pendingRemoval: null });
          if (isErr(cleared)) logger.error("delivery/static: could not record that the files an output left are removed, the recovery pass removes them again", { ...output, error: cleared.error.message });
        }
      }
      const previousSet = before?.depSet ?? null;
      if (previousSet !== null && previousSet !== set?.setId) logged("could not retire the previous dependency set, the sweep removes it", output)(await setState(previousSet, "retired"));
      if (set !== null) logged("could not adopt the new dependency set, the sweep adopts it", output)(await setState(set.setId, "current"));
      if (previousSet !== null && previousSet !== set?.setId) logged("could not remove the previous dependency set, the sweep removes it", output)(await deleteSet(previousSet, set?.inheritsPrevious === true));
      const keepsItsMark = work.failure !== null && typeof before?.staleToken === "string";
      let overlaps = false;
      if (target.state !== "draft" && !keepsItsMark) {
        const checked = await overlapped(flight, output, set === null ? null : readsOf(work.set), target.state === "live" ? target.path : null);
        if (isErr(checked)) logger.error("delivery/static: could not read the change log, the output is marked again to be safe", { ...output, error: checked.error.message });
        overlaps = isErr(checked) || checked.value;
      }
      if (overlaps) {
        const remarked = await remark(ownId, output, "whose render overlapped a change");
        if (isErr(remarked)) return remarked;
      } else if (work.failure === null && before?.staleToken) {
        const cleared = await db.updateMany<StatusRow>(STATUS, { id: ownId, staleToken: before.staleToken }, { staleToken: null, staleAt: null, staleRetryAt: null, staleAttempts: 0, staleError: null });
        if (isErr(cleared)) return err(dbFailure(cleared.error));
      } else if (work.failure !== null && !keepsItsMark) {
        const failedAt = now();
        const marked = await db.updateMany<StatusRow>(STATUS, { id: ownId, version, staleToken: null }, { staleAt: failedAt, staleToken: randomUUID(), staleRetryAt: failedAt + backoffMs(1), staleAttempts: 1, staleError: work.failure });
        if (isErr(marked)) return err(dbFailure(marked.error));
        if (marked.value > 0) loop?.wake();
      }
      const after = await db.findOne<StatusRow>(STATUS, { id: ownId });
      if (isErr(after)) return err(dbFailure(after.error));
      return ok({ status: after.value === null ? null : toPublic(after.value), failure: work.failure });
    }

    const after = await readRow(output.type, output.docId, output.locale);
    if (isErr(after)) return after;
    const current = after.value;
    if (current === null && before?.state === "deleted") {
      await dropOwnSet();
      return commit(flight, output, null, renderId, target, work);
    }
    const stillServed = current !== null && (current.state === "live" || current.state === "error");
    if (Object.keys(work.written).length > 0 && work.renderPath !== null && !(stillServed && current.path === work.renderPath)) {
      const owned = await pathOwned(work.renderPath);
      if (isErr(owned)) return owned;
      if (!owned.value) logged("could not remove the files of a render that lost", { ...output, path: work.renderPath })(await removeFiles(work.renderPath, Object.values(work.written)));
    }
    await dropOwnSet();
    if (stillServed) {
      const remarked = await remark(current.id, output, "after a newer write won against its render");
      if (isErr(remarked)) return remarked;
    }
    const reread = await readRow(output.type, output.docId, output.locale);
    if (isErr(reread)) return reread;
    return ok({ status: reread.value === null || reread.value.state === "deleted" ? null : toPublic(reread.value), failure: work.failure });
  };

  const startFlight = async (): Promise<Result<Flight, DeliveryError>> => {
    const since = await readSequence();
    if (isErr(since)) return since;
    return ok({ since: since.value });
  };

  const overlapped = async (flight: Flight, self: OutputRef, reads: readonly ObservedRead[] | null, livePath: string | null): Promise<Result<boolean, DeliveryError>> => {
    let last = sequenceId(flight.since);
    for (;;) {
      const page = await db.findMany<ChangeRow>(CHANGES, { id: { gt: last } }, { sort: { id: "asc" }, limit: CHANGE_PAGE });
      if (isErr(page)) return err(dbFailure(page.error));
      for (const change of page.value.items) if (touches(reads, change, self, livePath)) return ok(true);
      const tail = page.value.items.at(-1);
      if (page.value.items.length < CHANGE_PAGE || tail === undefined) break;
      last = tail.id;
    }
    const newest = await readSequence();
    if (isErr(newest)) return newest;
    return ok(newest.value - CHANGE_KEEP > flight.since);
  };

  const renderWithTimeout = async (input: RenderInput): Promise<Result<RenderOutput, RendererError> | "timeout"> => {
    const rendering = renderer.render(input);
    const settled = rendering.then(
      (value) => ({ value }),
      (reason: unknown) => ({ reason }),
    );
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), dependencies.renderTimeoutSeconds * 1000);
      timer.unref();
    });
    const winner = await Promise.race([settled, timeout]);
    clearTimeout(timer);
    if (winner === "timeout") {
      abandoned += 1;
      void settled.then(() => {
        abandoned -= 1;
      });
      return "timeout";
    }
    if ("reason" in winner) throw winner.reason;
    return winner.value;
  };

  const renderFormats = async (type: string, id: string, locale: string | undefined, path: string, document: Record<string, unknown>): Promise<{ outputs: Array<{ format: string; output: RenderOutput }> } | { failure: string }> => {
    const outputs: Array<{ format: string; output: RenderOutput }> = [];
    for (const format of config.formats) {
      const rendered = await renderWithTimeout({ type, id, ...(locale === undefined ? {} : { locale }), path, format, document });
      if (rendered === "timeout") return { failure: `render timed out after ${dependencies.renderTimeoutSeconds}s` };
      if (isErr(rendered)) return { failure: rendered.error.message };
      for (const asset of rendered.value.assets ?? []) {
        const assetPath = asset.path.replace(/^\/+/, "");
        if (assetPath === "" || assetPath.split("/").some((p) => p === "..")) throw new Error(`delivery/static: invalid asset path ${JSON.stringify(asset.path)}`);
        const reservedAsset = reservedMatch(`/${assetPath}`, config.reservedPaths);
        if (reservedAsset !== undefined) return { failure: `asset /${assetPath} lies under the reserved path ${reservedAsset}` };
      }
      outputs.push({ format, output: rendered.value });
    }
    return { outputs };
  };

  const publishLocale = async (type: string, id: string, locale: string | undefined): Promise<Result<RenderOutcome, DeliveryError>> => {
    renderStarts += 1;
    rendersInFlight += 1;
    try {
      const flight = await startFlight();
      if (isErr(flight)) return flight;
      return await renderLocale(flight.value, type, id, locale);
    } finally {
      rendersInFlight -= 1;
    }
  };

  const putFile = async (key: string, data: Uint8Array, contentType: string, copyOnRecord: boolean, noteCopy: (copyKey: string) => void = () => {}): Promise<Result<void, KestrelError>> => {
    const compress = config.precompress && isCompressible(contentType);
    const copyKey = copyKeyOf(key);
    if (compress) {
      const ready = await copiesReady();
      if (isErr(ready)) return ready;
    }
    const packed = compress ? await gzipBytes(data) : null;
    if (compress || copyOnRecord) {
      const gone = await blobs.remove(copyKey);
      if (isErr(gone)) return gone;
    }
    const stored = await blobs.put(key, data, { contentType });
    if (isErr(stored) || packed === null) return stored;
    noteCopy(copyKey);
    const copied = await blobs.put(copyKey, packed, { contentType: "application/gzip" });
    if (isErr(copied)) await blobs.remove(copyKey);
    return copied;
  };

  const renderLocale = async (flight: Flight, type: string, id: string, locale: string | undefined): Promise<Result<RenderOutcome, DeliveryError>> => {
    const tc = typeConfig(type);
    const output: OutputRef = { type, docId: id, locale: locale ?? "" };
    const found = await readRow(type, id, output.locale);
    if (isErr(found)) return found;
    const before = found.value;
    const renderId = randomUUID();
    const statusFilter = { [tc.statusField]: tc.publishedValue };
    const viewResult = await publishedLocale(content, type, id, locale, statusFilter, { fallback: config.fallback });
    if (isErr(viewResult)) return err(transientOnly(viewResult.error, "content@1"));
    const view = viewResult.value === null || tc.omitHiddenBlocks === undefined ? viewResult.value : omitHiddenBlocksIn(viewResult.value, tc.omitHiddenBlocks);
    if (!view) {
      if (before?.state === "deleted") return ok({ status: null, failure: null });
      return commit(flight, output, before, renderId, { state: "draft", path: null, error: null }, { renderPath: null, written: {}, set: { kind: "none" }, failure: null });
    }
    const rules = { ...(tc.home === undefined ? {} : { home: tc.home }), slugField: tc.slugField, prefixPrimary: config.prefixPrimary, fallback: config.fallback, filter: statusFilter };
    const options = { ...(locale === undefined ? {} : { locale }), rules };
    const linkScope = await observeReads(() => site.resolveLinks(type, view, options));
    if (linkScope.result.status === "rejected") throw linkScope.result.reason;
    const linked = linkScope.result.value;
    if (isErr(linked)) return err(transientOnly(linked.error, "site@1"));
    const doc = linked.value;
    const path = site.pathOf(type, doc, options);
    const keptPath = before !== null && (before.state === "live" || before.state === "error") ? before.path : null;
    const failed = (message: string, work: Omit<Work, "failure" | "set">, reads: ObservedRead[]): Promise<Result<RenderOutcome, DeliveryError>> =>
      commit(flight, output, before, renderId, { state: "error", path: keptPath, error: message }, { ...work, set: { kind: "failure", reads }, failure: message });
    if (path === null) return commit(flight, output, before, renderId, { state: "error", path: null, error: "no public path" }, { renderPath: null, written: {}, set: { kind: "empty" }, failure: null });
    const reservedPage = reservedMatch(path, config.reservedPaths);
    if (reservedPage !== undefined) return failed(`path ${path} is reserved (${reservedPage})`, { renderPath: null, written: {} }, linkScope.reads);

    const renderScope = await observeReads(() => renderFormats(type, id, locale, path, doc));
    const reads = [...linkScope.reads, ...renderScope.reads];
    if (renderScope.result.status === "rejected") return failed(errorText(renderScope.result.reason), { renderPath: null, written: {} }, reads);
    const rendered = renderScope.result.value;
    if ("failure" in rendered) return failed(rendered.failure, { renderPath: null, written: {} }, reads);

    const written: Record<string, string> = {};
    const recorded = new Set(Object.values(before?.writtenKeys ?? {}));
    try {
      for (const { output: out } of rendered.outputs) {
        for (const asset of out.assets ?? []) {
          const assetKey = `${config.prefix}${asset.path.replace(/^\/+/, "")}`;
          if (uploadedAssets.has(assetKey)) continue;
          const put = await putFile(assetKey, bytes(asset.data), asset.contentType, false);
          if (isErr(put)) return failed(put.error.message, { renderPath: path, written }, reads);
          uploadedAssets.add(assetKey);
        }
      }
      for (const { format, output: out } of rendered.outputs) {
        const key = keyFor(config.prefix, path, out.extension);
        written[format] = key;
        const stored = await putFile(key, bytes(out.data), out.contentType, recorded.has(copyKeyOf(key)), (copy) => {
          written[copyKeyOf(format)] = copy;
        });
        if (isErr(stored)) return failed(stored.error.message, { renderPath: path, written }, reads);
      }
    } catch (error) {
      return failed(errorText(error), { renderPath: path, written }, reads);
    }
    return commit(flight, output, before, renderId, { state: "live", path, error: null }, { renderPath: path, written, set: { kind: "known", reads, rendererReads: renderScope.reads }, failure: null });
  };

  const publish: Delivery["publish"] = async (type, id) => {
    typeConfig(type);
    const out: PublishStatus[] = [];
    for (const locale of locales.length > 0 ? locales : [undefined]) {
      const outcome = await publishLocale(type, id, locale);
      if (isErr(outcome)) return outcome;
      if (outcome.value.status) out.push(outcome.value.status);
    }
    return ok(out);
  };

  const filterFor = (type: string): Filter => {
    const tc = typeConfig(type);
    return { [tc.statusField]: tc.publishedValue };
  };

  const candidateOf = (row: StatusRow, path: string, state: "live" | "error"): IndexCandidate => ({
    rowId: row.id,
    type: row.type,
    docId: row.docId,
    locale: row.locale,
    path,
    state,
    html: async () => {
      const recordedHtml = row.writtenKeys?.html;
      const key = recordedHtml !== undefined && underPath(recordedHtml, path) ? recordedHtml : keyFor(config.prefix, path, "html");
      const blob = await blobs.get(key);
      if (isErr(blob)) return err(transientOnly(blob.error, "blobstore@1"));
      return ok(blob.value ? new TextDecoder().decode(blob.value) : null);
    },
  });

  const publishedExists = async (): Promise<Result<boolean, DeliveryError>> => {
    for (const type of deliveredTypes) {
      for (const locale of locales.length > 0 ? locales : [undefined]) {
        const page = await content.list(type, filterFor(type), { ...(locale === undefined ? {} : { locale }), limit: 1 });
        if (isErr(page)) return err(transientOnly(page.error, "content@1"));
        if (page.value.items.length > 0) return ok(true);
      }
    }
    return ok(false);
  };

  const indexFiles = createIndexFiles(
    { siteUrl, sitemap: config.sitemap, robots, llms: config.llms, prefix: config.prefix, precompress: config.precompress },
    {
      content,
      blobs,
      logger,
      copiesReady: () => copiesReady(),
      fallback: config.fallback,
      defaultLocale: model.defaultLocale,
      hasLocales: locales.length > 0,
      types: deliveredTypes,
      filterFor,
      candidates: (type, visit) =>
        pagedRows({ type, state: { in: MARKABLE }, path: { ne: null }, locale: { in: deliveredLocales } }, async (rows) => {
          const page: IndexCandidate[] = [];
          for (const row of rows) if (row.path !== null && (row.state === "live" || row.state === "error")) page.push(candidateOf(row, row.path, row.state));
          const visited = await visit(page);
          if (isErr(visited)) return err(transientOnly(visited.error, "index export"));
          return ok();
        }),
      publishedExists,
      written: {
        read: async (file) => {
          const row = await db.findOne<StateRow>(STATE, { id: file });
          return isErr(row) ? err(dbFailure(row.error)) : ok(row.value?.value || null);
        },
        write: (file, hash) => writeState(file, hash ?? ""),
      },
      stopping: () => stopping,
      interleave: () => runDueIndexes(),
    },
  );

  const isOutcome = (value: unknown): value is Omit<ExportOutcome, "skipped"> & { skipped?: unknown } => isRecord(value) && typeof value.at === "number" && typeof value.entries === "number" && (value.error === null || typeof value.error === "string");

  const readOutcome = async (id: string): Promise<Result<ExportOutcome | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id });
    if (isErr(row)) return err(dbFailure(row.error));
    const raw = row.value?.value;
    if (raw === null || raw === undefined) return ok(null);
    try {
      const parsed: unknown = JSON.parse(raw);
      return ok(isOutcome(parsed) ? { at: parsed.at, entries: parsed.entries, error: parsed.error, skipped: parsed.skipped === true } : null);
    } catch {
      return ok(null);
    }
  };

  let copiesRecorded = false;
  const recordCopies = async (): Promise<Result<void, DeliveryError>> => {
    const recorded = await writeState(COPIES, JSON.stringify({ at: now() }));
    if (isErr(recorded)) return recorded;
    copiesRecorded = true;
    return ok();
  };
  const copiesReady = async (): Promise<Result<void, DeliveryError>> => (copiesRecorded ? ok() : recordCopies());

  const recordedAt = (raw: string | null | undefined): number => {
    try {
      const parsed: unknown = JSON.parse(raw ?? "");
      return isRecord(parsed) && typeof parsed.at === "number" ? parsed.at : 0;
    } catch {
      return 0;
    }
  };

  const settleCopies = async (): Promise<Result<void, DeliveryError>> => {
    if (config.precompress) return recordCopies();
    const row = await db.findOne<StateRow>(STATE, { id: COPIES });
    if (isErr(row)) return err(dbFailure(row.error));
    if (row.value === null) return ok();
    const listed = await blobs.list(config.prefix);
    if (isErr(listed)) return err(transientOnly(listed.error, "blobstore@1"));
    const keys = new Set(listed.value.map((entry) => entry.key));
    const otherSites = otherSitesIn(keys);
    for (const key of keys) {
      const source = key.slice(0, -COPY_SUFFIX.length);
      if (!key.endsWith(COPY_SUFFIX) || !keys.has(source) || !COPY_SOURCE.test(source)) continue;
      const path = `/${source.slice(config.prefix.length)}`;
      if (reservedMatch(path, config.reservedPaths) !== undefined || reservedMatch(path, otherSites) !== undefined) continue;
      const removed = await blobs.remove(key);
      if (isErr(removed)) return err(transientOnly(removed.error, "blobstore@1"));
    }
    if (now() - recordedAt(row.value.value) <= claimTtlMs) return ok();
    const cleared = await db.deleteMany(STATE, { id: COPIES });
    return isErr(cleared) ? err(dbFailure(cleared.error)) : ok();
  };

  const writeState = async (id: string, value: string): Promise<Result<void, DeliveryError>> => {
    const at = now();
    for (let tries = 0; tries < 2; tries++) {
      const updated = await db.updateMany<StateRow>(STATE, { id }, { value, updatedAt: at });
      if (isErr(updated)) return err(dbFailure(updated.error));
      if (updated.value > 0) return ok();
      const created = await db.createOne<StateRow>(STATE, { id, value, seq: null, updatedAt: at });
      if (!isErr(created)) return ok();
      if (created.error.code !== "CONFLICT") return err(dbFailure(created.error));
    }
    return err(transient(`delivery/static: the state row ${id} kept changing – try again`));
  };

  const recorded = (id: string) => async (outcome: Result<ExportCount, KestrelError>): Promise<Result<{ entries: number }, DeliveryError>> => {
    if (isErr(outcome) && stopping) return err(transientOnly(outcome.error, "index export"));
    const entry: ExportOutcome = isErr(outcome) ? { at: now(), entries: 0, error: outcome.error.message, skipped: false } : { at: now(), entries: outcome.value.entries, error: null, skipped: outcome.value.skipped === true };
    logged("could not record the outcome of an export", { id })(await writeState(id, JSON.stringify(entry)));
    if (isErr(outcome)) return err(transientOnly(outcome.error, "index export"));
    return ok({ entries: outcome.value.entries });
  };

  const exportIndexesNow: Delivery["exportIndexes"] = async () => recorded(INDEXES_OUTCOME)(await indexFiles.exportIndexes());
  const exportLlmsFullNow: Delivery["exportLlmsFull"] = async () => recorded(LLMS_FULL_OUTCOME)(await indexFiles.exportLlmsFull());

  const claim = async (rowId: string): Promise<Result<string | null, DeliveryError>> => {
    const at = now();
    const released = await db.updateMany<StatusRow>(STATUS, { id: rowId, claimedAt: { lte: at - claimTtlMs } }, { claimedBy: null, claimedAt: null });
    if (isErr(released)) return err(dbFailure(released.error));
    const token = randomUUID();
    const won = await db.updateMany<StatusRow>(STATUS, { id: rowId, claimedBy: null }, { claimedBy: token, claimedAt: at });
    if (isErr(won)) return err(dbFailure(won.error));
    return ok(won.value === 1 ? token : null);
  };

  const release = async (rowId: string, token: string): Promise<void> => {
    const released = await db.updateMany<StatusRow>(STATUS, { id: rowId, claimedBy: token }, { claimedBy: null, claimedAt: null });
    if (isErr(released)) logger.error("delivery/static: could not release a render claim, it expires after claimTtlSeconds", { id: rowId, error: released.error.message });
  };

  const recordFailure = async (row: StatusRow, message: string): Promise<void> => {
    if (row.staleToken === null) return;
    const attempts = attemptsOf(row) + 1;
    const recorded = await db.updateMany<StatusRow>(STATUS, { id: row.id, staleToken: row.staleToken }, { staleAttempts: attempts, staleError: message, staleRetryAt: now() + backoffMs(attempts) });
    if (isErr(recorded)) logger.error("delivery/static: could not record a failed re-render", { id: row.id, error: recorded.error.message });
    logger.error("delivery/static: re-render failed", { type: row.type, docId: row.docId, locale: row.locale, attempts, error: message });
  };

  const renderMarked = async (row: StatusRow): Promise<Result<RenderOutcome, DeliveryError>> => {
    let outcome: Result<RenderOutcome, DeliveryError>;
    try {
      outcome = await publishLocale(row.type, row.docId, row.locale === "" ? undefined : row.locale);
    } catch (error) {
      outcome = err(transient(`delivery/static: rendering ${row.type}/${row.docId}/${row.locale} threw: ${errorText(error)}`));
    }
    if (isErr(outcome)) await recordFailure(row, outcome.error.message);
    else if (outcome.value.failure !== null) await recordFailure(row, outcome.value.failure);
    return outcome;
  };

  const raise = async (event: string, coalesceKey: string, what: string): Promise<Result<void, DeliveryError>> => {
    try {
      await events?.emit(event, { coalesceKey });
    } catch (error) {
      return err(transient(`delivery/static: could not queue the ${what} export (${errorText(error)})`));
    }
    return ok();
  };

  const requestIndexFiles = async (): Promise<Result<void, DeliveryError>> => {
    if (dependencies.render === "background") {
      indexesWindowAt ??= now() + dependencies.indexesDelayMs;
      loop?.wake();
      return ok();
    }
    return raise(INDEXES_STALE, INDEXES_COALESCE_KEY, "index");
  };

  const requestLlmsFull = async (): Promise<Result<void, DeliveryError>> => {
    if (!config.llms.full) return ok();
    if (dependencies.render === "background") {
      llmsFullRequested = true;
      loop?.wake();
      return ok();
    }
    return raise(LLMS_STALE, LLMS_COALESCE_KEY, "llms-full.txt");
  };

  const requestIndexesNow: Delivery["requestIndexes"] = async () => {
    const indexes = await requestIndexFiles();
    if (isErr(indexes)) return indexes;
    return requestLlmsFull();
  };

  const entryPath = (row: Pick<StatusRow, "state" | "path"> | null): string | null => (row !== null && (row.state === "live" || row.state === "error") ? row.path : null);

  const requestAfterRender = async (before: StatusRow): Promise<void> => {
    logged("could not request an llms-full.txt export after a re-render", { id: before.id })(await requestLlmsFull());
    const after = await db.findOne<StatusRow>(STATUS, { id: before.id });
    if (!isErr(after) && entryPath(after.value) === entryPath(before)) return;
    logged("could not request an index export after a re-render", { id: before.id })(await requestIndexFiles());
  };

  const releaseExpiredClaims = async (): Promise<Result<number, DeliveryError>> => {
    const released = await db.updateMany<StatusRow>(STATUS, { claimedAt: { lte: now() - claimTtlMs } }, { claimedBy: null, claimedAt: null });
    if (isErr(released)) return err(dbFailure(released.error));
    return ok(released.value);
  };

  const unwrap = <T>(result: Result<T, DeliveryError>): T => {
    if (isErr(result)) throw new Error(result.error.message);
    return result.value;
  };

  const exportBackoffMs = (failures: number): number => Math.max(1000, backoffMs(failures));

  const attempt = async (run: () => Promise<Result<{ entries: number }, DeliveryError>>): Promise<string | null> => {
    try {
      const exported = await run();
      return isErr(exported) ? exported.error.message : null;
    } catch (error) {
      return errorText(error);
    }
  };

  const indexesDueAt = (): number | null => (indexesWindowAt === null ? indexesRetryAt : indexesRetryAt === null ? indexesWindowAt : Math.min(indexesWindowAt, indexesRetryAt));
  const indexesDue = (): boolean => {
    const due = indexesDueAt();
    return !stopping && due !== null && now() >= due;
  };

  const runIndexesWindow = async (): Promise<void> => {
    indexesWindowAt = null;
    indexesRetryAt = null;
    const failed = await attempt(exportIndexesNow);
    if (failed === null) {
      indexesFailures = 0;
      return;
    }
    if (stopping) return;
    indexesFailures += 1;
    indexesRetryAt = now() + exportBackoffMs(indexesFailures);
    logger.error("delivery/static: the index export failed, the re-renders go on and the export is retried", { error: failed, attempts: indexesFailures, retryAt: indexesRetryAt });
  };

  const runDueIndexes = async (): Promise<void> => {
    if (dependencies.render === "background" && indexesDue()) await runIndexesWindow();
  };

  const runLlmsFull = async (): Promise<void> => {
    llmsFullRequested = false;
    llmsFullRetryAt = null;
    const failed = await attempt(exportLlmsFullNow);
    if (failed === null) {
      llmsFullFailures = 0;
      return;
    }
    if (stopping) return;
    llmsFullFailures += 1;
    llmsFullRequested = true;
    llmsFullRetryAt = now() + exportBackoffMs(llmsFullFailures);
    logger.error("delivery/static: the llms-full.txt export failed and is retried", { error: failed, attempts: llmsFullFailures, retryAt: llmsFullRetryAt });
  };

  const pass = async (): Promise<PassOutcome> => {
    unwrap(await releaseExpiredClaims());
    if (indexesDue()) await runIndexesWindow();
    const at = now();
    const due = await db.findMany<StatusRow>(STATUS, { staleRetryAt: { lte: at }, claimedBy: null, staleAttempts: { lt: dependencies.maxAttempts }, type: { in: deliveredTypes } }, { sort: { staleRetryAt: "asc" }, limit: LOOP_BATCH });
    if (isErr(due)) throw new Error(due.error.message);
    if (due.value.items.length > 0) {
      const token = randomUUID();
      const claimed = await db.updateMany<StatusRow>(STATUS, { id: { in: due.value.items.map((r) => r.id) }, claimedBy: null }, { claimedBy: token, claimedAt: at });
      if (isErr(claimed)) throw new Error(claimed.error.message);
      const mine = await db.findMany<StatusRow>(STATUS, { claimedBy: token }, { sort: { staleRetryAt: "asc" } });
      if (isErr(mine)) throw new Error(mine.error.message);
      for (const row of mine.value.items) {
        try {
          if (row.staleToken !== null && !stopping) {
            const renewed = await db.updateMany<StatusRow>(STATUS, { id: row.id, claimedBy: token }, { claimedAt: now() });
            if (isErr(renewed) || renewed.value !== 1) continue;
            await renderMarked(row);
            await requestAfterRender(row);
          }
        } finally {
          await release(row.id, token);
        }
      }
      return { busy: true, sleepMs: null };
    }
    if (!stopping && llmsFullRequested && indexesWindowAt === null && (llmsFullRetryAt === null || now() >= llmsFullRetryAt)) {
      await runLlmsFull();
      return { busy: true, sleepMs: null };
    }
    const next = await db.findMany<StatusRow>(STATUS, { staleRetryAt: { gt: at }, staleAttempts: { lt: dependencies.maxAttempts } }, { sort: { staleRetryAt: "asc" }, limit: 1 });
    if (isErr(next)) throw new Error(next.error.message);
    const wakeAts = [next.value.items[0]?.staleRetryAt ?? null, indexesDueAt(), llmsFullRequested ? llmsFullRetryAt : null].filter((v): v is number => v !== null);
    if (wakeAts.length === 0) return { busy: false, sleepMs: null };
    return { busy: false, sleepMs: Math.max(0, Math.min(...wakeAts) - now()) };
  };

  if (dependencies.render === "background") loop = createBackgroundLoop(pass, logger, "delivery/static");

  const markDependents: Delivery["markDependents"] = async (type, ids) => {
    const changed = [...new Set(ids)];
    const recorded = await recordChange(type, changed);
    if (isErr(recorded)) return recorded;
    const outputs = new Set<string>();
    const isModelType = model.types[type] !== undefined;
    for (const id of changed) {
      const rows = await scan<DependencyRow>(db, DEPENDENCIES, dependencyPrefix("document", type, id));
      if (isErr(rows)) return err(dbFailure(rows.error));
      const pathGroups = new Map<string, { locale: string; rules: Record<string, unknown>; path: string | null; outputs: string[] }>();
      for (const row of rows.value) {
        if (row.kind === "document") outputs.add(row.output);
        if (row.kind !== "path" || !isModelType) continue;
        const key = `${row.depLocale ?? ""}\u0000${canonicalJson(row.rules)}\u0000${row.path ?? ""}`;
        const group = pathGroups.get(key) ?? { locale: row.depLocale ?? "", rules: row.rules ?? {}, path: row.path, outputs: [] };
        group.outputs.push(row.output);
        pathGroups.set(key, group);
      }
      for (const group of pathGroups.values()) {
        const stub = { id: "", createdAt: 0, updatedAt: 0, ref: { type: "internal", collection: type, id } };
        const resolved = await site.resolveLinks(type, stub, { ...(group.locale === "" ? {} : { locale: group.locale }), rules: group.rules });
        const link = isErr(resolved) ? undefined : resolved.value._links?.[id];
        const current = link !== undefined && "path" in link && typeof link.path === "string" ? link.path : null;
        if (isErr(resolved) || current !== group.path) for (const o of group.outputs) outputs.add(o);
      }
    }
    const typeRows = await scan<DependencyRow>(db, DEPENDENCIES, dependencyPrefix("type", type, null));
    if (isErr(typeRows)) return err(dbFailure(typeRows.error));
    for (const row of typeRows.value) outputs.add(row.output);
    const queryRows = await scan<DependencyRow>(db, DEPENDENCIES, dependencyPrefix("query", type, null));
    if (isErr(queryRows)) return err(dbFailure(queryRows.error));
    const queryGroups = new Map<string, { locale: string | null; filter: Record<string, unknown>; outputs: string[] }>();
    for (const row of queryRows.value) {
      const key = `${row.depLocale ?? ""}\u0000${canonicalJson(row.filter)}`;
      const group = queryGroups.get(key) ?? { locale: row.depLocale, filter: row.filter ?? {}, outputs: [] };
      group.outputs.push(row.output);
      queryGroups.set(key, group);
    }
    for (const group of queryGroups.values()) {
      for (const id of changed) {
        if (idExcludes(group.filter, id)) continue;
        let member = true;
        try {
          const page = await content.list(type, { ...group.filter, id }, { ...(group.locale === null ? {} : { locale: group.locale }), limit: 1 });
          if (!isErr(page)) member = page.value.items.length > 0;
        } catch {
          member = true;
        }
        if (member) {
          for (const o of group.outputs) outputs.add(o);
          break;
        }
      }
    }
    const unknown = await pagedRows({ depSet: null, state: { in: MARKABLE }, type: { in: deliveredTypes }, locale: { in: deliveredLocales } }, (rows) => {
      for (const row of rows) outputs.add(row.id);
      return ok();
    });
    if (isErr(unknown)) return unknown;
    const marked = await markRows([...outputs], MARKABLE);
    if (isErr(marked)) return marked;
    return ok({ marked: marked.value });
  };

  const sweepSets = async (filter: Filter): Promise<Result<number, DeliveryError>> => {
    let swept = 0;
    let last: string | undefined;
    for (;;) {
      const sets = await db.findMany<DependencySet>(DEPENDENCY_SETS, last === undefined ? filter : { ...filter, id: { gt: last } }, { sort: { id: "asc" }, limit: ROW_PAGE });
      if (isErr(sets)) return err(dbFailure(sets.error));
      for (const set of sets.value.items) {
        const owner = await db.findOne<StatusRow>(STATUS, { id: set.output });
        if (isErr(owner)) return err(dbFailure(owner.error));
        if (owner.value?.depSet === set.id) {
          const adopted = await setState(set.id, "current");
          if (isErr(adopted)) return adopted;
          if (set.replaces !== null && set.replaces !== set.id) {
            const replaced = await setState(set.replaces, "retired");
            if (isErr(replaced)) return replaced;
          }
          continue;
        }
        const shared = owner.value?.depSet ? await db.findOne<DependencySet>(DEPENDENCY_SETS, { id: owner.value.depSet }) : undefined;
        if (shared !== undefined && isErr(shared)) return err(dbFailure(shared.error));
        if (shared !== undefined && shared.value === null) continue;
        const keep = new Set(shared?.value?.keys ?? []);
        const rows = await deleteDependencyRows(set.keys.filter((k) => !keep.has(k)));
        if (isErr(rows)) return rows;
        const removed = await db.deleteMany(DEPENDENCY_SETS, { id: set.id });
        if (isErr(removed)) return err(dbFailure(removed.error));
        swept += 1;
      }
      last = sets.value.items.at(-1)?.id;
      if (sets.value.items.length < ROW_PAGE || last === undefined) return ok(swept);
    }
  };

  const markMoved: Delivery["markMoved"] = async (moves) => {
    const byType = new Map<string, Set<string>>();
    for (const move of moves) byType.set(move.type, (byType.get(move.type) ?? new Set<string>()).add(move.id));
    const own: string[] = [];
    for (const [type, ids] of byType) {
      if (!deliveredTypes.includes(type)) continue;
      for (const chunk of chunks([...ids], MARK_CHUNK)) {
        const listed = await pagedRows({ type, docId: { in: chunk } }, (rows) => {
          for (const row of rows) if (deliveredLocales.includes(row.locale)) own.push(row.id);
          return ok();
        });
        if (isErr(listed)) return listed;
      }
    }
    const marked = await markRows(own, MARKABLE);
    if (isErr(marked)) return marked;
    let total = marked.value;
    for (const [type, ids] of byType) {
      const dependents = await markDependents(type, [...ids]);
      if (isErr(dependents)) return dependents;
      total += dependents.value.marked;
    }
    return ok({ marked: total });
  };

  const markAll: Delivery["markAll"] = async (type) => {
    typeConfig(type);
    const token = randomUUID();
    const at = now();
    const mark = { staleAt: at, staleToken: token, staleRetryAt: at, staleAttempts: 0, staleError: null };
    const existing = await db.updateMany<StatusRow>(STATUS, { type, state: { in: ALL_OUTPUTS }, locale: { in: deliveredLocales } }, mark);
    if (isErr(existing)) return err(dbFailure(existing.error));
    const targets = locales.length > 0 ? locales : [""];
    for (let offset = 0; ; offset += PAGE) {
      const page = await content.list(type, {}, { limit: PAGE, offset });
      if (isErr(page)) return err(transientOnly(page.error, "content@1"));
      const docIds = page.value.items.map((d) => d.id);
      if (docIds.length > 0) {
        const have = new Set<string>();
        const listed = await pagedRows({ type, docId: { in: docIds }, locale: { in: targets } }, (rows) => {
          for (const r of rows) have.add(`${r.docId}\u0000${r.locale}`);
          return ok();
        });
        if (isErr(listed)) return listed;
        for (const docId of docIds) {
          for (const locale of targets) {
            if (have.has(`${docId}\u0000${locale}`)) continue;
            const created = await db.createOne<StatusRow>(STATUS, {
              id: statusIdOf(type, docId, locale),
              type,
              docId,
              locale,
              state: "draft",
              path: null,
              writtenKeys: {},
              error: null,
              publishedAt: null,
              updatedAt: at,
              version: 0,
              depSet: null,
              depCount: null,
              ...mark,
              claimedBy: null,
              claimedAt: null,
              pendingRemoval: null,
            });
            if (isErr(created) && created.error.code !== "CONFLICT") return err(dbFailure(created.error));
          }
        }
      }
      if (page.value.items.length < PAGE) break;
    }
    const dispatched = await dispatchToken(token);
    if (isErr(dispatched)) return dispatched;
    return ok({ marked: dispatched.value });
  };

  const publishedWithoutRow = async (state: Filter[string]): Promise<Result<boolean, DeliveryError>> => {
    for (const type of deliveredTypes) {
      for (const locale of deliveredLocales) {
        for (let offset = 0; ; offset += PAGE) {
          const page = await content.list(type, filterFor(type), { ...(locale === "" ? {} : { locale }), limit: PAGE, offset });
          if (isErr(page)) return err(transientOnly(page.error, "content@1"));
          const ids = page.value.items.map((d) => d.id);
          if (ids.length > 0) {
            const live = await db.count(STATUS, { type, locale, docId: { in: ids }, state });
            if (isErr(live)) return err(dbFailure(live.error));
            if (live.value < ids.length) return ok(true);
          }
          if (page.value.items.length < PAGE) break;
        }
      }
    }
    return ok(false);
  };

  const pageFileOf = (key: string): { path: string; extension: string } | null => {
    if (!key.startsWith(config.prefix)) return null;
    const parts = key.slice(config.prefix.length).split("/");
    const file = parts.pop();
    const match = file === undefined ? null : INDEX_FILE.exec(file);
    if (match === null || match[1] === undefined) return null;
    return { path: `/${parts.join("/")}`, extension: match[1] };
  };

  const otherSitesIn = (keys: Iterable<string>): string[] => {
    const sites: string[] = [];
    for (const key of keys) {
      const parts = key.slice(config.prefix.length).split("/");
      if (parts.length > 1 && SITE_FILES.has(parts.pop() ?? "")) sites.push(`/${parts.join("/")}`);
    }
    return sites;
  };

  const findOrphans = async (): Promise<Result<{ orphans: Map<string, string[]>; ownedPaths: number }, DeliveryError>> => {
    const listed = await blobs.list(config.prefix);
    if (isErr(listed)) return err(transientOnly(listed.error, "blobstore@1"));
    const owned = new Set<string>();
    const ownedPaths = new Set<string>();
    const extensions = new Set<string>(config.formats);
    const walked = await pagedRows({}, (rows) => {
      for (const row of rows) {
        for (const key of Object.values(row.writtenKeys ?? {})) {
          owned.add(key);
          const written = pageFileOf(key);
          if (written !== null) extensions.add(written.extension);
        }
        if (row.path === null) continue;
        ownedPaths.add(row.path);
        for (const key of Object.values(legacyKeysFor(row.path))) owned.add(key);
      }
      return ok();
    });
    if (isErr(walked)) return walked;
    const otherSites = otherSitesIn(listed.value.map((entry) => entry.key));
    const orphans = new Map<string, string[]>();
    for (const { key } of listed.value) {
      const file = pageFileOf(key);
      if (file === null || file.path === "/" || !extensions.has(file.extension) || owned.has(key) || uploadedAssets.has(key) || ownedPaths.has(file.path)) continue;
      if (reservedMatch(file.path, config.reservedPaths) !== undefined || reservedMatch(file.path, otherSites) !== undefined) continue;
      orphans.set(file.path, [...(orphans.get(file.path) ?? []), key]);
    }
    return ok({ orphans, ownedPaths: ownedPaths.size });
  };

  const readCandidates = async (): Promise<Result<{ at: number; paths: Set<string> } | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: ORPHAN_CANDIDATES });
    if (isErr(row)) return err(dbFailure(row.error));
    const raw = row.value?.value;
    if (raw === null || raw === undefined) return ok(null);
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || typeof parsed.at !== "number" || !Array.isArray(parsed.paths)) return ok(null);
      return ok({ at: parsed.at, paths: new Set(parsed.paths.filter((p): p is string => typeof p === "string")) });
    } catch {
      return ok(null);
    }
  };

  const recordOrphansDone = async (value: Record<string, unknown>): Promise<Result<void, DeliveryError>> => {
    const recorded = await writeState(ORPHANS, JSON.stringify({ at: now(), ...value }));
    if (isErr(recorded)) return recorded;
    orphansDone = true;
    const cleared = await db.deleteMany(STATE, { id: ORPHAN_CANDIDATES });
    if (isErr(cleared)) logger.error("delivery/static: could not remove the candidates of the finished orphan removal, they are never read again", { error: cleared.error.message });
    return ok();
  };

  const removeOrphans = async (): Promise<Result<number, DeliveryError>> => {
    const startedBefore = renderStarts;
    if (orphansDone || stopping) return ok(0);
    if (!config.prefix.endsWith("/")) {
      logger.info("delivery/static: the one-time removal of orphaned output files does not run with a prefix that does not end in /");
      orphansDone = true;
      return ok(0);
    }
    const done = await db.findOne<StateRow>(STATE, { id: ORPHANS });
    if (isErr(done)) return err(dbFailure(done.error));
    if (done.value !== null) {
      orphansDone = true;
      return ok(0);
    }
    const skip = (reason: string): Result<number, DeliveryError> => {
      if (!orphansSkipLogged) logger.info(`delivery/static: the one-time removal of orphaned output files waits: ${reason}`);
      orphansSkipLogged = true;
      return ok(0);
    };
    const interrupted = (): boolean => renderStarts !== startedBefore || rendersInFlight > 0;
    if (!buildChecked) return skip("delivery.checkBuild has not run in this process yet");
    for (const filter of [{ staleToken: { ne: null }, staleAttempts: { lt: dependencies.maxAttempts } }, { claimedBy: { ne: null } }]) {
      const busy = await db.count(STATUS, filter);
      if (isErr(busy)) return err(dbFailure(busy.error));
      if (busy.value > 0) return skip("outputs wait for a re-render");
    }
    if (rendersInFlight > 0) return skip("outputs wait for a re-render");
    const live = await db.count(STATUS, { state: "live" });
    if (isErr(live)) return err(dbFailure(live.error));
    if (live.value === 0) return skip("no output is live");
    const missing = await publishedWithoutRow("live");
    if (isErr(missing)) return missing;
    if (missing.value) return skip("a published document has no live output");
    const found = await findOrphans();
    if (isErr(found)) return found;
    const { orphans, ownedPaths } = found.value;
    if (interrupted()) return skip("a page was published while the files were compared");
    if (orphans.size > ownedPaths) {
      logWarn(logger, `delivery/static: the one-time removal of orphaned output files found ${orphans.size} paths no status row has, more than the ${ownedPaths} paths status rows own, so it removes nothing; remove files that no page serves by hand`);
      const gaveUp = await recordOrphansDone({ removed: 0, unowned: orphans.size });
      return isErr(gaveUp) ? gaveUp : ok(0);
    }
    if (orphans.size === 0) {
      const none = await recordOrphansDone({ removed: 0 });
      return isErr(none) ? none : ok(0);
    }
    const candidates = await readCandidates();
    if (isErr(candidates)) return candidates;
    if (candidates.value === null) {
      const noted = await writeState(ORPHAN_CANDIDATES, JSON.stringify({ at: now(), paths: [...orphans.keys()] }));
      if (isErr(noted)) return noted;
      logger.info(`delivery/static: the one-time removal of orphaned output files found ${orphans.size} paths no status row has, and removes those a recovery pass at least claimTtlSeconds later still finds unowned`);
      return ok(0);
    }
    if (now() - candidates.value.at < claimTtlMs) return ok(0);
    let removed = 0;
    for (const [path, keys] of orphans) {
      if (!candidates.value.paths.has(path)) continue;
      if (stopping || interrupted()) return ok(removed);
      const owned = await pathOwned(path);
      if (isErr(owned)) return owned;
      if (owned.value) continue;
      let gone = 0;
      let failed: DeliveryError | null = null;
      for (const key of keys) {
        if (stopping || interrupted()) break;
        const out = await blobs.remove(key);
        if (isErr(out)) {
          failed = transientOnly(out.error, "blobstore@1");
          break;
        }
        logger.info("delivery/static: removed an orphaned output file no status row owns", { path, key });
        gone += 1;
      }
      removed += gone;
      if (gone > 0) {
        const settledOwners = await afterRemoval(path);
        if (isErr(settledOwners)) return settledOwners;
      }
      if (failed !== null) {
        logger.error("delivery/static: could not remove an orphaned output file", { path, keys, error: failed.message });
        return err(failed);
      }
      if (gone < keys.length) return ok(removed);
    }
    if (interrupted()) return ok(removed);
    const recordedDone = await recordOrphansDone({ removed });
    return isErr(recordedDone) ? recordedDone : ok(removed);
  };

  const isCount = (value: unknown): value is UndeliveredCount => isRecord(value) && typeof value.type === "string" && typeof value.locale === "string" && typeof value.count === "number";
  const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

  const readDelivered = async (): Promise<Result<DeliveredSet | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: DELIVERED_CONFIG });
    if (isErr(row)) return err(dbFailure(row.error));
    const raw = row.value?.value;
    if (raw === null || raw === undefined) return ok(null);
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !isStringList(parsed.types) || !isStringList(parsed.locales) || typeof parsed.at !== "number" || !Array.isArray(parsed.outputs)) return ok(null);
      const struckTypes = isStringList(parsed.struckTypes) ? parsed.struckTypes : [];
      const struckLocales = isStringList(parsed.struckLocales) ? parsed.struckLocales : [];
      return ok({ types: parsed.types, locales: parsed.locales, struckTypes, struckLocales, at: parsed.at, outputs: parsed.outputs.filter(isCount) });
    } catch {
      return ok(null);
    }
  };

  const deliveredOutputsWait = async (): Promise<Result<boolean, DeliveryError>> => {
    if (rendersInFlight > 0) return ok(true);
    const delivered = { type: { in: deliveredTypes }, locale: { in: deliveredLocales } };
    for (const filter of [{ ...delivered, staleToken: { ne: null }, staleAttempts: { lt: dependencies.maxAttempts } }, { ...delivered, claimedBy: { ne: null } }]) {
      const busy = await db.count(STATUS, filter);
      if (isErr(busy)) return err(dbFailure(busy.error));
      if (busy.value > 0) return ok(true);
    }
    return publishedWithoutRow({ ne: "deleted" });
  };

  const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
  const struckSince = (recorded: readonly string[], struck: readonly string[], current: readonly string[]): string[] => [...new Set([...struck, ...recorded])].filter((v) => !current.includes(v)).sort();
  const countKey = (count: Pick<UndeliveredCount, "type" | "locale">): string => `${count.type}\u0000${count.locale}`;
  const addCounts = (into: Map<string, UndeliveredCount>, counts: readonly UndeliveredCount[]): void => {
    for (const count of counts) {
      const key = countKey(count);
      into.set(key, { ...count, count: (into.get(key)?.count ?? 0) + count.count });
    }
  };
  const sortedCounts = (counts: Map<string, UndeliveredCount>): UndeliveredCount[] => [...counts.values()].sort((a, b) => (a.type === b.type ? (a.locale < b.locale ? -1 : 1) : a.type < b.type ? -1 : 1));

  const retireUndelivered = async (): Promise<Result<UndeliveredCount[], DeliveryError>> => {
    const types = [...deliveredTypes].sort();
    const localeList = [...deliveredLocales].sort();
    const stored = await readDelivered();
    if (isErr(stored)) return stored;
    const previous = stored.value;
    if (previous === null) {
      const recorded = await writeState(DELIVERED_CONFIG, JSON.stringify({ types, locales: localeList, struckTypes: [], struckLocales: [], at: now(), outputs: [] } satisfies DeliveredSet));
      return isErr(recorded) ? recorded : ok([]);
    }
    const same = sameList(previous.types, types) && sameList(previous.locales, localeList);
    const struckTypes = struckSince(previous.types, previous.struckTypes, types);
    const struckLocales = struckSince(previous.locales, previous.struckLocales, localeList);
    const filters: Filter[] = [];
    if (struckTypes.length > 0) filters.push({ state: { ne: "deleted" }, type: { in: struckTypes } });
    if (struckLocales.length > 0) filters.push({ state: { ne: "deleted" }, locale: { in: struckLocales } });
    let pending = 0;
    for (const filter of filters) {
      const counted = await db.count(STATUS, filter);
      if (isErr(counted)) return err(dbFailure(counted.error));
      pending += counted.value;
    }
    if (pending === 0 && same) return ok([]);
    const waiting = pending === 0 ? ok(false) : await deliveredOutputsWait();
    if (isErr(waiting)) return waiting;
    if (waiting.value) {
      if (!undeliveredWaitLogged) logger.info("delivery/static: unpublishing the outputs of types and locales that are no longer delivered waits while delivered outputs are marked, rendering or not rendered yet; delivery.markAll or delivery.checkBuild renders the missing ones");
      undeliveredWaitLogged = true;
      return ok([]);
    }
    const retired = new Map<string, UndeliveredCount>();
    for (const filter of pending === 0 ? [] : filters) {
      const walked = await pagedRows(filter, async (rows) => {
        for (const row of rows) {
          const output: OutputRef = { type: row.type, docId: row.docId, locale: row.locale };
          const swapped = await db.updateMany<StatusRow>(STATUS, { id: row.id, version: row.version }, { state: "deleted", version: (row.version ?? 0) + 1, updatedAt: now(), depSet: null, depCount: null, staleToken: null, staleAt: null, staleRetryAt: null, staleAttempts: 0, staleError: null, claimedBy: null, claimedAt: null });
          if (isErr(swapped) || swapped.value === 0) {
            if (isErr(swapped)) logger.error("delivery/static: could not unpublish an output that is no longer delivered, the next recovery pass tries again", { ...output, error: swapped.error.message });
            continue;
          }
          if (row.depSet !== null) logged("could not remove the dependency set of an output that is no longer delivered, the sweep removes it", output)(await retireSet(row.depSet, false));
          if (row.path !== null) addCounts(retired, [{ type: row.type, locale: row.locale, count: 1 }]);
        }
        return ok();
      });
      if (isErr(walked)) return walked;
    }
    const thisPass = sortedCounts(retired);
    for (const { type, locale, count } of thisPass) logWarn(logger, `delivery/static: ${count} output(s) of ${type}${locale === "" ? "" : ` in locale ${locale}`} are no longer delivered, so they are unpublished and their files are removed`, { type, locale, count });
    const total = new Map<string, UndeliveredCount>();
    if (same) addCounts(total, previous.outputs);
    addCounts(total, thisPass);
    const at = thisPass.length === 0 && same ? previous.at : now();
    const recorded = await writeState(DELIVERED_CONFIG, JSON.stringify({ types, locales: localeList, struckTypes, struckLocales, at, outputs: sortedCounts(total) } satisfies DeliveredSet));
    if (isErr(recorded)) return recorded;
    return ok(thisPass);
  };

  const unpublishOutputs = async (type: string, id: string): Promise<Result<number, DeliveryError>> => {
    const rows = await db.findMany<StatusRow>(STATUS, { type, docId: id }, { sort: { locale: "asc" } });
    if (isErr(rows)) return err(dbFailure(rows.error));
    const pending = [...rows.value.items];
    const present = new Set(pending.map((r) => r.locale));
    for (const locale of locales.length > 0 ? locales : [""]) {
      if (present.has(locale)) continue;
      const blocked = await db.createOne<StatusRow>(STATUS, { id: statusIdOf(type, id, locale), type, docId: id, locale, state: "deleted", path: null, writtenKeys: {}, error: null, publishedAt: null, updatedAt: now(), version: 1, depSet: null, depCount: null, staleAt: null, staleToken: null, staleRetryAt: null, staleAttempts: 0, staleError: null, claimedBy: null, claimedAt: null, pendingRemoval: null });
      if (!isErr(blocked)) continue;
      if (blocked.error.code !== "CONFLICT") return err(dbFailure(blocked.error));
      const raced = await readRow(type, id, locale);
      if (isErr(raced)) return raced;
      if (raced.value) pending.push(raced.value);
    }
    let count = 0;
    for (const row of pending) {
      const output: OutputRef = { type: row.type, docId: row.docId, locale: row.locale };
      let current: StatusRow | null = row;
      let tombstoned = false;
      for (let tries = 0; current !== null && current.state !== "deleted"; tries++) {
        if (tries >= UNPUBLISH_TRIES) return err(transient(`delivery/static: ${type}/${id}/${row.locale} kept changing while it was being unpublished – try again`));
        const swapped: Result<number, KestrelError> = await db.updateMany<StatusRow>(STATUS, { id: current.id, version: current.version }, { state: "deleted", version: (current.version ?? 0) + 1, updatedAt: now(), depSet: null, depCount: null, staleToken: null, staleAt: null, staleRetryAt: null, staleAttempts: 0, staleError: null, claimedBy: null, claimedAt: null });
        if (isErr(swapped)) return err(dbFailure(swapped.error));
        if (swapped.value === 1) {
          tombstoned = true;
          break;
        }
        const reread: Result<StatusRow | null, KestrelError> = await db.findOne<StatusRow>(STATUS, { id: current.id });
        if (isErr(reread)) return err(dbFailure(reread.error));
        current = reread.value;
      }
      if (current === null) continue;
      if (tombstoned) count += 1;
      if (current.path !== null) {
        const keys = Object.values(await ownedKeys(current));
        const removed = await removeStaleKeys(current.path, keys);
        if (isErr(removed)) return removed;
        const cleared = await db.updateMany<StatusRow>(STATUS, { id: current.id, state: "deleted" }, { path: null, writtenKeys: {} });
        if (isErr(cleared)) return err(dbFailure(cleared.error));
      }
      if (tombstoned && current.depSet !== null) logged("could not remove the dependency set of an unpublished output, the sweep removes it", output)(await retireSet(current.depSet, false));
    }
    return ok(count);
  };

  return {
    publish,
    async unpublish(type, id) {
      typeConfig(type);
      return unpublishOutputs(type, id);
    },
    async status(type, id) {
      typeConfig(type);
      const page = await db.findMany<StatusRow>(STATUS, { type, docId: id, state: { ne: "deleted" } }, { sort: { locale: "asc" } });
      if (isErr(page)) return err(dbFailure(page.error));
      return ok(page.value.items.map(toPublic));
    },
    async publishAll(type) {
      typeConfig(type);
      uploadedAssets.clear();
      let documents = 0;
      let live = 0;
      let errors = 0;
      for (let offset = 0; ; offset += PAGE) {
        const page = await content.list(type, {}, { limit: PAGE, offset });
        if (isErr(page)) return err(transientOnly(page.error, "content@1"));
        for (const doc of page.value.items) {
          documents += 1;
          const statuses = await publish(type, doc.id);
          if (isErr(statuses)) return statuses;
          for (const s of statuses.value) {
            if (s.state === "live") live += 1;
            if (s.state === "error") errors += 1;
          }
        }
        if (page.value.items.length < PAGE) break;
      }
      return ok({ documents, live, errors });
    },
    exportIndexes: exportIndexesNow,
    exportLlmsFull: exportLlmsFullNow,
    async readIndexFile(name) {
      if (!isIndexFileName(name)) throw new Error(`delivery/static: "${String(name)}" is not an index file (${INDEX_FILE_NAMES.join(", ")})`);
      const read = await readIndexFile(blobs, config.prefix, name);
      if (isErr(read)) return err(transientOnly(read.error, "blobstore@1"));
      return read;
    },
    markDependents,
    markMoved,
    markAll,
    async checkBuild(build, databaseRestoredAt = null) {
      const stored = await db.findOne<StateRow>(STATE, { id: BUILD });
      if (isErr(stored)) return err(dbFailure(stored.error));
      const changed = stored.value?.value !== build;
      const restore = databaseRestoredAt === null ? null : String(databaseRestoredAt);
      const handled = restore === null ? ok(null) : await db.findOne<StateRow>(STATE, { id: RESTORE });
      if (isErr(handled)) return err(dbFailure(handled.error));
      const restored = restore !== null && handled.value?.value !== restore;
      if (restored) {
        const recorded = await db.createOne<StateRow>(STATE, { id: ORPHANS, value: JSON.stringify({ at: now(), removed: 0, restored: true }), seq: null, updatedAt: now() });
        if (isErr(recorded) && recorded.error.code !== "CONFLICT") return err(dbFailure(recorded.error));
        orphansDone = true;
      }
      let marked = 0;
      if (changed || restored) {
        for (const type of deliveredTypes) {
          const all = await markAll(type);
          if (isErr(all)) return all;
          marked += all.value.marked;
        }
        const written = await writeState(BUILD, build);
        if (isErr(written)) return written;
      }
      if (restored) {
        const noted = await writeState(RESTORE, restore);
        if (isErr(noted)) return noted;
        logWarn(logger, "delivery/static: the database was restored from a backup, so every output is rendered again");
      }
      buildChecked = true;
      return ok({ changed, restored, marked });
    },
    async republishOutput(target) {
      typeConfig(target.type);
      const found = await readRow(target.type, target.docId, target.locale);
      if (isErr(found)) return found;
      if (found.value === null || found.value.state === "deleted") return ok({ rendered: false, state: null });
      const token = await claim(found.value.id);
      if (isErr(token)) return token;
      if (token.value === null) return err(transient(`delivery/static: ${target.type}/${target.docId}/${target.locale} is being rendered elsewhere – try again`));
      let rendered = false;
      try {
        const row = await db.findOne<StatusRow>(STATUS, { id: found.value.id });
        if (isErr(row)) return err(dbFailure(row.error));
        if (row.value === null || row.value.state === "deleted" || row.value.staleToken === null) return ok({ rendered: false, state: row.value === null || row.value.state === "deleted" ? null : row.value.state });
        rendered = true;
        const outcome = await renderMarked(row.value);
        if (isErr(outcome)) return outcome;
        if (outcome.value.failure !== null) return err(transient(`delivery/static: re-rendering ${target.type}/${target.docId}/${target.locale} failed: ${outcome.value.failure}`));
        return ok({ rendered: true, state: outcome.value.status?.state ?? null });
      } finally {
        await release(found.value.id, token.value);
        if (rendered) await requestAfterRender(found.value);
      }
    },
    requestIndexes: requestIndexesNow,
    async resumeStale() {
      const settled = await settleCopies();
      if (isErr(settled)) logger.error("delivery/static: could not settle the precompressed copies, the next recovery pass tries again", { error: settled.error.message });
      const released = await releaseExpiredClaims();
      if (isErr(released)) return released;
      const at = now();
      let swept = 0;
      const resumed = await resumePending(at);
      if (isErr(resumed)) return resumed;
      const undelivered = await retireUndelivered();
      if (isErr(undelivered)) logger.error("delivery/static: could not unpublish the outputs that are no longer delivered, the next recovery pass tries again", { error: undelivered.error.message });
      const tombstones = await db.findMany<StatusRow>(STATUS, { state: "deleted", updatedAt: { lte: at - claimTtlMs }, pendingRemoval: null }, { limit: ROW_PAGE });
      if (isErr(tombstones)) return err(dbFailure(tombstones.error));
      for (const row of tombstones.value.items) {
        if (row.path !== null) {
          const keys = Object.values(await ownedKeys(row));
          const removed = await removeStaleKeys(row.path, keys);
          if (isErr(removed)) continue;
          const cleared = await db.updateMany<StatusRow>(STATUS, { id: row.id, version: row.version }, { path: null, writtenKeys: {} });
          if (isErr(cleared) || cleared.value === 0) continue;
        }
        const deleted = await db.deleteMany(STATUS, { id: row.id, version: row.version });
        if (isErr(deleted)) return err(dbFailure(deleted.error));
        swept += deleted.value;
      }
      const pending = await sweepSets({ state: "pending", createdAt: { lte: at - claimTtlMs } });
      if (isErr(pending)) return pending;
      const retired = await sweepSets({ state: "retired" });
      if (isErr(retired)) return retired;
      swept += pending.value + retired.value;
      const newest = await readSequence();
      if (isErr(newest)) return newest;
      const pruned = await pruneChanges(newest.value);
      if (isErr(pruned)) return pruned;
      let aged = 0;
      if (dependencies.maxAgeSeconds !== null) {
        const old: string[] = [];
        const walked = await pagedRows({ state: "live", publishedAt: { lte: at - dependencies.maxAgeSeconds * 1000 } }, (rows) => {
          for (const row of rows) old.push(row.id);
          return ok();
        });
        if (isErr(walked)) return walked;
        const marked = await markRows(old, ["live"]);
        if (isErr(marked)) return marked;
        aged = marked.value;
      }
      let dispatched = 0;
      const due = await pagedRows({ staleAt: { lte: at - RESUME_MIN_AGE_MS }, claimedBy: null, staleRetryAt: { lte: at }, staleAttempts: { lt: dependencies.maxAttempts }, type: { in: deliveredTypes } }, async (rows) => {
        dispatched += rows.length;
        return dispatch(rows);
      });
      if (isErr(due)) return due;
      logged("could not request an index export from the recovery pass", {})(await requestIndexFiles());
      const llmsFull = config.llms.full ? await readOutcome(LLMS_FULL_OUTCOME) : ok(null);
      if (isErr(llmsFull)) logger.error("delivery/static: could not read the outcome of the last llms-full.txt export", { error: llmsFull.error.message });
      else if (llmsFull.value?.error !== null && llmsFull.value?.error !== undefined) logged("could not request an llms-full.txt export from the recovery pass", {})(await requestLlmsFull());
      const orphans = await removeOrphans();
      if (isErr(orphans)) logger.error("delivery/static: the one-time removal of orphaned output files failed, the next recovery pass tries again", { error: orphans.error.message });
      return ok({ released: released.value, swept, dispatched, aged, orphans: isErr(orphans) ? 0 : orphans.value, undelivered: isErr(undelivered) ? [] : undelivered.value });
    },
    async retryStale() {
      const failed: string[] = [];
      const walked = await pagedRows({ staleToken: { ne: null }, staleAttempts: { gte: dependencies.maxAttempts } }, (rows) => {
        for (const row of rows) failed.push(row.id);
        return ok();
      });
      if (isErr(walked)) return walked;
      const marked = await markRows(failed, ALL_OUTPUTS);
      if (isErr(marked)) return marked;
      return ok({ retried: marked.value });
    },
    async readStaleStatus() {
      const counts = await Promise.all([
        db.count(STATUS, { staleToken: { ne: null }, staleAttempts: { lt: dependencies.maxAttempts } }),
        db.count(STATUS, { staleToken: { ne: null }, staleAttempts: { gte: dependencies.maxAttempts } }),
        db.count(STATUS, { claimedBy: { ne: null } }),
        db.count(STATUS, { depSet: null, state: { in: MARKABLE } }),
      ]);
      const values: number[] = [];
      for (const c of counts) {
        if (isErr(c)) return err(dbFailure(c.error));
        values.push(c.value);
      }
      const oldest = await db.findMany<StatusRow>(STATUS, { staleToken: { ne: null } }, { sort: { staleAt: "asc" }, limit: 1 });
      if (isErr(oldest)) return err(dbFailure(oldest.error));
      const [stale = 0, failedCount = 0, rendering = 0, unknown = 0] = values;
      const indexes = await readOutcome(INDEXES_OUTCOME);
      if (isErr(indexes)) return indexes;
      const llmsFull = await readOutcome(LLMS_FULL_OUTCOME);
      if (isErr(llmsFull)) return llmsFull;
      const delivered = await readDelivered();
      if (isErr(delivered)) return delivered;
      const undelivered = delivered.value === null || delivered.value.outputs.length === 0 ? null : { at: delivered.value.at, outputs: delivered.value.outputs };
      return ok({ stale, failed: failedCount, rendering, unknown, oldestStaleAt: oldest.value.items[0]?.staleAt ?? null, abandoned, exports: { indexes: indexes.value, llmsFull: llmsFull.value }, undelivered });
    },
    async close() {
      stopping = true;
      await loop?.stop();
    },
  };
}
