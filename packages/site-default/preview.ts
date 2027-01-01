import type { PathConflict } from "./paths.ts";
import { tailOf, type Route } from "./routes.ts";
import {
  missingAbove,
  pathOfTail,
  prefixSource,
  reachablePath,
  violation,
  type Formatter,
  type PathReasonDetail,
  type PathTable,
} from "./table.ts";

export interface PathPreview {
  path: string;
  /** Whether the path is free and valid and the stored document passes its route's `liveWhen` in the locale; `false` for a document not saved yet. */
  reachable: boolean;
  /** Why the path itself cannot be served (invalid, taken, or a page above without a slug), `null` when it can; never names the document's own status. */
  reason: string | null;
  /** Why the path cannot be served, as a code with the values its text names; `null` when it can. */
  reasonDetail?: PathReasonDetail | null;
  conflict: Omit<PathConflict, "moving"> | null;
  shadows: Array<{ type: string; id: string; label: string; path: string }>;
  exposesParentSlug: { type: string; id: string; label: string } | null;
}

/** The path the document `input` names would get with its slug and parent, from the rows in memory. */
export async function previewPath(
  {
    format,
    table,
    labelOf,
  }: { format: Formatter; table: PathTable; labelOf: (type: string, id: string, locale: string) => Promise<string> },
  route: Route,
  type: string,
  input: { id?: string; locale?: string; slug: string; parent?: string | null },
): Promise<PathPreview> {
  const locale = input.locale ?? format.defaultLocale;
  const known = input.id === undefined ? undefined : table.row(type, input.id, locale);
  const parent = input.parent !== undefined ? input.parent : (known?.parent ?? null);
  const sourceKey = prefixSource(format, { type, parent }, table.mounts);
  const source = sourceKey === undefined ? undefined : table.byId(`${sourceKey}/${locale}`);
  const prefix = sourceKey === undefined ? undefined : (source?.tail ?? null);
  const tail =
    prefix === undefined
      ? tailOf(input.slug, route)
      : prefix === null
        ? null
        : prefix === ""
          ? input.slug
          : `${prefix}/${input.slug}`;
  if (tail === null) {
    if (missingAbove(format, { type, parent }, table, table.mounts) !== undefined)
      return {
        path: "",
        reachable: false,
        reason: "the page above is not stored",
        reasonDetail: { code: "parentMissing" },
        conflict: null,
        shadows: [],
        exposesParentSlug: null,
      };
    return {
      path: "",
      reachable: false,
      reason: "a page above has no slug in this locale",
      reasonDetail: { code: "parentWithoutSlug" },
      conflict: null,
      shadows: [],
      exposesParentSlug: null,
    };
  }
  const path = pathOfTail(format, tail, locale);
  const bad = violation(format, tail, locale);
  const claim = table.claim(locale, tail);
  const occupant = claim.strong && claim.strong.docId !== input.id ? claim.strong : undefined;
  const conflict = occupant
    ? {
        path,
        locale,
        type: occupant.type,
        id: occupant.docId,
        label: await labelOf(occupant.type, occupant.docId, locale),
      }
    : null;
  const shadows: PathPreview["shadows"] = [];
  for (const weak of claim.weak) {
    if (weak.docId === input.id || reachablePath(format, weak) === null) continue;
    shadows.push({ type: weak.type, id: weak.docId, label: await labelOf(weak.type, weak.docId, locale), path });
  }
  let exposesParentSlug: PathPreview["exposesParentSlug"] = null;
  for (let at = source, guard = 0; at && guard <= format.config.maxDepth; guard++) {
    if (!at.live) {
      exposesParentSlug = { type: at.type, id: at.docId, label: await labelOf(at.type, at.docId, locale) };
      break;
    }
    const next = prefixSource(format, at, table.mounts);
    at = next === undefined ? undefined : table.byId(`${next}/${locale}`);
  }
  const reason = bad ? bad.message : conflict ? "taken" : null;
  const reasonDetail: PathReasonDetail | null =
    bad?.reason === "locale"
      ? { code: "locale", segment: bad.segment }
      : bad?.reason === "reserved"
        ? { code: "reserved", reservedPath: bad.reservedPath }
        : conflict
          ? { code: "taken" }
          : null;
  return {
    path,
    reachable: reason === null && (known?.live ?? false),
    reason,
    reasonDetail,
    conflict,
    shadows,
    exposesParentSlug,
  };
}
