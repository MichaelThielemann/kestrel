import type { ImportedDocument } from "@michaelthielemann/kestrel-contracts/importGaps";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import {
  firstInBody,
  PATH_LIMIT,
  type CorrectionChange,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { isSuperseded as isEarlierRun } from "@michaelthielemann/kestrel-contracts/helpers/jobs.entries";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { INCOMPLETE } from "./incomplete.ts";
import { LEFT_ALONE } from "./sinceCheck.ts";
import { ENTRIES, type EntryRow, type Outcome, type Pass } from "./store.ts";

/** The outcomes of an entry whose document or medium the target holds as the file does. */
export const LANDED: readonly Outcome[] = ["created", "updated", "unchanged", "deferred"];

/** Whether the document of a settled entry is stored: the import wrote it, or left the entry out over a document the target already has. */
export function isStored(row: EntryRow): boolean {
  if (row.outcome === null) return false;
  return (
    LANDED.includes(row.outcome) ||
    (row.outcome === "skipped" &&
      row.area === "content" &&
      (row.check?.existingId !== undefined || (row.reason !== null && LEFT_ALONE.includes(row.reason))))
  );
}

/** Why an entry is left out that waits for `parent`, the entry its medium or account comes from; `null` when that is stored. An account the import left alone gives its reason on. */
export function missingParent(parent: EntryRow | null): string | null {
  if (parent !== null && isStored(parent)) return null;
  const reason = parent?.area === "users" ? parent.reason : null;
  return reason === "own-account" || (reason !== null && LEFT_ALONE.includes(reason)) ? reason : "parent-not-imported";
}

/** What an event of the transfer module says about the entry it raises; `null` when it is none. */
export function eventData(
  value: Record<string, unknown>,
): { jobId: string; entry: number; pass: Pass; nonce: string; generation: number } | null {
  const { jobId, entry, pass, nonce, generation } = value;
  if (
    typeof jobId !== "string" ||
    typeof nonce !== "string" ||
    typeof entry !== "number" ||
    typeof generation !== "number"
  )
    return null;
  if (pass !== "check" && pass !== "import" && pass !== "relink") return null;
  return { jobId, entry, pass, nonce, generation };
}

/** Whether an event of the entry's job was raised for an earlier run of the entry than the one it is at. It proves nothing about an event whose nonce is not the job's. */
export function isSuperseded(row: EntryRow, event: { generation: number }): boolean {
  return isEarlierRun(row, event, ["staged", "pending"]);
}

const WRITTEN: Record<Pass, string> = {
  check: "",
  import: ", so whether it was written is not known",
  relink: ", so whether its cut references were filled in is not known",
};

/** The reason of an entry whose run was lost, until it gets its outcome. */
export const LOST_RUN = "no-outcome";

/** How an entry runs again that nothing was heard of. When a run of the import held it, the entry has the reason {@link LOST_RUN}: its document may be written. */
export function putBack(row: EntryRow): Partial<EntryRow> {
  const lost = row.state === "running" && row.pass === "import";
  return {
    state: row.pass === "check" ? "staged" : "pending",
    generation: row.generation + 1,
    runId: null,
    ...(lost ? { reason: LOST_RUN } : {}),
  };
}

/** Takes the reason {@link putBack} gave off an entry that gets its outcome. */
export function withoutLostRun(row: EntryRow): Partial<Pick<EntryRow, "reason">> {
  return row.reason === LOST_RUN ? { reason: null } : {};
}

/** How an entry is settled that is not run again: with the failure a run recorded, else with the reason that none did, which for the relink pass is one of its own. */
export function givenUp(row: EntryRow): Partial<EntryRow> {
  const lost = row.pass === "relink" ? "links-no-outcome" : "no-outcome";
  const reason = row.state === "running" ? lost : "attempts";
  const message =
    reason === "attempts"
      ? `the entry was started ${row.attempts} times without success, and no cause was recorded`
      : `the entry was started and no outcome was recorded (attempts: ${row.attempts})${WRITTEN[row.pass ?? "import"]}`;
  const failure = row.failure ?? { code: "TRANSIENT", reason, message };
  if (row.pass !== "check") return { state: "settled", outcome: "failed", ...withoutLostRun(row), failure };
  const verdict = row.state === "running" || row.failure === null ? reason : "check-failed";
  return { state: "settled", outcome: null, check: { status: "invalid", reason: verdict, failure }, failure };
}

const CORRECTED = "corrected";
const CLEANED: CorrectionChange = "disallowed-markup";
const CORRECTED_MORE = "corrected-more";
const TEXT_KEPT = "text-kept";
const FRAMING_KEPT = "framing-kept";
const MEDIA_TEXTS = ["alt", "title", "description"] as const;

const isSameText = (line: TransferReportLine): boolean => line.reason === TEXT_KEPT && line.value === line.written;

const isCorrection = (line: TransferReportLine): boolean => line.reason === CORRECTED || line.reason === CORRECTED_MORE;

const repeatsNoText = (line: TransferReportLine): boolean =>
  "changes" in line && Array.isArray(line.changes) && line.changes.includes(CLEANED);

function perPlace(lines: readonly TransferReportLine[]): TransferReportLine[] {
  const places = new Map<unknown, TransferReportLine>();
  for (const line of lines) {
    const isExact = "path" in line && typeof line.path === "string" && line.path.length <= PATH_LIMIT;
    const place = isExact ? line.path : line;
    const value = places.get(place)?.value;
    places.set(place, value === undefined || repeatsNoText(line) ? line : { ...line, value });
  }
  return [...places.values()];
}

/**
 * The notes of an entry with the lines a run reported, each line once, without those on a text of a medium that is the one
 * of the file already. The corrections of the run take the place of those of an earlier one, and are the first ones of the
 * whole entry, whichever step reported them first, with the last number of all when there are more. A value that several steps corrected has one line, the last one with the value of the file.
 */
export function withLines(
  { notes, data }: Pick<EntryRow, "notes" | "data">,
  lines: TransferReportLine[],
): Partial<Pick<EntryRow, "notes">> {
  const corrected = firstInBody(
    data,
    perPlace(lines.filter(({ reason }) => reason === CORRECTED)),
    ({ field }) => field,
  );
  const corrections = [...corrected, ...lines.filter(({ reason }) => reason === CORRECTED_MORE).slice(-1)];
  const stored = corrections.length === 0 ? (notes ?? []) : (notes ?? []).filter((line) => !isCorrection(line));
  const known = new Set(stored.map((line) => JSON.stringify(line)));
  const added = [
    ...lines.filter((line) => !isCorrection(line) && !isSameText(line) && !known.has(JSON.stringify(line))),
    ...corrections,
  ];
  return added.length === 0 ? {} : { notes: [...stored, ...added] };
}

/** How the texts or the framing of a medium end whose run wrote none of the texts of the file and left at least one out, because the medium holds another one: `skipped`, with the reason of its `lines`; a framing that was left out ends the same way, as `framing-kept`. Nothing for any other run. */
export function textsKept(
  row: EntryRow,
  lines: readonly TransferReportLine[],
): Partial<Pick<EntryRow, "outcome" | "reason">> {
  const about = lines.filter((line) => line.reason === TEXT_KEPT);
  const unwritten = new Set(about.map((line) => line.field));
  if (row.area === "framing")
    return lines.some((line) => line.reason === FRAMING_KEPT) ? { outcome: "skipped", reason: FRAMING_KEPT } : {};
  const given = MEDIA_TEXTS.filter((field) => typeof row.data[field] === "string" && row.data[field] !== "");
  return row.area === "details" && !about.every(isSameText) && given.every((field) => unwritten.has(field))
    ? { outcome: "skipped", reason: TEXT_KEPT }
    : {};
}

/**
 * Removes the note `incomplete` from the entries of one document where the document holds the state the file names.
 * Call it when the notes of an ended run are stored: of runs that end side by side, the last one then sees every note.
 * A row that another run writes in the meantime is left to that run.
 */
export async function dropSettledNotes(
  db: Persistence,
  content: Content,
  rows: readonly EntryRow[],
): Promise<Result<void, KestrelError>> {
  for (const row of rows) {
    const { collection, notes } = row;
    if (collection === null || notes === null) continue;
    const kept: TransferReportLine[] = [];
    for (const line of notes) {
      if (line.reason !== INCOMPLETE || line.field === undefined) {
        kept.push(line);
        continue;
      }
      const found = await content.get(
        collection,
        line.document,
        line.locale === undefined ? {} : { locale: line.locale },
      );
      if (isErr(found)) return found;
      if (found.value?.[line.field] !== line.value) kept.push(line);
    }
    if (kept.length === notes.length) continue;
    const updated = await db.updateMany<EntryRow>(ENTRIES, { id: row.id, updatedAt: row.updatedAt }, { notes: kept });
    if (isErr(updated)) return updated;
  }
  return ok(undefined);
}

/** What the run of the content entry `row` gets to know of its document from `rows`, every entry the file has of it. */
export function documentOf(row: EntryRow, rows: readonly EntryRow[]): ImportedDocument {
  const incomplete = row.check?.incomplete;
  return {
    locales: rows.flatMap((other) => (other.locale === null ? [] : [other.locale])),
    offline: incomplete?.action === "offline" && incomplete.shared === true,
  };
}
