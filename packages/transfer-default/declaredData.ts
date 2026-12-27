import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Completeness, UndeclaredLoss } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { keysOf } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { deepEqual, isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { undeclaredLoss } from "@michaelthielemann/kestrel-contracts/helpers/undeclared-loss";
import type { RouteKind } from "./derive.ts";
import { storedIdOf } from "./rows.ts";
import type { EntryRow } from "./store.ts";

/** The fields of an entry from a file as the site can store them. */
export interface DeclaredData {
  /**
   * The fields without what the site does not declare, the given object when there is nothing to leave out. A field of
   * which nothing is left and one under `held` are missing, so a stored document keeps what it holds there.
   */
  data: Record<string, unknown>;
  /** The fields with such parts that the stored document holds with the same value. */
  held: Record<string, unknown>;
  /** What was left out of the other fields; missing when there is nothing. */
  inFile?: UndeclaredLoss;
}

function withoutParts(value: unknown, paths: readonly string[]): unknown {
  if (paths.includes("")) return null;
  const rest = structuredClone(value);
  const lastFirst = paths.map(keysOf).reverse();
  for (const keys of lastFirst) {
    const holder = keys
      .slice(0, -1)
      .reduce<unknown>(
        (node, key) => (Array.isArray(node) ? (node[Number(key)] as unknown) : isRecord(node) ? node[key] : undefined),
        rest,
      );
    const key = keys.at(-1) ?? "";
    if (Array.isArray(holder)) holder.splice(Number(key), 1);
    else if (isRecord(holder)) Reflect.deleteProperty(holder, key);
  }
  return rest;
}

const isNothing = (rest: unknown): boolean =>
  rest === null || (typeof rest === "object" && Object.keys(rest).length === 0);

/**
 * `data`, the fields of an entry of `collection` from a file, without the parts the site does not declare, and what these
 * are; `stored` is the document the entry stands for, in its language. A hidden block whose mark is one of the parts stays
 * and counts under `unhidden`. A field that is too large to be looked into stays as it is, and the check of the entry
 * refuses it.
 */
export function declaredData(
  completeness: Completeness | undefined,
  collection: string | null,
  data: Record<string, unknown>,
  stored: Readonly<Record<string, unknown>> | null = null,
): DeclaredData {
  if (completeness === undefined || collection === null) return { data, held: {} };
  const targets = new Set(completeness.targets());
  const cut = new Map<string, unknown>();
  const held: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(data)) {
    const target = `${collection}.${field}`;
    if (value === null || value === undefined || !targets.has(target)) continue;
    const found = completeness.undeclared(target, value, Number.MAX_SAFE_INTEGER);
    if ("unread" in found || found.total === 0) continue;
    if (deepEqual(stored?.[field] ?? null, value)) held[field] = value;
    else
      cut.set(
        field,
        withoutParts(
          value,
          found.places.map(({ path }) => path),
        ),
      );
  }
  const declared = Object.entries(data).flatMap(([field, value]) =>
    Object.hasOwn(held, field) || (cut.has(field) && isNothing(cut.get(field)))
      ? []
      : [[field, cut.has(field) ? cut.get(field) : value] as const],
  );
  const inFile = cut.size === 0 ? null : undeclaredLoss(completeness, collection, data, Object.fromEntries(cut));
  return {
    data: declared.length === Object.keys(data).length && cut.size === 0 ? data : Object.fromEntries(declared),
    held,
    ...(inFile === null ? {} : { inFile }),
  };
}

/** The {@link DeclaredData} of one entry, with the stored document it was compared with. */
export interface DeclaredEntry extends DeclaredData {
  /** `null` when there is no such document; missing when none was read, or the read was refused for this entry. */
  document?: ContentDocument | null;
}

/**
 * {@link declaredData} of the entry `row`, whose fields the import takes as `given`, against the stored document it is
 * written to by a route of `kind`: the one under `target`, in a check else the one it matches by a unique field. The
 * document is read once, so that everything a run decides about the entry goes by the same version.
 */
export async function declaredEntry(
  { content, completeness }: { content?: Content; completeness?: Completeness },
  row: EntryRow,
  kind: RouteKind,
  given: Record<string, unknown>,
  target: string | null,
): Promise<Result<DeclaredEntry, KestrelError>> {
  const { collection, locale, pass } = row;
  const alone = declaredData(completeness, row.area === "content" ? collection : null, given);
  if (content === undefined || row.area !== "content" || collection === null) return ok(alone);
  const isCompared = pass !== "check" && kind !== "create";
  if (alone.inFile === undefined && !isCompared) return ok(alone);
  const id =
    pass === "check" ? await storedIdOf({ content }, { ...row, targetId: target }, 200) : ok(target ?? undefined);
  if (isErr(id)) return id;
  if (id.value === undefined && row.sourceId !== null) return ok(alone);
  const stored = await content.get(
    collection,
    row.sourceId === null ? undefined : id.value,
    locale === null ? {} : { locale },
  );
  if (isErr(stored)) return causedOutsideEntry(stored.error) ? stored : ok(alone);
  return ok({ ...declaredData(completeness, collection, given, stored.value), document: stored.value });
}
