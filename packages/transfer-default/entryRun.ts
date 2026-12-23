import type { ImportedDocument } from "@michaelthielemann/kestrel-contracts/importGaps";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { EntryRow, Outcome, Pass } from "./store.ts";

/** The outcomes of an entry whose document or medium the target holds as the file does. */
export const LANDED: readonly Outcome[] = ["created", "updated", "unchanged", "deferred"];

/** Whether the document of a settled entry is stored: the import wrote it, or left the entry out over a document the target already has. */
export function isStored(row: EntryRow): boolean {
  if (row.outcome === null) return false;
  return LANDED.includes(row.outcome) || (row.outcome === "skipped" && row.area === "content" && row.check?.existingId !== undefined);
}

/** What an event of the transfer module says about the entry it raises; `null` when it is none. */
export function eventData(value: Record<string, unknown>): { jobId: string; entry: number; pass: Pass; nonce: string; generation: number } | null {
  const { jobId, entry, pass, nonce, generation } = value;
  if (typeof jobId !== "string" || typeof nonce !== "string" || typeof entry !== "number" || typeof generation !== "number") return null;
  if (pass !== "check" && pass !== "import" && pass !== "relink") return null;
  return { jobId, entry, pass, nonce, generation };
}

/** The notes of an entry with the lines a run reported, each line once. */
export function withLines(stored: TransferReportLine[] | null, lines: TransferReportLine[]): Partial<Pick<EntryRow, "notes">> {
  if (lines.length === 0) return {};
  const known = new Set((stored ?? []).map((line) => JSON.stringify(line)));
  return { notes: [...(stored ?? []), ...lines.filter((line) => !known.has(JSON.stringify(line)))] };
}

/** What the run of the content entry `row` gets to know of its document from `rows`, every entry the file has of it. */
export function documentOf(row: EntryRow, rows: readonly EntryRow[]): ImportedDocument {
  const lands = rows.filter((other) => other.outcome === null || LANDED.includes(other.outcome));
  const incomplete = row.check?.incomplete;
  return { locales: lands.flatMap((other) => (other.locale === null ? [] : [other.locale])), offline: incomplete?.action === "offline" && incomplete.shared === true };
}
