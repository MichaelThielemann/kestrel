import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { Images, ItemLease, Job, Variant } from "./types.ts";
import { errorMessage, NEW_ITEM_WINDOW_MS, REPAIR_SAMPLE, takeTurns } from "./helpers.ts";
import { ITEMS, JOBS, VARIANTS } from "./collections.ts";
import { ELIGIBLE } from "./generate.ts";
import { spec } from "./sizes.ts";

export function createSync(rt: Runtime) {
  const { config, db, logger, library, now, endRenders } = rt.env;
  const { state } = rt;
  const { calls, detections } = state;

  async function keepingAlive<T>(jobId: string, work: () => Promise<T>): Promise<T> {
    const beat = setInterval(() => {
      db.updateOne<Job>(JOBS, jobId, { updatedAt: now() }).then(
        (kept) => {
          if (isErr(kept)) logger.error("images: could not mark the sync job as running", { job: jobId, error: kept.error.message });
        },
        (cause: unknown) => {
          logger.error("images: could not mark the sync job as running", { job: jobId, error: errorMessage(cause) });
        },
      );
    }, config.staleAfterMs / 3);
    try {
      return await work();
    } finally {
      clearInterval(beat);
    }
  }

  async function loopOnce(): Promise<Result<"more" | "done", KestrelError>> {
    const found = await db.findOne<Job>(JOBS, { id: state.currentJobId! });
    if (isErr(found)) return found;
    const job = found.value;
    if (!job) return ok("done");
    const page = await library.scan(ELIGIBLE, { after: job.cursor === "" ? null : job.cursor, limit: config.chunk });
    if (isErr(page)) return page;
    if (page.value.items.length === 0) {
      const closedJob = await db.updateOne<Job>(JOBS, job.id, { state: "done", error: null, reason: null, finishedAt: now(), updatedAt: now() });
      if (isErr(closedJob)) return closedJob;
      return ok("done");
    }
    let done = job.done;
    let failed = job.failed;
    const changedIds: string[] = [];
    for (const media of page.value.items) {
      let itemFailed = false;
      const placed = await keepingAlive(job.id, () => rt.planning.planOne(media.id));
      if (isErr(placed)) {
        if (causedOutsideEntry(placed.error)) {
          rt.store.raiseVariantsChanged(changedIds);
          return placed;
        }
        logger.error(`images: sync job skipped media/${media.id}, it could not be placed`, { mediaId: media.id, error: placed.error.message });
        itemFailed = true;
      } else {
        if (placed.value.changed) changedIds.push(media.id);
        const variants = await keepingAlive(job.id, () => rt.runs.generate(media.id));
        if (state.quiesced) {
          rt.store.raiseVariantsChanged(changedIds);
          const rewound = await db.updateOne<Job>(JOBS, job.id, { done: job.done, failed: job.failed, updatedAt: now() });
          return isErr(rewound) ? rewound : ok("more");
        }
        if (isErr(variants)) {
          if (causedOutsideEntry(variants.error)) {
            rt.store.raiseVariantsChanged(changedIds);
            return variants;
          }
          logger.error(`images: sync job skipped media/${media.id}, it could not be rendered`, { mediaId: media.id, error: variants.error.message });
          itemFailed = true;
        } else if (variants.value.some((v) => v.state === "error" || v.state === "failed")) {
          itemFailed = true;
        }
      }
      if (itemFailed) failed += 1;
      else done += 1;
      const progressed = await db.updateOne<Job>(JOBS, job.id, { done, failed, updatedAt: now() });
      if (isErr(progressed)) return progressed;
    }
    rt.store.raiseVariantsChanged(changedIds);
    const cursor = page.value.next ?? page.value.items[page.value.items.length - 1]!.id;
    const finished = page.value.next === null;
    const advanced = await db.updateOne<Job>(JOBS, job.id, finished ? { done, failed, cursor, state: "done", error: null, reason: null, finishedAt: now(), updatedAt: now() } : { done, failed, cursor, updatedAt: now() });
    if (isErr(advanced)) return advanced;
    return ok(finished ? "done" : "more");
  }

  async function recordJobFailure(message: string, details: Readonly<Record<string, unknown>> = {}): Promise<void> {
    const reason = typeof details.reason === "string" ? details.reason : null;
    if (state.currentJobId) {
      try {
        const marked = await db.updateOne<Job>(JOBS, state.currentJobId, { state: "error", error: message, reason, updatedAt: now() });
        if (isErr(marked)) logger.error("images: could not record the sync job failure", { job: state.currentJobId, error: marked.error.message });
      } catch (cause) {
        logger.error("images: could not record the sync job failure", { job: state.currentJobId, error: errorMessage(cause) });
      }
    }
    logger.error("images: sync job failed", { error: message, reason });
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
          if (isErr(outcome)) await recordJobFailure(outcome.error.message, outcome.error.details);
          else if (outcome.value === "more" && !state.stopRequested && !rt.leases.stopping()) {
            runLoop();
            return;
          }
        } catch (cause) {
          await recordJobFailure(errorMessage(cause));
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
      const created = await db.createOne<Job>(JOBS, { state: "running", total: total.value, done: 0, failed: 0, cursor: "", startedAt: now(), updatedAt: now(), finishedAt: null, error: null, reason: null });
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
    if (rt.leases.stopping()) return;
    const total = await library.count(ELIGIBLE);
    if (isErr(total)) {
      logger.error("images: could not check for a size-set shortfall", { error: total.error.message });
      return;
    }
    if (total.value === 0) return;
    for (const size of state.effective) {
      const matching = await db.count(VARIANTS, { size: size.name, spec: spec(size) });
      if (isErr(matching)) {
        logger.error("images: could not check for a size-set shortfall", { error: matching.error.message });
        return;
      }
      if (matching.value < total.value) {
        const started = await beginSync(false);
        if (isErr(started) && started.error.code !== "CONFLICT") logger.error("images: the size set changed, but the sync job that places it could not start", { error: started.error.message });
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
    const requested = await db.findMany<ItemLease>(ITEMS, { writer: "", request: { ne: "" }, updatedAt: { lt: stale } }, oldestFirst);
    if (isErr(requested)) return requested;
    const stalePending = await db.findMany<Variant>(VARIANTS, { state: "pending", size: declared, bytes: { gt: 0 }, updatedAt: { lt: stale } }, oldestFirst);
    if (isErr(stalePending)) return stalePending;
    const stalePlanned = await db.findMany<Variant>(VARIANTS, { state: "planned", size: declared, updatedAt: { lt: stale } }, oldestFirst);
    if (isErr(stalePlanned)) return stalePlanned;
    const failedOnce = await db.findMany<Variant>(VARIANTS, { state: "error", size: declared, updatedAt: { lt: stale } }, oldestFirst);
    if (isErr(failedOnce)) return failedOnce;
    const respecced: Variant[] = [];
    const syncing = await db.count(JOBS, { state: "running", updatedAt: { gte: stale } });
    if (isErr(syncing)) return syncing;
    for (const size of syncing.value === 0 ? state.effective : []) {
      if (respecced.length >= REPAIR_SAMPLE) break;
      const behind = await db.findMany<Variant>(VARIANTS, { size: size.name, spec: { ne: spec(size) }, updatedAt: { lt: stale } }, { ...oldestFirst, limit: REPAIR_SAMPLE - respecced.length });
      if (isErr(behind)) return behind;
      respecced.push(...behind.value.items);
    }
    const unstarted: string[] = [];
    const recent = await rt.store.eachMediaFile({ ...ELIGIBLE, createdSince: at - NEW_ITEM_WINDOW_MS }, async (file) => {
      if (unstarted.length >= REPAIR_SAMPLE) return ok(undefined);
      const has = await db.count(VARIANTS, { mediaId: file.id });
      if (isErr(has)) return has;
      if (has.value === 0) unstarted.push(file.id);
      return ok(undefined);
    });
    if (isErr(recent)) return recent;
    const mediaIdsOf = (rows: Array<{ mediaId: string }>): string[] => rows.map((row) => row.mediaId);
    const list = takeTurns([mediaIdsOf(cutOff.value.items), mediaIdsOf(requested.value.items), mediaIdsOf(stalePending.value.items), mediaIdsOf(stalePlanned.value.items), mediaIdsOf(failedOnce.value.items), mediaIdsOf(respecced), unstarted], REPAIR_SAMPLE);
    const tried = new Set<string>();
    let refused: KestrelError | null = null;
    for (const id of list) {
      if (rt.leases.stopping()) return rt.leases.shuttingDown();
      tried.add(id);
      const repaired = await rt.runs.repair(id);
      if (!isErr(repaired)) continue;
      if (causedOutsideEntry(repaired.error)) {
        refused = repaired.error;
        break;
      }
      logger.error(`images: repair pass could not place and render media/${id}`, { mediaId: id, error: repaired.error.message });
    }
    if (rt.leases.stopping()) return rt.leases.shuttingDown();
    for (const row of [...stalePending.value.items, ...stalePlanned.value.items, ...failedOnce.value.items, ...respecced]) {
      if (!tried.has(row.mediaId)) continue;
      const passed = await db.updateMany<Variant>(VARIANTS, { id: row.id, state: row.state, updatedAt: row.updatedAt }, { updatedAt: now() });
      if (isErr(passed)) logger.error(`images: repair pass could not move media/${row.mediaId} behind the rows still waiting`, { mediaId: row.mediaId, size: row.size, error: passed.error.message });
    }
    const resumed = await resumeStalledJob();
    return refused === null || isErr(resumed) ? resumed : err(refused);
  }

  const attach: Images["attach"] = (kestrel) => {
    const detecting = rt.removal.removeRowsOfGoneItems()
      .then(
        (swept) => {
          if (isErr(swept)) logger.error("images: could not remove the variants of items that are no longer ready", { error: swept.error.message });
        },
        (cause: unknown) => {
          logger.error("images: could not remove the variants of items that are no longer ready", { error: errorMessage(cause) });
        },
      )
      .then(() => detectAndStartSync())
      .catch((cause: unknown) => {
        logger.error("images: could not check for a size-set shortfall", { error: errorMessage(cause) });
      });
    detections.add(detecting);
    void detecting.then(() => detections.delete(detecting));
    const { pipelines, triggers } = kestrel.describe();
    const running = (name: string): string[] => pipelines.filter((p) => p.steps.some((s) => s.module === "images/default" && s.name === name)).map((p) => p.name);
    const { http, events, crons } = triggers;
    const triggered = new Set([...http, ...events, ...crons].map((trigger) => trigger.pipeline));
    if (!running("images.resume").some((name) => triggered.has(name))) {
      kestrel.warn?.({
        check: "resume-without-trigger",
        message: "no trigger runs images.resume; a render left waiting when the process stops, such as that of a saved crop, is not made up for until images.generate runs for its item again. Run images.resume from a cron trigger every few minutes",
      });
    }
    if (config.publicCopy === undefined) {
      const offender = pipelines.find((p) => p.steps.some((s) => s.module === "images/default" && s.name === "images.syncPublic"));
      if (offender) throw new Error(`images/default: pipeline "${offender.name}" runs images.syncPublic, but publicCopy is not set`);
      return;
    }
    if (running("images.serve").length === 0) {
      throw new Error(`images/default: publicCopy is set, but no pipeline runs images.serve – the public URL ${config.publicPath}/<id>/variants/<size>.<ext> must also resolve on this origin`);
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
      logger.error("images: could not read the sync job while shutting down", { job: state.currentJobId, error: found.error.message });
      return;
    }
    if (found.value && found.value.state === "running") {
      const paused = await db.updateOne<Job>(JOBS, found.value.id, { state: "paused", updatedAt: now() });
      if (isErr(paused)) logger.error("images: could not pause the sync job while shutting down", { job: found.value.id, error: paused.error.message });
    }
  };

  return { currentJob, beginSync, detectAndStartSync, repair, attach, quiesce, close };
}
