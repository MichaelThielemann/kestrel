import { isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { PruneReport } from "@michaelthielemann/kestrel-contracts/revisions";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";

/** The `hold` of a version a prune is removing. Every write that keeps the version replaces it, so the removal finds it gone. */
export const REMOVING = "removing";

const CLAIM_MS = 10 * 60_000;
const ROUNDS = 10;

/** What retention reads of a stored version. */
export interface PrunedRow extends Document {
  parentId: string | null;
  live: boolean;
  label: string | null;
  /** `null`, {@link REMOVING}, or the versions that are about to name this one as their parent, as JSON. */
  hold: string | null;
}

interface Claim {
  child: string;
  at: number;
}

/**
 * The retention decision for one group, newest first: an index below `keep`, a live or labelled
 * revision, the head, and every revision whose child count is not exactly one — none means a
 * branch tip, several a branch point.
 */
export function keptRevisions<T extends { id: string; parentId: string | null; live: boolean; label: string | null }>(
  newestFirst: readonly T[],
  keep: number,
  head: string | null,
): Set<string> {
  const children = new Map<string, number>();
  for (const row of newestFirst) {
    if (row.parentId !== null) children.set(row.parentId, (children.get(row.parentId) ?? 0) + 1);
  }
  return new Set(
    newestFirst
      .filter(
        (row, index) =>
          index < keep || row.live || row.label !== null || row.id === head || (children.get(row.id) ?? 0) !== 1,
      )
      .map((row) => row.id),
  );
}

/** The nearest ancestor that survives pruning, so a removed revision never orphans its children. */
export function survivingParent(
  parentId: string | null,
  kept: ReadonlySet<string>,
  parents: ReadonlyMap<string, string | null>,
): string | null {
  let current = parentId;
  while (current !== null && !kept.has(current)) current = parents.get(current) ?? null;
  return current;
}

function claimsOf(hold: string | null, now: number): Claim[] {
  if (hold === null || hold === REMOVING) return [];
  return boundaryCast<Claim[]>(JSON.parse(hold), "json").filter(({ at }) => now - at < CLAIM_MS);
}

function unchainedRemovals(newestFirst: readonly PrunedRow[], keep: number, head: string | null): Set<string> {
  const left = new Set<string>();
  const candidates = newestFirst.filter(
    (row, index) => index >= keep && row.hold === REMOVING && !row.live && row.label === null && row.id !== head,
  );
  for (let found = true; found;) {
    const parents = new Set(newestFirst.filter(({ id }) => !left.has(id)).map(({ parentId }) => parentId));
    const next = candidates.filter(({ id }) => !left.has(id) && !parents.has(id));
    for (const { id } of next) left.add(id);
    found = next.length > 0;
  }
  return left;
}

/** Removes versions of a history while other processes name, restore and prune versions of the same one. */
export interface Pruning {
  /**
   * Announces that `child` is about to name `parent` as its parent, which keeps `parent` from being pruned meanwhile.
   * `false` when `parent` is not stored. `seen` is the row of `parent` as the caller read it, which saves reading it here.
   */
  claim(parent: string, child: string, seen?: PrunedRow): Promise<Result<boolean, PersistenceError>>;
  /** Applies the retention rules to the one history `read` answers, newest first and with its head. */
  prune(
    read: () => Promise<Result<{ rows: PrunedRow[]; head: string | null }, PersistenceError>>,
  ): Promise<Result<PruneReport, PersistenceError>>;
}

/**
 * Every removal is made of single conditional writes, because no transaction encloses it: the version is marked in the
 * state it was read in, its child moves to the nearest surviving ancestor, and the version is deleted only while the mark
 * is still there. A version that becomes a parent is claimed first, which takes the mark away. A prune that stops in
 * between leaves a marked version without children, which the next one deletes.
 */
export function createPruning(db: Persistence, collection: string, keep: number, clock: () => number): Pruning {
  const write = (
    filter: Record<string, unknown>,
    patch: Partial<Omit<PrunedRow, "id">>,
  ): Promise<Result<number, PersistenceError>> => db.updateMany<PrunedRow>(collection, filter, patch);

  const claim: Pruning["claim"] = async (parent, child, seen) => {
    for (let row: PrunedRow | null | undefined = seen; ;) {
      if (row === undefined) {
        const read = await db.findOne<PrunedRow>(collection, { id: parent });
        if (isErr(read)) return read;
        row = read.value;
      }
      if (row === null) return ok(false);
      const at = clock();
      const hold = JSON.stringify([...claimsOf(row.hold, at), { child, at }]);
      const claimed = await write({ id: parent, hold: row.hold }, { hold });
      if (isErr(claimed)) return claimed;
      if (claimed.value === 1) return ok(true);
      row = undefined;
    }
  };

  const discard = (id: string): Promise<Result<number, PersistenceError>> =>
    db.deleteMany(collection, { id, label: null, hold: REMOVING });

  const moveBelow = async (
    child: string,
    from: string | null,
    to: string | null,
  ): Promise<Result<boolean, PersistenceError>> => {
    if (to !== null) {
      const claimed = await claim(to, child);
      if (isErr(claimed) || !claimed.value) return claimed;
    }
    const moved = await write({ id: child, parentId: from }, { parentId: to });
    return isErr(moved) ? moved : ok(true);
  };

  const pass = async (
    rows: readonly PrunedRow[],
    head: string | null,
  ): Promise<Result<{ removed: number; done: boolean }, PersistenceError>> => {
    let removed = 0;
    const left = unchainedRemovals(rows, keep, head);
    for (const id of left) {
      const gone = await discard(id);
      if (isErr(gone)) return gone;
      if (gone.value === 0) return ok({ removed, done: false });
      removed += 1;
    }
    const stored = rows.filter(({ id }) => !left.has(id));
    const kept = keptRevisions(stored, keep, head);
    const parents = new Map(stored.map((row) => [row.id, row.parentId]));
    const now = clock();
    for (const { id, hold } of stored)
      if (claimsOf(hold, now).some(({ child }) => parents.get(child) !== id)) kept.add(id);
    const oldestFirst = stored.filter(({ id }) => !kept.has(id)).reverse();
    for (const { id, hold } of oldestFirst) {
      if (hold === REMOVING) continue;
      const marked = await write({ id, label: null, hold }, { hold: REMOVING });
      if (isErr(marked)) return marked;
      if (marked.value === 0) kept.add(id);
    }
    const childOf = new Map(stored.map((row) => [row.parentId, row.id]));
    for (const { id, parentId } of oldestFirst) {
      const child = childOf.get(id);
      if (kept.has(id) || child === undefined) continue;
      const to = survivingParent(parentId, kept, parents);
      const moved = await moveBelow(child, id, to);
      if (isErr(moved)) return moved;
      if (!moved.value) return ok({ removed, done: false });
      const gone = await discard(id);
      if (isErr(gone)) return gone;
      removed += gone.value;
      if (gone.value === 1) continue;
      const back = await moveBelow(child, to, id);
      if (isErr(back)) return back;
      if (back.value) kept.add(id);
    }
    return ok({ removed, done: true });
  };

  return {
    claim,
    async prune(read) {
      const report: PruneReport = { inspected: 0, removed: 0 };
      for (let round = 0; round < ROUNDS; round += 1) {
        const group = await read();
        if (isErr(group)) return group;
        if (round === 0) report.inspected = group.value.rows.length;
        const passed = await pass(group.value.rows, group.value.head);
        if (isErr(passed)) return passed;
        report.removed += passed.value.removed;
        if (passed.value.done) break;
      }
      return ok(report);
    },
  };
}
