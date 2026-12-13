import type { Runtime } from "./runtime.ts";
import type { Images } from "./types.ts";

export function createEngine(rt: Runtime) {
  const { state } = rt;
  const { placingQueue, itemTails, detections } = state;

  const api: Images = { register: rt.admin.register, sizes: rt.admin.sizes, exists: rt.admin.exists, plan: rt.planning.planIds, generate: rt.planning.generate, sync: rt.admin.sync, resume: rt.admin.resume, retryFailed: rt.admin.retryFailed, prune: rt.admin.prune, status: rt.admin.status, remove: rt.admin.remove, variantsOf: rt.store.variantsOf, variantCounts: rt.store.variantCounts, read: rt.serving.read, exportTo: rt.serving.exportTo, publicPath: rt.serving.publicPath, publicCopyEnabled: rt.serving.publicCopyEnabled, syncPublic: rt.publicCopy.syncPublic, hide: rt.publicCopy.hide, show: rt.publicCopy.show, hidden: rt.store.hiddenAmong, setFraming: rt.admin.setFraming, framingsOf: rt.store.framingsOf, attach: rt.sync.attach, close: rt.sync.close };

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
