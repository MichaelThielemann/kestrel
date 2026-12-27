import { failure, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { ADDRESSES_LOST, BREAK_ADDRESSES } from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { SiteReason } from "./reasons.ts";
import type { Mounts } from "./routes.ts";
import type { Diff } from "./runs.ts";
import { docKey, pathOfTail, type DocRow, type Formatter } from "./table.ts";

/** What keeps `site.indexPath` from letting a document of a routed type be removed. */
export interface PathBlockers {
  /** The ids of the documents below it. */
  children: string[];
  /** The collections mounted on it. */
  mounted: string[];
}

/** {@link PathBlockers} with the number of documents that lose their address with the removal. */
export interface AddressLoss extends PathBlockers {
  losing: number;
  /** The paths the removal moves, when they are more than `maxCascade` allows: it is then refused whatever it agrees to. */
  exceeds?: { cost: number; maxCascade: number };
}

/** How many path rows `change` moves, each row of the document `saved` counted also when it stays. */
export function cascadeCost(change: Diff, rows: readonly DocRow[], saved: { key: string } | undefined): number {
  const counted = new Set(change.changed.map((c) => (c.after ?? c.before)!.id));
  if (saved !== undefined) for (const row of rows) if (docKey(row.type, row.docId) === saved.key) counted.add(row.id);
  return counted.size;
}

/** `losses` with `exceeds` where the removal, whose rows `changeOf` answers, moves more paths than `maxCascade`; asked only about a document others hang on. */
export function withLimit(
  losses: ReadonlyMap<string, AddressLoss>,
  maxCascade: number,
  changeOf: (id: string) => Diff,
): Map<string, AddressLoss> {
  return new Map(
    [...losses].map(([id, loss]) => {
      const cost =
        loss.children.length === 0 && loss.mounted.length === 0 ? 0 : cascadeCost(changeOf(id), [], undefined);
      return [id, cost > maxCascade ? { ...loss, exceeds: { cost, maxCascade } } : loss];
    }),
  );
}

/** The collections mounted on `type/id`, which only documents of `mountTarget` hold. */
export function mountedOn(type: string, id: string, mounts: Mounts, mountTarget: string): string[] {
  return type === mountTarget
    ? Object.entries(mounts)
        .filter(([, page]) => page === id)
        .map(([mounted]) => mounted)
    : [];
}

/** The blockers of each of `ids`, from the path rows of `type` and the mounts, which only documents of `mountTarget` hold. */
export function blockersIn(
  type: string,
  rows: readonly DocRow[],
  mounts: Mounts,
  mountTarget: string,
  ids: readonly string[],
): Map<string, PathBlockers> {
  const children = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.type !== type || row.parent === null) continue;
    children.set(row.parent, (children.get(row.parent) ?? new Set<string>()).add(row.docId));
  }
  return new Map(
    ids.map((id) => [
      id,
      { children: [...(children.get(id) ?? [])], mounted: mountedOn(type, id, mounts, mountTarget) },
    ]),
  );
}

const NAMED = 5;

/** The `CONFLICT` a removal of `type/id` answers without the consent `agreed` for as many documents as lose their address, `undefined` when nothing blocks it. */
export function blockedRemoval(
  type: string,
  id: string,
  { children, mounted, losing }: AddressLoss,
  agreed: number | undefined,
): KestrelError<"CONFLICT"> | undefined {
  if (children.length === 0 && mounted.length === 0) return undefined;
  if (agreed !== undefined && losing <= agreed) return undefined;
  const named = [...children.map((c) => `${type}/${c}`), ...mounted.map((t) => `every ${t} (mounted here)`)];
  const more = named.length - NAMED;
  const asked = agreed === undefined ? "" : `, and ${BREAK_ADDRESSES}=${agreed} was sent for fewer`;
  return failure(
    "CONFLICT",
    `${type}/${id} was not deleted, because ${losing === 1 ? "1 document loses its" : `${losing} documents lose their`} address with it${asked}: ${named.slice(0, NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`,
    {
      details: {
        reason: ADDRESSES_LOST satisfies SiteReason,
        consent: BREAK_ADDRESSES,
        total: losing,
        children: children.map((c) => ({ type, id: c })),
        mounted,
      },
      hint: `move the documents and collections elsewhere, or send ${BREAK_ADDRESSES}=${losing} to delete it and leave them without an address`,
    },
  );
}

/** The words of a refusal that names the claimed `paths`, or none of them. */
export const concurrentClaim = (paths: readonly string[]): string =>
  `site/default: ${paths.length === 0 ? "a path of this change" : `path ${paths.join("")}`} was claimed by a concurrent save; save again`;

/** The refusal of a path write that another save won, naming the path only when the write held exactly one: the store does not say which of several was claimed. */
export function claimedConcurrently(
  format: Formatter,
  rows: readonly Document[],
  cause: KestrelError,
): KestrelError<"CONFLICT"> {
  const only = rows.length === 1 ? rows[0] : undefined;
  const paths =
    typeof only?.tail === "string" && typeof only.locale === "string"
      ? [pathOfTail(format, only.tail, only.locale)]
      : [];
  return failure("CONFLICT", concurrentClaim(paths), {
    details: { reason: "claimed-concurrently" satisfies SiteReason, paths },
    cause,
  });
}
