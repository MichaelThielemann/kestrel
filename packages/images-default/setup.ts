import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { countWrites } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import type { Schema } from "@michaelthielemann/kestrel-contracts/persistence2";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok } from "@michaelthielemann/kestrel/result";
import type { Config, ImagesDeps, Job } from "./types.ts";
import type { Env, State } from "./env.ts";
import { DEFAULT_MAX_ATTEMPTS, errorMessage, publicTreeOf } from "./helpers.ts";
import {
  FRAMING,
  HIDDEN,
  ITEMS,
  JOBS,
  PRUNED,
  PRUNED_SCHEMA,
  RETIRED,
  RETIRED_SCHEMA,
  SIZES,
  VARIANT_INDEXES,
  VARIANTS,
  VARIANTS_SCHEMA,
} from "./collections.ts";
import { render } from "./generate.ts";
import { orientedOriginalDimensions } from "./plan.ts";
import { createSessions, decodePixels, DEFAULT_DECODE_ONCE_MAX_BYTES } from "./session.ts";
import { DEFAULT_SIZES, mergeSizes, type Size } from "./sizes.ts";
import { createSlots, DEFAULT_RENDER_CONCURRENCY } from "./slots.ts";

type Renders = Pick<Env, "openSession" | "readHeader" | "endRenders">;

async function prepareRenders(config: Config, deps: ImagesDeps): Promise<Renders> {
  const decodeOnceMaxBytes = config.decodeOnceMaxBytes ?? DEFAULT_DECODE_ONCE_MAX_BYTES;
  if (config.isolation?.process !== true) {
    return {
      openSession: createSessions(
        deps.render ?? render,
        deps.render === undefined ? (deps.decode ?? decodePixels) : null,
        decodeOnceMaxBytes,
      ),
      readHeader: async (_mediaId, original) => ok(await orientedOriginalDimensions(original, config.limitInputPixels)),
      endRenders: async () => {},
    };
  }
  if (deps.render !== undefined || deps.decode !== undefined)
    throw new Error(
      "images/default: isolation.process renders with the module's own renderer; a renderer or decoder passed in cannot run in another process",
    );
  const { startRenderProcesses } = await import("./renderProcess.ts");
  const { memoryLimitMb } = config.isolation;
  const processes = await startRenderProcesses({
    decodeOnceMaxBytes,
    headerLimitMs: config.renderTimeoutMs,
    ...(memoryLimitMb === undefined ? {} : { memoryLimitMb }),
    ...(deps.renderFile === undefined ? {} : { file: deps.renderFile }),
  });
  return {
    openSession: processes.open,
    readHeader: async (mediaId, original) => {
      try {
        return ok(await processes.header(original, config.limitInputPixels));
      } catch (cause) {
        return err(
          failure("INTERNAL", `images: the header of media/${mediaId} could not be read: ${errorMessage(cause)}`, {
            cause,
          }),
        );
      }
    },
    endRenders: processes.close,
  };
}

export async function prepareEnv(
  config: Config,
  deps: ImagesDeps,
  now: () => number,
): Promise<{ env: Env; state: State }> {
  sharp.cache(false);
  const { db, logger } = deps;
  const { blobs, writes } = countWrites(deps.blobs);
  const library = deps.media;
  const bus = deps.events;
  const slots = createSlots(
    config.renderConcurrency ?? DEFAULT_RENDER_CONCURRENCY,
    config.renderTimeoutMs,
    (mediaId) => {
      logger.error(
        `images: a render of media/${mediaId} still runs ${config.renderTimeoutMs}ms after it was given up; its slot is free again, so one more picture than renderConcurrency allows can be in memory`,
        { mediaId },
      );
    },
  );

  const collections: Array<[string, Schema]> = [
    [
      SIZES,
      {
        name: "string",
        width: "number",
        height: "number",
        fit: "string",
        format: "string",
        quality: "number",
        source: "string",
        updatedAt: "number",
      },
    ],
    [VARIANTS, VARIANTS_SCHEMA],
    [
      JOBS,
      {
        state: "string",
        total: "number",
        done: "number",
        failed: "number",
        cursor: "string",
        startedAt: "number",
        updatedAt: "number",
        finishedAt: "json",
        error: "json",
        reason: "json",
      },
    ],
    [RETIRED, RETIRED_SCHEMA],
    [PRUNED, PRUNED_SCHEMA],
    [HIDDEN, { mediaId: { type: "string", unique: true }, hidden: "boolean", version: "number", updatedAt: "number" }],
    [
      FRAMING,
      {
        mediaId: { type: "string", unique: true },
        focus: "json",
        crops: "json",
        width: "number",
        height: "number",
        updatedAt: "number",
        originalHash: "string",
      },
    ],
    [
      ITEMS,
      {
        mediaId: { type: "string", unique: true },
        writer: "string",
        writerUntil: "number",
        request: "string",
        redo: "boolean",
        updatedAt: "number",
      },
    ],
  ];
  for (const [collection, schema] of collections) {
    const prepared = await db.ensureCollection(
      collection,
      schema,
      collection === VARIANTS ? { indexes: VARIANT_INDEXES } : undefined,
    );
    if (isErr(prepared))
      throw new Error(`images/default: cannot prepare collection "${collection}": ${prepared.error.message}`);
  }

  for (const collection of [VARIANTS, RETIRED]) {
    const unslotted = await db.count(collection, { slot: { eq: null } });
    if (isErr(unslotted)) throw new Error(`images/default: cannot check "${collection}": ${unslotted.error.message}`);
    if (unslotted.value > 0) {
      throw new Error(
        `images/default: ${unslotted.value} row(s) in "${collection}" have no slot – they were written before 6.0.0 and this version does not read them; convert them with the storage migration images-default:variant-slots: set storageMigrations: "apply", or run \`kestrel upgrade migrate --db <file> --blobs-dir <dir>\` on a copy of the data`,
      );
    }
  }

  const baseSizes: Size[] = config.sizes ?? DEFAULT_SIZES;
  const baseSource: "default" | "config" = config.sizes ? "config" : "default";
  const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  const staleSizeRows = await db.deleteMany(SIZES, {});
  if (isErr(staleSizeRows))
    throw new Error(`images/default: cannot drop persisted size rows: ${staleSizeRows.error.message}`);
  if (staleSizeRows.value > 0)
    logger.info(
      `images/default: dropped ${staleSizeRows.value} persisted size rows, sizes are rebuilt from config and images.register`,
    );

  if (config.publicCopy !== undefined) {
    const tree = publicTreeOf(config);
    if (tree.startsWith(config.prefix) || config.prefix.startsWith(tree)) {
      throw new Error(
        `images/default: publicCopy tree "${tree}" and prefix "${config.prefix}" overlap – the public copies must not share a prefix with the stored files`,
      );
    }
  }

  const initialSizes = mergeSizes(baseSizes, baseSource, []);
  if (isErr(initialSizes)) throw new Error(`images/default: ${initialSizes.error.message}`);

  const latestJob = await db.findMany<Job>(JOBS, {}, { sort: { startedAt: "desc" }, limit: 1 });
  if (isErr(latestJob)) throw new Error(`images/default: cannot read the sync job: ${latestJob.error.message}`);

  const renders = await prepareRenders(config, deps);

  return {
    env: {
      config,
      blobs,
      writes,
      db,
      logger,
      library,
      views: deps.views,
      ...renders,
      bus,
      now,
      localStart: deps.localStart === true,
      baseSizes,
      baseSource,
      maxAttempts,
      writerId: randomUUID(),
    },
    state: {
      effective: initialSizes.value,
      registrySeen: false,
      quiesced: false,
      closed: false,
      currentJobId: latestJob.value.items[0]?.id ?? null,
      loopActive: false,
      walk: null,
      stopRequested: false,
      idleWaiters: [],
      claims: 0,
      starting: null,
      placingQueue: new Set<Promise<void>>(),
      calls: new Set<Promise<unknown>>(),
      itemTails: new Map<string, Promise<void>>(),
      detections: new Set<Promise<void>>(),
      slots,
      waitingRuns: new Map(),
      removing: new Map<string, number>(),
    },
  };
}
