import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { countWrites } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { isErr } from "@michaelthielemann/kestrel-contracts/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Config } from "./types.ts";
import type { Env, State } from "./env.ts";
import {
  COLLECTION,
  DAY_MS,
  DEFAULT_TRASH_RETENTION_DAYS,
  FOLDERS,
  ITEMS_SCHEMA,
  LEGACY_KEYS,
  LEGACY_KEYS_SCHEMA,
} from "./constants.ts";

export async function prepareEnv(
  config: Config,
  blobs: Blobstore,
  db: Persistence,
  logger: Logger,
  now: () => number,
  localStart: boolean,
): Promise<{ env: Env; state: State }> {
  const items = await db.ensureCollection(COLLECTION, ITEMS_SCHEMA);
  if (isErr(items)) throw new Error(`media/default: cannot prepare collection "${COLLECTION}": ${items.error.message}`);
  const folders = await db.ensureCollection(FOLDERS, { path: "string", createdAt: "number" });
  if (isErr(folders))
    throw new Error(`media/default: cannot prepare collection "${FOLDERS}": ${folders.error.message}`);
  const legacy = await db.ensureCollection(LEGACY_KEYS, LEGACY_KEYS_SCHEMA);
  if (isErr(legacy))
    throw new Error(`media/default: cannot prepare collection "${LEGACY_KEYS}": ${legacy.error.message}`);
  const backfilled = await db.updateMany(COLLECTION, { status: { eq: null } }, { status: "ready" });
  if (isErr(backfilled))
    throw new Error(`media/default: cannot backfill the status of "${COLLECTION}": ${backfilled.error.message}`);

  return {
    env: {
      config,
      ...countWrites(blobs),
      db,
      logger,
      now,
      localStart,
      fallbackLocale: config.defaultLocale ?? config.locales[0] ?? "",
      retentionMs: (config.trashRetentionDays ?? DEFAULT_TRASH_RETENTION_DAYS) * DAY_MS,
    },
    state: { sanitizedRuns: new Set<string>() },
  };
}
