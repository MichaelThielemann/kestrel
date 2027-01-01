import { runAtOnce } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { formatPath, reservedMatch, tailOf, type Mounts, type Move, type RoutesConfig } from "./routes.ts";
import type { SiteReason } from "./reasons.ts";

export const DOCS = "site_docs";
export const PATHS = "site_paths";
export const RUNS = "site_runs";
export const META = "site_meta";
export const COLLECTIONS = [DOCS, PATHS, RUNS, META] as const;

/** The stored path state of one document in one locale. */
export interface DocRow extends Document {
  type: string;
  docId: string;
  locale: string;
  parent: string | null;
  own: string | null;
  tail: string | null;
  strong: boolean;
  live: boolean;
  valid: boolean;
  createdAt: number;
  updatedAt: number;
}

/** One claim of a `(locale, tail)`: at most one strong row per tail, any number of weak ones. */
export interface ClaimRow extends Document {
  locale: string;
  tail: string;
  strength: "s" | "w";
  type: string;
  docId: string;
}

/** The outbox row of one run that changed path state. */
export interface RunRow extends Document {
  runId: string | null;
  /** The number of the run, 0 while a rebuild stores its rows, -1 once another one took that rebuild over, and -2 once all paths were compared again after that. */
  seq: number;
  touched: string[];
  moves: Move[];
  announced: boolean;
  at: number;
}

export interface MetaRow extends Document {
  hash: string | null;
  value: number | null;
  ref: string | null;
}

/** What `content@1` says about one document in one locale, before claims are settled. */
export interface Base {
  type: string;
  docId: string;
  locale: string;
  own: string | null;
  slug: string | null;
  live: boolean;
  parent: string | null;
  createdAt: number;
  updatedAt: number;
}

/** The code behind a path preview's `reason`: the locale code that starts the path (`segment`) or the reserved path it lies under (`reservedPath`). */
export interface PathReasonDetail {
  code: "taken" | "reserved" | "locale" | "parentWithoutSlug" | "parentMissing";
  segment?: string;
  reservedPath?: string;
}

/** A field error of a path that cannot be claimed: the `reason` code, the path and locale it concerns, and the locale code or reserved path the message names. */
export interface PathFieldError {
  field: string;
  message: string;
  reason: "taken" | "reserved" | "locale";
  path: string;
  locale: string;
  segment?: string;
  reservedPath?: string;
}

/** The reason codes of a refused save that is not about a taken, reserved or locale-shadowed path. */
export type PathRefusalCode = Exclude<
  SiteReason,
  | "taken"
  | "reserved"
  | "locale"
  | "claimed-concurrently"
  | "child"
  | "mount"
  | "addressesLost"
  | "incomplete"
  | "translationFieldsEmpty"
  | "site-paths-building"
  | "site-routes-differ"
  | "unknown"
>;

/**
 * A field error of a save that cannot be indexed for another reason than a path that cannot be claimed: the `reason`
 * code and the values its message names, never a document title.
 *
 * - `ownParent`, `homeHasNoParent`: no values.
 * - `parentMissing`, `homeHasNoChildren`, `cycle`: `parent`, the page the save names as parent.
 * - `homeHasSubpages`: `count`, the pages directly below the one that would become the home page.
 * - `tooDeep`: `maxDepth`, and `count`, the pages below the saved one that would be too deep (`0` when only the
 *   saved page itself would be).
 * - `parentWithoutSlug`: `locale`, and `ancestor`, the nearest page above that has no slug in that locale (absent when none is found).
 * - `publishedBelowLosePath`: `affected`, the type and locale of each document published below that would lose its path.
 * - `cascadeTooLarge`: `cost`, the paths the save moves, and `maxCascade`.
 * - `ownSlugMissing`, `translationIncomplete`: `locale`, the locale the save publishes (`""` without locales).
 * - `notMountable`, `mountNotAPageId`, `mountTargetMissing`, `homeHoldsMount`: `collection`, the collection the mount assignment names.
 * - `mountTaken`: `collections`, the two collections assigned to the same page.
 */
export interface PathRefusal {
  field: string;
  message: string;
  reason: PathRefusalCode;
  locale?: string;
  parent?: { type: string; id: string };
  ancestor?: { type: string; id: string };
  maxDepth?: number;
  count?: number;
  affected?: Array<{ type: string; locale: string }>;
  cost?: number;
  maxCascade?: number;
  collection?: string;
  collections?: string[];
}

/** A tail two or more documents want, or one no document may take, as a rebuild reports it. */
export interface RebuildConflict {
  path: string;
  locale: string;
  winner: { type: string; id: string } | null;
  losers: Array<{ type: string; id: string }>;
  reason: "taken" | "reserved" | "locale";
  message?: string;
  /** The locale code that starts the path, for reason `locale`. */
  segment?: string;
  /** The reserved path the path lies under, for reason `reserved`. */
  reservedPath?: string;
}

export const DOC_SCHEMA = {
  type: "string",
  docId: "string",
  locale: "string",
  parent: "string",
  own: "string",
  tail: "string",
  strong: "boolean",
  live: "boolean",
  valid: "boolean",
  createdAt: "number",
  updatedAt: "number",
} as const;
export const CLAIM_SCHEMA = {
  locale: "string",
  tail: "string",
  strength: "string",
  type: "string",
  docId: "string",
} as const;
export const RUN_SCHEMA = {
  runId: "string",
  seq: "number",
  touched: "json",
  moves: "json",
  announced: "boolean",
  at: "number",
} as const;
export const META_SCHEMA = { hash: "string", value: "number", ref: "string" } as const;

export const docKey = (type: string, docId: string): string => `${type}/${docId}`;
export const rowId = (type: string, docId: string, locale: string): string => `${type}/${docId}/${locale}`;
export const claimId = (locale: string, tail: string, strength: "s" | "w", docId: string): string =>
  strength === "s" ? `${locale}/${tail}/s` : `${locale}/${tail}/w/${docId}`;

/** The type and document id of a `docKey`; a type name holds no slash. */
export function splitKey(key: string): { type: string; id: string } {
  const at = key.indexOf("/");
  return { type: key.slice(0, at), id: key.slice(at + 1) };
}

const claimKey = (locale: string, tail: string): string => `${locale}\u0000${tail}`;

export function claimOf(row: DocRow): ClaimRow | null {
  if (row.tail === null) return null;
  const strength = row.strong ? "s" : "w";
  return {
    id: claimId(row.locale, row.tail, strength, row.docId),
    locale: row.locale,
    tail: row.tail,
    strength,
    type: row.type,
    docId: row.docId,
  };
}

export function sameRow(a: DocRow, b: DocRow): boolean {
  return (
    a.parent === b.parent &&
    a.own === b.own &&
    a.tail === b.tail &&
    a.strong === b.strong &&
    a.live === b.live &&
    a.valid === b.valid &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt
  );
}

export function sameClaim(a: ClaimRow, b: ClaimRow): boolean {
  return (
    a.locale === b.locale && a.tail === b.tail && a.strength === b.strength && a.type === b.type && a.docId === b.docId
  );
}

export interface Formatter {
  defaultLocale: string;
  locales: readonly string[];
  config: RoutesConfig;
}

export function pathOfTail(f: Formatter, tail: string, locale: string, prefixPrimary = f.config.prefixPrimary): string {
  return formatPath(tail, locale, f.defaultLocale, prefixPrimary);
}

/** The path a row is reachable at, in the configured form, or `null`. */
export function reachablePath(f: Formatter, row: DocRow | undefined | null): string | null {
  if (!row || row.tail === null || !row.live || !row.valid) return null;
  return pathOfTail(f, row.tail, row.locale);
}

/** Why a tail may not be claimed in a locale, or `null`. */
export function violation(
  f: Formatter,
  tail: string,
  locale: string,
):
  | { reason: "reserved"; message: string; reservedPath: string }
  | { reason: "locale"; message: string; segment: string }
  | null {
  const path = pathOfTail(f, tail, locale);
  const reserved = reservedMatch(path, f.config.reservedPaths);
  if (reserved !== undefined)
    return {
      reason: "reserved",
      message: `the path ${path} lies under the reserved path ${reserved}`,
      reservedPath: reserved,
    };
  const first = tail.split("/")[0] ?? "";
  if (first !== "" && f.locales.includes(first))
    return { reason: "locale", message: `"${first}" is a locale code and cannot start a path`, segment: first };
  return null;
}

/** The document whose tail prefixes `base`'s: its parent, else its type's mount page, else none (top level). */
export function prefixSource(f: Formatter, base: Pick<Base, "type" | "parent">, mounts: Mounts): string | undefined {
  if (base.parent !== null) return docKey(base.type, base.parent);
  const page = f.config.routes[base.type]?.mount === true ? mounts[base.type] : undefined;
  return page === undefined || page === null ? undefined : docKey(f.config.mountTarget, page);
}

/** The document that is not stored although the place of `base` hangs on it: its parent, its type's mount page or one above; `undefined` when every one is there. */
export function missingAbove(
  f: Formatter,
  base: Pick<Base, "type" | "parent">,
  rows: PathRows,
  mounts: Mounts,
): string | undefined {
  const seen = new Set<string>();
  let source = prefixSource(f, base, mounts);
  while (source !== undefined && !seen.has(source)) {
    seen.add(source);
    const { type, id } = splitKey(source);
    const above = rows.row(type, id, f.defaultLocale);
    if (above === undefined) return source;
    source = prefixSource(f, above, mounts);
  }
  return undefined;
}

/** The base a stored row stands for, so a save can recompute every other document without reading content. */
export function baseOf(row: DocRow): Base {
  return {
    type: row.type,
    docId: row.docId,
    locale: row.locale,
    own: row.own,
    slug: row.own,
    live: row.live,
    parent: row.parent,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

interface Claim {
  strong?: DocRow;
  weak?: DocRow;
}

/** Path rows by what a change needs of them, so that it reads the documents it reaches and not every one. */
export interface PathRows {
  byId(id: string): DocRow | undefined;
  row(type: string, docId: string, locale: string): DocRow | undefined;
  rowsOf(type: string, docId: string): DocRow[];
  /** Who holds a tail. */
  claim(locale: string, tail: string): { strong: DocRow | undefined; weak: DocRow[] };
  /** The ids of the documents of `type` directly below `parent`, for `null` those without a parent. */
  childrenOf(type: string, parent: string | null): string[];
  /** The documents that have a slug in a locale and hold no path there, as `type/id`. */
  waiting(): string[];
}

/** The documents of `roots` and every document whose path starts with one of theirs, as `type/id` keys. */
export function descendants(f: Formatter, rows: PathRows, mounts: Mounts, roots: Iterable<string>): Set<string> {
  const mounted = Object.entries(f.config.routes).flatMap(([type, route]) => {
    const page = route.mount === true ? mounts[type] : undefined;
    return page === undefined || page === null ? [] : [{ type, page: docKey(f.config.mountTarget, page) }];
  });
  const out = new Set<string>(roots);
  for (const key of out) {
    const { type, id } = splitKey(key);
    for (const child of rows.childrenOf(type, id)) out.add(docKey(type, child));
    for (const mount of mounted)
      if (mount.page === key) for (const child of rows.childrenOf(mount.type, null)) out.add(docKey(mount.type, child));
  }
  return out;
}

const PART = 100;

/** Calls `visit` for every item and yields after each hundredth. */
export function* eachInParts<T>(items: Iterable<T>, visit: (item: T) => void): Generator<void, void, void> {
  let visited = 0;
  for (const item of items) {
    visit(item);
    visited += 1;
    if (visited % PART === 0) yield;
  }
}

/** The path rows a derivation gives, and the tails more than one document wants or none may take. */
export interface Derived {
  rows: DocRow[];
  conflicts: RebuildConflict[];
}

interface Known {
  holder(locale: string, tail: string, strength: "s" | "w"): string | undefined;
  settled(id: string): DocRow | undefined;
}

/**
 * Every row the bases give. A document's tail is its prefix source's tail plus its slug. A tail already held keeps
 * its holder and an unheld one goes to its oldest claimant; every other claimant loses its claim. A row is valid when
 * it holds a strong claim (a slug of its own in its locale) and it is placed: it holds its tail, and so does every
 * document its prefix comes from, whatever their publication or their claims' strength. A weak claim only places the
 * rows below it and is never valid itself.
 */
export function derive(f: Formatter, bases: readonly Base[], current: readonly DocRow[], mounts: Mounts): Derived {
  return runAtOnce(deriveParts(f, bases, current, mounts));
}

/** What `derive` gives, computed in parts small enough for a server to answer requests between them. */
export function* deriveParts(
  f: Formatter,
  bases: readonly Base[],
  current: readonly DocRow[],
  mounts: Mounts,
): Generator<void, Derived, void> {
  const holders = new Map<string, string>();
  yield* eachInParts(current, (row) => {
    if (row.tail !== null) holders.set(`${claimKey(row.locale, row.tail)}\u0000${row.strong ? "s" : "w"}`, row.id);
  });
  return yield* settle(f, bases, mounts, {
    holder: (locale, tail, strength) => holders.get(`${claimKey(locale, tail)}\u0000${strength}`),
    settled: () => undefined,
  });
}

/**
 * The rows of the documents in `reach`, as `derive` gives them over all documents. `reach` must hold every document
 * whose base changed and be closed under `descendants`; `bases` are those of its documents that still exist. A
 * document outside it can change only when a tail becomes free that it waits for.
 */
export function deriveWithin(
  f: Formatter,
  bases: readonly Base[],
  reach: ReadonlySet<string>,
  stored: PathRows,
  mounts: Mounts,
): Derived {
  return runAtOnce(
    settle(f, bases, mounts, {
      holder(locale, tail, strength) {
        const { strong, weak } = stored.claim(locale, tail);
        return (strength === "s" ? strong : weak[0])?.id;
      },
      settled: (id) => (reach.has(id.slice(0, id.lastIndexOf("/"))) ? undefined : stored.byId(id)),
    }),
  );
}

function* settle(f: Formatter, bases: readonly Base[], mounts: Mounts, known: Known): Generator<void, Derived, void> {
  const byRow = new Map<string, Base>();
  yield* eachInParts(bases, (base) => {
    if (f.config.routes[base.type]) byRow.set(rowId(base.type, base.docId, base.locale), base);
  });
  const tails = new Map<string, string | null>();
  const visiting = new Set<string>();
  const tailFor = (id: string): string | null => {
    const found = tails.get(id);
    if (found !== undefined) return found;
    const stored = byRow.has(id) ? undefined : known.settled(id);
    if (stored !== undefined && stored.tail !== null) return stored.tail;
    const base = byRow.get(id) ?? (stored === undefined ? undefined : baseOf(stored));
    if (!base || base.slug === null) return null;
    const route = f.config.routes[base.type]!;
    const source = prefixSource(f, base, mounts);
    let tail: string | null;
    if (source === undefined) tail = tailOf(base.slug, route);
    else if (visiting.has(id)) tail = null;
    else {
      visiting.add(id);
      const prefix = tailFor(`${source}/${base.locale}`);
      visiting.delete(id);
      tail = prefix === null ? null : prefix === "" ? base.slug : `${prefix}/${base.slug}`;
    }
    tails.set(id, tail);
    return tail;
  };

  const rows = new Map<string, DocRow>();
  const groups = new Map<string, { strong: DocRow[]; weak: DocRow[] }>();
  const conflicts: RebuildConflict[] = [];
  yield* eachInParts(byRow, ([id, base]) => {
    const tail = tailFor(id);
    const row: DocRow = {
      id,
      type: base.type,
      docId: base.docId,
      locale: base.locale,
      parent: base.parent,
      own: base.own,
      tail,
      strong: tail !== null && base.own !== null,
      live: base.live,
      valid: false,
      createdAt: base.createdAt,
      updatedAt: base.updatedAt,
    };
    rows.set(id, row);
    if (tail === null) return;
    const bad = violation(f, tail, row.locale);
    if (bad) {
      conflicts.push({
        path: pathOfTail(f, tail, row.locale),
        locale: row.locale,
        winner: null,
        losers: [{ type: row.type, id: row.docId }],
        ...bad,
      });
      row.tail = null;
      row.strong = false;
      return;
    }
    const key = claimKey(row.locale, tail);
    const group = groups.get(key) ?? { strong: [], weak: [] };
    (row.strong ? group.strong : group.weak).push(row);
    groups.set(key, group);
  });
  const claims = new Map<string, Claim>();
  const pick = (claimants: DocRow[], strength: "s" | "w"): DocRow | undefined => {
    const first = claimants[0];
    if (first === undefined || first.tail === null) return undefined;
    const held = known.holder(first.locale, first.tail, strength);
    const winner =
      claimants.find((r) => r.id === held) ??
      (held === undefined ? undefined : known.settled(held)) ??
      [...claimants].sort(
        (a, b) => a.createdAt - b.createdAt || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0),
      )[0]!;
    const losers = claimants.filter((r) => r !== winner);
    if (losers.length > 0) {
      conflicts.push({
        path: pathOfTail(f, winner.tail ?? "", winner.locale),
        locale: winner.locale,
        winner: { type: winner.type, id: winner.docId },
        losers: losers.map((r) => ({ type: r.type, id: r.docId })),
        reason: "taken",
      });
      for (const loser of losers) {
        loser.tail = null;
        loser.strong = false;
      }
    }
    return winner;
  };
  yield* eachInParts(groups, ([key, group]) => {
    const claim: Claim = {};
    const strong = pick(group.strong, "s");
    const weak = pick(group.weak, "w");
    if (strong) claim.strong = strong;
    if (weak) claim.weak = weak;
    claims.set(key, claim);
  });

  const placement = new Map<string, boolean>();
  const placed = (row: DocRow | undefined): boolean => {
    if (row === undefined || row.tail === null) return false;
    const found = placement.get(row.id);
    if (found !== undefined) return found;
    placement.set(row.id, false);
    const source = prefixSource(f, row, mounts);
    const above = `${source}/${row.locale}`;
    const result = source === undefined || placed(rows.get(above) ?? known.settled(above));
    placement.set(row.id, result);
    return result;
  };
  const validFor = (row: DocRow): boolean => {
    if (row.tail === null) return false;
    const claim = claims.get(claimKey(row.locale, row.tail)) ?? {};
    return row.strong && claim.strong === row && placed(row);
  };
  yield* eachInParts(rows.values(), (row) => {
    row.valid = validFor(row);
  });
  return { rows: [...rows.values()], conflicts };
}

/** The in-memory mirror of the committed rows, patched only from committed state. */
export class PathTable implements PathRows {
  mounts: Mounts = {};
  private rows = new Map<string, DocRow>();
  private byDoc = new Map<string, Set<string>>();
  private byParent = new Map<string, Set<string>>();
  private pathless = new Set<string>();
  private claims = new Map<string, { strong: string | null; weak: Set<string> }>();

  /** Takes over everything `other` holds in one step; `other` is not used any more. */
  adopt(other: PathTable): void {
    this.mounts = other.mounts;
    this.rows = other.rows;
    this.byDoc = other.byDoc;
    this.byParent = other.byParent;
    this.pathless = other.pathless;
    this.claims = other.claims;
  }

  add(rows: readonly DocRow[]): void {
    for (const row of rows) this.set(row);
  }

  /** Every document held, as `type/id`, with the time its content was changed as the rows know it. */
  *documentTimes(): Generator<[string, number], void, void> {
    for (const row of this.rows.values()) yield [docKey(row.type, row.docId), row.updatedAt];
  }

  replace(keys: Iterable<string>, rows: readonly DocRow[]): void {
    for (const key of keys) {
      for (const id of this.byDoc.get(key) ?? []) this.remove(id);
      this.byDoc.delete(key);
    }
    this.add(rows);
  }

  byId(id: string): DocRow | undefined {
    return this.rows.get(id);
  }

  row(type: string, docId: string, locale: string): DocRow | undefined {
    return this.rows.get(rowId(type, docId, locale));
  }

  childrenOf(type: string, parent: string | null): string[] {
    return this.documents(this.byParent.get(docKey(type, parent ?? "")) ?? []).map((row) => row.docId);
  }

  waiting(): string[] {
    return this.documents(this.pathless).map((row) => docKey(row.type, row.docId));
  }

  rowsOf(type: string, docId: string): DocRow[] {
    return [...(this.byDoc.get(docKey(type, docId)) ?? [])]
      .map((id) => this.rows.get(id))
      .filter((r): r is DocRow => r !== undefined);
  }

  claim(locale: string, tail: string): { strong: DocRow | undefined; weak: DocRow[] } {
    const entry = this.claims.get(claimKey(locale, tail));
    if (!entry) return { strong: undefined, weak: [] };
    return {
      strong: entry.strong === null ? undefined : this.rows.get(entry.strong),
      weak: [...entry.weak].map((id) => this.rows.get(id)).filter((r): r is DocRow => r !== undefined),
    };
  }

  /** One row of each document the rows belong to. */
  private documents(ids: Iterable<string>): DocRow[] {
    const found = new Map<string, DocRow>();
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row !== undefined) found.set(docKey(row.type, row.docId), row);
    }
    return [...found.values()];
  }

  private set(row: DocRow): void {
    this.remove(row.id);
    this.rows.set(row.id, row);
    const parent = docKey(row.type, row.parent ?? "");
    this.byParent.set(parent, (this.byParent.get(parent) ?? new Set<string>()).add(row.id));
    if (row.own !== null && row.tail === null) this.pathless.add(row.id);
    const key = docKey(row.type, row.docId);
    const ids = this.byDoc.get(key) ?? new Set<string>();
    ids.add(row.id);
    this.byDoc.set(key, ids);
    if (row.tail === null) return;
    const ck = claimKey(row.locale, row.tail);
    const entry = this.claims.get(ck) ?? { strong: null, weak: new Set<string>() };
    if (row.strong) entry.strong = row.id;
    else entry.weak.add(row.id);
    this.claims.set(ck, entry);
  }

  private remove(id: string): void {
    const row = this.rows.get(id);
    if (!row) return;
    this.rows.delete(id);
    this.pathless.delete(id);
    const parent = docKey(row.type, row.parent ?? "");
    const siblings = this.byParent.get(parent);
    siblings?.delete(id);
    if (siblings?.size === 0) this.byParent.delete(parent);
    if (row.tail === null) return;
    const ck = claimKey(row.locale, row.tail);
    const entry = this.claims.get(ck);
    if (!entry) return;
    if (entry.strong === id) entry.strong = null;
    entry.weak.delete(id);
    if (entry.strong === null && entry.weak.size === 0) this.claims.delete(ck);
  }
}
