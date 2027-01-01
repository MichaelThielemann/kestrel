import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { ContentLocales } from "@michaelthielemann/kestrel-contracts/content-locales";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { undeclaredLoss } from "@michaelthielemann/kestrel-contracts/helpers/undeclared-loss";
import type { Completeness, UndeclaredLoss } from "@michaelthielemann/kestrel-contracts/completeness";
import type { ImportGaps } from "@michaelthielemann/kestrel-contracts/importGaps";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { FoundRef, ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { declaredData } from "./declaredData.ts";
import { comparedWith } from "./rejudge.ts";
import { incomingData, uniqueMatches } from "./rows.ts";
import {
  CHANGED_BY_ANOTHER_ENTRY,
  ENTRIES,
  JOBS,
  NOTHING_STORED,
  type EntryCheck,
  type EntryRow,
  type JobRow,
} from "./store.ts";

interface Judged {
  storedAt: number | null;
  check: EntryCheck;
  inFile?: UndeclaredLoss | undefined;
  loss?: UndeclaredLoss | null;
}

/** What the steps of a check or an import run write on the entry the run holds. */
export function createRecorder({
  db,
  content,
  contentLocales,
  completeness,
  now,
}: {
  db: Persistence;
  content?: Content;
  contentLocales?: ContentLocales;
  completeness?: Completeness;
  now: () => number;
}) {
  const givenBy = async (row: EntryRow): Promise<Result<Record<string, unknown>, KestrelError>> => {
    if (row.area !== "content") return ok(row.data);
    const job = await db.findOne<JobRow>(JOBS, { id: row.jobId });
    return isErr(job) ? job : ok(job.value === null ? row.data : incomingData(job.value, row));
  };

  const judged = async (row: EntryRow, check: ImportCheck): Promise<Result<Judged, KestrelError>> => {
    const { status, existingId, reason, path } = check;
    const { collection, locale } = row;
    const given = await givenBy(row);
    if (isErr(given)) return given;
    if (content === undefined || row.area !== "content" || collection === null) return ok({ storedAt: null, check });
    const { inFile } = declaredData(completeness, collection, given.value);
    if (existingId === undefined) {
      const matches = status === "conflict" ? await uniqueMatches(content, row) : ok([]);
      return isErr(matches)
        ? matches
        : ok({
            storedAt: NOTHING_STORED,
            check: { ...check, ...(matches.value.length > 1 ? { matches: matches.value } : {}) },
            inFile,
          });
    }
    const single = row.sourceId === null;
    const stored = await content.get(collection, single ? undefined : existingId, locale === null ? {} : { locale });
    if (isErr(stored)) return causedOutsideEntry(stored.error) ? stored : ok({ storedAt: null, check, inFile });
    if (stored.value === null) return ok({ storedAt: NOTHING_STORED, check, inFile });
    const storedAt = stored.value.updatedAt <= (row.claimedAt ?? 0) ? stored.value.updatedAt : NOTHING_STORED;
    const written = declaredData(completeness, collection, given.value, stored.value);
    const found: Pick<Judged, "storedAt" | "inFile"> = { storedAt, inFile: written.inFile };
    if (status === "conflict")
      return ok({ ...found, check, loss: undeclaredLoss(completeness, collection, stored.value, written.data) });
    const compared =
      status === "changed" && reason === "differs" && !single
        ? await comparedWith({ content, contentLocales }, collection, locale, written.data, stored.value)
        : ok("changed");
    if (isErr(compared)) return compared;
    return ok({
      ...found,
      check: compared.value === "new" ? { status: "new", existingId, ...(path === undefined ? {} : { path }) } : check,
    });
  };

  return {
    /**
     * Writes the verdict of the check steps on the entry the run `runId` holds. A conflict that names no document gets the
     * ids of all that match. Any other verdict is noted with the version of the stored document, {@link NOTHING_STORED} when
     * there is none or it changed while the run went on, and a `changed` one is `new` where the document holds nothing in
     * the entry's language and no field all languages share would change. Where the file holds parts the site does not
     * declare, the verdict is that of the entry without them, and they are noted unless the site holds the same ones. The
     * entry of a user is noted with the state of the stored account it was compared with.
     */
    async recordCheck(
      runId: string,
      found: {
        check?: ImportCheck | undefined;
        refs?: FoundRef[] | undefined;
        loss?: UndeclaredLoss | undefined;
        gaps?: ImportGaps | undefined;
        account?: string | undefined;
      },
    ): Promise<Result<void, KestrelError>> {
      const given: ImportCheck = found.check ?? { status: "new" };
      const row = await db.findOne<EntryRow>(ENTRIES, { runId, state: "running", pass: "check" });
      if (isErr(row)) return row;
      const judgement =
        row.value === null ? ok<Judged>({ storedAt: null, check: given }) : await judged(row.value, given);
      if (isErr(judgement)) return judgement;
      const { storedAt, check, inFile, loss = found.loss } = judgement.value;
      const isWritten = check.status !== "unchanged";
      const verdict: EntryCheck = {
        ...check,
        refs: found.refs ?? [],
        ...(loss === undefined || loss === null || check.status === "new" || !isWritten ? {} : { undeclared: loss }),
        ...(inFile === undefined ? {} : { undeclaredInFile: inFile }),
        ...(found.gaps === undefined || "matches" in check || (inFile !== undefined && !isWritten)
          ? {}
          : { incomplete: found.gaps }),
      };
      const updated = await db.updateMany<EntryRow>(
        ENTRIES,
        { runId, state: "running", pass: "check" },
        { check: verdict, storedAt, accountState: found.account ?? null, updatedAt: now() },
      );
      if (isErr(updated)) return updated;
      return updated.value === 1
        ? ok(undefined)
        : err(failure("CONFLICT", "transfer/default: the run holds no entry of a check pass"));
    },

    /**
     * Notes that the run `runId` has written the document `written`: every entry of the document that was held to the
     * version before it is held to this one, which is answered.
     */
    async recordWrite(runId: string, written: unknown): Promise<Result<number, KestrelError>> {
      if (!isRecord(written) || typeof written.updatedAt !== "number")
        return err(
          failure(
            "INTERNAL",
            `transfer/default: cannot note the version run ${runId} has written: the result of the step before transfer.recordWrite has no updatedAt`,
            {
              hint: "put transfer.recordWrite directly behind the step that writes the document, as deriveTransferPipelines does",
            },
          ),
        );
      const found = await db.findOne<EntryRow>(ENTRIES, { runId, state: "running" });
      if (isErr(found)) return found;
      if (found.value === null)
        return err(
          failure(
            "CONFLICT",
            `transfer/default: cannot note the version run ${runId} has written: another run took its entry over`,
          ),
        );
      const { jobId, area, collection, sourceId, storedAt } = found.value;
      const moved = await db.updateMany<EntryRow>(
        ENTRIES,
        { jobId, area, collection, sourceId, storedAt: storedAt ?? null },
        { storedAt: written.updatedAt },
      );
      return isErr(moved) ? moved : ok(written.updatedAt);
    },

    /**
     * Notes that the run `runId` has left the account of its entry in the state `left`, which the entry of the user and that
     * of its active flag are held to from then on. Every other entry of the job that was judged against the account as it
     * was before the write is marked with {@link CHANGED_BY_ANOTHER_ENTRY}. Refused for a run that no longer holds its entry, whose write has to be
     * rolled back with it.
     */
    async recordAccount(runId: string, left: unknown): Promise<Result<string, KestrelError>> {
      if (typeof left !== "string")
        return err(
          failure(
            "INTERNAL",
            `transfer/default: cannot note the state run ${runId} has left the account in: the step before transfer.recordAccount wrote no accountState`,
            {
              hint: "put transfer.recordAccount directly behind the step that writes the account, as deriveTransferPipelines does",
            },
          ),
        );
      const found = await db.findOne<EntryRow>(ENTRIES, { runId, state: "running" });
      if (isErr(found)) return found;
      if (found.value === null)
        return err(
          failure(
            "CONFLICT",
            `transfer/default: cannot note the state run ${runId} has left the account in: another run took its entry over`,
          ),
        );
      const { jobId, sourceId } = found.value;
      const user = { jobId, area: "users", collection: null, sourceId } as const;
      const before = await db.findOne<EntryRow>(ENTRIES, user);
      if (isErr(before)) return before;
      const judged = before.value?.accountState ?? left;
      if (judged !== left) {
        const marked = await db.updateMany<EntryRow>(
          ENTRIES,
          { jobId, area: "users", collection: null, accountState: judged },
          { accountState: CHANGED_BY_ANOTHER_ENTRY },
        );
        if (isErr(marked)) return marked;
      }
      const moved = await db.updateMany<EntryRow>(ENTRIES, user, { accountState: left });
      return isErr(moved) ? moved : ok(left);
    },
  };
}
