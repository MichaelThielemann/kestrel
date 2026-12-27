import type { UndeclaredLoss } from "@michaelthielemann/kestrel-contracts/completeness";
import type { FoundRef } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { TransferRoute } from "./derive.ts";
import type { Area, ConflictMode, EntryCheck, MissingRef, Outcome, Summary } from "./store.ts";

const PART = 100;
const REFERENCES = ["broken-reference", "missing-target"];

/** What the planning reads of one entry row: never a document's fields, only a medium's texts and a user's flag. */
export interface PlanRow {
  n: number;
  area: Area;
  collection: string | null;
  locale: string | null;
  sourceId: string | null;
  check: EntryCheck | null;
  /** The value of the collection's slug field in this locale, for routed collections. */
  slug?: string | null;
  /** A medium's texts per locale. */
  texts?: Record<string, Record<string, unknown>>;
  /** A user's active flag in the file. */
  active?: boolean;
}

/** The key under which references name an entry: `<collection>:<id>` for a document, `media:<id>` for a medium. */
export function targetKey(row: Pick<PlanRow, "area" | "collection" | "sourceId">): string | null {
  if (row.sourceId === null) return null;
  if (row.area === "content" && row.collection !== null) return `${row.collection}:${row.sourceId}`;
  if (row.area === "media") return `media:${row.sourceId}`;
  if (row.area === "users") return `users:${row.sourceId}`;
  return null;
}

/** The first row of every document, medium and user: the one whose verdict decides for the whole entry. */
export function primaries(rows: readonly PlanRow[]): Map<string, PlanRow> {
  const first = new Map<string, PlanRow>();
  for (const row of rows) {
    const key =
      row.area === "content" && row.collection !== null && row.sourceId === null
        ? `${row.collection}:`
        : targetKey(row);
    if (key !== null && !first.has(key)) first.set(key, row);
  }
  return first;
}

function documentRefs(rows: readonly PlanRow[], checkOf: (row: PlanRow) => EntryCheck | null): Map<string, FoundRef[]> {
  const refs = new Map<string, FoundRef[]>();
  for (const row of rows) {
    const key = targetKey(row);
    if (key !== null && row.area === "content")
      refs.set(key, [...(refs.get(key) ?? []), ...(checkOf(row)?.refs ?? [])]);
  }
  return refs;
}

/** The keys of every reference that points at nothing in the file; whether the target system holds them is asked next. */
export function outsideRefs(rows: readonly PlanRow[]): string[] {
  const inFile = primaries(rows);
  const outside = new Set<string>();
  for (const row of rows)
    for (const ref of row.check?.refs ?? [])
      if (!inFile.has(`${ref.target}:${ref.id}`)) outside.add(`${ref.target}:${ref.id}`);
  return [...outside];
}

function lands(row: PlanRow): boolean {
  const check = row.check;
  if (check === null) return false;
  if (check.existingId !== undefined) return true;
  return check.status !== "invalid" && check.status !== "conflict";
}

function invalid(check: EntryCheck, reason: string): EntryCheck {
  return { ...check, status: "invalid", reason };
}

function sccs(nodes: readonly string[], edges: ReadonlyMap<string, readonly string[]>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const out: string[][] = [];
  for (const root of nodes) {
    if (indices.has(root)) continue;
    const work: Array<{ node: string; next: number }> = [{ node: root, next: 0 }];
    indices.set(root, index);
    low.set(root, index++);
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      if (frame === undefined) break;
      const targets = edges.get(frame.node) ?? [];
      if (frame.next < targets.length) {
        const target = targets[frame.next++];
        if (target === undefined) continue;
        if (!indices.has(target)) {
          indices.set(target, index);
          low.set(target, index++);
          stack.push(target);
          onStack.add(target);
          work.push({ node: target, next: 0 });
        } else if (onStack.has(target)) {
          low.set(frame.node, Math.min(low.get(frame.node) ?? 0, indices.get(target) ?? 0));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent !== undefined) low.set(parent.node, Math.min(low.get(parent.node) ?? 0, low.get(frame.node) ?? 0));
      if (low.get(frame.node) === indices.get(frame.node)) {
        const component: string[] = [];
        let member: string | undefined;
        do {
          member = stack.pop();
          if (member === undefined) break;
          onStack.delete(member);
          component.push(member);
        } while (member !== frame.node);
        out.push(component);
      }
    }
  }
  return out;
}

/**
 * Completes the verdicts of a finished check pass with what only the whole file shows: `ref` fields whose target is
 * neither in the file nor stored are named as missing, such links and media ids in a body as broken, a cycle
 * of `ref` fields is cut at its optional fields (written by the relink pass) or, made of required fields only, makes its
 * members invalid, and two entries that would get the same path collide. `stored` holds the keys of the references
 * outside the file that the target system holds; `canRelink` tells whether a collection has a route the relink pass can
 * run. Returns the rows whose verdict changed.
 */
export function* completeChecksParts(
  rows: readonly PlanRow[],
  stored: ReadonlySet<string>,
  canRelink: (collection: string) => boolean,
): Generator<void, Map<number, EntryCheck>, void> {
  const changed = new Map<number, EntryCheck>();
  const checkOf = (row: PlanRow): EntryCheck | null => changed.get(row.n) ?? row.check;
  const view = (row: PlanRow): PlanRow => ({ ...row, check: checkOf(row) });
  const inFile = primaries(rows);
  for (let round = 0; round < rows.length + 1; round++) {
    let again = false;
    for (const [index, row] of rows.entries()) {
      if (index % PART === 0) yield;
      const check = checkOf(row);
      if (check === null || check.status === "invalid") continue;
      const missing: MissingRef[] = [];
      const broken: MissingRef[] = [];
      for (const ref of check.refs ?? []) {
        const key = `${ref.target}:${ref.id}`;
        const target = inFile.get(key);
        if (target !== undefined ? lands(view(target)) : stored.has(key)) continue;
        (ref.via === "field" ? missing : broken).push({
          field: ref.field,
          target: ref.target,
          id: ref.id,
          via: ref.via,
        });
      }
      if (
        missing.length + broken.length === 0 ||
        JSON.stringify([missing, broken]) === JSON.stringify([check.missing ?? [], check.broken ?? []])
      )
        continue;
      changed.set(row.n, {
        ...check,
        ...(missing.length > 0 ? { missing } : {}),
        ...(broken.length > 0 ? { broken } : {}),
      });
    }
    yield;
    const docs = [...inFile.values()].filter(
      (row) => row.area === "content" && row.sourceId !== null && checkOf(row)?.status !== "invalid",
    );
    const keys = new Set(docs.map((row) => targetKey(row) ?? ""));
    const refsOf = documentRefs(rows, checkOf);
    const all = new Map<string, string[]>();
    const required = new Map<string, string[]>();
    for (const row of docs) {
      const key = targetKey(row) ?? "";
      const refs = (refsOf.get(key) ?? []).filter((ref) => ref.via === "field" && keys.has(`${ref.target}:${ref.id}`));
      all.set(
        key,
        refs.map((ref) => `${ref.target}:${ref.id}`),
      );
      required.set(
        key,
        refs.filter((ref) => ref.required || !canRelink(row.collection ?? "")).map((ref) => `${ref.target}:${ref.id}`),
      );
    }
    const cyclic = (component: string[], edges: ReadonlyMap<string, readonly string[]>): boolean =>
      component.length > 1 || (edges.get(component[0] ?? "") ?? []).includes(component[0] ?? "");
    for (const component of sccs([...keys], all).filter((members) => cyclic(members, all))) {
      const members = new Set(component);
      for (const key of component) {
        const row = inFile.get(key);
        const check = row === undefined ? null : checkOf(row);
        if (row === undefined || check === null) continue;
        const defer = (refsOf.get(key) ?? [])
          .filter(
            (ref) =>
              ref.via === "field" &&
              !ref.required &&
              canRelink(row.collection ?? "") &&
              members.has(`${ref.target}:${ref.id}`),
          )
          .map((ref) => ref.field);
        const fields = [...new Set(defer)];
        if (fields.length > 0 && JSON.stringify(fields) !== JSON.stringify(check.defer ?? []))
          changed.set(row.n, { ...check, defer: fields });
      }
    }
    for (const component of sccs([...keys], required).filter((members) => cyclic(members, required))) {
      const members = new Set(component);
      for (const key of component) {
        const row = inFile.get(key);
        const check = row === undefined ? null : checkOf(row);
        if (row === undefined || check === null) continue;
        const fields = [
          ...new Set(
            (refsOf.get(key) ?? [])
              .filter((ref) => ref.via === "field" && members.has(`${ref.target}:${ref.id}`))
              .map((ref) => ref.field),
          ),
        ];
        changed.set(row.n, { ...invalid(check, "required-cycle"), cycle: fields });
        again = true;
      }
    }
    if (!again) break;
  }
  const paths = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    if (index % PART === 0) yield;
    const check = checkOf(row);
    if (check === null || check.status === "invalid" || check.path === undefined || row.collection === null) continue;
    const key =
      check.path.path !== null
        ? `${row.collection}|${row.locale ?? ""}|${check.path.path}`
        : typeof row.slug === "string" && row.slug !== ""
          ? `${row.collection}|${row.locale ?? ""}|${check.path.parent ?? ""}|${row.slug}`
          : null;
    if (key === null) continue;
    const holder = paths.get(key);
    if (holder === undefined) paths.set(key, row.n);
    else if (rows.find((other) => other.n === holder)?.sourceId !== row.sourceId)
      changed.set(row.n, { ...check, status: "conflict", reason: "path-duplicate" });
  }
  return changed;
}

/** Counts per area and status (or outcome): content per collection as `content.<collection>`. */
export function summarize(rows: ReadonlyArray<{ area: Area; collection: string | null; value: string }>): Summary {
  const summary: Summary = {};
  for (const row of rows) {
    const area = row.area === "content" ? `content.${row.collection ?? ""}` : row.area;
    const counts = summary[area] ?? {};
    counts[row.value] = (counts[row.value] ?? 0) + 1;
    summary[area] = counts;
  }
  return summary;
}

/** What the import does with one entry: run it through a route in a wave, or settle it at once with an outcome and a reason. */
export type Decision =
  | { run: true; route: string; wave: number; defer?: string[]; replaces?: true }
  | { run: false; outcome: Outcome; reason?: string };

/** An entry the import adds after the check: a medium's texts in one locale, or a user's active flag. */
export interface AddedRow {
  area: "details" | "flag";
  parent: number;
  locale: string | null;
  sourceId: string | null;
  data: Record<string, unknown>;
  decision: Decision;
}

/** The choices of the job's creator that the planning follows. */
export interface PlanChoices {
  conflictMode: ConflictMode;
  includeBroken: boolean;
  /** Whether an overwrite may remove the hidden blocks of a stored document that the file lacks; without it such an entry is skipped (`hidden-blocks`). */
  removeHiddenBlocks?: boolean;
  /**
   * Whether the import may leave out what an entry of the file holds and the site does not declare, and whether an overwrite may
   * delete such parts of a stored document; without it these entries are skipped (`undeclared-in-file`, `undeclared-content`).
   */
  removeUndeclared?: boolean;
}

function routeFor(routes: readonly TransferRoute[], kind: TransferRoute["kind"], collection?: string): string | null {
  return routes.find((route) => route.kind === kind && route.collection === collection)?.pipeline ?? null;
}

/** A choice of `transfer.confirm` besides `conflictMode` that decides whether an overwrite import writes an entry. */
export type OverwriteOption = "includeBroken" | "removeHiddenBlocks" | "removeUndeclared";

/** What an import with `conflictMode` `overwrite` does with one entry of a checked job. */
export interface OverwritePlan {
  /**
   * With every option of `requires` on: `replace` writes over the stored entry, `write` writes an entry that is not
   * stored yet, which every other `conflictMode` does too, `unchanged` and `skip` leave it alone.
   */
  action: "replace" | "write" | "unchanged" | "skip";
  /** Why it is skipped, as the report of the import names it; `null` for every other action. */
  reason: string | null;
  /** The options without which the import skips the entry instead (`broken-reference`, `hidden-blocks`, `undeclared-content`, `undeclared-in-file`, or `parent-not-imported` for a translation); empty when it acts on it either way. */
  requires: OverwriteOption[];
}

/** How many entries an import with `conflictMode` `overwrite` writes over a stored entry, per choice of `includeBroken` and `removeHiddenBlocks`. */
export interface OverwriteCounts {
  neither: number;
  includeBroken: number;
  removeHiddenBlocks: number;
  both: number;
}

/** {@link OverwriteCounts} for a whole job and per area, the areas named as in {@link summarize}. */
export interface OverwriteSummary {
  total: OverwriteCounts;
  areas: Record<string, OverwriteCounts>;
}

/** Entries an import without `includeBroken` skips with reason `broken-reference` or `missing-target`. */
export interface BrokenCounts {
  /** Skipped by an import with `conflictMode` `skip` or `stop`. */
  skipped: number;
  /** Skipped by an import with `conflictMode` `overwrite`. */
  skippedOverwrite: number;
}

/** {@link BrokenCounts} for a whole job and per area, the areas named as in {@link summarize}. */
export interface BrokenSummary {
  total: BrokenCounts;
  areas: Record<string, BrokenCounts>;
}

/** Entries whose empty required fields keep them out of live content. */
export interface IncompleteCounts {
  /** Left out with reason `incomplete` by an import with `conflictMode` `skip` or `stop`. */
  skipped: number;
  /** Left out with reason `incomplete` by an import with `conflictMode` `overwrite`. */
  skippedOverwrite: number;
  /** Written in the initial state by an import with `conflictMode` `skip` or `stop`. */
  offline: number;
  /** Written in the initial state by an import with `conflictMode` `overwrite`. */
  offlineOverwrite: number;
}

/** {@link IncompleteCounts} per choice of `includeBroken` and `removeHiddenBlocks`; the latter changes only the numbers of `overwrite`. */
export interface IncompleteChoices {
  neither: IncompleteCounts;
  includeBroken: IncompleteCounts;
  removeHiddenBlocks: IncompleteCounts;
  both: IncompleteCounts;
}

/** {@link IncompleteChoices} for a whole job and per area, the areas named as in {@link summarize}. */
export interface IncompleteSummary {
  total: IncompleteChoices;
  areas: Record<string, IncompleteChoices>;
}

const CHOICES = ["neither", "includeBroken", "removeHiddenBlocks", "both"] as const;

function addCounts<K extends string>(
  found: Record<K, number>,
  total: Record<K, number>,
  ofArea: () => Record<K, number>,
): void {
  if (Object.values<number>(found).every((n) => n === 0)) return;
  for (const counts of [total, ofArea()]) for (const name in found) counts[name] += found[name];
}

/** Parts that entries hold and the site does not declare. */
export interface UndeclaredCounts {
  entries: number;
  /** The parts in all of them. */
  parts: number;
  /** Blocks that visitors see afterwards, because the mark that hides them is among the parts. */
  unhidden: number;
}

/**
 * What an import with `removeUndeclared` loses because the site does not declare it: `entries`, `parts` and `unhidden` count
 * what `conflictMode` `overwrite` deletes of stored documents, which are skipped with reason `undeclared-content` without
 * the option.
 */
export interface UndeclaredSummary extends UndeclaredCounts {
  /**
   * What the import leaves out of entries of the file, per `conflictMode`; `stop` counts like `skip`. Without
   * `removeUndeclared` these entries are skipped with reason `undeclared-in-file`.
   */
  inFile: { skip: UndeclaredCounts; overwrite: UndeclaredCounts };
  /** The {@link OverwriteSummary} with `removeUndeclared`. */
  overwrite: OverwriteSummary;
  /** The {@link BrokenSummary} with `removeUndeclared`. */
  broken: BrokenSummary;
  /** The {@link IncompleteSummary} with `removeUndeclared`. */
  incomplete: IncompleteSummary;
}

type Decisions = ReadonlyMap<number, Decision>;
type PerChoice = Record<(typeof CHOICES)[number], Decisions>;

const areaOf = (row: PlanRow): string => (row.area === "content" ? `content.${row.collection ?? ""}` : row.area);
const runs = (decisions: Decisions, n: number): boolean => decisions.get(n)?.run === true;

function replaces(decisions: Decisions, n: number): boolean {
  const decision = decisions.get(n);
  return decision?.run === true && decision.replaces === true;
}

function leftFor(reasons: readonly string[], decisions: Decisions, n: number): number {
  const decision = decisions.get(n);
  return decision?.run === false && reasons.some((reason) => reason === decision.reason) ? 1 : 0;
}

const noParts = (): UndeclaredCounts => ({ entries: 0, parts: 0, unhidden: 0 });

function addLoss(counts: UndeclaredCounts, loss: UndeclaredLoss | undefined): void {
  if (loss === undefined) return;
  counts.entries += 1;
  counts.parts += loss.total;
  counts.unhidden += loss.unhidden;
}

function* countParts(
  rows: readonly PlanRow[],
  plans: PerChoice,
  kept: PerChoice,
): Generator<void, { summary: OverwriteSummary; broken: BrokenSummary; incomplete: IncompleteSummary }, void> {
  const empty = (): OverwriteCounts => ({ neither: 0, includeBroken: 0, removeHiddenBlocks: 0, both: 0 });
  const summary: OverwriteSummary = { total: empty(), areas: {} };
  const broken: BrokenSummary = { total: { skipped: 0, skippedOverwrite: 0 }, areas: {} };
  const noGaps = (): IncompleteCounts => ({ skipped: 0, skippedOverwrite: 0, offline: 0, offlineOverwrite: 0 });
  const underNone = (): IncompleteChoices => ({
    neither: noGaps(),
    includeBroken: noGaps(),
    removeHiddenBlocks: noGaps(),
    both: noGaps(),
  });
  const incomplete: IncompleteSummary = { total: underNone(), areas: {} };
  for (const [index, row] of rows.entries()) {
    if (index % PART === 0) yield;
    const area = areaOf(row);
    addCounts(
      {
        skipped: leftFor(REFERENCES, kept.neither, row.n),
        skippedOverwrite: leftFor(REFERENCES, plans.neither, row.n),
      },
      broken.total,
      () => (broken.areas[area] ??= { skipped: 0, skippedOverwrite: 0 }),
    );
    const offline = row.check?.incomplete?.action === "offline";
    for (const choice of CHOICES) {
      const found = {
        skipped: leftFor(["incomplete"], kept[choice], row.n),
        skippedOverwrite: leftFor(["incomplete"], plans[choice], row.n),
        offline: offline && runs(kept[choice], row.n) ? 1 : 0,
        offlineOverwrite: offline && runs(plans[choice], row.n) ? 1 : 0,
      };
      addCounts(found, incomplete.total[choice], () => (incomplete.areas[area] ??= underNone())[choice]);
    }
    if (!plans.both.has(row.n)) continue;
    const counts = summary.areas[area] ?? empty();
    for (const choice of CHOICES) {
      if (!replaces(plans[choice], row.n)) continue;
      counts[choice] += 1;
      summary.total[choice] += 1;
    }
    summary.areas[area] = counts;
  }
  return { summary, broken, incomplete };
}

/**
 * What an import with `conflictMode` `overwrite` does with every entry, decided by {@link planImportParts} itself under
 * each choice of `includeBroken` and `removeHiddenBlocks`, so the plan of a confirmed import and this answer cannot
 * differ. `broken` counts the entries skipped with reason `broken-reference` or `missing-target` without `includeBroken` the same way, per
 * conflict mode, and `incomplete` the entries with empty required fields, per choice and conflict mode. Under one choice
 * an entry is skipped for its references, left out for its gaps or written offline, never two of them. Where the languages
 * of a type share the state, an entry is not counted when its gap is filled only by a language this choice leaves out: the
 * import writes it offline and its report names it. All of them count without `removeUndeclared`; `undeclared` holds the
 * numbers with it, and is `null` when no entry needs it.
 */
export function* planOverwriteParts(
  rows: readonly PlanRow[],
  routes: readonly TransferRoute[],
): Generator<
  void,
  {
    entries: Map<number, OverwritePlan>;
    summary: OverwriteSummary;
    broken: BrokenSummary;
    incomplete: IncompleteSummary;
    undeclared: UndeclaredSummary | null;
  },
  void
> {
  function* under(choices: PlanChoices): Generator<void, Decisions, void> {
    return (yield* planImportParts(rows, routes, choices)).decisions;
  }
  function* overwriting(removeUndeclared: boolean): Generator<void, PerChoice, void> {
    const conflictMode = "overwrite";
    return {
      neither: yield* under({ conflictMode, includeBroken: false, removeHiddenBlocks: false, removeUndeclared }),
      includeBroken: yield* under({ conflictMode, includeBroken: true, removeHiddenBlocks: false, removeUndeclared }),
      removeHiddenBlocks: yield* under({
        conflictMode,
        includeBroken: false,
        removeHiddenBlocks: true,
        removeUndeclared,
      }),
      both: yield* under({ conflictMode, includeBroken: true, removeHiddenBlocks: true, removeUndeclared }),
    };
  }
  function* keeping(removeUndeclared: boolean): Generator<void, PerChoice, void> {
    const without = yield* under({ conflictMode: "skip", includeBroken: false, removeUndeclared });
    const including = yield* under({ conflictMode: "skip", includeBroken: true, removeUndeclared });
    return { neither: without, includeBroken: including, removeHiddenBlocks: without, both: including };
  }
  const kept = yield* keeping(false);
  const plans = yield* overwriting(false);
  const counted = yield* countParts(rows, plans, kept);
  const isInFile = rows.some((row) => row.check?.undeclaredInFile !== undefined);
  const removing =
    isInFile || rows.some((row) => row.check?.undeclared !== undefined) ? yield* overwriting(true) : plans;
  const keptRemoving = isInFile ? yield* keeping(true) : kept;
  const entries = new Map<number, OverwritePlan>();
  const lost = noParts();
  const inFile = { skip: noParts(), overwrite: noParts() };
  for (const [index, row] of rows.entries()) {
    if (index % PART === 0) yield;
    const decision = removing.both.get(row.n);
    if (decision === undefined) continue;
    const requires: OverwriteOption[] = [];
    if (decision.run && !runs(removing.removeHiddenBlocks, row.n)) requires.push("includeBroken");
    if (decision.run && !runs(removing.includeBroken, row.n)) requires.push("removeHiddenBlocks");
    if (decision.run && !runs(plans.both, row.n)) requires.push("removeUndeclared");
    entries.set(
      row.n,
      decision.run
        ? { action: decision.replaces === true ? "replace" : "write", reason: null, requires }
        : {
            action: decision.outcome === "unchanged" ? "unchanged" : "skip",
            reason: decision.reason ?? null,
            requires,
          },
    );
    if (replaces(removing.both, row.n)) addLoss(lost, row.check?.undeclared);
    if (runs(removing.both, row.n)) addLoss(inFile.overwrite, row.check?.undeclaredInFile);
    if (runs(keptRemoving.both, row.n)) addLoss(inFile.skip, row.check?.undeclaredInFile);
  }
  if ([lost, inFile.skip, inFile.overwrite].every((counts) => counts.entries === 0))
    return { entries, ...counted, undeclared: null };
  const { summary: overwrite, broken, incomplete } = yield* countParts(rows, removing, keptRemoving);
  return { entries, ...counted, undeclared: { ...lost, inFile, overwrite, broken, incomplete } };
}

/**
 * Decides, from the completed verdicts and the creator's choices, which entries the import runs, through which route
 * and in which wave, and which it settles at once. Media and users come first, a medium's texts and framing and a
 * user's flag after them, documents by the depth of their `ref` fields to other documents of the file, and every
 * translation after the entry that creates its document. An entry that would put a gap into live content never runs. The
 * reasons `incomplete`, `broken-reference`, `hidden-blocks`, `undeclared-content` and `undeclared-in-file`, in this order, stand
 * only at an entry that would run without the gap and with every option on; any other keeps the reason that leaves it out either way.
 */
export function* planImportParts(
  rows: readonly PlanRow[],
  routes: readonly TransferRoute[],
  choices: PlanChoices,
): Generator<void, { decisions: Map<number, Decision>; added: AddedRow[] }, void> {
  const decisions = new Map<number, Decision>();
  const added: AddedRow[] = [];
  const firsts = primaries(rows);
  const overwrite = choices.conflictMode === "overwrite";
  const skip = (reason: string): Decision => ({ run: false, outcome: "skipped", reason });
  const own = (run: (route: string) => Decision, kind: TransferRoute["kind"], collection?: string): Decision => {
    const route = routeFor(routes, kind, collection);
    return route === null ? skip("no-route") : run(route);
  };
  const byVerdict = (
    row: PlanRow,
    write: TransferRoute["kind"],
    change: TransferRoute["kind"] | null,
    wave: number,
  ): Decision => {
    const check = row.check;
    if (check === null) return skip("not-checked");
    if (check.status === "invalid") return skip(check.reason ?? "invalid");
    if (check.status === "unchanged") return { run: false, outcome: "unchanged" };
    if (check.status === "new")
      return own(
        (route) => ({
          run: true,
          route,
          wave,
          ...(check.existingId === undefined && check.defer && check.defer.length > 0 ? { defer: check.defer } : {}),
        }),
        check.existingId === undefined ? write : (change ?? write),
        row.collection ?? undefined,
      );
    if (!overwrite || change === null || check.existingId === undefined)
      return skip(check.status === "changed" ? "changed" : (check.reason ?? "conflict"));
    return own((route) => ({ run: true, route, wave, replaces: true }), change, row.collection ?? undefined);
  };
  const byStatus = (
    row: PlanRow,
    write: TransferRoute["kind"],
    change: TransferRoute["kind"] | null,
    wave: number,
  ): Decision => {
    const decision = byVerdict(row, write, change, wave);
    if (!decision.run) return decision;
    if (row.check?.incomplete?.action === "skip") return skip("incomplete");
    if ((row.check?.broken ?? []).length + (row.check?.missing ?? []).length > 0 && !choices.includeBroken)
      return skip("broken-reference");
    if (decision.replaces === true && (row.check?.hiddenBlocks ?? []).length > 0 && choices.removeHiddenBlocks !== true)
      return skip("hidden-blocks");
    if (decision.replaces === true && row.check?.undeclared !== undefined && choices.removeUndeclared !== true)
      return skip("undeclared-content");
    if (row.check?.undeclaredInFile !== undefined && choices.removeUndeclared !== true)
      return skip("undeclared-in-file");
    return decision;
  };
  const isSingle = (collection: string | null): boolean =>
    collection !== null && routeFor(routes, "set", collection) !== null;
  for (const [index, row] of rows.entries()) {
    if (index % PART === 0) yield;
    if (row.area === "media") {
      const decision = byStatus(row, "upload", null, 0);
      decisions.set(row.n, decision);
      if (decision.run) {
        for (const [locale, texts] of Object.entries(row.texts ?? {})) {
          const route = routeFor(routes, "details");
          added.push({
            area: "details",
            parent: row.n,
            locale,
            sourceId: row.sourceId,
            data: texts,
            decision: route === null ? skip("no-route") : { run: true, route, wave: 1 },
          });
        }
      }
    } else if (row.area === "framing") {
      const media = firsts.get(`media:${row.sourceId ?? ""}`);
      const parent = media === undefined ? undefined : decisions.get(media.n);
      if (row.check?.status === "invalid") decisions.set(row.n, skip(row.check.reason ?? "invalid"));
      else if (parent === undefined || !parent.run) decisions.set(row.n, skip("parent-not-imported"));
      else
        decisions.set(
          row.n,
          own((route) => ({ run: true, route, wave: 1 }), "framing"),
        );
    } else if (row.area === "users") {
      const decision = byStatus(row, "user", "updateUser", 0);
      decisions.set(row.n, decision);
      if (decision.run && row.check?.status !== "new" && typeof row.active === "boolean") {
        const kind = row.active ? "activateUser" : "deactivateUser";
        const route = routeFor(routes, kind);
        added.push({
          area: "flag",
          parent: row.n,
          locale: null,
          sourceId: row.sourceId,
          data: { active: row.active },
          decision: route === null ? skip("no-route") : { run: true, route, wave: 1 },
        });
      }
    }
  }
  const docs = rows.filter((row) => row.area === "content");
  const primaryOf = (row: PlanRow): PlanRow | undefined =>
    firsts.get(row.sourceId === null ? `${row.collection ?? ""}:` : (targetKey(row) ?? ""));
  for (const [index, row] of docs.entries()) {
    if (index % PART === 0) yield;
    const single = isSingle(row.collection);
    const primary = primaryOf(row);
    if (primary === row) {
      decisions.set(row.n, single ? byStatus(row, "set", "set", 2) : byStatus(row, "create", "update", 2));
      continue;
    }
    const first = primary === undefined ? undefined : decisions.get(primary.n);
    const parentLands =
      first !== undefined && (first.run || (primary?.check?.existingId !== undefined && first.outcome !== "cancelled"));
    if (!parentLands) {
      decisions.set(
        row.n,
        skip(row.check?.matches === undefined ? "parent-not-imported" : (row.check.reason ?? "conflict")),
      );
      continue;
    }
    const decision = single ? byStatus(row, "set", "set", 2) : byStatus(row, "update", "update", 2);
    const defer = first.run ? first.defer : undefined;
    decisions.set(row.n, decision.run && defer !== undefined ? { ...decision, defer } : decision);
  }
  yield;
  const landsNot = (row: PlanRow | undefined): boolean =>
    row !== undefined && decisions.get(row.n)?.run !== true && row.check?.existingId === undefined;
  for (let again = !choices.includeBroken; again;) {
    again = false;
    for (const [index, row] of docs.entries()) {
      if (index % PART === 0) yield;
      if (decisions.get(row.n)?.run !== true) continue;
      const primary = primaryOf(row);
      const reason =
        primary !== row && landsNot(primary)
          ? "parent-not-imported"
          : (row.check?.refs ?? []).some(
                (ref) => ref.via === "field" && landsNot(firsts.get(`${ref.target}:${ref.id}`)),
              )
            ? "missing-target"
            : undefined;
      if (reason === undefined) continue;
      decisions.set(row.n, skip(reason));
      again = true;
    }
  }
  const refsOf = documentRefs(rows, (row) => row.check);
  yield;
  const running = docs.filter((row) => primaryOf(row) === row && decisions.get(row.n)?.run === true);
  const keys = new Map(running.map((row) => [targetKey(row) ?? `${row.collection ?? ""}:`, row]));
  const depth = new Map<string, number>();
  const edges = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const [key, row] of keys) {
    const decision = decisions.get(row.n);
    const deferred = new Set(decision?.run ? (decision.defer ?? []) : []);
    const deps = [
      ...new Set(
        (refsOf.get(key) ?? [])
          .filter((ref) => ref.via === "field" && !deferred.has(ref.field))
          .map((ref) => `${ref.target}:${ref.id}`)
          .filter((dep) => dep !== key && keys.has(dep)),
      ),
    ];
    indegree.set(key, deps.length);
    for (const dep of deps) edges.set(dep, [...(edges.get(dep) ?? []), key]);
  }
  const ready = [...keys.keys()].filter((key) => indegree.get(key) === 0);
  for (const key of ready) depth.set(key, 0);
  while (ready.length > 0) {
    const key = ready.pop();
    if (key === undefined) break;
    for (const next of edges.get(key) ?? []) {
      depth.set(next, Math.max(depth.get(next) ?? 0, (depth.get(key) ?? 0) + 1));
      const left = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  yield;
  const deepest = Math.max(0, ...depth.values()) + 1;
  for (const row of docs) {
    const decision = decisions.get(row.n);
    if (decision === undefined || !decision.run) continue;
    const primary = primaryOf(row);
    const key = primary === undefined ? null : (targetKey(primary) ?? `${primary.collection ?? ""}:`);
    const level = key === null ? deepest : (depth.get(key) ?? deepest);
    decisions.set(row.n, { ...decision, wave: 2 + level * 2 + (primary === row ? 0 : 1) });
  }
  return { decisions, added };
}
