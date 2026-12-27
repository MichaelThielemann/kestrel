import { mountedOn } from "./blockers.ts";
import type { Mounts, Route } from "./routes.ts";
import type { DocRow, PathRefusal, PathRows } from "./table.ts";

/** Why the place a document would be stored at is refused, under the `reason` of the field error. */
export interface TreeRefusal {
  /** The part of the save the field error belongs to. */
  on: "parent" | "slug";
  reason: PathRefusal["reason"];
  message: string;
  values: Omit<PathRefusal, "field" | "message" | "reason">;
}

export interface TreeCheck {
  type: string;
  id: string;
  /** The parent the document would be stored with. */
  parent: string | null;
  /** The slug the document would be stored with in the default locale. */
  ownDefault: string | null;
  route: Route;
  /** The stored path rows. */
  rows: PathRows;
  mounts: Mounts;
  mountTarget: string;
  defaultLocale: string;
  maxDepth: number;
  /** Whether the document may hang on a parent that is not stored. */
  mayHang?: boolean;
}

/**
 * The mounted collection a save would newly leave on a home page, `undefined` when none: a home page that already
 * holds one keeps it.
 */
export function collectionNewlyOnHome(
  home: { before: boolean; after: boolean },
  mounted: { before: readonly string[]; after: readonly string[] },
): string | undefined {
  return home.after
    ? mounted.after.find((collection) => !home.before || !mounted.before.includes(collection))
    : undefined;
}

/**
 * The first tree rule that storing `type/id` at this place breaks, `undefined` when nothing. A state the stored
 * rows already hold is not refused: only a save that newly reaches it, or makes a too deep tree deeper, is. So a parent
 * that is gone keeps the document below it from no save, while it cannot be chosen anew.
 */
export function treeRefusal({
  type,
  id,
  parent,
  ownDefault,
  route,
  rows,
  mounts,
  mountTarget,
  defaultLocale,
  maxDepth,
  mayHang = false,
}: TreeCheck): TreeRefusal | undefined {
  const stored = (docId: string): DocRow | undefined => rows.row(type, docId, defaultLocale);
  const before = stored(id);
  const isHome = (slug: string | null): boolean => route.home !== null && slug === route.home;
  const home = { before: before !== undefined && isHome(before.own), after: isHome(ownDefault) };
  const parentChanged = before === undefined || before.parent !== parent;

  const chain = (from: string | null): Set<string> => {
    const above = new Set<string>();
    for (let at = from; at !== null && !above.has(at); at = stored(at)?.parent ?? null) above.add(at);
    return above;
  };

  if (parent !== null) {
    const parentRef = { type, id: parent };
    if (parent === id)
      return { on: "parent", reason: "ownParent", message: "a page cannot be its own parent", values: {} };
    const parentRow = stored(parent);
    if (parentChanged && !mayHang && [...chain(parent)].some((above) => stored(above) === undefined))
      return {
        on: "parent",
        reason: "parentMissing",
        message: "the parent does not exist or has no path",
        values: { parent: parentRef },
      };
    if (parentChanged && parentRow?.parent === null && parentRow.tail === "")
      return {
        on: "parent",
        reason: "homeHasNoChildren",
        message: "the home page cannot have subpages",
        values: { parent: parentRef },
      };
    if (home.after && !(home.before && before?.parent !== null))
      return { on: "parent", reason: "homeHasNoParent", message: "the home page cannot have a parent", values: {} };
    if (chain(parent).has(id))
      return {
        on: "parent",
        reason: "cycle",
        message: "that parent lies below this page and would make a cycle",
        values: { parent: parentRef },
      };
  }

  if (home.after && !home.before) {
    const count = rows.childrenOf(type, id).length;
    if (count > 0)
      return {
        on: "slug",
        reason: "homeHasSubpages",
        message: `the home page cannot have subpages, and ${count} ${count === 1 ? "page lies" : "pages lie"} directly below this one`,
        values: { count },
      };
  }
  const mounted = mountedOn(type, id, mounts, mountTarget);
  const collection = collectionNewlyOnHome(home, { before: mounted, after: mounted });
  if (collection !== undefined)
    return {
      on: "slug",
      reason: "homeHoldsMount",
      message: `${collection}: the home page cannot hold a mounted collection`,
      values: { collection },
    };

  const depth = chain(parent).size + 1;
  if (before !== undefined && depth <= chain(before.parent).size + 1) return undefined;
  let count = 0;
  const seen = new Set([id]);
  for (let level = [id], below = depth + 1; level.length > 0; below++) {
    level = level.flatMap((above) => rows.childrenOf(type, above)).filter((child) => !seen.has(child));
    for (const child of level) seen.add(child);
    if (below > maxDepth) count += level.length;
  }
  if (depth <= maxDepth && count === 0) return undefined;
  const pages = `${count} ${count === 1 ? "page" : "pages"} below this one`;
  const message =
    depth > maxDepth
      ? `the parent chain would be deeper than ${maxDepth}${count === 0 ? "" : `, also for ${pages}`}`
      : `${pages} would lie deeper than ${maxDepth}`;
  return { on: "parent", reason: "tooDeep", message, values: { maxDepth, count } };
}

/** The `hint` of a refusal whose limit is a setting; nothing for any other reason. */
export function limitHint(reason: PathRefusal["reason"]): { hint?: string } {
  const key = reason === "tooDeep" ? "maxDepth" : reason === "cascadeTooLarge" ? "maxCascade" : undefined;
  return key === undefined ? {} : { hint: `raise ${key} of site/default` };
}
