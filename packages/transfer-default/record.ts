import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { ImportGaps } from "@michaelthielemann/kestrel-contracts/importGaps";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { FoundRef, ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { uniqueMatches } from "./rows.ts";
import { ENTRIES, type EntryCheck, type EntryRow } from "./store.ts";

/** What the steps of a check run write on the entry the run holds. */
export function createRecorder({ db, content, now }: { db: Persistence; content?: Content; now: () => number }) {
  return {
    /** Writes the verdict of the check steps on the entry the run `runId` holds, with the ids of all documents that match where a conflict names none. */
    async recordCheck(runId: string, found: { check?: ImportCheck | undefined; refs?: FoundRef[] | undefined; gaps?: ImportGaps | undefined }): Promise<Result<void, KestrelError>> {
      const check = found.check ?? { status: "new" };
      const row = await db.findOne<EntryRow>(ENTRIES, { runId, state: "running", pass: "check" });
      if (isErr(row)) return row;
      const unclear = content !== undefined && row.value?.area === "content" && check.status === "conflict" && check.existingId === undefined;
      const matches = unclear && row.value !== null ? await uniqueMatches(content, row.value) : ok([]);
      if (isErr(matches)) return matches;
      const several = matches.value.length > 1;
      const verdict: EntryCheck = { ...check, ...(several ? { matches: matches.value } : {}), refs: found.refs ?? [], ...(found.gaps === undefined || several ? {} : { incomplete: found.gaps }) };
      const updated = await db.updateMany<EntryRow>(ENTRIES, { runId, state: "running", pass: "check" }, { check: verdict, updatedAt: now() });
      if (isErr(updated)) return updated;
      return updated.value === 1 ? ok(undefined) : err(failure("CONFLICT", "transfer/default: the run holds no entry of a check pass"));
    },
  };
}
