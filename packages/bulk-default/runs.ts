import type { RunEndEvent } from "@michaelthielemann/kestrel";
import type { ContextInput, Trigger } from "@michaelthielemann/kestrel/context";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { createPacer } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { DetachedTranslation } from "@michaelthielemann/kestrel-contracts/detachedTranslations";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { Corrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { createAdvancing, failureLine } from "@michaelthielemann/kestrel-contracts/helpers/jobs.advancing";
import { createEntryRuns, isSuperseded } from "@michaelthielemann/kestrel-contracts/helpers/jobs.entries";
import { advanceInSteps, RESTS, WAITS, type JobStep } from "@michaelthielemann/kestrel-contracts/helpers/jobs.steps";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { BulkConfig } from "./config.ts";
import { correctedWith, gapsWith, replacedWith, undeclaredWith } from "./corrections.ts";
import {
  DOCUMENT_KINDS,
  RECORD_CORRECTED,
  RECORD_WRITE,
  RESTORE_KINDS,
  scheduledEvent,
  type BulkRoute,
  type PipelineFacts,
} from "./derive.ts";
import type { Lifecycle, LifecycleDeps } from "./lifecycle.ts";
import {
  actionGone,
  carriedOut,
  documentGone,
  failureOf,
  givenUp,
  madeAlready,
  mediumFailure,
  missesOwn,
  putBack,
  referringIds,
  stopOf,
  translationExists,
  versionMissing,
} from "./outcome.ts";
import { afterRun, pipelineOf, trashAddress } from "./stages.ts";
import { ENTRIES, JOBS, OPEN_PHASES, OPEN_STATES, type EntryRow, type JobRow } from "./store.ts";

const JOBS_IN_TURN = 20;
const ENTRIES_PER_STEP = 20;

export interface RunsDeps extends LifecycleDeps {
  content?: Content | undefined;
  media?: MediaFiles | undefined;
  lifecycle: Lifecycle;
  /** What the booted steps of each derived pipeline declare. */
  facts: () => ReadonlyMap<string, PipelineFacts>;
  /** Whether the server runs on a copy of the data, where no entry is started. */
  rests: boolean;
}

/** What the run of an entry gets, as a request for the single entry would carry it. */
export type LoadedEntry = Required<Pick<ContextInput, "params" | "body" | "payload">> & {
  query: Record<string, string>;
  actor: { userId: string };
};

function eventData(value: Record<string, unknown>): { jobId: string; entry: string; generation: number } | null {
  const { jobId, entry, generation } = value;
  return typeof jobId === "string" && typeof entry === "string" && typeof generation === "number"
    ? { jobId, entry, generation }
    : null;
}

const entryLost = (step: string): Result<never, KestrelError> =>
  err(
    failure(
      "CONFLICT",
      `${step}: the run does not hold its entry any more, because it took longer than stuckAfterSeconds or its job was removed; the transaction this step is part of is undone`,
    ),
  );

/** Runs the entries of the jobs under way, each in a run of its derived pipeline. */
export function createRuns(
  config: BulkConfig,
  { db, events, logger, now, content, media, lifecycle, facts, rests }: RunsDeps,
) {
  const routes = new Map(config.routes.map((route): [string, BulkRoute] => [route.pipeline, route]));
  const recordsWrites = (pipeline: string): boolean => DOCUMENT_KINDS.includes(routes.get(pipeline)?.kind ?? "change");
  const runsThrough = (job: JobRow, row: EntryRow): string => pipelineOf(job, row, routes) ?? job.pipeline;
  const endWritten = (pipeline: string): Partial<EntryRow> =>
    carriedOut(facts().get(pipeline)?.behindRecord ?? [], routes.get(pipeline) ?? { kind: "change" });
  const stuckMs = config.stuckAfterSeconds * 1000;
  const entries = createEntryRuns<EntryRow>(db, ENTRIES);
  const recordings = new Set<Promise<void>>();
  let retriesDue = false;
  let passed: { retries: Set<string> | null; quiet: boolean | null } = { retries: null, quiet: null };

  const advancing = createAdvancing(
    logger,
    {
      failed: "bulk/default: advancing the jobs failed",
      next: "the next bulk.advance tries again",
      held: "the next bulk.advance tries again",
    },
    () => pass(),
  );

  const progressed = async (jobId: string, atMost = now() - stuckMs / 10): Promise<Result<number, KestrelError>> =>
    db.updateMany<JobRow>(JOBS, { id: jobId, updatedAt: { lt: atMost } }, { updatedAt: now() });

  const isQuiet = async (cutoff: number): Promise<Result<boolean, KestrelError>> => {
    if (passed.quiet !== null) return ok(passed.quiet);
    const moving = await db.count(JOBS, { updatedAt: { gte: cutoff } });
    if (isErr(moving)) return moving;
    passed.quiet = moving.value === 0;
    return ok(passed.quiet);
  };

  const releaseLost = async (job: JobRow): Promise<Result<void, KestrelError>> => {
    const cutoff = now() - stuckMs;
    if (job.updatedAt >= cutoff) return ok(undefined);
    const quiet = await isQuiet(cutoff);
    if (isErr(quiet)) return quiet;
    const filter = { jobId: job.id, ...(quiet.value ? {} : { runId: { ne: null } }) };
    const released = await entries.release({
      filter,
      maxAttempts: config.maxAttempts,
      limit: config.raiseAhead,
      whenRetrying: "putBack",
      putBack,
      givenUp: (row) =>
        afterRun(row, row.written ? endWritten(runsThrough(job, row)) : givenUp(row, recordsWrites(job.pipeline))),
    });
    if (isErr(released) || !quiet.value) return released;
    const noted = await progressed(job.id, now());
    return isErr(noted) ? noted : ok(undefined);
  };

  const pace = createPacer();

  const raise = async (job: JobRow, row: EntryRow, pipeline: string): Promise<Result<boolean, KestrelError>> => {
    const raised = await entries.raise(row, { runId: null });
    if (isErr(raised) || raised.value === null) return isErr(raised) ? raised : ok(true);
    const generation = raised.value;
    try {
      await events.emit(scheduledEvent(pipeline), {
        jobId: job.id,
        entry: row.id,
        generation,
        coalesceKey: `bulk:${row.id}:${generation}`,
      });
    } catch (cause) {
      const back = await db.updateMany<EntryRow>(
        ENTRIES,
        { id: row.id, state: "scheduled", generation },
        { state: "pending" },
      );
      if (isErr(back)) return back;
      if (back.value > 0)
        return err(
          failure(
            "TRANSIENT",
            `bulk/default: the event for an entry of job ${job.id} could not be raised, so the entry waits`,
            { cause },
          ),
        );
    }
    await Promise.all(recordings);
    return ok(true);
  };

  const withoutAction = async (job: JobRow): Promise<Result<JobStep, KestrelError>> => {
    const stopped = await lifecycle.stop(job, actionGone(job.pipeline));
    return isErr(stopped) ? stopped : ok(RESTS);
  };

  const raiseNext = async (job: JobRow, limit: number): Promise<Result<JobStep, KestrelError>> => {
    const ahead = await db.count(ENTRIES, { jobId: job.id, state: { in: ["scheduled", "running"] } });
    if (isErr(ahead)) return ahead;
    const room = Math.min(limit, config.raiseAhead - ahead.value, ENTRIES_PER_STEP);
    if (room <= 0) return ok(WAITS);
    const batch = await db.findMany<EntryRow>(
      ENTRIES,
      { jobId: job.id, state: "pending" },
      { sort: { position: "asc" }, limit: room },
    );
    if (isErr(batch)) return batch;
    for (const row of batch.value.items) {
      await pace();
      if (advancing.stopped()) return ok(WAITS);
      const current = await db.findOne<JobRow>(JOBS, { id: job.id });
      if (isErr(current)) return current;
      if (current.value?.phase !== "running" || current.value.generation !== job.generation) return ok(WAITS);
      const pipeline = pipelineOf(job, row, routes);
      if (pipeline === null) return withoutAction(job);
      const raised = await raise(job, row, pipeline);
      if (isErr(raised)) return raised;
    }
    if (batch.value.items.length > 0) return ok({ goesOn: true, took: batch.value.items.length });
    const open = await db.count(ENTRIES, { jobId: job.id, state: { in: [...OPEN_STATES] } });
    if (isErr(open)) return open;
    if (open.value > 0) return ok(WAITS);
    const finished = await lifecycle.finish(job);
    return isErr(finished) ? finished : ok(RESTS);
  };

  const step = async (job: JobRow, limit: number): Promise<Result<JobStep, KestrelError>> => {
    if (job.phase === "resuming") {
      const resumed = await lifecycle.resume(job);
      return isErr(resumed) ? resumed : ok({ goesOn: true, took: 0 });
    }
    const released = await releaseLost(job);
    if (isErr(released)) return released;
    if (job.phase === "cancelling") {
      const closed = await lifecycle.closeCancelled(job);
      return isErr(closed) ? closed : ok(closed.value ? RESTS : WAITS);
    }
    if (!routes.has(job.pipeline)) return withoutAction(job);
    if (passed.retries?.has(job.id) === false) {
      passed.retries.add(job.id);
      const due = await db.updateMany<EntryRow>(ENTRIES, { jobId: job.id, state: "retrying" }, { state: "pending" });
      if (isErr(due)) return due;
    }
    return raiseNext(job, limit);
  };

  const pass = (): Promise<Result<{ jobs: number; cut: boolean }, KestrelError>> => {
    passed = { retries: retriesDue ? new Set() : null, quiet: null };
    retriesDue = false;
    const phases = OPEN_PHASES.filter((phase) => phase !== "starting");
    return advanceInSteps<JobRow>(
      db,
      {
        jobs: JOBS,
        phases,
        limit: config.raiseAhead,
        atOnce: JOBS_IN_TURN,
        reach: "every",
        stopped: advancing.stopped,
      },
      (job, limit) => advancing.step(job, () => step(job, limit)),
    );
  };

  const isCarriedOut = async (
    row: EntryRow,
    job: JobRow,
    kind: BulkRoute["kind"],
  ): Promise<Result<boolean, KestrelError>> => {
    if (media === undefined || recordsWrites(job.pipeline)) return ok(false);
    const file = await media.file(row.targetId);
    if (isErr(file)) return file;
    return ok(
      kind === "deleteMedia" ? file.value === null : file.value !== null && file.value.folder === job.body.folder,
    );
  };

  const endBefore = async (row: EntryRow, job: JobRow): Promise<Result<Partial<EntryRow> | null, KestrelError>> => {
    if (row.written) return ok(endWritten(runsThrough(job, row)));
    const route = routes.get(job.pipeline);
    if (!row.started || route === undefined) return ok(null);
    const carried = await isCarriedOut(row, job, route.kind);
    if (isErr(carried)) return carried;
    return ok(carried.value ? carriedOut(facts().get(job.pipeline)?.behindAction ?? [], route) : null);
  };

  const versionToCompare = async (row: EntryRow, job: JobRow): Promise<Result<number | null, KestrelError>> => {
    const repeated = row.generation > 1 || row.attempts > 0;
    const movesOnly = Object.keys(job.body).every((field) => field === "folder");
    if (!repeated || !movesOnly || routes.get(job.pipeline)?.kind !== "moveMedia") return ok(row.version);
    const moved = await isCarriedOut(row, job, "moveMedia");
    return isErr(moved) ? moved : ok(moved.value ? null : row.version);
  };

  const toTheEnd = async (
    row: EntryRow,
    job: JobRow,
    attempts: number,
    through: Record<string, unknown>,
  ): Promise<Result<Partial<EntryRow> | null, KestrelError>> => {
    const count = await db.count(ENTRIES, { jobId: job.id, ...through });
    if (isErr(count)) return count;
    if (row.deferredAt === count.value) return ok(null);
    const last = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id }, { sort: { position: "desc" }, limit: 1 });
    if (isErr(last)) return last;
    return ok({
      state: "pending",
      runId: null,
      attempts,
      deferredAt: count.value,
      position: (last.value.items[0]?.position ?? row.position) + 1,
    });
  };

  const behindReferrers = async (
    row: EntryRow,
    job: JobRow,
    referring: readonly string[],
  ): Promise<Result<Partial<EntryRow> | null, KestrelError>> => {
    const expected = await db.count(ENTRIES, {
      jobId: job.id,
      targetId: { in: [...referring] },
      state: { in: [...OPEN_STATES, "done"] },
    });
    if (isErr(expected)) return expected;
    return expected.value < referring.length ? ok(null) : toTheEnd(row, job, row.attempts - 1, { written: true });
  };

  const behindRestored = async (
    row: EntryRow,
    job: JobRow,
    attempts: number,
  ): Promise<Result<Partial<EntryRow> | null, KestrelError>> => {
    const others = await db.count(ENTRIES, { jobId: job.id, id: { ne: row.id }, state: { in: [...OPEN_STATES] } });
    if (isErr(others)) return others;
    return others.value === 0 && row.deferredAt === null
      ? ok(null)
      : toTheEnd(row, job, attempts, { documentId: { ne: null } });
  };

  const loadFromTrash = async (
    row: EntryRow,
    job: JobRow,
    attempts: number,
  ): Promise<Result<LoadedEntry | { end: Partial<EntryRow> }, KestrelError>> => {
    const { body, userId, query } = job;
    const loaded = (version: Record<string, string>): LoadedEntry => ({
      actor: { userId },
      params: { entry: trashAddress(row) },
      query: { ...query, ...version },
      body,
      payload: { ...query, ...version, ...body },
    });
    if (!row.follow?.current) return ok(loaded({}));
    if (content === undefined || row.documentId === null)
      return err(
        failure(
          "INTERNAL",
          `bulk.loadEntry: the entry ${row.id} is a translation, and no content@1 provider tells the version of its document; the boot refuses such a route`,
        ),
      );
    const stored = await content.get(job.collection, row.documentId);
    if (isErr(stored)) return stored;
    const read = row.follow.current.id === row.targetId ? row.version : null;
    if (stored.value !== null) return ok(loaded({ expectedUpdatedAt: String(read ?? stored.value.updatedAt) }));
    const later = await behindRestored(row, job, attempts);
    if (isErr(later)) return later;
    return ok({
      end: later.value ?? afterRun(row, { state: "failed", retryable: true, failure: documentGone(row.documentId) }),
    });
  };

  const recordEnd = async (event: RunEndEvent): Promise<KestrelError | null> => {
    const held = await entries.heldBy(event.runId);
    if (isErr(held)) return held.error;
    const row = held.value;
    if (row === null) return null;
    const found = await db.findOne<JobRow>(JOBS, { id: row.jobId });
    if (isErr(found)) return found.error;
    const job = found.value;
    if (job === null) return null;
    const pipeline = runsThrough(job, row);
    const { kind } = routes.get(pipeline) ?? {};
    const settle = async (patch: Partial<EntryRow>): Promise<KestrelError | null> => {
      const settled = await entries.end(row, event.runId, afterRun(row, patch));
      if (isErr(settled)) return settled.error;
      const noted = await progressed(job.id);
      return isErr(noted) ? noted.error : null;
    };
    if (event.status < 400) return settle({ state: "done", failure: null });
    const stop = stopOf(event, facts().get(pipeline));
    if (stop !== null) {
      const failed = await settle({ state: "pending", runId: null, attempts: row.attempts - 1 });
      if (failed !== null || job.phase !== "running") return failed;
      const stopped = await lifecycle.stop(job, stop);
      return isErr(stopped) ? stopped.error : null;
    }
    const referring = kind === "delete" ? referringIds(event, job, row) : null;
    const deferred =
      referring !== null
        ? await behindReferrers(row, job, referring)
        : kind !== undefined && RESTORE_KINDS.includes(kind) && missesOwn(event, job)
          ? await behindRestored(row, job, row.attempts - 1)
          : ok(null);
    if (isErr(deferred)) return deferred.error;
    if (deferred.value !== null) return settle(deferred.value);
    const retryable = event.retryable === true;
    if (row.written) return settle({ state: "failed", retryable: false, failure: madeAlready(event) });
    if ((event.step === RECORD_WRITE || event.step === RECORD_CORRECTED) && !recordsWrites(pipeline)) {
      const left = facts().get(pipeline)?.behindRecord ?? [];
      return settle(
        left.length === 0
          ? { state: "done", written: true, failure: null }
          : { state: "failed", written: true, retryable: false, failure: madeAlready(event, left.join(", ")) },
      );
    }
    const around = recordsWrites(pipeline) ? undefined : facts().get(pipeline)?.medium;
    const refused =
      around === undefined
        ? { failure: failureOf(event) }
        : { failure: mediumFailure(event, around, row.failure), started: false };
    if (retryable && row.attempts < config.maxAttempts) return settle({ ...refused, state: "retrying" });
    return settle({ ...refused, state: "failed", retryable });
  };

  const nudge = (jobId?: string): void => {
    if (!rests) advancing.nudge(jobId);
  };

  return {
    nudge,
    stop: advancing.stop,
    /** Resolves once no end of a run is being recorded and no job is being advanced. */
    idle: advancing.idle,

    /** Moves every job under way on, and starts the entries again that failed for a passing reason. */
    async advance(): Promise<Result<{ jobs: number }, KestrelError>> {
      retriesDue = true;
      return advancing.advance();
    },

    /** Records the end of a run of an entry: only the run that holds the entry counts. */
    runEnded(event: RunEndEvent): void {
      if (
        event.trigger.kind !== "event" ||
        !routes.has(event.pipeline) ||
        event.trigger.name !== scheduledEvent(event.pipeline)
      )
        return;
      const failed = failureLine(
        logger,
        `bulk/default: recording the end of an entry's run failed; the entry counts as lost and is started again once its job made no progress for stuckAfterSeconds`,
        event,
      );
      const recording = recordEnd(event).then((refused) => (refused === null ? undefined : failed(refused)), failed);
      recordings.add(recording);
      advancing.track(
        recording.then(() => {
          recordings.delete(recording);
          nudge();
        }),
      );
    },

    /** Loads the entry an event of this module names and claims it for the run; `skipped` ends the run at once. */
    async load(
      pipeline: string,
      trigger: Trigger,
      data: Record<string, unknown>,
      runId: string,
    ): Promise<Result<LoadedEntry | { skipped: true }, KestrelError>> {
      const skipped = ok({ skipped: true as const });
      const event = eventData(data);
      if (trigger.kind !== "event" || trigger.name !== scheduledEvent(pipeline) || event === null)
        return err(
          failure(
            "FORBIDDEN",
            `bulk.loadEntry:${pipeline} runs on the event ${scheduledEvent(pipeline)} with an entry of a job only`,
          ),
        );
      const job = await db.findOne<JobRow>(JOBS, { id: event.jobId });
      if (isErr(job)) return job;
      const found = await db.findOne<EntryRow>(ENTRIES, { id: event.entry, jobId: event.jobId });
      if (isErr(found)) return found;
      const row = found.value;
      if (job.value === null || row === null || runsThrough(job.value, row) !== pipeline) return skipped;
      if (!OPEN_STATES.includes(row.state) || isSuperseded(row, event, ["pending"])) return skipped;
      if (job.value.phase !== "running") {
        const back = await db.updateMany<EntryRow>(
          ENTRIES,
          { id: row.id, state: { in: ["scheduled", "retrying"] }, generation: row.generation },
          { state: "pending", runId: null },
        );
        return isErr(back) ? back : skipped;
      }
      const claimed = await entries.claim(row, event, runId, { started: true });
      if (isErr(claimed)) return claimed;
      if (!claimed.value) return skipped;
      const noted = await progressed(job.value.id);
      if (isErr(noted)) return noted;
      const before = await endBefore(row, job.value);
      if (isErr(before)) return before;
      if (before.value !== null) {
        const ended = await entries.end(row, runId, afterRun(row, before.value));
        return isErr(ended) ? ended : skipped;
      }
      if (RESTORE_KINDS.includes(routes.get(pipeline)?.kind ?? "change")) {
        const loaded = await loadFromTrash(row, job.value, row.attempts);
        if (isErr(loaded)) return loaded;
        const entry = loaded.value;
        if (!("end" in entry)) return ok(entry);
        const ended = await entries.end(row, runId, entry.end);
        return isErr(ended) ? ended : skipped;
      }
      if (row.version === null && facts().get(pipeline)?.needsVersion === true) {
        const why = versionMissing();
        const ended = await entries.end(row, runId, { state: "failed", retryable: false, failure: why });
        return isErr(ended)
          ? ended
          : err(
              failure("VALIDATION", `bulk.loadEntry:${pipeline}: ${why.message}`, {
                details: why.details,
                hint: why.fix,
              }),
            );
      }
      const version = await versionToCompare(row, job.value);
      if (isErr(version)) return version;
      const { body, userId } = job.value;
      const query = {
        ...job.value.query,
        ...row.consent,
        ...(version.value === null ? {} : { expectedUpdatedAt: String(version.value) }),
      };
      return ok({ actor: { userId }, params: { id: row.targetId }, query, body, payload: { ...query, ...body } });
    },

    /** Records that the entry of the run is written, or for a medium that its event is raised, with the values the run corrected for it; refused once the run lost the entry, so that a transaction it is part of is undone. */
    async recordWrite(runId: string, corrected?: Corrections, locale?: string): Promise<Result<void, KestrelError>> {
      const noted = correctedWith(null, corrected, locale);
      const recorded = await db.updateMany<EntryRow>(
        ENTRIES,
        { runId, state: "running" },
        { written: true, ...(noted === null ? {} : { corrected: noted }) },
      );
      if (isErr(recorded)) return recorded;
      return recorded.value === 1 ? ok(undefined) : entryLost("bulk.recordWrite");
    },

    /** Refuses the run when the document `documentId` holds content in `locale`, or without one in the default language, or has that language with every text emptied: a job writes each language of a document once, so somebody else wrote it. */
    async expectUntranslated(
      runId: string,
      documentId: string,
      locale: string | undefined,
    ): Promise<Result<void, KestrelError>> {
      if (content === undefined)
        return err(
          failure(
            "INTERNAL",
            "bulk.expectUntranslated: no content@1 provider tells what the document holds; the boot refuses such a route",
          ),
        );
      const held = await entries.heldBy(runId);
      if (isErr(held)) return held;
      if (held.value === null) return entryLost("bulk.expectUntranslated");
      const job = await db.findOne<JobRow>(JOBS, { id: held.value.jobId });
      if (isErr(job)) return job;
      if (job.value === null) return entryLost("bulk.expectUntranslated");
      const { collection } = job.value;
      const stored = await content.get(collection, documentId, locale === undefined ? {} : { locale });
      if (isErr(stored)) return stored;
      const { types, defaultLocale = "" } = content.model();
      const written =
        stored.value?._translations?.[locale ?? defaultLocale] === true ||
        Object.entries(types[collection]?.fields ?? {}).some(
          ([field, raw]) => contentFieldDefinition(raw).localized === true && (stored.value?.[field] ?? null) !== null,
        );
      return written ? err(translationExists(documentId, locale ?? defaultLocale)) : ok(undefined);
    },

    /** Records that the document `documentId` or a translation of it is back, with the texts that came back corrected, and with the document the translations the next runs of the entry bring back; refused like {@link recordWrite}. Another entry of the job that names the version this run found goes on from the one it left, since that change is the job's own. */
    async recordRestore(
      runId: string,
      {
        documentId,
        translations,
        found,
        left,
        corrected,
        locale,
        incomplete,
        unoffered,
        undeclared,
        replaced,
      }: Restored,
    ): Promise<Result<void, KestrelError>> {
      const held = await entries.heldBy(runId);
      if (isErr(held)) return held;
      if (held.value === null) return entryLost("bulk.recordRestore");
      const { id, jobId, follow } = held.value;
      const job = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(job)) return job;
      const next = routes.get(job.value?.pipeline ?? "")?.translations === undefined ? [] : [...translations];
      const recorded = await entries.end(held.value, runId, {
        written: true,
        broughtBack: true,
        documentId,
        follow: follow ?? { current: null, next, failed: [] },
        corrected: correctedWith(held.value.corrected, corrected, locale),
        incomplete: gapsWith(held.value.incomplete, incomplete),
        unoffered: gapsWith(held.value.unoffered, unoffered),
        undeclared: undeclaredWith(held.value.undeclared, undeclared),
        replaced: replacedWith(held.value.replaced, replaced),
      });
      if (isErr(recorded)) return recorded;
      if (!recorded.value) return entryLost("bulk.recordRestore");
      if (follow === null || found === undefined || left === undefined) return ok(undefined);
      const moved = await db.updateMany<EntryRow>(
        ENTRIES,
        { jobId, documentId, version: found, id: { ne: id }, state: { ne: "done" } },
        { version: left },
      );
      return isErr(moved) ? moved : ok(undefined);
    },
  };
}

/** What a run brought back from the trash. */
export interface Restored {
  documentId: string;
  /** The translations of the document that are still in the trash. */
  translations: readonly DetachedTranslation[];
  /** The version of the document the run compared, for a translation. */
  found?: number | undefined;
  /** The version of the document it left. */
  left?: number | undefined;
  /** What the run corrected, and the language it brought back. */
  corrected?: Corrections | undefined;
  locale?: string | undefined;
  /** What the answer of the write holds in `_incomplete`. */
  incomplete?: unknown;
  /** What the answer of the write holds in `_unoffered`. */
  unoffered?: unknown;
  /** What the answer of the write holds in `_undeclared`. */
  undeclared?: unknown;
  /** What the answer of the write holds in `_replaced`. */
  replaced?: unknown;
}

/** The runs {@link createRuns} builds. */
export type Runs = ReturnType<typeof createRuns>;
