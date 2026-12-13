import type { Config, Images, ImagesDeps } from "./types.ts";
import { Runtime } from "./runtime.ts";
import { prepareEnv } from "./setup.ts";
import { DEFAULT_LIMIT_INPUT_PIXELS } from "./generate.ts";

export { COLLECTIONS, FRAMING, HIDDEN, ITEMS, JOBS, PRUNED, PRUNED_SCHEMA, RETIRED, RETIRED_SCHEMA, SIZES, VARIANTS, VARIANTS_SCHEMA } from "./collections.ts";
export { DEFAULT_MAX_ATTEMPTS, DEFAULT_RENDER_TIMEOUT_MS } from "./helpers.ts";
export type { Config, VariantState, Variant, Retired, Pruned, Hidden, FramingRow, ItemLease, Job, FailedVariant, VariantCounts, ImagesStatus, VariantBlob, RetiredFailures, PublicSync, Images } from "./types.ts";

export { DEFAULT_LIMIT_INPUT_PIXELS };

export async function createImages(config: Config, deps: ImagesDeps, now: () => number = Date.now): Promise<Images> {
  const rt = new Runtime(await prepareEnv(config, deps, now));

  Object.defineProperty(rt.engine.api, IDLE_HOOK, { value: rt.engine.settleBackground, enumerable: false });

  return rt.engine.api;
}

const IDLE_HOOK: unique symbol = Symbol("images.idleHook");

interface WithIdleHook {
  [IDLE_HOOK]?: () => Promise<void>;
}

export function whenIdle(images: Images): Promise<void> {
  const hook = (images as Images & WithIdleHook)[IDLE_HOOK];
  return hook ? hook() : Promise.resolve();
}
