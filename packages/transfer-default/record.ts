import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { ImportGaps } from "@michaelthielemann/kestrel-contracts/importGaps";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { FoundRef, ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { uniqueMatches } from "./rows.ts";
import { ENTRIES, type EntryCheck, type EntryRow } from "./store.ts";

/** What the steps of a check or an import run write on the entry the run holds. */
export function createRecorder({ db, content, now }: { db: Persistence; content?: Content; now: () => number }) {
  const judgedAgainst = async (row: EntryRow, { status, existingId }: ImportCheck): Promise<Result<{ storedAt: number | null; matches?: string[] }, KestrelError>> => {
    if (content === undefined || row.area !== "content" || row.collection === null) return ok({ storedAt: null });
    if (existingId === undefined) {
      const matches = status === "conflict" ? await uniqueMatches(content, row) : ok([]);
      return isErr(matches) ? matches : ok({ storedAt: null, ...(matches.value.length > 1 ? { matches: matches.value } : {}) });
    }
    const stored = await content.get(row.collection, row.sourceId === null ? undefined : existingId);
    if (isErr(stored)) return causedOutsideEntry(stored.error) ? stored : ok({ storedAt: null });
    const version = stored.value?.updatedAt ?? null;
    return ok({ storedAt: version !== null && version <= (row.claimedAt ?? 0) ? version : null });
  };

  return {
    /** Writes the verdict of the check steps on the entry the run `runId` holds, with the version of the stored document it names (none when that document changed while the run went on) or, for a conflict that names none, the ids of all that match. */
    async recordCheck(runId: string, found: { check?: ImportCheck | undefined; refs?: FoundRef[] | undefined; gaps?: ImportGaps | undefined }): Promise<Result<void, KestrelError>> {
      const check = found.check ?? { status: "new" };
      const row = await db.findOne<EntryRow>(ENTRIES, { runId, state: "running", pass: "check" });
      if (isErr(row)) return row;
      const against = row.value === null ? ok({ storedAt: null }) : await judgedAgainst(row.value, check);
      if (isErr(against)) return against;
      const { storedAt, ...named } = against.value;
      const verdict: EntryCheck = { ...check, ...named, refs: found.refs ?? [], ...(found.gaps === undefined || "matches" in named ? {} : { incomplete: found.gaps }) };
      const updated = await db.updateMany<EntryRow>(ENTRIES, { runId, state: "running", pass: "check" }, { check: verdict, storedAt, updatedAt: now() });
      if (isErr(updated)) return updated;
      return updated.value === 1 ? ok(undefined) : err(failure("CONFLICT", "transfer/default: the run holds no entry of a check pass"));
    },

    /**
     * Notes that the run `runId` has written the document `written`: every entry of the document that was held to the
     * version before it is held to this one, which is answered.
     */
    async recordWrite(runId: string, written: unknown): Promise<Result<number, KestrelError>> {
      if (!isRecord(written) || typeof written.updatedAt !== "number") return err(failure("INTERNAL", "transfer/default: transfer.recordWrite must follow the step that writes the document; the result of the step before it has no updatedAt"));
      const found = await db.findOne<EntryRow>(ENTRIES, { runId, state: "running" });
      if (isErr(found)) return found;
      if (found.value === null) return err(failure("CONFLICT", "transfer/default: the run no longer holds its entry, another run took it over"));
      const { jobId, area, collection, sourceId, storedAt } = found.value;
      const moved = await db.updateMany<EntryRow>(ENTRIES, { jobId, area, collection, sourceId, storedAt: storedAt ?? null }, { storedAt: written.updatedAt });
      return isErr(moved) ? moved : ok(written.updatedAt);
    },
  };
}
