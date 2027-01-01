import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import {
  createPacer,
  eachEntryPage,
  type Building,
} from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { failure, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import { isKept, keptFailure } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { blockedRemoval, blockersIn, cascadeCost, withLimit, type AddressLoss } from "./blockers.ts";
import { collectionNewlyOnHome, limitHint, treeRefusal } from "./parentRules.ts";
import {
  liveWithoutSlug,
  lostRows,
  needsTranslation,
  translationBlockers,
  type TranslationBlockers,
} from "./translationRemoval.ts";
import { untitledRefusal } from "./untitledRefusal.ts";
import { createBuildLock } from "./buildLock.ts";
import { createPathRebuild, type RebuildPlan, type RebuildReport } from "./rebuild.ts";
import { diff, type Diff } from "./runs.ts";
import { createPathSources } from "./sources.ts";
import { createPathStock, RUN_RETENTION_MS } from "./stock.ts";
import { Abort, chunks, guarded, need, type PathsError } from "./store.ts";
import { createPathWriter } from "./writer.ts";
import {
  defaultLocaleKey,
  localeKeys,
  PATHS_MOVED,
  routesHash,
  tailOf,
  type Mounts,
  type Move,
  type Route,
  type RoutesConfig,
} from "./routes.ts";
import {
  baseOf,
  deriveWithin,
  descendants,
  prefixSource,
  claimOf,
  CLAIM_SCHEMA,
  DOCS,
  DOC_SCHEMA,
  docKey,
  missingAbove,
  META,
  META_SCHEMA,
  PathTable,
  PATHS,
  pathOfTail,
  reachablePath,
  RUNS,
  RUN_SCHEMA,
  splitKey,
  violation,
  type Base,
  type DocRow,
  type Formatter,
  type PathFieldError,
  type PathRefusal,
  type PathReasonDetail,
  type PathRows,
  type RebuildConflict,
  type RunRow,
} from "./table.ts";

export type { RebuildPlan, RebuildReport } from "./rebuild.ts";
export type { PathsError } from "./store.ts";

/** One document a path conflict names: the occupant, and the document of the save that collides with it. */
export interface PathConflict {
  path: string;
  locale: string;
  type: string;
  id: string;
  label: string;
  moving: { type: string; id: string };
}

export interface PathPreview {
  path: string;
  /** Whether the path is free and valid and the stored document passes its route's `liveWhen` in the locale; `false` for a document not saved yet. */
  reachable: boolean;
  /** Why the path itself cannot be served (invalid, taken, or a page above without a slug), `null` when it can; never names the document's own status. */
  reason: string | null;
  /** Why the path cannot be served, as a code with the values its text names; `null` when it can. */
  reasonDetail?: PathReasonDetail | null;
  conflict: Omit<PathConflict, "moving"> | null;
  shadows: Array<{ type: string; id: string; label: string; path: string }>;
  exposesParentSlug: { type: string; id: string; label: string } | null;
}

interface SavedPath {
  key: string;
  locale: string;
  field: string;
  unstated: boolean;
}

/** What a run that stores or removes a document says about it. */
export interface IndexOptions {
  /** How many documents may lose their address with the removal of the document. */
  breakAddresses?: number;
  /** Whether the document may hang on a parent that is not stored, as one that comes back from the trash or an import that accepts references to nothing. */
  mayHang?: boolean;
  /** Whether the document may move more paths than `maxCascade`, as one from the trash, which nothing else gives its addresses back. */
  unbounded?: boolean;
}

/** A document by its type and id. */
export interface DocumentRef {
  type: string;
  id: string;
}

export interface TreeNode {
  id: string;
  parent: string | null;
  label: string;
  paths: Record<string, string | null>;
  /** Per locale: whether the document passes its route's `liveWhen` there. */
  live: Record<string, boolean>;
  /** The parent, or a page above it, that is not stored, so that the document has no address in any locale; `null` when all are there. */
  missingAbove: DocumentRef | null;
}

export interface SitePaths {
  readonly config: RoutesConfig;
  readonly table: PathTable;
  readonly format: Formatter;
  route(type: string): Route | undefined;
  /** Locale key → path of `type/id`, reachable paths only or every valid path (drafts included). */
  pathsOf(type: string, id: string, mode: "reachable" | "valid"): Record<string, string | null>;
  /**
   * Recomputes `type/id` and every document whose path depends on it, inside the caller's atomic group. `locale` is the
   * locale the write changed (the default locale when absent): a `VALIDATION` error on the slug field refuses the save
   * when the document passes `liveWhen` there, has a translation there and no slug of its own. No refusal names an empty
   * field that `kept` withholds. The removal of a document others get their address from needs `breakAddresses`; the
   * documents below it are left without one then.
   */
  index(
    type: string,
    id: string,
    runId: string,
    locale?: string,
    kept?: KeptFields,
    options?: IndexOptions,
  ): Promise<Result<{ moves: Move[] }, PathsError>>;
  /** The page `type/id` gets its address from, or one above that, which is not stored; `null` when all are there. */
  missingAbove(type: string, id: string): DocumentRef | null;
  /** Brings memory up to the committed rows and raises the run's moves; never fails. */
  announce(runId: string | null): Promise<void>;
  /**
   * Brings memory up to the stored paths, whichever process wrote them; absent when no other process can write them.
   * `TRANSIENT` while another process replaces the stored paths.
   */
  refresh?: () => Promise<Result<void, PathsError>>;
  resume(): Promise<Result<{ announced: number; pruned: number }, PathsError>>;
  planRebuild(): Promise<Result<RebuildPlan, PathsError>>;
  applyRebuild(plan: RebuildPlan, runId: string | null): Promise<Result<RebuildReport, PathsError>>;
  /** What keeps the `locale` translation of `type/id` from being removed, computed without removing it. */
  translationBlockers(type: string, id: string, locale: string): Promise<Result<TranslationBlockers, PathsError>>;
  /** The blockers of each of `ids`, from one read of the path rows and mounts. */
  blockersOf(type: string, ids: readonly string[]): Promise<Result<Map<string, AddressLoss>, PathsError>>;
  preview(
    type: string,
    input: { id?: string; locale?: string; slug: string; parent?: string | null },
  ): Promise<Result<PathPreview, PathsError>>;
  /** Re-reads the mount assignment, validates it and moves every document of each type whose mount changed, inside the caller's atomic group. */
  indexMounts(runId: string): Promise<Result<{ moves: Move[] }, PathsError>>;
  /** Every document of the mount target type with its parent, label and valid paths. */
  tree(type: string): Promise<Result<TreeNode[], PathsError>>;
  /** How far the paths are that are being computed for changed content or routes, `null` when the served ones are current. */
  building(): Building | null;
  /** Whether a start is still comparing the stored paths with the content, and whether its last attempt failed. */
  comparing(): { failed: boolean } | null;
  /** Whether this process runs with other routes than the one that stored the paths, as far as its last read found, so that it stores none. */
  hasOtherRoutes(): boolean;
  /** For how many milliseconds reads of this process have found another one replacing the stored paths; `null` when the last one did not. */
  replacedFor(): number | null;
  /** Ends what runs beside the server; paths that are already being stored are stored to the end. */
  end(): Promise<void>;
}

export interface SitePathsDeps {
  content: Content;
  db: Persistence;
  events: Events | undefined;
  logger: Logger;
  now?: () => number;
  bootedAt?: number;
  /** How long a process that replaces the stored paths may stand still before another one does it instead. */
  leaseMs?: number;
  /** Whether other processes can write the store. */
  shared?: boolean;
}

const ANNOUNCE_GRACE_MS = 5_000;

function label(doc: ContentDocument | null, route: Route, fallback: string): string {
  const value = doc?.[route.labelField];
  return typeof value === "string" && value !== "" ? value : fallback;
}

const REPLACED_FORGOTTEN_MS = 300_000;

const UPDATED_AT_TO_COMPUTE_AGAIN = 0;

export async function createSitePaths(config: RoutesConfig, deps: SitePathsDeps): Promise<SitePaths> {
  const { content, db, events, logger } = deps;
  const now = deps.now ?? Date.now;
  let replaced: { since: number; seen: number } | null = null;
  const bootedAt = deps.bootedAt ?? now();
  const model = content.model();
  const locales = localeKeys(model);
  const defaultLocale = defaultLocaleKey(model);
  const format: Formatter = { defaultLocale, locales: model.locales ?? [], config };
  const table = new PathTable();
  const sources = createPathSources({ config, content, db, locales, defaultLocale });
  const { routeOf, localeOption, readBases, readMounts, writeMounts, storedMounts, contentMounts } = sources;
  const writer = createPathWriter({ db, format, now });
  const wanted = routesHash(config, model);
  const stock = createPathStock({ db, table, locales, readMounts, wanted, now });
  const inFlight = new Set<string>();
  const rebuild = createPathRebuild({
    db,
    content,
    format,
    locales,
    sources,
    stock,
    wanted,
    table,
    writer,
    lock: createBuildLock(db, deps.leaseMs),
    logger,
    now,
  });

  async function view(): Promise<{ rows: PathRows; mounts: Mounts }> {
    const current = await stock.current();
    return current === null
      ? { rows: table, mounts: table.mounts }
      : { rows: current.rows, mounts: await readMounts() };
  }

  async function currentForSave(): Promise<{ rows: PathRows; isForeign: boolean }> {
    rebuild.refuseSave();
    const current = await stock.current();
    if (current === null) throw rebuild.heldElsewhere();
    return current;
  }

  async function holdsPath(type: string, docId: string): Promise<boolean> {
    const rows = need(await db.findMany<DocRow>(DOCS, { type, docId }), "persistence@2").items;
    return rows.some(({ own, tail }) => own !== null || tail !== null);
  }

  async function settleWithoutPath(
    stored: PathRows,
    key: string,
    fresh: readonly Base[],
    mounts: Mounts,
    runId: string,
  ): Promise<Move[]> {
    const outdated = fresh.map((base) => ({ ...base, updatedAt: UPDATED_AT_TO_COMPUTE_AGAIN }));
    const { change } = recompute(stored, new Map([[key, outdated]]), mounts, new Set([key]));
    if (change.createdClaims.length + change.removedClaims.length > 0) throw rebuild.otherRoutes();
    return writer.apply(change, runId, true);
  }

  function goneAbove(row: DocRow | undefined): DocumentRef | null {
    const key = row === undefined ? undefined : missingAbove(format, row, table, table.mounts);
    return key === undefined ? null : splitKey(key);
  }

  async function labelOf(type: string, id: string, locale: string): Promise<string> {
    const route = config.routes[type];
    if (!route) return id;
    const doc = need(await content.get(type, id, { ...localeOption(locale), fallback: true }), "content@1");
    return label(doc, route, id);
  }

  function fieldError(
    field: string,
    message: string,
    reason: PathRefusal["reason"],
    values: Omit<PathRefusal, "field" | "message" | "reason"> = {},
  ): Abort {
    const refusal: PathRefusal = { field, message, reason, ...values };
    return new Abort(failure("VALIDATION", message, { details: { fields: [refusal] }, ...limitHint(reason) }));
  }

  function ancestorWithoutSlug(
    rowOf: (id: string) => DocRow | undefined,
    row: DocRow,
    mounts: Mounts,
  ): { type: string; id: string } | undefined {
    for (let at: DocRow | undefined = row, guard = 0; at && guard <= config.maxDepth; guard++) {
      const source = prefixSource(format, at, mounts);
      if (source === undefined) break;
      const above = rowOf(`${source}/${row.locale}`);
      if (!above || above.own === null) return splitKey(source);
      at = above;
    }
    return undefined;
  }

  function refuseLostPaths(
    rows: readonly DocRow[],
    stored: PathRows,
    mounts: Mounts,
    moving: ReadonlySet<string>,
    saved: SavedPath | undefined,
    field: string,
  ): void {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const lost = lostRows(rows, stored, moving, saved).filter(
      (row) => saved === undefined || missingAbove(format, row, stored, mounts) === undefined,
    );
    if (lost.length === 0) return;
    const self = saved === undefined ? undefined : lost.find((r) => docKey(r.type, r.docId) === saved.key);
    if (self && saved) {
      const where = self.locale === "" ? "" : ` in "${self.locale}"`;
      const ancestor = ancestorWithoutSlug((id) => byId.get(id) ?? stored.byId(id), self, mounts);
      throw fieldError(
        saved.field,
        `${saved.unstated ? "a path" : "publishing"}${where} needs a slug${where} on ${ancestor === undefined ? "a page above it" : `the ${ancestor.type} document above it`}; a path takes its segments only from slugs of its own locale`,
        "parentWithoutSlug",
        { locale: self.locale, ...(ancestor === undefined ? {} : { ancestor }) },
      );
    }
    const named = lost.map((r) => `${r.type} (${r.locale === "" ? "no locale" : r.locale})`);
    const affected = [
      ...new Map(lost.map((r) => [`${r.type}\u0000${r.locale}`, { type: r.type, locale: r.locale }])).values(),
    ];
    const below = saved?.unstated === true ? "below" : `${lost.length === 1 ? "is" : "are"} published below and`;
    throw fieldError(
      field,
      `${[...new Set(named)].join(", ")} ${below} would lose ${lost.length === 1 ? "its" : "their"} path; give the page a slug in that locale${saved?.unstated === true ? "" : " or withdraw them first"}`,
      "publishedBelowLosePath",
      { affected },
    );
  }

  function recompute(
    stored: PathRows,
    changed: ReadonlyMap<string, readonly Base[]>,
    mounts: Mounts,
    reach: ReadonlySet<string>,
  ): { rows: DocRow[]; conflicts: RebuildConflict[]; change: Diff } {
    const held = [...reach].sort().flatMap((key) => stored.rowsOf(splitKey(key).type, splitKey(key).id));
    const bases = [
      ...held.filter((row) => !changed.has(docKey(row.type, row.docId))).map(baseOf),
      ...[...changed.values()].flat(),
    ];
    const derived = deriveWithin(format, bases, reach, stored, mounts);
    return {
      ...derived,
      change: diff(
        held,
        held.flatMap((row) => claimOf(row) ?? []),
        derived.rows,
      ),
    };
  }

  function settle(
    stored: PathRows,
    changed: ReadonlyMap<string, readonly Base[]>,
    mounts: Mounts,
    moving: ReadonlySet<string>,
  ): ReturnType<typeof recompute> {
    const reach = new Set([...moving, ...changed.keys()]);
    const settled = recompute(stored, changed, mounts, reach);
    const waiting = settled.change.removedClaims.length > 0 ? stored.waiting() : [];
    return waiting.length === 0
      ? settled
      : recompute(stored, changed, mounts, new Set([...reach, ...descendants(format, stored, mounts, waiting)]));
  }

  async function settleMoving(
    stored: PathRows,
    changed: ReadonlyMap<string, readonly Base[]>,
    mounts: Mounts,
    moving: ReadonlySet<string>,
    field: (key: string) => string,
    cascade: { field: string; publishing: boolean },
    runId: string,
    { saved, loses = false, unbounded = false }: { saved?: SavedPath; loses?: boolean; unbounded?: boolean } = {},
  ): Promise<Move[]> {
    const { rows, conflicts, change } = settle(stored, changed, mounts, moving);
    const pathConflicts: PathConflict[] = [];
    const fieldErrors: PathFieldError[] = [];
    for (const conflict of conflicts) {
      for (const loser of conflict.losers) {
        const key = docKey(loser.type, loser.id);
        if (!moving.has(key)) continue;
        const where = `${conflict.path} (${conflict.locale === "" ? "no locale" : conflict.locale})`;
        const at = { path: conflict.path, locale: conflict.locale };
        if (conflict.winner === null) {
          const params =
            conflict.reason === "locale" && conflict.segment !== undefined
              ? { segment: conflict.segment }
              : conflict.reason === "reserved" && conflict.reservedPath !== undefined
                ? { reservedPath: conflict.reservedPath }
                : {};
          fieldErrors.push({
            field: field(key),
            message: conflict.message ?? `${where} cannot be used`,
            reason: conflict.reason,
            ...at,
            ...params,
          });
          continue;
        }
        const label = await labelOf(conflict.winner.type, conflict.winner.id, conflict.locale);
        pathConflicts.push({
          path: conflict.path,
          locale: conflict.locale,
          type: conflict.winner.type,
          id: conflict.winner.id,
          label,
          moving: { type: loser.type, id: loser.id },
        });
        fieldErrors.push({ field: field(key), message: `${where} is taken`, reason: "taken", ...at });
      }
    }
    const unique = [...new Map(fieldErrors.map((e) => [`${e.field}\u0000${e.message}`, e])).values()];
    fieldErrors.splice(0, fieldErrors.length, ...unique);
    const text = [...new Set(fieldErrors.map((e) => e.message))].join("; ");
    if (pathConflicts.length > 0)
      throw new Abort(failure("CONFLICT", text, { details: { fields: fieldErrors, conflicts: pathConflicts } }));
    if (fieldErrors.length > 0) throw new Abort(failure("VALIDATION", text, { details: { fields: fieldErrors } }));
    if (!loses)
      refuseLostPaths(rows, stored, mounts, moving, saved, saved === undefined ? cascade.field : field(saved.key));
    const cost = cascadeCost(change, rows, saved);
    if (!unbounded && cost > config.maxCascade) {
      const stall = `this change moves ${cost} paths (documents × locales), more than the limit of ${config.maxCascade}; a larger change blocks every request while it runs`;
      throw fieldError(cascade.field, stall, "cascadeTooLarge", { cost, maxCascade: config.maxCascade });
    }
    return writer.apply(change, runId, true);
  }

  async function hasTranslation(type: string, id: string, locale: string): Promise<boolean> {
    if (locale === defaultLocale) return true;
    const fields = model.types[type]?.fields ?? {};
    const localized = Object.keys(fields).filter((name) => {
      const field = fields[name];
      return typeof field === "object" && field.localized === true;
    });
    const doc = need(await content.get(type, id, localeOption(locale)), "content@1");
    return localized.some((name) => {
      const value = doc?.[name];
      return value !== null && value !== undefined && value !== "";
    });
  }

  async function refuseLiveWithoutSlug(
    type: string,
    id: string,
    fresh: readonly Base[],
    written: string,
    route: Route,
    unstated: boolean,
  ): Promise<void> {
    const base = fresh.find((b) => b.locale === written);
    if (!base || !liveWithoutSlug(base)) return;
    if (!(await hasTranslation(type, id, base.locale))) return;
    const where = base.locale === "" ? "" : ` in "${base.locale}"`;
    throw fieldError(
      route.slugField,
      unstated
        ? `the document needs a slug of its own${where}`
        : `publishing${where} needs a slug of its own${base.locale === "" ? "" : " in that locale"}`,
      "ownSlugMissing",
      { locale: base.locale },
    );
  }

  async function refuseLiveWithoutTitle(
    type: string,
    id: string,
    fresh: readonly Base[],
    written: string,
    held: readonly DocRow[],
    route: Route,
    kept: KeptFields | undefined,
    unstated: boolean,
  ): Promise<void> {
    const stored = new Map(held.map((r) => [r.locale, r.live]));
    const candidates = fresh.filter(
      (b) => needsTranslation(b, defaultLocale) && (b.locale === written || stored.get(b.locale) !== true),
    );
    const refusal = await untitledRefusal(
      { type, fields: model.types[type]?.fields ?? {} },
      candidates.map((b) => b.locale),
      async (locale) => need(await content.get(type, id, localeOption(locale)), "content@1"),
      defaultLocale,
      (locale) => stored.get(locale) === true,
      route.slugField,
      kept,
      unstated,
    );
    if (refusal === null) return;
    if (refusal.hidden.length > 0)
      throw new Abort(
        keptFailure(
          "kept-required",
          `site/default: ${unstated ? `nothing of ${type} "${id}" was written` : `${type} "${id}" cannot go live`}`,
          refusal.hidden,
        ),
      );
    const { message, locales, details, hint } = refusal;
    throw new Abort(
      failure("VALIDATION", message, {
        details: {
          fields: locales.map((refused): PathRefusal => ({
            field: route.slugField,
            reason: "translationIncomplete",
            ...refused,
          })),
          ...details,
        },
        hint,
      }),
    );
  }

  function lossOf(type: string, ids: readonly string[], rows: PathRows, mounts: Mounts): Map<string, AddressLoss> {
    const below = ids.flatMap((id) =>
      rows
        .childrenOf(type, id)
        .sort()
        .flatMap((child) => rows.rowsOf(type, child)),
    );
    const holds = (key: string): boolean =>
      rows.rowsOf(splitKey(key).type, splitKey(key).id).some((row) => row.tail !== null);
    return new Map(
      [...blockersIn(type, below, mounts, config.mountTarget, ids)].map(([id, blockers]) => {
        const key = docKey(type, id);
        const blocked = blockers.children.length > 0 || blockers.mounted.length > 0;
        return [
          id,
          {
            ...blockers,
            losing: blocked
              ? [...descendants(format, rows, mounts, [key])].filter((other) => other !== key && holds(other)).length
              : 0,
          },
        ];
      }),
    );
  }

  async function removed(
    type: string,
    id: string,
    runId: string,
    stored: PathRows,
    mounts: Mounts,
    agreed: number | undefined,
    isForeign: boolean,
  ): Promise<{ moves: Move[] }> {
    const key = docKey(type, id);
    const loss = lossOf(type, [id], stored, mounts).get(id);
    const blocked = loss === undefined ? undefined : blockedRemoval(type, id, loss, agreed);
    if (blocked) throw new Abort(blocked);
    if (isForeign) return { moves: await settleWithoutPath(stored, key, [], mounts, runId) };
    const { slugField } = routeOf(type);
    return {
      moves: await settleMoving(
        stored,
        new Map([[key, []]]),
        mounts,
        descendants(format, stored, mounts, [key]),
        () => slugField,
        { field: slugField, publishing: false },
        runId,
        { loses: true },
      ),
    };
  }

  async function index(
    type: string,
    id: string,
    runId: string,
    written: string,
    kept: KeptFields | undefined,
    { breakAddresses, mayHang = false, unbounded = false }: IndexOptions = {},
  ): Promise<{ moves: Move[] }> {
    const route = routeOf(type);
    const fresh = await readBases(type, id);
    const { rows: stored, isForeign } = await currentForSave();
    const key = docKey(type, id);
    if (isForeign && (fresh?.some(({ own }) => own !== null) === true || (await holdsPath(type, id))))
      throw rebuild.otherRoutes();
    const mounts = await readMounts();
    const before = stored.row(type, id, defaultLocale);

    if (!fresh) return removed(type, id, runId, stored, mounts, breakAddresses, isForeign);

    const parent = fresh[0]?.parent ?? null;
    const refused = treeRefusal({
      type,
      id,
      parent,
      ownDefault: fresh.find((b) => b.locale === defaultLocale)?.own ?? null,
      route,
      rows: stored,
      mounts,
      mountTarget: config.mountTarget,
      defaultLocale,
      maxDepth: config.maxDepth,
      mayHang,
    });
    if (refused)
      throw fieldError(
        (refused.on === "parent" ? route.parentField : null) ?? route.slugField,
        refused.message,
        refused.reason,
        refused.values,
      );

    const unstated = Object.keys(route.liveWhen).some((field) => isKept(kept, field));
    await refuseLiveWithoutSlug(type, id, fresh, written, route, unstated);
    if (route.requireTranslatedFields)
      await refuseLiveWithoutTitle(type, id, fresh, written, stored.rowsOf(type, id), route, kept, unstated);

    if (isForeign) return { moves: await settleWithoutPath(stored, key, fresh, mounts, runId) };
    const moving = descendants(format, stored, mounts, [key]);
    const slugChanged = fresh.some((b) => (stored.row(type, id, b.locale)?.own ?? null) !== b.own);
    const parentChanged = before !== undefined && before.parent !== parent;
    const liveField = Object.keys(route.liveWhen)[0];
    const liveChanged = fresh.some((b) => stored.row(type, id, b.locale)?.live !== b.live);
    const structural = parentChanged && route.parentField !== null ? route.parentField : route.slugField;
    const publishing = !slugChanged && !parentChanged && liveChanged && liveField !== undefined;
    const cascade = { field: publishing ? liveField : structural, publishing };
    const aboveField = route.parentField !== null && parent !== null ? route.parentField : route.slugField;
    return {
      moves: await settleMoving(stored, new Map([[key, fresh]]), mounts, moving, () => structural, cascade, runId, {
        saved: { key, locale: written, field: aboveField, unstated },
        unbounded,
      }),
    };
  }

  async function indexMounts(runId: string): Promise<{ moves: Move[] }> {
    const settings = config.mounts;
    if (!settings) throw new Error('site/default: site.indexMounts needs "mounts" in the site/default config');
    const raw = await storedMounts();
    const { rows: stored, isForeign } = await currentForSave();
    if (isForeign) {
      if (await sources.movesMounts(raw)) throw rebuild.otherRoutes();
      return { moves: [] };
    }
    const problems: PathRefusal[] = [];
    const refuse = (
      message: string,
      reason: PathRefusal["reason"],
      values: Pick<PathRefusal, "collection" | "collections">,
    ) => problems.push({ field: settings.field, message, reason, ...values });
    for (const [type, value] of Object.entries(raw)) {
      if (config.routes[type]?.mount !== true)
        refuse(`"${type}" is not a mountable collection`, "notMountable", { collection: type });
      else if (value !== null && typeof value !== "string")
        refuse(`${type}: expected a page id or null`, "mountNotAPageId", { collection: type });
    }
    const next = contentMounts(raw);
    const previous = await readMounts();
    const seen = new Map<string, string>();
    for (const [type, page] of Object.entries(next)) {
      if (page === null) continue;
      const row = stored.row(config.mountTarget, page, defaultLocale);
      const home = row?.parent === null && row.tail === "";
      if (row === undefined && previous[type] === page) continue;
      if (!row)
        refuse(`${type}: the page it is assigned to does not exist`, "mountTargetMissing", { collection: type });
      else if (
        collectionNewlyOnHome(
          { before: home, after: home },
          { before: previous[type] === page ? [type] : [], after: [type] },
        ) !== undefined
      )
        refuse(`${type}: the home page cannot hold a mounted collection`, "homeHoldsMount", { collection: type });
      const other = seen.get(page);
      if (other !== undefined)
        refuse(`one page is assigned to both ${other} and ${type}`, "mountTaken", { collections: [other, type] });
      seen.set(page, type);
    }
    if (problems.length > 0)
      throw new Abort(
        failure("VALIDATION", `mounts: ${problems.map((p) => p.message).join("; ")}`, {
          details: { fields: problems },
        }),
      );
    const changedTypes = Object.keys(next).filter((t) => next[t] !== previous[t]);
    if (changedTypes.length === 0) return { moves: [] };
    const moving = descendants(
      format,
      stored,
      next,
      changedTypes.flatMap((type) => stored.childrenOf(type, null).map((id) => docKey(type, id))),
    );
    const moves = await settleMoving(
      stored,
      new Map(),
      next,
      moving,
      () => settings.field,
      { field: settings.field, publishing: false },
      runId,
    );
    await writeMounts(next);
    return { moves };
  }

  async function handle(row: RunRow): Promise<boolean> {
    if (inFlight.has(row.id)) return false;
    inFlight.add(row.id);
    try {
      if (!(await stock.catchUp(createPacer()))) return false;
      if (events && row.moves.length > 0)
        for (const part of chunks(row.moves)) await events.emit(PATHS_MOVED, { moves: part });
      need(await db.updateOne<RunRow>(RUNS, row.id, { announced: true }), "persistence@2");
      return true;
    } catch (e) {
      logger.error("site/default: announcing path changes failed; site.resumePaths retries", {
        run: row.runId,
        seq: row.seq,
        error: e instanceof Abort ? e.error.message : e instanceof Error ? e.message : String(e),
      });
      return false;
    } finally {
      inFlight.delete(row.id);
    }
  }

  async function announceDue(runId: string | null): Promise<number> {
    let announced = 0;
    if (runId !== null) {
      const own = need(await db.findOne<RunRow>(RUNS, { id: runId }), "persistence@2");
      if (own && !own.announced && (await handle(own))) announced++;
    }
    const cutoff = now() - ANNOUNCE_GRACE_MS;
    let after = -1;
    for (;;) {
      const pending = need(
        await db.findMany<RunRow>(RUNS, { announced: false, seq: { gt: after } }, { sort: { seq: "asc" }, limit: 100 }),
        "persistence@2",
      ).items;
      for (const row of pending) {
        after = row.seq;
        const due = row.runId === null || row.at < bootedAt || row.at <= cutoff;
        if ((runId === null || row.runId !== runId) && due && (await handle(row))) announced++;
      }
      if (pending.length < 100 || runId !== null) return announced;
    }
  }

  async function start(): Promise<void> {
    for (const [name, schema, indexes] of [
      [DOCS, DOC_SCHEMA, []],
      [PATHS, CLAIM_SCHEMA, []],
      [RUNS, RUN_SCHEMA, [["announced", "seq"], ["seq"]]],
      [META, META_SCHEMA, []],
    ] as const) {
      need(await db.ensureCollection(name, schema, { indexes }), "persistence@2");
    }
    await rebuild.start();
  }

  const booted = await guarded(start);
  if (!booted.ok) throw new Error(`site/default: the path index could not be loaded: ${booted.error.message}`);

  return {
    config,
    table,
    format,
    route: (type) => config.routes[type],

    pathsOf(type, id, mode) {
      const out: Record<string, string | null> = {};
      for (const locale of locales) {
        const row = table.row(type, id, locale);
        if (mode === "reachable") out[locale] = reachablePath(format, row);
        else out[locale] = row && row.tail !== null && row.valid ? pathOfTail(format, row.tail, locale) : null;
      }
      return out;
    },

    translationBlockers: (type, id, locale) =>
      guarded(async () =>
        translationBlockers(
          {
            content,
            format,
            route: routeOf(type),
            ...(await view()),
            mountTarget: config.mountTarget,
            defaultLocale,
            maxDepth: config.maxDepth,
          },
          { type, id, locale },
        ),
      ),

    blockersOf: (type, ids) =>
      guarded(async () => {
        const { rows, mounts } = await view();
        return withLimit(lossOf(type, ids, rows, mounts), config.maxCascade, (id) => {
          const key = docKey(type, id);
          return settle(rows, new Map([[key, []]]), mounts, descendants(format, rows, mounts, [key])).change;
        });
      }),

    index: (type, id, runId, locale, kept, options) =>
      guarded(() =>
        index(
          type,
          id,
          runId,
          locale !== undefined && locales.includes(locale) ? locale : defaultLocale,
          kept,
          options,
        ),
      ),

    missingAbove: (type, id) => goneAbove(table.row(type, id, defaultLocale)),

    async announce(runId) {
      try {
        await announceDue(runId);
      } catch (e) {
        logger.error("site/default: announcing path changes failed; site.resumePaths retries", {
          error: e instanceof Abort ? e.error.message : e instanceof Error ? e.message : String(e),
        });
      }
    },

    ...(deps.shared === true
      ? {
          refresh: () =>
            guarded(async () => {
              const current = await stock.catchUp(createPacer());
              const at = now();
              replaced = current
                ? null
                : {
                    since: replaced !== null && at - replaced.seen < REPLACED_FORGOTTEN_MS ? replaced.since : at,
                    seen: at,
                  };
              if (!current)
                throw new Abort(
                  failure(
                    "TRANSIENT",
                    "site/default: the paths cannot be brought up to date, because the stored paths are being replaced",
                    {
                      details: { reason: "site-paths-building" },
                      hint: "try again once they are stored; when the process that stores them has stopped before it was done, start it again, or restart this one",
                    },
                  ),
                );
            }),
        }
      : {}),

    resume: () =>
      guarded(async () => {
        const announced = await announceDue(null);
        await stock.catchUp(createPacer());
        const pruned = need(
          await db.deleteMany(RUNS, { announced: true, at: { lt: now() - RUN_RETENTION_MS } }),
          "persistence@2",
        );
        return { announced, pruned };
      }),

    planRebuild: () => guarded(() => rebuild.plan()),
    applyRebuild: (plan, runId) => guarded(() => rebuild.apply(plan, runId)),
    building: () => rebuild.building(),
    comparing: () => rebuild.comparing(),
    hasOtherRoutes: () => stock.foundForeign(),
    replacedFor: () =>
      replaced === null || now() - replaced.seen >= REPLACED_FORGOTTEN_MS ? null : now() - replaced.since,
    end: () => rebuild.end(),

    preview: (type, input) =>
      guarded(async () => {
        const route = routeOf(type);
        const locale = input.locale ?? defaultLocale;
        const known = input.id === undefined ? undefined : table.row(type, input.id, locale);
        const parent = input.parent !== undefined ? input.parent : (known?.parent ?? null);
        const sourceKey = prefixSource(format, { type, parent }, table.mounts);
        const source = sourceKey === undefined ? undefined : table.byId(`${sourceKey}/${locale}`);
        const prefix = sourceKey === undefined ? undefined : (source?.tail ?? null);
        const tail =
          prefix === undefined
            ? tailOf(input.slug, route)
            : prefix === null
              ? null
              : prefix === ""
                ? input.slug
                : `${prefix}/${input.slug}`;
        if (tail === null) {
          if (missingAbove(format, { type, parent }, table, table.mounts) !== undefined)
            return {
              path: "",
              reachable: false,
              reason: "the page above is not stored",
              reasonDetail: { code: "parentMissing" },
              conflict: null,
              shadows: [],
              exposesParentSlug: null,
            };
          return {
            path: "",
            reachable: false,
            reason: "a page above has no slug in this locale",
            reasonDetail: { code: "parentWithoutSlug" },
            conflict: null,
            shadows: [],
            exposesParentSlug: null,
          };
        }
        const path = pathOfTail(format, tail, locale);
        const bad = violation(format, tail, locale);
        const claim = table.claim(locale, tail);
        const occupant = claim.strong && claim.strong.docId !== input.id ? claim.strong : undefined;
        const conflict = occupant
          ? {
              path,
              locale,
              type: occupant.type,
              id: occupant.docId,
              label: await labelOf(occupant.type, occupant.docId, locale),
            }
          : null;
        const shadows: PathPreview["shadows"] = [];
        for (const weak of claim.weak) {
          if (weak.docId === input.id || reachablePath(format, weak) === null) continue;
          shadows.push({ type: weak.type, id: weak.docId, label: await labelOf(weak.type, weak.docId, locale), path });
        }
        let exposesParentSlug: PathPreview["exposesParentSlug"] = null;
        for (let at = source, guard = 0; at && guard <= config.maxDepth; guard++) {
          if (!at.live) {
            exposesParentSlug = { type: at.type, id: at.docId, label: await labelOf(at.type, at.docId, locale) };
            break;
          }
          const next = prefixSource(format, at, table.mounts);
          at = next === undefined ? undefined : table.byId(`${next}/${locale}`);
        }
        const reason = bad ? bad.message : conflict ? "taken" : null;
        const reasonDetail: PathReasonDetail | null =
          bad?.reason === "locale"
            ? { code: "locale", segment: bad.segment }
            : bad?.reason === "reserved"
              ? { code: "reserved", reservedPath: bad.reservedPath }
              : conflict
                ? { code: "taken" }
                : null;
        return {
          path,
          reachable: reason === null && (known?.live ?? false),
          reason,
          reasonDetail,
          conflict,
          shadows,
          exposesParentSlug,
        };
      }),

    indexMounts: (runId) => guarded(() => indexMounts(runId)),

    tree: (type) =>
      guarded(async () => {
        const route = routeOf(type);
        const labels = new Map<string, string>();
        const walked = await eachEntryPage(content, type, { pace: createPacer() }, async (entries) => {
          for (const doc of entries) labels.set(doc.id, label(doc, route, doc.id));
          return ok();
        });
        need(walked, "content@1");
        return [...labels].map(([id, name]) => {
          const paths: Record<string, string | null> = {};
          const live: Record<string, boolean> = {};
          for (const l of locales) {
            const row = table.row(type, id, l);
            paths[l] = row && row.tail !== null && row.valid ? pathOfTail(format, row.tail, l) : null;
            live[l] = row?.live ?? false;
          }
          return {
            id,
            parent: table.row(type, id, defaultLocale)?.parent ?? null,
            label: name,
            paths,
            live,
            missingAbove: goneAbove(table.row(type, id, defaultLocale)),
          };
        });
      }),
  };
}
