import type { Route } from "./routes.ts";
import type { DocRow, PathRefusal } from "./table.ts";

/** Why the parent a document would be stored with is refused, under the `reason` of the field error. */
export interface ParentRefusal {
  reason: PathRefusal["reason"];
  message: string;
  values: Omit<PathRefusal, "field" | "message" | "reason">;
}

export interface ParentCheck {
  type: string;
  id: string;
  parent: string;
  /** The document's own slug in the default locale. */
  ownDefault: string | null;
  route: Route;
  /** The stored path rows. */
  rows: readonly DocRow[];
  defaultLocale: string;
  maxDepth: number;
}

/** The first thing `site.indexPath` has against storing `type/id` below `parent`, `undefined` when nothing. */
export function parentRefusal({ type, id, parent, ownDefault, route, rows, defaultLocale, maxDepth }: ParentCheck): ParentRefusal | undefined {
  const rowOf = (docId: string): DocRow | undefined => rows.find((r) => r.type === type && r.docId === docId && r.locale === defaultLocale);
  const parentRef = { type, id: parent };
  if (parent === id) return { reason: "ownParent", message: "a page cannot be its own parent", values: {} };
  const parentRow = rowOf(parent);
  if (!parentRow) return { reason: "parentMissing", message: "the parent does not exist or has no path", values: { parent: parentRef } };
  if (parentRow.parent === null && parentRow.tail === "") return { reason: "homeHasNoChildren", message: "the home page cannot have subpages", values: { parent: parentRef } };
  if (ownDefault !== null && ownDefault === route.home) return { reason: "homeHasNoParent", message: "the home page cannot have a parent", values: {} };
  let depth = 1;
  for (let at: string | null = parent; at !== null; at = rowOf(at)?.parent ?? null) {
    if (at === id) return { reason: "cycle", message: "that parent lies below this page and would make a cycle", values: { parent: parentRef } };
    if (++depth > maxDepth) return { reason: "tooDeep", message: `the parent chain would be deeper than ${maxDepth} (maxDepth)`, values: { maxDepth } };
  }
  return undefined;
}
