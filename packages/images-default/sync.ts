import {
  causedOutsideEntry,
  createEntryLoop,
  type EntryLoop,
} from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { Images, ItemLease, Job, Variant } from "./types.ts";
import { NEW_ITEM_WINDOW_MS, REPAIR_SAMPLE, takeTurns } from "./helpers.ts";
import { ITEMS, JOBS, VARIANTS } from "./collections.ts";
import { ELIGIBLE } from "./generate.ts";
import { spec } from "./sizes.ts";

interface Place {
  cursor: string;
  done: number;
  failed: number;
}

/** A run of the sync job over one chunk of the library, or over several while a refused picture is undecided. */
export interface Walk {
  jobId: string;
  /** The start of the chunk at hand. */
  start: Place;
  /** Where a run that halts goes on: the start of the chunk at hand, or of the earlier one whose refused picture is still undecided. */
  resume: Place;
  done: number;
  failed: number;
  loop: EntryLoop<string, KestrelError>;
  /** The pictures whose failure came before their render. */
  unplaced: Set<string>;
}

export function createSync(rt: Runtime) {
  const { config, db, logger, library, now, localStart, endRenders, writes } = rt.env;
  const { state } = rt;
  const { calls, detections } = state;

  async function keepingAlive<T>(jobId: string, work: () => Promise<T>): Promise<T> {
    const beat = setInterval(() => {
      db.updateOne<Job>(JOBS, jobId, { updatedAt: now() }).then(
        (kept) => {
          if (isErr(kept))
            logger.error("images: could not mark the sync job as running", { job: jobId, ...errorData(kept.error) });
        },
        (cause: unknown) => {
          logger.error("images: could not mark the sync job as running", { job: jobId, ...errorData(cause) });
        },
      );
    }, config.staleAfterMs / 3);
    try {
      return await work();
    } finally {
      clearInterval(beat);
    }
  }

  const pictures = (failed: (mediaId: string, error: KestrelError) => void): EntryLoop<string, KestrelError> =>
    createEntryLoop<string, KestrelError>({
      writes,
      failed: async (mediaId, error) => {
        failed(mediaId, error);
        return causedOutsideEntry(error) ? rt.rendering.countRefusal(mediaId) : ok(undefined);
      },
    });

  function startWalk(job: Job): Walk {
    const start: Place = { cursor: job.cursor, done: job.done, failed: job.failed };
    const walk: Walk = {
      jobId: job.id,
      start,
      resume: start,
      done: start.done,
      failed: start.failed,
      loop: pictures((mediaId, error) => {
        logger.error(
          `images: sync job skipped media/${mediaId}, it could not be ${walk.unplaced.delete(mediaId) ? "placed" : "rendered"}`,
          { mediaId, ...errorData(error) },
        );
        walk.failed += 1;
        if (!causedOutsideEntry(error) || walk.resume === walk.start) return;
        walk.start = { ...walk.start, failed: walk.start.failed + 1 };
        walk.resume = walk.start;
      }),
      unplaced: new Set(),
    };
    return walk;
  }

  async function syncOne(
    job: Job,
    walk: Walk,
    mediaId: string,
    replaced: boolean,
    changedIds: string[],
  ): Promise<Result<void, KestrelError>> {
    const placed = await keepingAlive(job.id, () => rt.planning.planOne(mediaId));
    if (isErr(placed)) {
      walk.unplaced.add(mediaId);
      return placed;
    }
    if (placed.value.changed) changedIds.push(mediaId);
    const variants = await keepingAlive(job.id, () =>
      replaced ? rt.originals.refresh(mediaId) : rt.runs.generate(mediaId),
    );
    if (isErr(variants)) return variants;
    if (state.quiesced) return ok(undefined);
    const unrendered = variants.value.some((v) => v.state === "error" || v.state === "failed");
    if (unrendered || (replaced && rt.originals.isRefused(mediaId))) walk.failed += 1;
    else walk.done += 1;
    return ok(undefined);
  }

  async function loopOnce(): Promise<Result<"more" | "done", KestrelError>> {
    const found = await db.findOne<Job>(JOBS, { id: state.currentJobId! });
    if (isErr(found)) return found;
    const job = found.value;
    if (!job) return ok("done");
    const walk = state.walk?.jobId === job.id ? state.walk : startWalk(job);
    state.walk = null;
    const { cursor } = walk.start;
    const keep = (place: Place): Promise<Result<Job, KestrelError>> =>
      db.updateOne<Job>(JOBS, job.id, { ...place, updatedAt: now() });
    const page = await library.scan(ELIGIBLE, { after: cursor === "" ? null : cursor, limit: config.chunk });
    if (isErr(page)) return page;
    const behind = await rt.originals.behind(page.value.items.map((media) => media.id));
    if (isErr(behind)) return behind;
    const replaced = new Set(behind.value);
    const changedIds: string[] = [];
    for (const media of page.value.items) {
      const handled = await walk.loop.handle(media.id, () =>
        syncOne(job, walk, media.id, replaced.has(media.id), changedIds),
      );
      if (isErr(handled) || state.quiesced) {
        rt.store.raiseVariantsChanged(changedIds);
        const rewound = await keep(walk.resume);
        if (isErr(rewound)) return rewound;
        return isErr(handled) ? handled : ok("more");
      }
      const progressed = await keep(
        walk.loop.undecided() ? walk.resume : { cursor, done: walk.done, failed: walk.failed },
      );
      if (isErr(progressed)) return progressed;
    }
    rt.store.raiseVariantsChanged(changedIds);
    const last = page.value.items.at(-1);
    if (page.value.next === null || last === undefined) {
      const ended = await walk.loop.end();
      if (isErr(ended)) return ended;
      const closed = await db.updateOne<Job>(JOBS, job.id, {
        done: walk.done,
        failed: walk.failed,
        cursor: page.value.next ?? last?.id ?? cursor,
        state: "done",
        error: null,
        reason: null,
        finishedAt: now(),
        updatedAt: now(),
      });
      return isErr(closed) ? closed : ok("done");
    }
    walk.start = { cursor: page.value.next, done: walk.done, failed: walk.failed };
    if (walk.loop.undecided()) state.walk = walk;
    else walk.resume = walk.start;
    const advanced = await keep(walk.resume);
    return isErr(advanced) ? advanced : ok("more");
  }

  async function recordJobFailure(failed: unknown): Promise<void> {
    const data = errorData(failed);
    if (state.currentJobId) {
      try {
        const marked = await db.updateOne<Job>(JOBS, state.currentJobId, {
          state: "error",
          error: data.error,
          reason: data.reason ?? null,
          updatedAt: now(),
        });
        if (isErr(marked))
          logger.error("images: could not record the sync job failure", {
            job: state.currentJobId,
            ...errorData(marked.error),
          });
      } catch (cause) {
        logger.error("images: could not record the sync job failure", { job: state.currentJobId, ...errorData(cause) });
      }
    }
    logger.error("images: sync job failed", { job: state.currentJobId, ...data });
  }

  function runLoop(): void {
    setImmediate(() => {
      void (async () => {
        if (state.stopRequested || rt.leases.stopping()) {
          state.loopActive = false;
          rt.leases.notifyIdle();
          return;
        }
        try {
          const outcome = await loopOnce();
          if (isErr(outcome)) await recordJobFailure(outcome.error);
          else if (outcome.value === "more" && !state.stopRequested && !rt.leases.stopping()) {
            runLoop();
            return;
          }
        } catch (cause) {
          await recordJobFailure(cause);
        }
        state.loopActive = false;
        rt.leases.notifyIdle();
      })();
    });
  }

  function startLoop(): void {
    if (state.loopActive || rt.leases.stopping()) return;
    state.loopActive = true;
    state.stopRequested = false;
    state.walk = null;
    runLoop();
  }

  async function currentJob(): Promise<Result<Job | null, KestrelError>> {
    if (!state.currentJobId) return ok(null);
    return db.findOne<Job>(JOBS, { id: state.currentJobId });
  }

  async function startSync(fromStart: boolean): Promise<Result<Job, KestrelError>> {
    const found = await currentJob();
    if (isErr(found)) return found;
    const job = found.value;
    if (job && job.state === "running" && now() - job.updatedAt < config.staleAfterMs) {
      return err(failure("CONFLICT", `images: sync job ${job.id} is running`));
    }
    let target: Job;
    if (job && job.state !== "done" && !fromStart) {
      const resumed = await db.updateOne<Job>(JOBS, job.id, { state: "running", updatedAt: now() });
      if (isErr(resumed)) return resumed;
      target = resumed.value;
    } else {
      const total = await library.count(ELIGIBLE);
      if (isErr(total)) return total;
      const created = await db.createOne<Job>(JOBS, {
        state: "running",
        total: total.value,
        done: 0,
        failed: 0,
        cursor: "",
        startedAt: now(),
        updatedAt: now(),
        finishedAt: null,
        error: null,
        reason: null,
      });
      if (isErr(created)) return created;
      target = created.value;
      state.currentJobId = target.id;
    }
    startLoop();
    return ok(target);
  }

  function beginSync(fromStart: boolean): Promise<Result<Job, KestrelError>> {
    if (rt.leases.stopping()) return Promise.resolve(rt.leases.shuttingDown());
    if (state.starting) return state.starting;
    const promise = rt.leases.tracked(
      startSync(fromStart).finally(() => {
        state.starting = null;
      }),
    );
    state.starting = promise;
    return promise;
  }

  async function detectAndStartSync(): Promise<void> {
    if (localStart || rt.leases.stopping()) return;
    const total = await library.count(ELIGIBLE);
    if (isErr(total)) {
      logger.error("images: could not check for a size-set shortfall", errorData(total.error));
      return;
    }
    if (total.value === 0) return;
    for (const size of state.effective) {
      const matching = await db.count(VARIANTS, { size: size.name, spec: spec(size) });
      if (isErr(matching)) {
        logger.error("images: could not check for a size-set shortfall", errorData(matching.error));
        return;
      }
      if (matching.value < total.value) {
        const started = await beginSync(false);
        if (isErr(started) && started.error.code !== "CONFLICT")
          logger.error(
            "images: the size set changed, but the sync job that places it could not start",
            errorData(started.error),
          );
        return;
      }
    }
  }

  async function resumeStalledJob(): Promise<Result<Job | null, KestrelError>> {
    const found = await currentJob();
    if (isErr(found)) return found;
    const job = found.value;
    if (!job || job.state === "done") return ok(null);
    if (job.state === "running" && now() - job.updatedAt < config.staleAfterMs) return ok(null);
    if (rt.leases.stopping()) return rt.leases.shuttingDown();
    const target = await db.updateOne<Job>(JOBS, job.id, { state: "running", updatedAt: now() });
    if (isErr(target)) return target;
    startLoop();
    return ok(target.value);
  }

  async function repair(): Promise<Result<Job | null, KestrelError>> {
    const at = now();
    const stale = at - config.staleAfterMs;
    const declared = { in: state.effective.map((size) => size.name) };
    const oldestFirst = { limit: REPAIR_SAMPLE, sort: { updatedAt: "asc" as const } };
    const cutOff = await db.findMany<ItemLease>(ITEMS, { writer: { ne: "" }, writerUntil: { lt: at } }, oldestFirst);
    if (isErr(cutOff)) return cutOff;
    const requested = await db.findMany<ItemLease>(
      ITEMS,
      { writer: "", request: { ne: "" }, updatedAt: { lt: stale } },
      oldestFirst,
    );
    if (isErr(requested)) return requested;
    const stalePending = await db.findMany<Variant>(
      VARIANTS,
      { state: "pending", size: declared, bytes: { gt: 0 }, updatedAt: { lt: stale } },
      oldestFirst,
    );
    if (isErr(stalePending)) return stalePending;
    const stalePlanned = await db.findMany<Variant>(
      VARIANTS,
      { state: "planned", size: declared, updatedAt: { lt: stale } },
      oldestFirst,
    );
    if (isErr(stalePlanned)) return stalePlanned;
    const failedOnce = await db.findMany<Variant>(
      VARIANTS,
      { state: "error", size: declared, updatedAt: { lt: stale } },
      oldestFirst,
    );
    if (isErr(failedOnce)) return failedOnce;
    const respecced: Variant[] = [];
    const syncing = await db.count(JOBS, { state: "running", updatedAt: { gte: stale } });
    if (isErr(syncing)) return syncing;
    for (const size of syncing.value === 0 ? state.effective : []) {
      if (respecced.length >= REPAIR_SAMPLE) break;
      const behind = await db.findMany<Variant>(
        VARIANTS,
        { size: size.name, spec: { ne: spec(size) }, updatedAt: { lt: stale } },
        { ...oldestFirst, limit: REPAIR_SAMPLE - respecced.length },
      );
      if (isErr(behind)) return behind;
      respecced.push(...behind.value.items);
    }
    const replaced = syncing.value === 0 ? await rt.originals.nextBehind() : ok({ ids: [], mixed: [] });
    if (isErr(replaced)) return replaced;
    const unstarted: string[] = [];
    const recent = await rt.store.eachMediaFile(
      { ...ELIGIBLE, createdSince: at - NEW_ITEM_WINDOW_MS },
      async (file) => {
        if (unstarted.length >= REPAIR_SAMPLE) return ok(undefined);
        const has = await db.count(VARIANTS, { mediaId: file.id });
        if (isErr(has)) return has;
        if (has.value === 0) unstarted.push(file.id);
        return ok(undefined);
      },
    );
    if (isErr(recent)) return recent;
    const mediaIdsOf = (rows: Array<{ mediaId: string }>): string[] => rows.map((row) => row.mediaId);
    const unfinished = [
      mediaIdsOf(cutOff.value.items),
      mediaIdsOf(requested.value.items),
      mediaIdsOf(stalePending.value.items),
      mediaIdsOf(stalePlanned.value.items),
      mediaIdsOf(failedOnce.value.items),
      mediaIdsOf(respecced),
      unstarted,
    ];
    const list = takeTurns([...unfinished, replaced.value.ids], REPAIR_SAMPLE);
    const toRepair = new Set(unfinished.flat());
    const showEarlier = new Set(replaced.value.ids);
    const moreMixed = replaced.value.mixed.length === REPAIR_SAMPLE;
    const passedOver = new Set(moreMixed ? mediaIdsOf(replaced.value.mixed).filter((id) => !showEarlier.has(id)) : []);
    const tried = new Set<string>();
    let refused: KestrelError | null = null;
    const loop = pictures((mediaId, error) =>
      logger.error(`images: repair pass could not place and render media/${mediaId}`, { mediaId, ...errorData(error) }),
    );
    for (const id of list) {
      if (rt.leases.stopping()) return rt.leases.shuttingDown();
      tried.add(id);
      const repaired = await loop.handle(id, async () => {
        const caughtUp = showEarlier.has(id) ? await rt.originals.refresh(id) : ok([]);
        if (isErr(caughtUp) || !toRepair.has(id)) return isErr(caughtUp) ? caughtUp : ok(undefined);
        const done = await rt.runs.repair(id);
        return isErr(done) ? done : ok(undefined);
      });
      if (!isErr(repaired)) continue;
      refused = repaired.error;
      break;
    }
    if (rt.leases.stopping()) return rt.leases.shuttingDown();
    const ended = refused === null ? await loop.end() : ok(undefined);
    if (isErr(ended)) return ended;
    for (const row of [
      ...stalePending.value.items,
      ...stalePlanned.value.items,
      ...failedOnce.value.items,
      ...respecced,
      ...replaced.value.mixed,
    ]) {
      if (!tried.has(row.mediaId) && !passedOver.has(row.mediaId)) continue;
      const passed = await db.updateMany<Variant>(
        VARIANTS,
        { id: row.id, state: row.state, updatedAt: row.updatedAt },
        { updatedAt: now() },
      );
      if (isErr(passed))
        logger.error(`images: repair pass could not move media/${row.mediaId} behind the rows still waiting`, {
          mediaId: row.mediaId,
          size: row.size,
          ...errorData(passed.error),
        });
    }
    const resumed = await resumeStalledJob();
    return refused === null || isErr(resumed) ? resumed : err(refused);
  }

  const startWork = (): void => {
    const detecting = rt.removal
      .removeRowsOfGoneItems()
      .then(
        (swept) => {
          if (isErr(swept))
            logger.error(
              "images: could not remove the variants of items that are no longer ready",
              errorData(swept.error),
            );
        },
        (cause: unknown) => {
          logger.error("images: could not remove the variants of items that are no longer ready", errorData(cause));
        },
      )
      .then(() => detectAndStartSync())
      .catch((cause: unknown) => {
        logger.error("images: could not check for a size-set shortfall", errorData(cause));
      });
    detections.add(detecting);
    void detecting.then(() => detections.delete(detecting));
  };

  const attach: Images["attach"] = (kestrel) => {
    if (!localStart) startWork();
    const { pipelines, triggers } = kestrel.describe();
    const running = (name: string): string[] =>
      pipelines.filter((p) => p.steps.some((s) => s.module === "images/default" && s.name === name)).map((p) => p.name);
    const { http, events, crons } = triggers;
    const triggered = new Set([...http, ...events, ...crons].map((trigger) => trigger.pipeline));
    if (!running("images.resume").some((name) => triggered.has(name))) {
      kestrel.warn?.({
        check: "resume-without-trigger",
        message:
          "no trigger runs images.resume; a render left waiting when the process stops, such as that of a saved crop, is not made up for until images.generate runs for its item again",
        hint: "run images.resume on a cron, such as */5 * * * *",
      });
    }
    if (config.publicCopy === undefined) {
      const offender = pipelines.find((p) =>
        p.steps.some((s) => s.module === "images/default" && s.name === "images.syncPublic"),
      );
      if (offender)
        throw new Error(
          `images/default: pipeline "${offender.name}" runs images.syncPublic, but publicCopy is not set`,
        );
      return;
    }
    if (running("images.serve").length === 0) {
      throw new Error(
        `images/default: publicCopy is set, but no pipeline runs images.serve – the public URL ${config.publicPath}/<id>/variants/<size>.<ext> must also resolve on this origin`,
      );
    }
  };

  const quiesce: Images["quiesce"] = () => {
    state.quiesced = true;
    state.slots.stop();
  };

  const close: Images["close"] = async () => {
    quiesce();
    state.closed = true;
    state.stopRequested = true;
    await Promise.allSettled([...calls]);
    await Promise.all([...detections]);
    await rt.leases.idle();
    await rt.leases.idlePlacing();
    await rt.leases.idleItems();
    await endRenders();
    const found = await currentJob();
    if (isErr(found)) {
      logger.error("images: could not read the sync job while shutting down", {
        job: state.currentJobId,
        ...errorData(found.error),
      });
      return;
    }
    if (found.value && found.value.state === "running") {
      const paused = await db.updateOne<Job>(JOBS, found.value.id, { state: "paused", updatedAt: now() });
      if (isErr(paused))
        logger.error("images: could not pause the sync job while shutting down", {
          job: found.value.id,
          ...errorData(paused.error),
        });
    }
  };

  return { currentJob, beginSync, detectAndStartSync, repair, attach, quiesce, close };
}
