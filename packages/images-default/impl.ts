import { isErr } from "@michaelthielemann/kestrel/result";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import type { Config, Images, ImagesDeps } from "./types.ts";
import { Runtime } from "./runtime.ts";
import { prepareEnv } from "./setup.ts";
import { DEFAULT_LIMIT_INPUT_PIXELS } from "./generate.ts";

export {
  COLLECTIONS,
  FRAMING,
  HIDDEN,
  ITEMS,
  JOBS,
  PRUNED,
  PRUNED_SCHEMA,
  RETIRED,
  RETIRED_SCHEMA,
  SIZES,
  VARIANTS,
  VARIANTS_SCHEMA,
} from "./collections.ts";
export { IMAGE_FAILURE_CODES, type ImageFailureCode } from "./failureCodes.ts";
export { DEFAULT_MAX_ATTEMPTS, DEFAULT_RENDER_TIMEOUT_MS } from "./helpers.ts";
export type { FramingRefit } from "./refit.ts";
export type { StampedFramingView } from "./framed.ts";
export type {
  Config,
  VariantState,
  Variant,
  Retired,
  Pruned,
  Hidden,
  FramingRow,
  ItemLease,
  Job,
  FailedVariant,
  VariantCounts,
  ImagesStatus,
  VariantBlob,
  RetiredFailures,
  PublicSync,
  RunOptions,
  Images,
} from "./types.ts";

export { DEFAULT_LIMIT_INPUT_PIXELS };
export { DEFAULT_DECODE_ONCE_MAX_BYTES } from "./session.ts";
export { DEFAULT_RENDER_CONCURRENCY } from "./slots.ts";

export async function createImages(config: Config, deps: ImagesDeps, now: () => number = Date.now): Promise<Images> {
  const rt = new Runtime(await prepareEnv(config, deps, now));

  const api: Images = {
    register: rt.admin.register,
    sizes: rt.admin.sizes,
    exists: rt.admin.exists,
    plan: rt.planning.planIds,
    generate: rt.runs.generate,
    refresh: async (mediaId, options = {}) => {
      const refit = await rt.admin.reframe(mediaId);
      if (isErr(refit)) return refit;
      if (refit.value !== null) {
        const { limited, removed } = refit.value;
        logWarn(
          deps.logger,
          `images: the new original of media/${mediaId} does not match the shape of stored crops, so they were narrowed (${limited.join(", ") || "none"}) or removed (${removed.join(", ") || "none"}); the earlier rectangles are not kept`,
          {
            mediaId,
            limited,
            removed,
            hint: "add images.reframe behind media.replace, so that the answer of the replacement names them, or check the crops of the item in the media library",
          },
        );
        options.reframed?.(refit.value);
      }
      return rt.runs.refresh(mediaId, options);
    },
    reframe: rt.admin.reframe,
    sync: rt.admin.sync,
    resume: rt.admin.resume,
    retryFailed: rt.admin.retryFailed,
    prune: rt.admin.prune,
    status: rt.admin.status,
    remove: rt.admin.remove,
    variantsOf: rt.store.variantsOf,
    variantCounts: rt.store.variantCounts,
    picturesOf: rt.serving.picturesOf,
    read: rt.serving.read,
    exportTo: rt.serving.exportTo,
    publicPath: rt.serving.publicPath,
    publicCopyEnabled: rt.serving.publicCopyEnabled,
    syncPublic: rt.publicCopy.syncPublic,
    hide: rt.publicCopy.hide,
    show: rt.publicCopy.show,
    hidden: rt.store.hiddenAmong,
    setFraming: rt.admin.setFraming,
    framingsOf: (mediaIds) => rt.store.framingsOf(mediaIds),
    attach: rt.sync.attach,
    quiesce: rt.sync.quiesce,
    close: rt.sync.close,
  };

  Object.defineProperty(api, IDLE_HOOK, { value: rt.leases.settleBackground, enumerable: false });

  return api;
}

const IDLE_HOOK: unique symbol = Symbol("images.idleHook");

interface WithIdleHook {
  [IDLE_HOOK]?: () => Promise<void>;
}

export function whenIdle(images: Images): Promise<void> {
  const hook = (images as Images & WithIdleHook)[IDLE_HOOK];
  return hook ? hook() : Promise.resolve();
}
