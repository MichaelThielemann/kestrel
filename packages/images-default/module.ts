import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/authn";
import type {} from "@michaelthielemann/kestrel-contracts/transferContext";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { IMAGES } from "@michaelthielemann/kestrel-contracts/images";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { ownedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.owned";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { binaryResult, first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { attachedOf } from "./attached.ts";
import type { FramingView, StampedFramingView } from "./framed.ts";
import type { FramingRefit } from "./refit.ts";
import { DEFAULT_LIMIT_INPUT_PIXELS, eligible } from "./generate.ts";
import { DEFAULT_DECODE_ONCE_MAX_BYTES } from "./session.ts";
import { DEFAULT_RENDER_CONCURRENCY } from "./slots.ts";
import { guardStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { storage } from "./storage.ts";
import {
  COLLECTIONS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RENDER_TIMEOUT_MS,
  createImages,
  type Images,
  type RunOptions,
  type Variant,
  type VariantCounts,
} from "./impl.ts";
import { IMAGE_FAILURE_CODES, type ImageFailureCode } from "./failureCodes.ts";
import { IMAGES_INSTANCE_STATE } from "./instanceState.ts";
import { sizeSchema } from "./sizes.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { refusedSentFields } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import "@michaelthielemann/kestrel-contracts/keptFields";

export const configSchema = z
  .object({
    sizes: z.array(sizeSchema).optional(),
    prefix: z
      .string()
      .regex(/^([A-Za-z0-9._-]+\/)+$/, 'prefix must be one or more "<segment>/" parts, e.g. "media-variants/"')
      .default("media-variants/"),
    publicPath: z
      .string()
      .regex(
        /^(\/[A-Za-z0-9._-]+)+$/,
        'publicPath must be "/" followed by path segments, without a trailing "/", e.g. "/media"',
      )
      .default("/media"),
    publicCopy: z
      .object({
        prefix: z
          .string()
          .regex(
            /^([A-Za-z0-9._-]+\/)*$/,
            'publicCopy.prefix must be "" or one or more "<segment>/" parts, e.g. "site/"',
          ),
      })
      .strict()
      .optional(),
    chunk: z.number().int().min(1).max(500).default(20),
    staleAfterMs: z.number().int().positive().default(60000),
    maxAttempts: z.number().int().positive().default(DEFAULT_MAX_ATTEMPTS),
    renderTimeoutMs: z.number().int().positive().default(DEFAULT_RENDER_TIMEOUT_MS),
    limitInputPixels: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_LIMIT_INPUT_PIXELS)
      .describe(
        "The most pixels (width times height) an original may have for images-default to decode it; a larger original cannot be decoded and its variants fail",
      ),
    decodeOnceMaxBytes: z
      .number()
      .int()
      .min(0)
      .default(DEFAULT_DECODE_ONCE_MAX_BYTES)
      .describe(
        "The most bytes images-default reserves over all running renders for decoding an original once instead of once per size: width x height x channels, twice that for a progressive or EXIF-turned picture; a picture that does not fit is read per size, and 0 reads every picture per size",
      ),
    renderConcurrency: z
      .number()
      .int()
      .min(1)
      .max(16)
      .default(DEFAULT_RENDER_CONCURRENCY)
      .describe(
        "The most pictures one process renders at the same time, over uploads, saved crops, the sync job and images.resume; each one needs memory for its original and its decoded pixels",
      ),
    isolation: z
      .object({
        process: z
          .boolean()
          .describe(
            "Whether pictures are read and rendered in a process of their own, so that a crash of the image library ends that process and not the server",
          ),
        memoryLimitMb: z
          .number()
          .int()
          .min(128)
          .optional()
          .describe(
            "The most resident memory a render process may use, in MB; one that goes over it ends, and its render counts as a failed attempt",
          ),
      })
      .strict()
      .optional(),
    storageMigrations: z
      .enum(["check", "apply"])
      .default("check")
      .describe(
        'What setup does with stored data in an older storage shape: "check" refuses to start and names the migration, "apply" runs images-default:variant-slots at start-up',
      ),
  })
  .strict()
  .refine((config) => config.renderTimeoutMs < config.staleAfterMs, {
    message: "renderTimeoutMs must be less than staleAfterMs",
    path: ["renderTimeoutMs"],
  });

/** A part of the blob store the module writes, by the prefix of its keys, and what the files there are to a backup. */
export interface BlobArea {
  prefix: string;
  /** `derived`: files the module renders again from the originals. `delivery`: files of the public site. */
  role: "derived" | "delivery";
}

/** The parts of the blob store images/default writes with `input` as its config. A host names them in `blobAreas` of its `ops` hook. */
export function blobAreas(input: unknown): BlobArea[] {
  const { prefix, publicPath, publicCopy } = configSchema.shape;
  const config = z.object({ prefix, publicPath, publicCopy }).parse(input);
  return [
    { prefix: config.prefix, role: "derived" },
    ...(config.publicCopy === undefined
      ? []
      : [{ prefix: `${config.publicCopy.prefix}${config.publicPath.slice(1)}/`, role: "delivery" as const }]),
  ];
}

const SERVE_SUMMARY =
  "The variant at its public URL (params.id, params.file), or the original's bytes when no render is at that path yet; x-kestrel-variant: original marks the fallback";
const SERVE_ERRORS = {
  400: "missing id or file",
  404: "media item not found, not ready or hidden, or the file is neither a current nor a retired size",
};

function mediaId(ctx: Context): string | undefined {
  if (ctx.params.id) return ctx.params.id;
  return first(ctx.payload.id);
}

function mediaIds(ctx: Context): string[] | undefined {
  const idsPayload = ctx.payload.ids;
  return Array.isArray(idsPayload) ? idsPayload.filter((v): v is string => typeof v === "string") : undefined;
}

function resultIds(ctx: Context, step: string): string[] {
  const ids = boundaryCast<{ ids?: unknown } | undefined>(ctx.result, "host")?.ids;
  if (!Array.isArray(ids)) throw new Error(`images: ${step}: no ids in result`);
  return ids.filter((id): id is string => typeof id === "string");
}

function resultVersions(ctx: Context): Record<string, number> | undefined {
  const versions = boundaryCast<{ trashVersions?: unknown } | undefined>(ctx.result, "host")?.trashVersions;
  if (!isRecord(versions)) return undefined;
  const out: Record<string, number> = {};
  for (const [id, version] of Object.entries(versions))
    if (typeof version === "number" && Number.isSafeInteger(version) && version >= 0) out[id] = version;
  return out;
}

function runOptions(ctx: Context): RunOptions {
  return { fromRequest: ctx.trigger.kind === "http" };
}

function removedFile(ctx: Context, id: string, skipped: unknown) {
  return ctx.trigger.kind === "event"
    ? ok({ ...ctx, result: skipped })
    : ctx.fail("NOT_FOUND", `images: media/${id} not found`);
}

const ZERO_VARIANT_COUNTS: VariantCounts = { done: 0, pending: 0, error: 0, failed: 0 };

function expectedOf(ctx: Context): Result<{ expectedUpdatedAt?: number }, KestrelError> {
  const raw = ctx.query.expectedUpdatedAt;
  if (raw === undefined) return ok({});
  const text = typeof raw === "number" ? String(raw) : first(raw);
  if (text === undefined || !/^\d+$/.test(text))
    return ctx.fail(
      "VALIDATION",
      "images: expectedUpdatedAt must be the framing.updatedAt of the item as read, a non-negative integer",
    );
  return ok({ expectedUpdatedAt: Number(text) });
}

async function refreshOne(
  images: Images,
  id: string,
  ctx: Context,
): Promise<Result<{ variants: Variant[]; framingRefit?: FramingRefit }, KestrelError>> {
  let framingRefit: FramingRefit | undefined;
  const variants = await images.refresh(id, {
    ...runOptions(ctx),
    reframed: (refit) => {
      framingRefit = refit;
    },
  });
  if (isErr(variants)) return variants;
  return ok({ variants: variants.value, ...(framingRefit === undefined ? {} : { framingRefit }) });
}

function readerView(view: StampedFramingView | undefined, signedIn: boolean): FramingView | undefined {
  if (view === undefined || signedIn) return view;
  return { focus: view.focus, crops: view.crops, width: view.width, height: view.height, ratios: view.ratios };
}

async function attachTo(
  images: Images,
  items: ReadonlyArray<Record<string, unknown>>,
  signedIn: boolean,
): Promise<Result<Array<Record<string, unknown>>, KestrelError>> {
  const ids = items.map((item) => item.id).filter((id): id is string => typeof id === "string");
  const byMedia = await images.variantsOf(ids);
  if (isErr(byMedia)) return byMedia;
  const views = await images.framingsOf(ids);
  if (isErr(views)) return views;
  const counts = await images.variantCounts(ids);
  if (isErr(counts)) return counts;
  const hidden = await images.hidden(ids);
  if (isErr(hidden)) return hidden;
  return ok(
    items.map((item) => {
      const id = typeof item.id === "string" ? item.id : undefined;
      const stored = {
        rows: id === undefined ? [] : (byMedia.value.get(id) ?? []),
        framing: id === undefined ? undefined : readerView(views.value.get(id), signedIn),
        hidden: id !== undefined && hidden.value.has(id),
        eligible: typeof item.contentType !== "string" || eligible(item.contentType),
      };
      const variantCounts = (id === undefined ? undefined : counts.value.get(id)) ?? ZERO_VARIANT_COUNTS;
      return { ...item, ...attachedOf(stored, (row) => images.publicPath(row.mediaId, row)), variantCounts };
    }),
  );
}

function framingInput(ctx: Context): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  if (ctx.payload.focus !== undefined) input.focus = ctx.payload.focus;
  if (ctx.payload.crops !== undefined) input.crops = ctx.payload.crops;
  return input;
}

const keptFraming = (ctx: Context, framing: Record<string, unknown>): KestrelError | undefined =>
  refusedSentFields({ ...ctx, body: { framing } }, "media", ["framing"]);

const SIZE_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string" },
    width: { type: "number" },
    height: { type: ["number", "null"] },
    fit: { type: "string", enum: ["inside", "cover"] },
    format: { type: "string", enum: ["webp", "original"] },
    quality: { type: "number" },
    source: { type: "string", enum: ["default", "config", "registered"] },
    updatedAt: { type: "number" },
  },
  required: ["name", "width", "fit", "format", "quality", "source", "updatedAt"],
};
const SIZE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string" },
    width: { type: "integer", minimum: 16, maximum: 8192 },
    height: { type: "integer", minimum: 16, maximum: 8192 },
    fit: { type: "string", enum: ["inside", "cover"] },
    format: { type: "string", enum: ["webp", "original"] },
    quality: { type: "integer", minimum: 1, maximum: 100 },
  },
  required: ["name", "width"],
  additionalProperties: false,
};
const GENERATE_INPUT_SCHEMA = {
  type: "object",
  properties: { id: { type: ["string", "null"] }, ids: { type: "array", items: { type: "string" } } },
  additionalProperties: true,
  description:
    "reached either directly (id/ids) or as the media.uploaded / images.planned event envelope, which carries further fields this step ignores",
};
const VARIANT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    mediaId: { type: "string" },
    size: { type: "string" },
    slot: { type: "string" },
    spec: { type: "string" },
    width: { type: "number" },
    height: { type: "number" },
    format: { type: "string" },
    key: { type: "string" },
    bytes: { type: "number" },
    state: { type: "string", enum: ["planned", "pending", "done", "error", "failed"] },
    error: { type: ["string", "null"] },
    errorCode: {
      type: ["string", "null"],
      enum: [...Object.keys(IMAGE_FAILURE_CODES), null],
      description: "the code of error; null while there is no error and for a row stored before codes were recorded",
    },
    attempts: { type: "number" },
    updatedAt: { type: "number" },
    crop: { type: ["string", "null"] },
    renderedCrop: { type: ["string", "null"] },
    renders: { type: ["number", "null"] },
    originalWidth: { type: ["number", "null"] },
    originalHeight: { type: ["number", "null"] },
  },
  required: [
    "id",
    "mediaId",
    "size",
    "slot",
    "spec",
    "width",
    "height",
    "format",
    "key",
    "bytes",
    "state",
    "error",
    "attempts",
    "updatedAt",
  ],
};
const JOB_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    state: { type: "string", enum: ["running", "paused", "done", "error"] },
    total: { type: "number" },
    done: { type: "number" },
    failed: { type: "number" },
    cursor: { type: "string" },
    startedAt: { type: "number" },
    updatedAt: { type: "number" },
    finishedAt: { type: ["number", "null"] },
    error: { type: ["string", "null"] },
    reason: {
      type: ["string", "null"],
      description: "The reason of the failure that stopped the job, such as storage-full, when it named one",
    },
  },
  required: ["id", "state", "total", "done", "failed", "cursor", "startedAt", "updatedAt", "finishedAt", "error"],
};
const FAILED_VARIANT_SCHEMA = {
  type: "object",
  properties: {
    mediaId: { type: "string" },
    size: { type: "string" },
    attempts: { type: "number" },
    error: { type: ["string", "null"] },
    code: {
      type: "string",
      enum: Object.keys(IMAGE_FAILURE_CODES),
      description: "the stable code of error; unknown for a row stored before codes were recorded",
    },
    updatedAt: { type: "number" },
  },
  required: ["mediaId", "size", "attempts", "error", "code", "updatedAt"],
};
const PIXEL_CROP_SCHEMA = {
  type: "object",
  properties: {
    left: { type: "number" },
    top: { type: "number" },
    width: { type: "number" },
    height: { type: "number" },
  },
  required: ["left", "top", "width", "height"],
};
const ATTACHED_VARIANT_SCHEMA = {
  type: "object",
  properties: {
    size: { type: "string" },
    width: { type: "number" },
    height: { type: "number" },
    format: { type: "string" },
    bytes: { type: "number" },
    state: { type: "string", enum: ["pending", "done", "error", "failed"] },
    path: { type: "string" },
    crop: {
      oneOf: [PIXEL_CROP_SCHEMA, { type: "null" }],
      description:
        "the crop of the oriented original that the bytes at path show; null for the whole image or the centred cut of the size's ratio, up to a pixel per edge",
    },
  },
  required: ["size", "width", "height", "format", "bytes", "state", "path", "crop"],
};
const VARIANT_COUNTS_SCHEMA = {
  type: "object",
  properties: {
    done: { type: "number" },
    pending: { type: "number" },
    error: { type: "number" },
    failed: { type: "number" },
  },
  required: ["done", "pending", "error", "failed"],
};
const RECT_SCHEMA = {
  type: "object",
  properties: {
    x: { type: "number", minimum: 0, maximum: 1 },
    y: { type: "number", minimum: 0, maximum: 1 },
    w: { type: "number", minimum: 0, maximum: 1 },
    h: { type: "number", minimum: 0, maximum: 1 },
  },
  required: ["x", "y", "w", "h"],
  additionalProperties: false,
};
const FRAMING_PROPERTIES = {
  focus: { oneOf: [RECT_SCHEMA, { type: "null" }] },
  crops: {
    type: "object",
    additionalProperties: RECT_SCHEMA,
    description: 'manual crops keyed by reduced ratio, e.g. "16:9"',
  },
};
const REFIT_SCHEMA = {
  type: "object",
  properties: {
    limited: { type: "array", items: { type: "string" } },
    removed: { type: "array", items: { type: "string" } },
  },
  required: ["limited", "removed"],
  description: "the ratio keys of the stored crops the new original made narrower or remove; absent when none changed",
};
const STAMP_SCHEMA = {
  type: ["integer", "null"],
  description:
    "version of the stored framing, sent back as expectedUpdatedAt (0 for null); images.attach gives it to a signed-in reader only",
};
const SAVED_FRAMING_SCHEMA = {
  type: "object",
  properties: { ...FRAMING_PROPERTIES, updatedAt: STAMP_SCHEMA },
  required: ["focus", "crops", "updatedAt"],
};
const FRAMING_INPUT_SCHEMA = { type: "object", properties: FRAMING_PROPERTIES, additionalProperties: false };
const FRAMING_RATIO_SCHEMA = {
  type: "object",
  properties: {
    key: { type: "string" },
    sizes: { type: "array", items: { type: "string" } },
    manual: { type: "boolean" },
    fits: { type: "boolean" },
    crop: { oneOf: [PIXEL_CROP_SCHEMA, { type: "null" }] },
  },
  required: ["key", "sizes", "manual", "fits", "crop"],
};
const FRAMING_VIEW_SCHEMA = {
  type: "object",
  properties: {
    ...FRAMING_PROPERTIES,
    width: {
      type: ["integer", "null"],
      minimum: 1,
      description: "width of the original after its EXIF orientation, which the rectangles and pixel crops refer to",
    },
    height: { type: ["integer", "null"], minimum: 1, description: "height of the original after its EXIF orientation" },
    ratios: { type: "array", items: FRAMING_RATIO_SCHEMA },
    updatedAt: STAMP_SCHEMA,
  },
  required: ["focus", "crops", "width", "height", "ratios"],
};
const PUBLIC_SYNC_SCHEMA = {
  type: "object",
  properties: {
    written: { type: "number" },
    removed: { type: "number" },
    planned: { type: "number" },
    missing: { type: "number" },
  },
  required: ["written", "removed", "planned", "missing"],
};

export { IMAGE_FAILURE_CODES, type ImageFailureCode };
export { IMAGES_INSTANCE_STATE } from "./instanceState.ts";

export default defineModule({
  name: "images/default",
  provides: [IMAGES],
  requires: [BLOBSTORE, PERSISTENCE, MEDIA],
  optional: [EVENTS],
  instanceState: IMAGES_INSTANCE_STATE,
  emits: ["images.variantsChanged"],
  configSchema,

  async setup(config, deps): Promise<Images> {
    const guarded = await guardStorage(storage(), {
      db: deps.get(PERSISTENCE),
      blobs: deps.get(BLOBSTORE),
      mode: config.storageMigrations,
    });
    if (isErr(guarded)) throw new Error(guarded.error.message);
    const bus = deps.find(EVENTS);
    const db = ownedPersistence(maskedPersistence(deps.get(PERSISTENCE)), "images/default", COLLECTIONS);
    return createImages(config, {
      blobs: deps.get(BLOBSTORE),
      db,
      media: deps.get(MEDIA),
      logger: deps.logger,
      localStart: deps.localStart === true,
      ...(bus ? { events: bus } : {}),
    });
  },

  attach: (images, kestrel) => images.attach(kestrel),

  steps: (images) => ({
    register: async (ctx: Context) => {
      const sizes = await images.register(ctx.payload.sizes);
      if (isErr(sizes)) return ctx.fail(sizes.error);
      return ok({ ...ctx, result: sizes.value });
    },

    listSizes: async (ctx: Context) => ok({ ...ctx, result: await images.sizes() }),

    plan: async (ctx: Context) => {
      const ids = mediaIds(ctx);
      if (ids) {
        const planned = await images.plan(ids);
        if (isErr(planned)) return ctx.fail(planned.error);
        return ok({ ...ctx, result: { ids } });
      }
      const id = mediaId(ctx);
      if (!id) return ctx.fail("VALIDATION", "images: missing media id");
      const planned = await images.plan([id]);
      if (isErr(planned)) return ctx.fail(planned.error);
      return ok({ ...ctx, result: { id } });
    },

    generate: async (ctx: Context) => {
      const idsPayload = ctx.payload.ids;
      if (Array.isArray(idsPayload)) {
        const items: Array<{ id: string; variants: Variant[] }> = [];
        for (const id of idsPayload.filter((value): value is string => typeof value === "string")) {
          const known = await images.exists(id);
          if (isErr(known)) return ctx.fail(known.error);
          if (!known.value) continue;
          const variants = await images.generate(id, runOptions(ctx));
          if (isErr(variants)) return ctx.fail(variants.error);
          items.push({ id, variants: variants.value });
        }
        return ok({ ...ctx, result: { items } });
      }
      const id = mediaId(ctx);
      if (!id) return ctx.fail("VALIDATION", "images: missing media id");
      const known = await images.exists(id);
      if (isErr(known)) return ctx.fail(known.error);
      if (!known.value) return removedFile(ctx, id, { items: [] });
      const variants = await images.generate(id, runOptions(ctx));
      if (isErr(variants)) return ctx.fail(variants.error);
      return ok({ ...ctx, result: { id, variants: variants.value } });
    },

    refresh: async (ctx: Context) => {
      const idsPayload = mediaIds(ctx);
      if (idsPayload !== undefined) {
        const items: Array<{ id: string; variants: Variant[]; framingRefit?: FramingRefit }> = [];
        for (const id of idsPayload) {
          const known = await images.exists(id);
          if (isErr(known)) return ctx.fail(known.error);
          if (!known.value) continue;
          const refreshed = await refreshOne(images, id, ctx);
          if (isErr(refreshed)) return ctx.fail(refreshed.error);
          items.push({ id, ...refreshed.value });
        }
        return ok({ ...ctx, result: { items } });
      }
      const id = mediaId(ctx);
      if (!id) return ctx.fail("VALIDATION", "images: missing media id");
      const known = await images.exists(id);
      if (isErr(known)) return ctx.fail(known.error);
      if (!known.value) return removedFile(ctx, id, { items: [] });
      const refreshed = await refreshOne(images, id, ctx);
      if (isErr(refreshed)) return ctx.fail(refreshed.error);
      return ok({ ...ctx, result: { id, ...refreshed.value } });
    },

    reframe: async (ctx: Context) => {
      const id = ctx.params.id;
      if (!id) return ctx.fail("VALIDATION", "images: missing id");
      const refit = await images.reframe(id, { bestEffort: true });
      if (isErr(refit)) return ctx.fail(refit.error);
      if (refit.value === null) return ok(ctx);
      return ok({ ...ctx, result: { ...(isRecord(ctx.result) ? ctx.result : {}), framingRefit: refit.value } });
    },

    sync: async (ctx: Context) => {
      const job = await images.sync();
      if (isErr(job)) return ctx.fail(job.error);
      return ok({ ...ctx, result: job.value });
    },

    resume: async (ctx: Context) => {
      const job = await images.resume();
      if (isErr(job)) return ctx.fail(job.error);
      return ok({ ...ctx, result: job.value });
    },

    retryFailed: async (ctx: Context) => {
      const id = mediaId(ctx);
      if (id !== undefined) {
        const known = await images.exists(id);
        if (isErr(known)) return ctx.fail(known.error);
        if (!known.value) return removedFile(ctx, id, { variants: 0, media: 0, job: null });
      }
      const retried = await images.retryFailed(id, runOptions(ctx));
      if (isErr(retried)) return ctx.fail(retried.error);
      return ok({ ...ctx, result: retried.value });
    },

    prune: async (ctx: Context) => {
      const names = ctx.payload.sizes;
      if (!Array.isArray(names) || !names.every((name): name is string => typeof name === "string"))
        return ctx.fail("VALIDATION", "images: missing sizes");
      const pruned = await images.prune(names);
      if (isErr(pruned)) return ctx.fail(pruned.error);
      return ok({ ...ctx, result: pruned.value });
    },

    readStatus: async (ctx: Context) => {
      const status = await images.status();
      if (isErr(status)) return ctx.fail(status.error);
      return ok({ ...ctx, result: status.value });
    },

    remove: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "images: missing id");
      const removed = await images.remove(ctx.params.id);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok(ctx);
    },

    removeMany: async (ctx: Context) => {
      for (const id of resultIds(ctx, "removeMany")) {
        const removed = await images.remove(id);
        if (isErr(removed)) return ctx.fail(removed.error);
      }
      return ok(ctx);
    },

    hideMany: async (ctx: Context) => {
      const hidden = await images.hide(resultIds(ctx, "hideMany"), resultVersions(ctx));
      if (isErr(hidden)) return ctx.fail(hidden.error);
      return ok(ctx);
    },

    showMany: async (ctx: Context) => {
      const shown = await images.show(resultIds(ctx, "showMany"), resultVersions(ctx));
      if (isErr(shown)) return ctx.fail(shown.error);
      return ok(ctx);
    },

    setFraming: async (ctx: Context) => {
      const id = ctx.params.id;
      if (!id) return ctx.fail("VALIDATION", "images: missing id");
      const expected = expectedOf(ctx);
      if (isErr(expected)) return expected;
      const input = framingInput(ctx);
      const refusal = keptFraming(ctx, input);
      if (refusal !== undefined) return ctx.fail(refusal);
      const framed = await images.setFraming(id, input, expected.value);
      if (isErr(framed)) return ctx.fail(framed.error);
      return ok({ ...ctx, result: framed.value });
    },

    expectFraming: async (ctx: Context) => {
      if (ctx.query.expectedUpdatedAt !== undefined) return ok(ctx);
      return ctx.fail(
        failure(
          "VALIDATION",
          "images: the request changes the framing without expectedUpdatedAt, so it could replace a focus or crop nobody has seen, and nothing was stored",
          {
            hint: "send expectedUpdatedAt in the query, the framing.updatedAt of the item as read, 0 where nothing is stored",
          },
        ),
      );
    },

    importFraming: async (ctx: Context) => {
      const id = ctx.params.id;
      if (!id) return ctx.fail("VALIDATION", "images: missing id");
      const input = framingInput(ctx);
      const refusal = keptFraming(ctx, input);
      if (refusal !== undefined) return ctx.fail(refusal);
      const framed = await images.setFraming(id, input, { expectedUpdatedAt: 0 });
      if (isErr(framed)) {
        if (framed.error.code !== "CONFLICT" || framed.error.details?.reason !== "stale") return ctx.fail(framed.error);
        ctx.transferJob?.report({ reason: "framing-kept", document: id, field: "framing" });
        return ctx.done({});
      }
      return ok({ ...ctx, result: framed.value });
    },

    attach: async (ctx: Context) => {
      const result = boundaryCast<{ id?: unknown; items?: unknown } | undefined>(ctx.result, "host");
      const single = typeof result?.id === "string";
      if (single || Array.isArray(result?.items)) {
        const attached = await attachTo(
          images,
          single ? [{ ...result }] : boundaryCast<Array<Record<string, unknown>>>(result?.items, "host"),
          ctx.identity !== undefined,
        );
        if (isErr(attached)) return ctx.fail(attached.error);
        return ok({ ...ctx, result: single ? attached.value[0] : { ...result, items: attached.value } });
      }
      throw new Error("images: attach: no media item(s) in result");
    },

    serve: async (ctx: Context) => {
      const id = ctx.params.id;
      const file = ctx.params.file;
      if (!id || !file) return ctx.fail("VALIDATION", "images: missing id or file");
      const found = await images.read(id, file);
      if (isErr(found)) return ctx.fail(found.error);
      if (found.value === null) return ctx.fail("NOT_FOUND", `images: media/${id}/variants/${file} not found`);
      const result = binaryResult(found.value.data, found.value.contentType, file);
      if (found.value.fallback) result.headers = { "x-kestrel-variant": found.value.variant };
      return ok({ ...ctx, result });
    },

    syncPublic: async (ctx: Context) => {
      const synced = await images.syncPublic();
      if (isErr(synced)) return ctx.fail(synced.error);
      const previous = isRecord(ctx.result) ? ctx.result : {};
      return ok({ ...ctx, result: { ...previous, _publicVariants: synced.value } });
    },

    export: stepFactory((dir: string) => async (ctx: Context) => {
      const variants = await images.exportTo(dir);
      if (isErr(variants)) return ctx.fail(variants.error);
      const previous = isRecord(ctx.result) ? ctx.result : {};
      return ok({ ...ctx, result: { ...previous, variants: variants.value } });
    }),
  }),

  quiesce: (images) => images.quiesce(),

  teardown: (images) => images.close(),

  describe: (images) => ({
    register: {
      effect: "write",
      summary: "Replace the sizes registered by this instance – code-declared sizes are held in memory, never stored",
      reads: [],
      writes: ["result"],
      input: {
        type: "object",
        properties: { sizes: { type: "array", items: SIZE_INPUT_SCHEMA } },
        required: ["sizes"],
        additionalProperties: false,
      },
      output: { type: "array", items: SIZE_SCHEMA },
      errors: { 400: "empty list or invalid size definition", 409: "a size collides with a config size" },
    },
    listSizes: {
      effect: "read",
      summary: "Effective sizes (defaults/config merged with the sizes registered in this process)",
      reads: [],
      writes: ["result"],
      output: { type: "array", items: SIZE_SCHEMA },
    },
    plan: {
      effect: "write",
      summary:
        "Decide every effective size's format, extension, dimensions and path for one media item (id from params.id or payload.id), or for each id in payload.ids, and make its public copies answer with the original's bytes; never renders",
      reads: [],
      writes: ["result"],
      input: GENERATE_INPUT_SCHEMA,
      output: {
        oneOf: [
          { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
        ],
      },
      errors: { 400: "missing media id" },
    },
    generate: {
      effect: "write",
      summary:
        "Generate variants for one media item (id from params.id or payload.id), or for each id in payload.ids (unknown ids are skipped). A run an event started leaves out an unknown id given alone too, with result.items empty",
      reads: [],
      writes: ["result"],
      input: GENERATE_INPUT_SCHEMA,
      output: {
        oneOf: [
          {
            type: "object",
            properties: { id: { type: "string" }, variants: { type: "array", items: VARIANT_SCHEMA } },
            required: ["id", "variants"],
          },
          {
            type: "object",
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  properties: { id: { type: "string" }, variants: { type: "array", items: VARIANT_SCHEMA } },
                  required: ["id", "variants"],
                },
              },
            },
            required: ["items"],
          },
        ],
      },
      errors: { 400: "missing media id", 404: "media item not found or not ready" },
    },
    refresh: {
      effect: "write",
      summary:
        "Plan the variants of one media item (id from params.id or payload.id), or of each id in payload.ids (unknown ids are skipped), again from its original's current bytes and render them again at their paths: for an item whose original was replaced, so dimensions, crops and every rendered size follow the new bytes. A stored framing is fitted to the new picture as images.reframe does. An item without variants gets them as images.generate gives them. A run an event started leaves out an unknown id given alone too, with result.items empty",
      reads: [],
      writes: ["result"],
      input: GENERATE_INPUT_SCHEMA,
      output: {
        oneOf: [
          {
            type: "object",
            properties: {
              id: { type: "string" },
              variants: { type: "array", items: VARIANT_SCHEMA },
              framingRefit: REFIT_SCHEMA,
            },
            required: ["id", "variants"],
          },
          {
            type: "object",
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    variants: { type: "array", items: VARIANT_SCHEMA },
                    framingRefit: REFIT_SCHEMA,
                  },
                  required: ["id", "variants"],
                },
              },
            },
            required: ["items"],
          },
        ],
      },
      errors: { 400: "missing media id", 404: "media item not found or not ready" },
    },
    sync: {
      effect: "write",
      summary: "Start a sync job, or resume a paused/error/stale one",
      reads: [],
      writes: ["result"],
      output: JOB_SCHEMA,
      errors: { 409: "a fresh job is already running" },
    },
    resume: {
      effect: "write",
      summary:
        "Place and render any item left unfinished (a repair pass), then resume a paused/error/stale sync job, or no-op (for cron)",
      reads: [],
      writes: ["result"],
      output: { oneOf: [JOB_SCHEMA, { type: "null" }] },
      errors: { 409: "images are shutting down" },
    },
    retryFailed: {
      effect: "write",
      summary:
        "Put every variant that gave up after maxAttempts back to pending with a fresh attempt budget – all of them, or one media item's (id from params.id or payload.id) – and start the work that regenerates them. A run an event started retries nothing for an unknown id",
      reads: [],
      writes: ["result"],
      input: { type: "object", properties: { id: { type: "string" } }, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          variants: { type: "number" },
          media: { type: "number" },
          job: { oneOf: [JOB_SCHEMA, { type: "null" }] },
        },
        required: ["variants", "media", "job"],
      },
      errors: { 404: "media item not found or not ready", 409: "images are shutting down" },
    },
    prune: {
      effect: "write",
      summary:
        "Delete the variants of sizes that are no longer declared together with their paths (blob, row, public copy and retired paths), which then answer 404",
      reads: [],
      writes: ["result"],
      input: {
        type: "object",
        properties: { sizes: { type: "array", items: { type: "string" } } },
        required: ["sizes"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { sizes: { type: "number" }, variants: { type: "number" } },
        required: ["sizes", "variants"],
      },
      errors: { 400: "missing sizes, or a name is still declared or has neither variants nor retired paths" },
    },
    readStatus: {
      effect: "read",
      summary:
        "Sizes with usage/variant counts, current job, the variants that gave up with their last error, and sizes whose variants are left over from a size the code no longer declares",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          sizes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ...SIZE_SCHEMA.properties,
                used: { type: "boolean" },
                variants: {
                  type: "object",
                  properties: {
                    done: { type: "number" },
                    pending: { type: "number" },
                    error: { type: "number" },
                    failed: { type: "number" },
                  },
                  required: ["done", "pending", "error", "failed"],
                },
              },
              required: [...SIZE_SCHEMA.required, "used", "variants"],
            },
          },
          job: { oneOf: [JOB_SCHEMA, { type: "null" }] },
          orphaned: {
            type: "object",
            properties: { sizes: { type: "array", items: { type: "string" } }, variants: { type: "number" } },
            required: ["sizes", "variants"],
          },
          registrySeen: { type: "boolean" },
          failed: {
            type: "object",
            properties: { variants: { type: "number" }, recent: { type: "array", items: FAILED_VARIANT_SCHEMA } },
            required: ["variants", "recent"],
          },
        },
        required: ["sizes", "job", "orphaned", "registrySeen", "failed"],
      },
    },
    remove: {
      effect: "write",
      summary: "Delete one media item's variants and retired paths (blob + rows)",
      reads: ["params.id"],
      writes: [],
      errors: { 400: "missing id" },
    },
    removeMany: {
      effect: "write",
      summary:
        "Delete variants for every id in result.ids (from media.listFolderItems, media.removeFolder or media.purge)",
      reads: ["result.ids"],
      writes: [],
    },
    hideMany: {
      effect: "write",
      summary:
        "Hide the variants of every id in result.ids (from media.trash or media.trashFolder): their public copies are removed and their paths are neither served, exported nor copied again until images.showMany, while rows and stored variants stay; raises no images.variantsChanged; with result.trashVersions (from the same steps), an id whose variants a later move already showed is left alone",
      reads: ["result.ids", "result.trashVersions?"],
      writes: [],
    },
    showMany: {
      effect: "write",
      summary:
        "Show the variants of every id in result.ids again (from media.restore) and write their public copies; raises no images.variantsChanged; with result.trashVersions, an id whose variants a later move already hid stays hidden",
      reads: ["result.ids", "result.trashVersions?"],
      writes: [],
    },
    expectFraming: {
      effect: "read",
      summary:
        "Refuse a request without expectedUpdatedAt, the framing.updatedAt of the item as read (0 where nothing is stored), which a following images.setFraming compares. Place it before images.setFraming in a pipeline served over HTTP",
      reads: ["query"],
      writes: [],
      query: {
        expectedUpdatedAt: {
          type: "integer",
          minimum: 0,
          description:
            "framing.updatedAt of the item as last read, 0 where nothing is stored; a different stored version answers 409",
        },
      },
      errors: { 400: "a request without expectedUpdatedAt" },
    },
    importFraming: {
      effect: "write",
      summary:
        "Write the framing a transfer file holds for the item params.id, only where none is stored; another stored one stays and is named in the job's report (framing-kept), and the step then ends the pipeline itself (200) with an empty answer, so no following step runs",
      reads: ["params.id", "payload", "transferJob?"],
      writes: ["result"],
      input: FRAMING_INPUT_SCHEMA,
      output: {
        type: "object",
        properties: { id: { type: "string" }, framing: SAVED_FRAMING_SCHEMA },
        required: ["id", "framing"],
      },
      terminalOutput: { type: "object", properties: {}, required: [], additionalProperties: false },
      errors: {
        400: "missing id, an invalid focus or crop, or a framing its caller must not change (`details.reason` `kept-field`)",
        404: "media item not found, not ready, hidden or without variants",
      },
    },
    reframe: {
      effect: "write",
      summary:
        "After the original of the item params.id was replaced: fit its stored framing to the new picture, narrowing or removing each crop that does not fit, raise its version and add framingRefit to the result when a crop changed. It does this once per original and reads it only where a framing is stored; a failure is logged and the run goes on without framingRefit. Place it behind media.replace; images.refresh does the same",
      reads: ["params.id", "result?"],
      writes: ["result.framingRefit?"],
      extendsOutput: { type: "object", properties: { framingRefit: REFIT_SCHEMA }, required: [] },
      errors: { 400: "missing id" },
    },
    setFraming: {
      effect: "write",
      summary:
        "Replace the framing of one media item (params.id): a focus rectangle and manual crops keyed by reduced ratio, normalised to 0..1 on the oriented original; an empty one removes it. With expectedUpdatedAt, a framing changed since it was read answers 409 and stays as it is, unless the request is what is stored already. Re-plans the item, so each cover size whose crop changes renders again at its path while the old variant keeps being served; raises images.variantsChanged when the focus changes",
      reads: ["params.id"],
      writes: ["result"],
      input: FRAMING_INPUT_SCHEMA,
      query: {
        expectedUpdatedAt: {
          type: "integer",
          minimum: 0,
          description:
            "framing.updatedAt of the item as last read, 0 where nothing is stored; a different stored version answers 409",
        },
      },
      output: {
        type: "object",
        properties: { id: { type: "string" }, framing: SAVED_FRAMING_SCHEMA },
        required: ["id", "framing"],
      },
      errors: {
        400: "missing id or expectedUpdatedAt that is no non-negative integer, an invalid focus or crop, or a framing its caller must not change (`details.reason` `kept-field`)",
        404: "media item not found, not ready, hidden or without variants",
        409: "expectedUpdatedAt is stale (`details.reason` `stale`, `details.updatedAt`, `0` where nothing is stored)",
      },
    },
    attach: {
      effect: "read",
      summary:
        "Add available, variants[], variantCounts, focus and framing to a media item or list (result.id or result.items); a variant whose path has no object yet is never listed, a hidden item lists no variants and is not available, and framing.ratios has one entry per ratio of the cover sizes",
      reads: ["result", "identity?"],
      writes: ["result.available?", "result.variants?", "result.variantCounts?", "result.focus?", "result.framing?"],
      extendsItems: {
        type: "object",
        properties: {
          available: { type: "boolean" },
          variants: { type: "array", items: ATTACHED_VARIANT_SCHEMA },
          variantCounts: VARIANT_COUNTS_SCHEMA,
          focus: { oneOf: [RECT_SCHEMA, { type: "null" }] },
          framing: FRAMING_VIEW_SCHEMA,
        },
        required: ["available", "variants", "variantCounts", "focus", "framing"],
      },
    },
    serve: images.publicCopyEnabled()
      ? {
          effect: "read",
          summary: SERVE_SUMMARY,
          reads: ["params.id", "params.file"],
          writes: ["result"],
          binary: true,
          errors: SERVE_ERRORS,
          anonymous: "required" as const,
        }
      : {
          effect: "read",
          summary: SERVE_SUMMARY,
          reads: ["params.id", "params.file"],
          writes: ["result"],
          binary: true,
          errors: SERVE_ERRORS,
        },
    syncPublic: {
      effect: "write",
      summary:
        "Reconcile the public copies of every ready item's variants and retired paths with the stored rows: place missing sizes, write missing or mismatched copies, and remove copies of deleted or hidden items and foreign files (adds _publicVariants: { written, removed, planned, missing } to the result)",
      reads: [],
      writes: ["result._publicVariants"],
      extendsOutput: {
        type: "object",
        properties: { _publicVariants: PUBLIC_SYNC_SCHEMA },
        required: ["_publicVariants"],
      },
    },
    export: (dir: string) => ({
      effect: "write" as const,
      summary: `Copy every done variant of a ready, not hidden media item to ${dir}/<folder>/<filename>.<size>.<ext>`,
      reads: [],
      writes: ["result.variants"],
      extendsOutput: {
        type: "object",
        properties: {
          variants: {
            type: "object",
            properties: { written: { type: "number" }, skipped: { type: "number" } },
            required: ["written", "skipped"],
          },
        },
        required: ["variants"],
      },
    }),
  }),
});
