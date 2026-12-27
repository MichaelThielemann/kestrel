import { runAtOnce } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Move } from "./routes.ts";
import {
  claimOf,
  docKey,
  eachInParts,
  reachablePath,
  rowId,
  sameClaim,
  sameRow,
  type ClaimRow,
  type DocRow,
  type Formatter,
} from "./table.ts";

/** The rows that differ between the stored paths and the ones a derivation gives. */
export interface Diff {
  changed: Array<{ before: DocRow | null; after: DocRow | null }>;
  removedClaims: string[];
  createdClaims: ClaimRow[];
}

/** The difference between the stored rows and claims and `desired`, computed in parts small enough for a server to answer requests between them. */
export function* diffParts(
  current: readonly DocRow[],
  currentClaims: readonly ClaimRow[],
  desired: readonly DocRow[],
): Generator<void, Diff, void> {
  const before = new Map<string, DocRow>();
  yield* eachInParts(current, (row) => void before.set(row.id, row));
  const had = new Map<string, ClaimRow>();
  yield* eachInParts(currentClaims, (claim) => void had.set(claim.id, claim));
  const out: Diff = { changed: [], removedClaims: [], createdClaims: [] };
  const kept = new Set<string>();
  yield* eachInParts(desired, (after) => {
    const stored = before.get(after.id) ?? null;
    before.delete(after.id);
    if (stored === null || !sameRow(stored, after)) out.changed.push({ before: stored, after });
    const claim = claimOf(after);
    if (claim === null) return;
    const holds = had.get(claim.id);
    if (holds !== undefined && sameClaim(holds, claim)) kept.add(claim.id);
    else out.createdClaims.push(claim);
  });
  yield* eachInParts(before.values(), (gone) => void out.changed.push({ before: gone, after: null }));
  yield* eachInParts(had.keys(), (id) => {
    if (!kept.has(id)) out.removedClaims.push(id);
  });
  return out;
}

export const diff = (
  current: readonly DocRow[],
  currentClaims: readonly ClaimRow[],
  desired: readonly DocRow[],
): Diff => runAtOnce(diffParts(current, currentClaims, desired));

/** What the run of a change names: the documents it touched and the reachable paths it moved. */
export interface RunContent {
  touched: Set<string>;
  moves: Move[];
}

/** The content of the run that stores `change` as number `seq`. */
export function* runParts(format: Formatter, change: Diff, seq: number): Generator<void, RunContent, void> {
  const run: RunContent = { touched: new Set(), moves: [] };
  yield* eachInParts(change.changed, ({ before, after }) => {
    const row = after ?? before;
    if (row === null) return;
    run.touched.add(docKey(row.type, row.docId));
    const from = reachablePath(format, before);
    const to = reachablePath(format, after);
    if (from !== to) run.moves.push({ type: row.type, id: row.docId, locale: row.locale, from, to, seq });
  });
  return run;
}

/** `moves` after `earlier` ones as one move per path, from where the first of them started; a path that is back where it was has none. */
export function mergedMoves(earlier: readonly Move[], moves: readonly Move[], seq: number): Move[] {
  const merged = new Map<string, Move>();
  for (const move of [...earlier, ...moves]) {
    const key = rowId(move.type, move.id, move.locale);
    const first = merged.get(key);
    merged.set(key, { ...move, from: first === undefined ? move.from : first.from, seq });
  }
  return [...merged.values()].filter((move) => move.from !== move.to);
}
