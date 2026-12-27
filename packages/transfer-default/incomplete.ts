import { GAP_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { ImportGaps } from "@michaelthielemann/kestrel-contracts/importGaps";
import { targetKey, type PlanRow } from "./plan.ts";
import type { EntryCheck } from "./store.ts";

/** What `content.complete` names as the reason of a refusal, and the import as the reason of an entry it leaves out for it. */
export const INCOMPLETE = "incomplete";

function merged(found: readonly ImportGaps[]): ImportGaps {
  const gaps: ImportGaps["gaps"] = [];
  let left = GAP_LIMIT;
  for (const entry of found.flatMap((one) => one.gaps)) {
    if (gaps.some((known) => known.locale === entry.locale)) continue;
    const paths = entry.paths.slice(0, left);
    left -= paths.length;
    gaps.push({ ...entry, paths });
  }
  return { action: "offline", shared: true, gaps, total: gaps.reduce((sum, entry) => sum + entry.total, 0) };
}

/**
 * Keeps a document offline as a whole when its languages share the state and one of them has a gap: every entry of the
 * document gets the gaps of all its languages, so that no run takes it live. Returns the rows whose verdict changed.
 */
export function holdSharedOffline(rows: readonly PlanRow[]): Map<number, EntryCheck> {
  const documents = new Map<string, { row: PlanRow; check: EntryCheck }[]>();
  for (const row of rows) {
    if (
      row.area !== "content" ||
      row.check === null ||
      row.check.status === "invalid" ||
      row.check.status === "unchanged"
    )
      continue;
    const key = targetKey(row) ?? `${row.collection ?? ""}:`;
    documents.set(key, [...(documents.get(key) ?? []), { row, check: row.check }]);
  }
  const changed = new Map<number, EntryCheck>();
  for (const entries of documents.values()) {
    const found = entries.flatMap(({ check }) =>
      check.incomplete?.action === "offline" && check.incomplete.shared === true ? [check.incomplete] : [],
    );
    if (found.length === 0) continue;
    const incomplete = merged(found);
    for (const { row, check } of entries)
      if (check.incomplete?.action !== "skip") changed.set(row.n, { ...check, incomplete });
  }
  return changed;
}

/** The gaps a refusal of `content.complete` carries in its `details`; `null` for the details of any other failure. */
export function refusedGaps(details: Readonly<Record<string, unknown>> | undefined): ImportGaps | null {
  if (details?.reason !== INCOMPLETE || !Array.isArray(details.gaps) || typeof details.total !== "number") return null;
  const listed: unknown[] = details.gaps;
  const gaps = listed.flatMap((entry): ImportGaps["gaps"] => {
    if (!isRecord(entry) || !Array.isArray(entry.paths) || typeof entry.total !== "number") return [];
    const paths = entry.paths.filter((path): path is string => typeof path === "string");
    return [{ ...(typeof entry.locale === "string" ? { locale: entry.locale } : {}), paths, total: entry.total }];
  });
  return { action: "skip", gaps, total: details.total };
}
