import { failure, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import type { Mounts } from "./routes.ts";
import type { DocRow } from "./table.ts";

/** What keeps `site.indexPath` from letting a document of a routed type be removed. */
export interface PathBlockers {
  /** The ids of the documents below it. */
  children: string[];
  /** The collections mounted on it. */
  mounted: string[];
}

/** The blockers of each of `ids`, from the path rows of `type` and the mounts, which only documents of `mountTarget` hold. */
export function blockersIn(type: string, rows: readonly DocRow[], mounts: Mounts, mountTarget: string, ids: readonly string[]): Map<string, PathBlockers> {
  const children = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.type !== type || row.parent === null) continue;
    children.set(row.parent, (children.get(row.parent) ?? new Set<string>()).add(row.docId));
  }
  const mountedOn = (id: string): string[] => (type === mountTarget ? Object.entries(mounts).filter(([, page]) => page === id).map(([t]) => t) : []);
  return new Map(ids.map((id) => [id, { children: [...(children.get(id) ?? [])], mounted: mountedOn(id) }]));
}

/** The `CONFLICT` a removal of `type/id` answers, `undefined` when nothing blocks it. */
export function blockedRemoval(type: string, id: string, { children, mounted }: PathBlockers = { children: [], mounted: [] }): KestrelError<"CONFLICT"> | undefined {
  if (children.length === 0 && mounted.length === 0) return undefined;
  const named = [...children.map((c) => `${type}/${c}`), ...mounted.map((t) => `every ${t} (mounted here)`)];
  return failure("CONFLICT", `${type}/${id} still has subpages or mounted collections: ${named.join(", ")}`, { details: { children: children.map((c) => ({ type, id: c })), mounted } });
}
