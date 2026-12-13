import { isErr } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { Images, Job } from "./types.ts";
import { errorMessage } from "./helpers.ts";
import { JOBS } from "./collections.ts";

export function createEngine(rt: Runtime) {
  const { config, db, logger, now } = rt.env;
  const { state } = rt;
  const { placingQueue, calls, itemTails, detections } = state;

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
      .then(() => rt.sync.detectAndStartSync())
      .catch((cause: unknown) => {
        logger.error("images: could not check for a size-set shortfall", { error: errorMessage(cause) });
      });
    detections.add(detecting);
    void detecting.then(() => detections.delete(detecting));
    const pipelines = kestrel.describe().pipelines;
    const runs = (name: string): boolean => pipelines.some((p) => p.steps.some((s) => s.module === "images/default" && s.name === name));
    if (config.publicCopy === undefined) {
      const offender = pipelines.find((p) => p.steps.some((s) => s.module === "images/default" && s.name === "images.syncPublic"));
      if (offender) throw new Error(`images/default: pipeline "${offender.name}" runs images.syncPublic, but publicCopy is not set`);
      return;
    }
    if (!runs("images.serve")) {
      throw new Error(`images/default: publicCopy is set, but no pipeline runs images.serve – the public URL ${config.publicPath}/<id>/variants/<size>.<ext> must also resolve on this origin`);
    }
  };

  const close: Images["close"] = async () => {
    state.closed = true;
    state.stopRequested = true;
    await Promise.allSettled([...calls]);
    await Promise.all([...detections]);
    await rt.leases.idle();
    await rt.leases.idlePlacing();
    await rt.leases.idleItems();
    const found = await rt.sync.currentJob();
    if (isErr(found)) {
      logger.error("images: could not read the sync job while shutting down", { job: state.currentJobId, error: found.error.message });
      return;
    }
    if (found.value && found.value.state === "running") {
      const paused = await db.updateOne<Job>(JOBS, found.value.id, { state: "paused", updatedAt: now() });
      if (isErr(paused)) logger.error("images: could not pause the sync job while shutting down", { job: found.value.id, error: paused.error.message });
    }
  };

  const api: Images = { register: rt.admin.register, sizes: rt.admin.sizes, exists: rt.admin.exists, plan: rt.planning.planIds, generate: rt.planning.generate, sync: rt.admin.sync, resume: rt.admin.resume, retryFailed: rt.admin.retryFailed, prune: rt.admin.prune, status: rt.admin.status, remove: rt.admin.remove, variantsOf: rt.store.variantsOf, variantCounts: rt.store.variantCounts, read: rt.serving.read, exportTo: rt.serving.exportTo, publicPath: rt.serving.publicPath, publicCopyEnabled: rt.serving.publicCopyEnabled, syncPublic: rt.publicCopy.syncPublic, hide: rt.publicCopy.hide, show: rt.publicCopy.show, hidden: rt.store.hiddenAmong, setFraming: rt.admin.setFraming, framingsOf: rt.store.framingsOf, attach, close };

  async function settleBackground(): Promise<void> {
    for (;;) {
      await Promise.all([...detections]);
      await rt.leases.idle();
      await rt.leases.idlePlacing();
      await rt.leases.idleItems();
      if (detections.size === 0 && !state.loopActive && placingQueue.size === 0 && itemTails.size === 0) return;
    }
  }

  return { api, settleBackground };
}
