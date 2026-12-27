import type { Completeness, LostPart, UndeclaredLoss, UndeclaredPart } from "../completeness.ts";
import { HIDDEN_BLOCK_KEY, isHiddenBlock } from "./blocks.ts";
import { pointerTo, valueAtPointer } from "./corrections.ts";
import { deepEqual, isRecord } from "./guards.ts";

const PLACES_NAMED = 20;

type Node = Record<string, unknown>;
type Place = Pick<UndeclaredPart, "path" | "kind" | "name">;

/** The part of `completeness@1` that finds undeclared parts; {@link undeclaredLoss} needs no more of it. */
export type UndeclaredSearch = Pick<Completeness, "targets" | "undeclared">;

interface FieldLoss {
  parts: LostPart[];
  hidden: Node[];
}

const anyNode = (): boolean => true;
const isBlock = (node: Node): boolean => typeof node.type === "string";
const isHidden = (node: Node): boolean => isBlock(node) && isHiddenBlock(node);

function nodesIn(
  value: unknown,
  enters: (node: Node) => boolean = anyNode,
  descends: (node: Node) => boolean = anyNode,
): Node[] {
  const nodes: Node[] = [];
  const open: unknown[] = [value];
  while (open.length > 0) {
    const current = open.pop();
    if (Array.isArray(current)) for (const member of current) open.push(member);
    if (!isRecord(current) || !enters(current)) continue;
    nodes.push(current);
    if (descends(current)) for (const member of Object.values(current)) open.push(member);
  }
  return nodes;
}

function markedBlock(root: unknown, { path, name }: Place): Node | undefined {
  const holder = name === HIDDEN_BLOCK_KEY ? valueAtPointer(root, path.slice(0, path.lastIndexOf("/"))) : undefined;
  return isRecord(holder) && isHidden(holder) ? holder : undefined;
}

function hiddenAt(stored: unknown, place: Place): Node[] {
  const marked = markedBlock(stored, place);
  return [...(marked === undefined ? [] : [marked]), ...nodesIn(valueAtPointer(stored, place.path)).filter(isHidden)];
}

function lostIn(
  completeness: UndeclaredSearch,
  target: string,
  field: string,
  stored: unknown,
  written: unknown,
): FieldLoss {
  const all = Number.MAX_SAFE_INTEGER;
  const before = completeness.undeclared(target, stored, all);
  if ("unread" in before)
    return {
      parts: [{ path: pointerTo(field), kind: "value", name: field, cause: before.unread.cause }],
      hidden: nodesIn(stored).filter(isHidden),
    };
  if (before.total === 0) return { parts: [], hidden: [] };
  const after = written === null || written === undefined ? undefined : completeness.undeclared(target, written, all);
  const kept = new Map<string, number>();
  const keyOf = (place: Place, root: unknown): string =>
    JSON.stringify([place.kind, place.name, markedBlock(root, place)?.id]);
  if (after !== undefined && "places" in after)
    for (const key of after.places.map((place) => keyOf(place, written))) kept.set(key, (kept.get(key) ?? 0) + 1);
  const parts = before.places.flatMap((place): LostPart[] => {
    const key = keyOf(place, stored);
    const left = kept.get(key) ?? 0;
    if (left > 0) {
      kept.set(key, left - 1);
      return [];
    }
    return [{ ...place, path: `${pointerTo(field)}${place.path}` }];
  });
  return { parts, hidden: parts.length === 0 ? [] : before.places.flatMap((place) => hiddenAt(stored, place)) };
}

function shownOf(hidden: ReadonlySet<Node>, stored: readonly unknown[], written: readonly unknown[]): number {
  if (hidden.size === 0) return 0;
  const known = new Set(
    nodesIn(stored)
      .filter(isBlock)
      .map(({ id }) => id),
  );
  const shown = nodesIn(written, (node) => !isHidden(node)).filter(isBlock);
  const ids = new Set(shown.map(({ id }) => id));
  const isShown = (node: Node): boolean => isBlock(node) && node.id !== undefined && ids.has(node.id);
  const unnamed = new Map<unknown, number>();
  for (const { id, type } of shown)
    if (id === undefined || !known.has(id)) unnamed.set(type, (unnamed.get(type) ?? 0) + 1);
  const returns = (block: Node): boolean => {
    if (isShown(block)) return true;
    const left = unnamed.get(block.type) ?? 0;
    unnamed.set(block.type, left - 1);
    return left > 0;
  };
  const heldBy = (block: Node): number =>
    nodesIn(
      Object.values(block),
      (node) => !hidden.has(node),
      (node) => !isShown(node),
    ).filter(isShown).length;
  return [...hidden].reduce((count, block) => count + (returns(block) ? 1 : heldBy(block)), 0);
}

/**
 * What a write of `written`, by field, deletes from `stored`, an entry of `type` in the language that is written,
 * although the site no longer declares it, so that nobody who saves need have seen it. A field that is not in `written` or
 * keeps its value loses nothing, and neither does a part that `written` still holds. A stored value too large to be
 * looked into counts as one part. `null` when nothing is lost.
 *
 * `unhidden` counts the hidden blocks among these parts, and those inside one, that `written` holds as visible blocks, in
 * whichever field: under the same `id`, else as a block of the same `type` whose `id` is new or missing. Of a hidden block
 * that is gone it counts the outermost blocks inside it that `written` shows under their `id`. A block without its `id`
 * looks like a new one, so the number can be one too high; a block that comes back under another type and `id` or under
 * the `id` of another stored block, one lifted out of a hidden block without its `id`, and one lifted out beside the block
 * that held it are not recognised.
 */
export function undeclaredLoss(
  completeness: UndeclaredSearch | undefined,
  type: string,
  stored: Readonly<Record<string, unknown>> | null,
  written: Readonly<Record<string, unknown>>,
): UndeclaredLoss | null {
  if (completeness === undefined || stored === null) return null;
  const targets = new Set(completeness.targets());
  const changed = Object.entries(written).filter(([field, value]) => !deepEqual(stored[field] ?? null, value ?? null));
  const lost = changed.flatMap(([field, value]) => {
    const before = stored[field] ?? null;
    return before === null || !targets.has(`${type}.${field}`)
      ? []
      : [lostIn(completeness, `${type}.${field}`, field, before, value)];
  });
  const parts = lost.flatMap((found) => found.parts);
  if (parts.length === 0) return null;
  const unhidden = shownOf(
    new Set(lost.flatMap(({ hidden }) => hidden)),
    Object.values(stored),
    changed.map(([, value]) => value),
  );
  return { places: parts.slice(0, PLACES_NAMED), total: parts.length, unhidden };
}
