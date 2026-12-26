import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { UndeclaredLoss } from "@michaelthielemann/kestrel-contracts/completeness";
import type { ImportGaps } from "@michaelthielemann/kestrel-contracts/importGaps";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { FoundRef, ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { comparedWith } from "./rejudge.ts";
import { incomingData, uniqueMatches } from "./rows.ts";
import { ENTRIES, JOBS, NOTHING_STORED, type EntryCheck, type EntryRow, type JobRow } from "./store.ts";

/** What the steps of a check or an import run write on the entry the run holds. */
export function createRecorder({ db, content, now }: { db: Persistence; content?: Content; now: () => number }) {
  const judgedAgainst = async (row: EntryRow, check: ImportCheck): Promise<Result<{ storedAt: number | null; check: EntryCheck }, KestrelError>> => {
    const { status, existingId, reason, path } = check;
    if (content === undefined || row.area !== "content" || row.collection === null) return ok({ storedAt: null, check });
    if (existingId === undefined) {
      const matches = status === "conflict" ? await uniqueMatches(content, row) : ok([]);
      return isErr(matches) ? matches : ok({ storedAt: NOTHING_STORED, check: { ...check, ...(matches.value.length > 1 ? { matches: matches.value } : {}) } });
    }
    const single = row.sourceId === null;
    const stored = await content.get(row.collection, single ? undefined : existingId, row.locale === null ? {} : { locale: row.locale });
    if (isErr(stored)) return causedOutsideEntry(stored.error) ? stored : ok({ storedAt: null, check });
    if (stored.value === null) return ok({ storedAt: NOTHING_STORED, check });
    const storedAt = stored.value.updatedAt <= (row.claimedAt ?? 0) ? stored.value.updatedAt : NOTHING_STORED;
    if (single || status !== "changed" || reason !== "differs") return ok({ storedAt, check });
    const job = await db.findOne<JobRow>(JOBS, { id: row.jobId });
    if (isErr(job)) return job;
    const empty = job.value !== null && comparedWith(content, row.collection, row.locale, incomingData(job.value, row), stored.value) === "new";
    return ok({ storedAt, check: empty ? { status: "new", existingId, ...(path === undefined ? {} : { path }) } : check });
  };

  return {
    /**
     * Writes the verdict of the check steps on the entry the run `runId` holds. A conflict that names no document gets the
     * ids of all that match. Any other verdict is noted with the version of the stored document, {@link NOTHING_STORED} when
     * there is none or it changed while the run went on, and a `changed` one is `new` where the document holds nothing in
     * the entry's language and no field all languages share would change.
     */
    async recordCheck(runId: string, found: { check?: ImportCheck | undefined; refs?: FoundRef[] | undefined; loss?: UndeclaredLoss | undefined; gaps?: ImportGaps | undefined }): Promise<Result<void, KestrelError>> {
      const given: ImportCheck = found.check ?? { status: "new" };
      const row = await db.findOne<EntryRow>(ENTRIES, { runId, state: "running", pass: "check" });
      if (isErr(row)) return row;
      const judged = row.value === null ? ok({ storedAt: null, check: given }) : await judgedAgainst(row.value, given);
      if (isErr(judged)) return judged;
      const { storedAt, check } = judged.value;
      const verdict: EntryCheck = { ...check, refs: found.refs ?? [], ...(found.loss === undefined || check.status === "new" ? {} : { undeclared: found.loss }), ...(found.gaps === undefined || "matches" in check ? {} : { incomplete: found.gaps }) };
      const updated = await db.updateMany<EntryRow>(ENTRIES, { runId, state: "running", pass: "check" }, { check: verdict, storedAt, updatedAt: now() });
      if (isErr(updated)) return updated;
      return updated.value === 1 ? ok(undefined) : err(failure("CONFLICT", "transfer/default: the run holds no entry of a check pass"));
    },

    /**
     * Notes that the run `runId` has written the document `written`: every entry of the document that was held to the
     * version before it is held to this one, which is answered.
     */
    async recordWrite(runId: string, written: unknown): Promise<Result<number, KestrelError>> {
      if (!isRecord(written) || typeof written.updatedAt !== "number") return err(failure("INTERNAL", `transfer/default: cannot note the version run ${runId} has written: the result of the step before transfer.recordWrite has no updatedAt`, { hint: "put transfer.recordWrite directly behind the step that writes the document, as deriveTransferPipelines does" }));
      const found = await db.findOne<EntryRow>(ENTRIES, { runId, state: "running" });
      if (isErr(found)) return found;
      if (found.value === null) return err(failure("CONFLICT", `transfer/default: cannot note the version run ${runId} has written: another run took its entry over`));
      const { jobId, area, collection, sourceId, storedAt } = found.value;
      const moved = await db.updateMany<EntryRow>(ENTRIES, { jobId, area, collection, sourceId, storedAt: storedAt ?? null }, { storedAt: written.updatedAt });
      return isErr(moved) ? moved : ok(written.updatedAt);
    },
  };
}
