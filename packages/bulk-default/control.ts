import { createHash, randomUUID } from "node:crypto";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { DROP_UNDECLARED } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { BREAK_ADDRESSES, BREAK_REFERENCES } from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { moveJob } from "@michaelthielemann/kestrel-contracts/helpers/jobs.steps";
import {
  isLongerThan,
  LENGTH_LIMITS,
  tooLongSentence,
} from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { OMIT_FIELDS, type ReplacedChoice } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { BulkConfig } from "./config.ts";
import type { PipelineFacts } from "./derive.ts";
import type { Lifecycle } from "./lifecycle.ts";
import type { BulkRequestReason } from "./reasons.ts";
import { translationOnly } from "./stages.ts";
import {
  ENDED_PHASES,
  ENTRIES,
  JOBS,
  OPEN_PHASES,
  OPEN_STATES,
  type BulkStop,
  type EntryCorrections,
  type EntryGaps,
  type EntryUndeclared,
  type EntryFailure,
  type EntryRow,
  type JobRow,
  type Phase,
} from "./store.ts";

/** An entry a request selects. For a restore from the trash `id` is the one of the entry there or, with `updatedAt`, a deleted document in the version it was deleted in; with `translationOf`, `updatedAt` is the version of that document the translation is written onto. */
export interface SelectedEntry {
  id: string;
  updatedAt?: number;
  /** For an entry of the trash that is a translation somebody took out of a stored document: the id of that document. */
  translationOf?: string;
  /** How many documents may be left with a broken reference by the delete of this entry, as the query of the single action names it. */
  breakReferences?: number;
  /** How many documents may lose their address with the delete of this entry. */
  breakAddresses?: number;
}

/** A request to run an action on many entries. */
export interface BulkStart {
  /** A value of the client's own per start: a second request with it, after a double click or a lost answer, gets the same job. */
  requestKey: string;
  /** Which entries; an open list of kinds, of which this version knows `entries` and, for a restore from the trash, `job`: the documents an ended delete job of the user deleted. */
  selection: { kind: string; entries?: readonly SelectedEntry[]; job?: string };
  /** The body each entry's run gets, such as a status, a comment or a target folder. */
  body?: Record<string, unknown>;
  /** The query each entry's run gets, such as a locale. */
  query?: Record<string, string>;
}

/** A job as the user who started it sees it. A client treats a value of `action`, `state` or `stop.code` it does not know as neutral. */
export interface BulkJob {
  id: string;
  action: string;
  /** The collection of the entries, `media` for media. */
  collection: string;
  /** The body every entry runs with: the one the start was sent, with the fields the action sets and the folder of a move as it is stored. */
  body: Record<string, unknown>;
  /** The query every entry runs with, as the start was sent it. */
  query: Record<string, string>;
  total: number;
  done: number;
  failed: number;
  /** The entries without an outcome. */
  open: number;
  /** How many of the failed entries `bulk.retry` tries again. */
  retryable: number;
  state: "running" | "cancelling" | "finished" | "cancelled" | "stopped";
  /** Why a stopped job stopped, and what to do about it. */
  stop?: { code: string; message: string; fix: string };
  /** Why no entry of a job under way is started, and what to do about it. */
  rests?: { code: string; message: string; fix: string };
  /** When an ended job is removed. */
  expiresAt?: number;
}

/** Why one entry failed: the code, message, step and details its single action would have answered. */
export interface BulkFailure extends EntryFailure {
  id: string;
  /** Whether `bulk.retry` tries the entry again. */
  retryable: boolean;
}

/** An entry of which a value was stored in another form than the action gave it or the trash held it. */
export interface BulkCorrected {
  id: string;
  /** The document an entry from the trash belongs to; absent for any other entry, whose `id` is the document or the medium. */
  documentId?: string;
  _corrected: EntryCorrections;
}

/** A restored entry that came back with empty required places. */
export interface BulkIncomplete {
  id: string;
  documentId: string;
  _incomplete: EntryGaps;
}

/** A restored entry that came back with a value its choice does not offer. */
export interface BulkUnoffered {
  id: string;
  documentId: string;
  _unoffered: EntryGaps;
}

/** A restored entry that came back with parts the site no longer declares. */
export interface BulkUndeclared {
  id: string;
  documentId: string;
  _undeclared: EntryUndeclared;
}

/** A restored entry with a choice that came back as another one, since the site no longer offers what it held. */
export interface BulkReplaced {
  id: string;
  documentId: string;
  _replaced: ReplacedChoice[];
}

/** A job with one page of its failed entries, one of the entries without an outcome and one of those with a corrected value. */
export interface BulkJobDetail extends BulkJob {
  failures: { items: BulkFailure[]; total: number };
  left: { items: string[]; total: number };
  corrected: { items: BulkCorrected[]; total: number };
  /** Missing while no entry came back with empty required places. */
  incomplete?: { items: BulkIncomplete[]; total: number };
  /** Missing while no entry came back with a value that is not offered. */
  unoffered?: { items: BulkUnoffered[]; total: number };
  /** Missing while no entry came back with such a part. */
  undeclared?: { items: BulkUndeclared[]; total: number };
  /** Missing while no entry came back with another choice than it held. */
  replaced?: { items: BulkReplaced[]; total: number };
  /** Of a restore only: the entries it brought back, each with its document. */
  restored?: { items: BulkRestored[]; total: number };
}

/** An entry a restore job brought back. */
export interface BulkRestored {
  id: string;
  documentId: string;
}

export interface Page {
  limit: number;
  offset: number;
}

/** What a `bulk.start` step starts, as its argument says. */
export interface StartedAction {
  pipeline: string;
  /** The name the job shows. */
  action: string;
  /** The fields of the body the step sets for every entry; a request that names another value for one is refused. */
  set: Readonly<Record<string, string>>;
}

export interface ControlDeps {
  db: Persistence;
  now: () => number;
  lifecycle: Lifecycle;
  facts: () => ReadonlyMap<string, PipelineFacts>;
  /** Moves the job on in the background. */
  nudge: (jobId: string) => void;
  /** Whether the server runs on a copy of the data, where no entry is started. */
  rests: boolean;
}

const SWEEP_LIMIT = 100;
const SHOWN: readonly Phase[] = ["resuming", "running", "cancelling", ...ENDED_PHASES];
const STATE: Readonly<Record<Phase, BulkJob["state"]>> = {
  starting: "running",
  resuming: "running",
  running: "running",
  cancelling: "cancelling",
  finished: "finished",
  cancelled: "cancelled",
  stopped: "stopped",
  removing: "finished",
};

/** What a job on a copy of the data says about itself. */
export const LOCAL_START: Omit<BulkStop, "code"> & { code: BulkRequestReason } = {
  code: "local-start",
  message: "the server runs on a copy of the data, where no entry of a job is started",
  fix: "start the server without the local start; the job goes on with its next bulk.advance",
};

function consentOf({ breakReferences, breakAddresses }: SelectedEntry): Record<string, string> | null {
  const named = Object.entries({ [BREAK_REFERENCES]: breakReferences, [BREAK_ADDRESSES]: breakAddresses }).flatMap(
    ([name, count]) => (count === undefined ? [] : [[name, String(count)] as const]),
  );
  return named.length === 0 ? null : Object.fromEntries(named);
}

const REMOVING = { phase: "removing" as const, startKey: null, slot: null };

const refuse = (
  code: "VALIDATION" | "CONFLICT",
  reason: BulkRequestReason,
  message: string,
  hint: string,
  details: Record<string, unknown> = {},
): Result<never, KestrelError> =>
  err(failure(code, `bulk/default: ${message}`, { details: { reason, ...details }, hint }));

/** Starts, shows, cancels, retries and removes jobs, each for the user who started them and nobody else. */
export function createControl(config: BulkConfig, { db, now, lifecycle, facts, nudge, rests }: ControlDeps) {
  const routes = new Map(config.routes.map((route) => [route.pipeline, route]));

  const viewOf = async (job: JobRow): Promise<Result<BulkJob, KestrelError>> => {
    const done = await db.count(ENTRIES, { jobId: job.id, state: "done" });
    if (isErr(done)) return done;
    const failed = await db.count(ENTRIES, { jobId: job.id, state: "failed" });
    if (isErr(failed)) return failed;
    const retryable =
      failed.value === 0 ? ok(0) : await db.count(ENTRIES, { jobId: job.id, state: "failed", retryable: true });
    if (isErr(retryable)) return retryable;
    return ok({
      id: job.id,
      action: job.action,
      collection: job.collection,
      body: job.body,
      query: job.query,
      total: job.total,
      done: done.value,
      failed: failed.value,
      open: job.total - done.value - failed.value,
      retryable: retryable.value,
      state: STATE[job.phase],
      ...(job.stop === null ? {} : { stop: job.stop }),
      ...(rests && OPEN_PHASES.includes(job.phase) ? { rests: LOCAL_START } : {}),
      ...(job.expiresAt === null ? {} : { expiresAt: job.expiresAt }),
    });
  };

  const ownJob = async (id: string, userId: string): Promise<Result<JobRow, KestrelError>> => {
    const found = await db.findOne<JobRow>(JOBS, { id, userId, phase: { in: [...SHOWN] } });
    if (isErr(found)) return found;
    if (found.value === null)
      return err(
        failure(
          "NOT_FOUND",
          `bulk/default: the user has no job "${id}"; it expired, was removed or belongs to someone else`,
        ),
      );
    return ok(found.value);
  };

  const withPlace = async <T>(
    userId: string,
    write: (slot: string) => Promise<Result<T, KestrelError>>,
  ): Promise<Result<T | null, KestrelError>> => {
    const open = await db.findMany<JobRow>(JOBS, { userId, phase: { in: [...OPEN_PHASES] } });
    if (isErr(open)) return open;
    const taken = new Set(open.value.items.map((job) => job.slot));
    for (let place = 0; place < config.maxOpenJobs; place += 1) {
      const slot = `${userId}:${place}`;
      if (taken.has(slot)) continue;
      const written = await write(slot);
      if (isErr(written) && written.error.code === "CONFLICT" && written.error.details?.field === "slot") continue;
      return written;
    }
    return ok(null);
  };

  const tooManyJobs = (): Result<never, KestrelError> =>
    refuse(
      "CONFLICT",
      "too-many-jobs",
      `the user has ${config.maxOpenJobs} jobs under way, and the site allows no more at once`,
      "wait until one of them ends or cancel one, or raise maxOpenJobs",
      { max: config.maxOpenJobs },
    );

  const keyUsed = (): Result<never, KestrelError> =>
    refuse(
      "CONFLICT",
      "request-key-used",
      "the user started another job with the same requestKey",
      "send a new requestKey for each start",
    );

  const underWay = (phase: Phase, hint: string): Result<never, KestrelError> =>
    refuse("CONFLICT", "under-way", `the job is still under way (${STATE[phase]})`, hint, { state: STATE[phase] });

  const complete = async (job: JobRow, selected: readonly SelectedEntry[]): Promise<Result<BulkJob, KestrelError>> => {
    if (job.phase !== "starting") return viewOf(job);
    const rows = selected.map((entry, index): EntryRow => ({
      id: `${job.id}:${index}`,
      jobId: job.id,
      position: index,
      targetId: entry.id,
      version: entry.updatedAt ?? null,
      state: "pending",
      generation: 0,
      attempts: 0,
      runId: null,
      started: false,
      written: false,
      deferredAt: null,
      retryable: false,
      failure: null,
      documentId: entry.translationOf ?? null,
      follow: entry.translationOf === undefined ? null : translationOnly(entry.id),
      corrected: null,
      consent: consentOf(entry),
    }));
    const stored = await db.createMany<EntryRow>(ENTRIES, rows);
    if (isErr(stored) && stored.error.code !== "CONFLICT") return stored;
    const moved = await moveJob(db, JOBS, job, { phase: "running", updatedAt: now() });
    if (isErr(moved)) return moved;
    if (moved.value) nudge(job.id);
    const current = await db.findOne<JobRow>(JOBS, { id: job.id });
    if (isErr(current)) return current;
    if (current.value !== null && current.value.phase !== "removing") return viewOf(current.value);
    const dropped = await db.deleteMany(ENTRIES, { jobId: job.id });
    if (isErr(dropped)) return dropped;
    return refuse(
      "CONFLICT",
      "removed-meanwhile",
      "the job was removed while it was being stored, as when the account that started it is deleted, so no entry is run",
      "start the action again, signed in with an account that exists",
    );
  };

  const deletedBy = async (
    userId: string,
    collection: string | undefined,
    id: string | undefined,
  ): Promise<Result<readonly SelectedEntry[], KestrelError>> => {
    const read = async (): Promise<Result<JobRow | null, KestrelError>> =>
      id === undefined ? ok(null) : db.findOne<JobRow>(JOBS, { id, userId, phase: { in: [...SHOWN] } });
    const gone = (): Result<never, KestrelError> =>
      refuse(
        "VALIDATION",
        "job-gone",
        `the user has no job "${id ?? ""}" whose deletions could be taken back; it expired, was removed or belongs to someone else`,
        "restore the entries from the trash one by one or as a selection",
      );
    const found = await read();
    if (isErr(found)) return found;
    const job = found.value;
    if (job === null) return gone();
    if (routes.get(job.pipeline)?.kind !== "delete" || job.collection !== collection)
      return refuse(
        "VALIDATION",
        "job-not-reversible",
        `the job "${job.id}" deleted no documents of "${collection ?? ""}"`,
        "name a job that deleted documents of the collection the action restores",
      );
    if (!ENDED_PHASES.includes(job.phase))
      return underWay(job.phase, "wait until it ends or cancel it, then take its deletions back");
    const deleted = await db.findMany<EntryRow>(
      ENTRIES,
      { jobId: job.id, written: true },
      { sort: { position: "desc" }, limit: job.total },
    );
    if (isErr(deleted)) return deleted;
    const kept = await read();
    if (isErr(kept)) return kept;
    if (kept.value === null) return gone();
    return ok(
      deleted.value.items.map(({ targetId, version }) => ({
        id: targetId,
        ...(version === null ? {} : { updatedAt: version }),
      })),
    );
  };

  const selectionOf = async (
    userId: string,
    pipeline: string,
    { selection, body }: BulkStart,
  ): Promise<Result<readonly SelectedEntry[], KestrelError>> => {
    const route = routes.get(pipeline);
    const restores = route?.kind === "restore";
    if (selection.kind !== "entries" && !(selection.kind === "job" && restores))
      return refuse(
        "VALIDATION",
        "selection-kind",
        `the action knows no selection of kind "${selection.kind}"`,
        'name the entries with kind "entries"',
        { kind: selection.kind },
      );
    if (selection.job !== undefined && selection.entries !== undefined)
      return refuse(
        "VALIDATION",
        "selection-mixed",
        "the selection names a job and entries, and only one of them can be meant",
        'send kind "job" with the job alone, or kind "entries" with the entries alone',
      );
    const selected =
      selection.kind === "job"
        ? await deletedBy(userId, route?.collection, selection.job)
        : ok(selection.entries ?? []);
    if (isErr(selected)) return selected;
    const entries = selected.value;
    if (entries.length === 0 && selection.kind === "job")
      return refuse(
        "VALIDATION",
        "no-entries",
        "the job deleted no entry, so there is nothing to restore",
        "read the job for the cause of each entry that failed",
      );
    if (entries.length === 0)
      return refuse("VALIDATION", "no-entries", "the selection names no entry", "name at least one entry");
    if (entries.length > config.maxEntries)
      return refuse(
        "VALIDATION",
        "too-many-entries",
        `the selection names ${entries.length} entries, and one job may have ${config.maxEntries}`,
        "start several jobs, or raise maxEntries",
        { max: config.maxEntries, count: entries.length },
      );
    const seen = new Set<string>();
    const versioned = facts().get(pipeline)?.needsVersion === true;
    for (const { id, updatedAt, translationOf } of entries) {
      if (seen.has(id))
        return refuse(
          "VALIDATION",
          "duplicate-entry",
          `the selection names the entry "${id}" twice`,
          "name each entry once",
          { id },
        );
      seen.add(id);
      if (versioned && updatedAt === undefined)
        return refuse(
          "VALIDATION",
          "version-missing",
          `the entry "${id}" comes without updatedAt, which the action compares with the stored one before it writes`,
          "send the updatedAt each entry was read with",
          { id },
        );
      if (translationOf !== undefined && route?.translations === undefined)
        return refuse(
          "VALIDATION",
          "translation-not-taken",
          `the entry "${id}" is named as a translation of "${translationOf}", and the action restores no translations`,
          "leave the entry out, or start an action that restores translations",
          { id },
        );
    }
    const commentless = facts().get(pipeline)?.commentless;
    if (commentless !== undefined && typeof body?.comment === "string" && body.comment !== "") {
      const { collection, transition } = commentless;
      const hint = `leave the comment out, or set comment to "optional" for "${transition}" in the workflow of "${collection}"`;
      return refuse(
        "VALIDATION",
        "comment-not-taken",
        `the body holds a comment, and the transition "${transition}" the action runs on "${collection}" takes none, so every entry would be refused`,
        hint,
        { transition },
      );
    }
    if (route?.kind === "moveMedia") {
      const folder = body?.folder;
      if (typeof folder !== "string")
        return refuse(
          "VALIDATION",
          "folder-missing",
          "the body names no folder to move to",
          'send the target as body.folder, "" for the root',
        );
      const limit = LENGTH_LIMITS.mediaFolder;
      if (isLongerThan(folder, limit))
        return refuse(
          "VALIDATION",
          "too-long",
          `folder ${tooLongSentence(folder, limit)}`,
          "shorten it to at most the limit",
          { field: "folder", limit },
        );
    }
    return ok(entries);
  };

  const purge = async (jobId: string): Promise<Result<void, KestrelError>> => {
    const emptied = await db.deleteMany(ENTRIES, { jobId });
    return isErr(emptied) ? emptied : db.deleteOne(JOBS, jobId);
  };

  const cancel = async (id: string, userId: string): Promise<Result<BulkJob, KestrelError>> => {
    const job = await ownJob(id, userId);
    if (isErr(job)) return job;
    const { phase } = job.value;
    if (ENDED_PHASES.includes(phase))
      return refuse(
        "CONFLICT",
        "ended",
        `the job has ended (${STATE[phase]}), so there is nothing to cancel`,
        "read the job again",
        { state: STATE[phase] },
      );
    if (phase === "cancelling") return viewOf(job.value);
    if (phase === "resuming") {
      const resumed = await lifecycle.resume(job.value);
      return isErr(resumed) ? resumed : cancel(id, userId);
    }
    const moved = await moveJob(db, JOBS, job.value, { phase: "cancelling", updatedAt: now() });
    if (isErr(moved)) return moved;
    if (!moved.value) return cancel(id, userId);
    const closed = await lifecycle.closeCancelled({ ...job.value, phase: "cancelling" });
    if (isErr(closed)) return closed;
    const left = await ownJob(id, userId);
    return isErr(left) ? left : viewOf(left.value);
  };

  const retry = async (id: string, userId: string): Promise<Result<BulkJob, KestrelError>> => {
    const job = await ownJob(id, userId);
    if (isErr(job)) return job;
    const { phase } = job.value;
    if (!ENDED_PHASES.includes(phase)) return underWay(phase, "wait until it ends");
    const view = await viewOf(job.value);
    if (isErr(view)) return view;
    if (view.value.open + view.value.retryable === 0)
      return refuse(
        "CONFLICT",
        "nothing-to-retry",
        "the job has no failed entry that could be tried again and none left over",
        "correct the entries that were refused, then start the action again for them",
      );
    const resuming = {
      phase: "resuming" as const,
      generation: job.value.generation + 1,
      stop: null,
      endedAt: null,
      expiresAt: null,
    };
    const moved = await withPlace(userId, (slot) =>
      moveJob(db, JOBS, job.value, { ...resuming, slot, updatedAt: now() }),
    );
    if (isErr(moved)) return moved;
    if (moved.value === null) return tooManyJobs();
    if (!moved.value) return retry(id, userId);
    const resumed = await lifecycle.resume({ ...job.value, ...resuming });
    if (isErr(resumed)) return resumed;
    nudge(id);
    const again = await ownJob(id, userId);
    return isErr(again) ? again : viewOf(again.value);
  };

  const remove = async (id: string, userId: string): Promise<Result<void, KestrelError>> => {
    const job = await ownJob(id, userId);
    if (isErr(job)) return job;
    if (!ENDED_PHASES.includes(job.value.phase)) return underWay(job.value.phase, "cancel it first");
    const moved = await moveJob(db, JOBS, job.value, REMOVING);
    if (isErr(moved)) return moved;
    return moved.value ? purge(id) : remove(id, userId);
  };

  return {
    /** Stores the job and answers at once; its entries run in the background, each with the fields of `set` in its body. */
    async start(
      userId: string,
      { pipeline, action, set }: StartedAction,
      request: BulkStart,
    ): Promise<Result<BulkJob, KestrelError>> {
      const body: Record<string, unknown> = { ...set, ...request.body };
      const changed = Object.entries(set).find(([field, value]) => body[field] !== value);
      if (changed !== undefined)
        return refuse(
          "VALIDATION",
          "body-fixed",
          `the body names "${changed[0]}" with another value than "${changed[1]}", which the action sets`,
          "leave the field out of the body, or start the action that is for the other value",
          { field: changed[0], value: changed[1] },
        );
      const query = request.query ?? {};
      if (Object.hasOwn(query, DROP_UNDECLARED))
        return refuse(
          "VALIDATION",
          "undeclared-consent",
          `the query names ${DROP_UNDECLARED}, the number of parts one entry may lose, for every entry of the job`,
          "leave dropUndeclared out; the job lists each entry that would lose such parts as failed, and a save of that entry can agree to it",
        );
      if (Object.hasOwn(query, OMIT_FIELDS))
        return refuse(
          "VALIDATION",
          "omit-consent",
          `the query names ${OMIT_FIELDS}, the parts one entry of the trash may come back without, for every entry of the job`,
          "leave omitFields out; the job lists each entry that holds such parts as failed, and restoring that entry on its own can agree to it",
        );
      const consent = [BREAK_REFERENCES, BREAK_ADDRESSES].find((name) => Object.hasOwn(query, name));
      if (consent !== undefined)
        return refuse(
          "VALIDATION",
          "reference-consent",
          `the query names ${consent}, a number of documents that stands for one entry, for every entry of the job`,
          "name the number beside the id of each entry in selection.entries",
          { parameter: consent },
        );
      const { kind, entries = [], job = null } = request.selection;
      const digest = createHash("sha256")
        .update(
          JSON.stringify([
            pipeline,
            action,
            kind,
            job,
            entries.map((entry) => [entry.id, entry.updatedAt ?? null, entry.translationOf ?? null, consentOf(entry)]),
            body,
            query,
          ]),
        )
        .digest("hex");
      const startKey = `${userId}:${request.requestKey}`;
      let known = await db.findOne<JobRow>(JOBS, { startKey });
      if (isErr(known)) return known;
      if (known.value !== null && known.value.digest !== digest) return keyUsed();
      if (known.value !== null && known.value.phase !== "starting") return viewOf(known.value);
      const selected = await selectionOf(userId, pipeline, { ...request, body });
      if (isErr(selected)) return selected;
      const at = now();
      const fresh = {
        id: randomUUID(),
        userId,
        startKey,
        digest,
        pipeline,
        action,
        collection: routes.get(pipeline)?.collection ?? "media",
        total: selected.value.length,
        body,
        query,
        phase: "starting" as const,
        generation: 0,
        stop: null,
        createdAt: at,
        updatedAt: at,
        endedAt: null,
        expiresAt: null,
      };
      if (known.value === null) {
        const created = await withPlace(userId, (slot) => db.createOne<JobRow>(JOBS, { ...fresh, slot }));
        const another =
          isErr(created) && created.error.code === "CONFLICT" && created.error.details?.field === "startKey";
        if (isErr(created) && !another) return created;
        known = isErr(created) || created.value === null ? await db.findOne<JobRow>(JOBS, { startKey }) : created;
      }
      if (isErr(known)) return known;
      if (known.value === null) return tooManyJobs();
      if (known.value.digest !== digest) return keyUsed();
      return complete(known.value, selected.value);
    },

    /** The user's jobs, the newest first. */
    async list(
      userId: string,
      { limit, offset }: Page,
    ): Promise<Result<{ items: BulkJob[]; total: number }, KestrelError>> {
      const found = await db.findMany<JobRow>(
        JOBS,
        { userId, phase: { in: [...SHOWN] } },
        { sort: { createdAt: "desc", id: "asc" }, limit, offset, withTotal: true },
      );
      if (isErr(found)) return found;
      const items: BulkJob[] = [];
      for (const job of found.value.items) {
        const view = await viewOf(job);
        if (isErr(view)) return view;
        items.push(view.value);
      }
      return ok({ items, total: found.value.total });
    },

    /** One job of the user with a page of its failed entries, of those without an outcome and of those with a corrected value. */
    async read(id: string, userId: string, { limit, offset }: Page): Promise<Result<BulkJobDetail, KestrelError>> {
      const job = await ownJob(id, userId);
      if (isErr(job)) return job;
      const view = await viewOf(job.value);
      if (isErr(view)) return view;
      const page = { sort: { position: "asc" as const }, limit, offset };
      const failed = await db.findMany<EntryRow>(ENTRIES, { jobId: id, state: "failed" }, page);
      if (isErr(failed)) return failed;
      const left = await db.findMany<EntryRow>(ENTRIES, { jobId: id, state: { in: [...OPEN_STATES] } }, page);
      if (isErr(left)) return left;
      const corrected = await db.findMany<EntryRow>(
        ENTRIES,
        { jobId: id, corrected: { ne: null } },
        { ...page, withTotal: true },
      );
      if (isErr(corrected)) return corrected;
      const incomplete = await db.findMany<EntryRow>(
        ENTRIES,
        { jobId: id, incomplete: { ne: null } },
        { ...page, withTotal: true },
      );
      if (isErr(incomplete)) return incomplete;
      const unoffered = await db.findMany<EntryRow>(
        ENTRIES,
        { jobId: id, unoffered: { ne: null } },
        { ...page, withTotal: true },
      );
      if (isErr(unoffered)) return unoffered;
      const undeclared = await db.findMany<EntryRow>(
        ENTRIES,
        { jobId: id, undeclared: { ne: null } },
        { ...page, withTotal: true },
      );
      if (isErr(undeclared)) return undeclared;
      const replaced = await db.findMany<EntryRow>(
        ENTRIES,
        { jobId: id, replaced: { ne: null } },
        { ...page, withTotal: true },
      );
      if (isErr(replaced)) return replaced;
      const restored =
        routes.get(job.value.pipeline)?.kind === "restore"
          ? await db.findMany<EntryRow>(ENTRIES, { jobId: id, broughtBack: true }, { ...page, withTotal: true })
          : undefined;
      if (restored !== undefined && isErr(restored)) return restored;
      const gaps = {
        ...(restored === undefined
          ? {}
          : {
              restored: {
                items: restored.value.items.map(({ targetId, documentId }) => ({
                  id: targetId,
                  documentId: documentId ?? targetId,
                })),
                total: restored.value.total,
              },
            }),
        ...(incomplete.value.total === 0
          ? {}
          : {
              incomplete: {
                items: incomplete.value.items.map(({ targetId, documentId, incomplete: found }) => ({
                  id: targetId,
                  documentId: documentId ?? targetId,
                  _incomplete: found ?? { gaps: [], total: 0 },
                })),
                total: incomplete.value.total,
              },
            }),
        ...(unoffered.value.total === 0
          ? {}
          : {
              unoffered: {
                items: unoffered.value.items.map(({ targetId, documentId, unoffered: found }) => ({
                  id: targetId,
                  documentId: documentId ?? targetId,
                  _unoffered: found ?? { gaps: [], total: 0 },
                })),
                total: unoffered.value.total,
              },
            }),
        ...(undeclared.value.total === 0
          ? {}
          : {
              undeclared: {
                items: undeclared.value.items.map(({ targetId, documentId, undeclared: found }) => ({
                  id: targetId,
                  documentId: documentId ?? targetId,
                  _undeclared: found ?? { places: [], total: 0 },
                })),
                total: undeclared.value.total,
              },
            }),
        ...(replaced.value.total === 0
          ? {}
          : {
              replaced: {
                items: replaced.value.items.map(({ targetId, documentId, replaced: found }) => ({
                  id: targetId,
                  documentId: documentId ?? targetId,
                  _replaced: found ?? [],
                })),
                total: replaced.value.total,
              },
            }),
      };
      const failures = failed.value.items.map(({ targetId, retryable, failure: why }): BulkFailure => ({
        id: targetId,
        retryable,
        ...(why ?? { code: "INTERNAL", message: "no cause was recorded" }),
      }));
      return ok({
        ...view.value,
        ...gaps,
        failures: { items: failures, total: view.value.failed },
        left: { items: left.value.items.map((entry) => entry.targetId), total: view.value.open },
        corrected: {
          items: corrected.value.items.map(({ targetId, documentId, corrected: found }) => ({
            id: targetId,
            ...(documentId === null ? {} : { documentId }),
            _corrected: found ?? { corrections: [], total: 0 },
          })),
          total: corrected.value.total,
        },
      });
    },

    /** Starts no further entry of the job; what was done stays. */
    cancel,
    /** Lets an ended job go on: with the failed entries that may be tried again and with those left over. */
    retry,
    /** Removes an ended job of the user at once. */
    remove,

    /** Ends and removes every job of a user whose account is gone; answers how many. */
    async removeUser(userId: string): Promise<Result<number, KestrelError>> {
      const ended = await db.updateMany<JobRow>(JOBS, { userId }, REMOVING);
      if (isErr(ended)) return ended;
      const jobs = await db.findMany<JobRow>(JOBS, { userId });
      if (isErr(jobs)) return jobs;
      for (const job of jobs.value.items) {
        const purged = await purge(job.id);
        if (isErr(purged)) return purged;
      }
      return ok(jobs.value.items.length);
    },

    /** Removes the jobs that expired, those whose removal was cut short and those that never got their entries; answers how many. */
    async sweep(): Promise<Result<number, KestrelError>> {
      let removed = 0;
      const at = now();
      for (const due of [
        { expiresAt: { lte: at } },
        { phase: "removing" },
        { phase: "starting", updatedAt: { lt: at - config.stuckAfterSeconds * 1000 } },
      ]) {
        const jobs = await db.findMany<JobRow>(JOBS, due, { limit: SWEEP_LIMIT });
        if (isErr(jobs)) return jobs;
        for (const job of jobs.value.items) {
          const moved = job.phase === "removing" ? ok(true) : await moveJob(db, JOBS, job, REMOVING);
          if (isErr(moved)) return moved;
          if (!moved.value) continue;
          const purged = await purge(job.id);
          if (isErr(purged)) return purged;
          removed += 1;
        }
      }
      return ok(removed);
    },
  };
}

/** The control {@link createControl} builds. */
export type Control = ReturnType<typeof createControl>;
