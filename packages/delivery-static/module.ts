import { z } from "zod";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import type { DocumentLocale } from "@michaelthielemann/kestrel-contracts/deliveredPaths";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { IMAGES } from "@michaelthielemann/kestrel-contracts/images";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { MEDIA_VIEW } from "@michaelthielemann/kestrel-contracts/media-view";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { RENDERER } from "@michaelthielemann/kestrel-contracts/renderer2";
import { SITE } from "@michaelthielemann/kestrel-contracts/site";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { binaryResult, stepFactory, type BinaryResult, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { createAddressWait, type AddressWait } from "./addresses.ts";
import { mediaFieldsOf } from "./datamedia.ts";
import { planData } from "./dataplan.ts";
import { transient, unlistedPathProblem } from "./helpers.ts";
import {
  createDeliveryStatic,
  DATA_STALE,
  INDEX_FILE_NAMES,
  INDEXES_STALE,
  isIndexFileName,
  LLMS_STALE,
  normalizeSiteUrl,
  OUTPUT_STALE,
  PATHS_CHANGED,
  SEARCH_STALE,
  type Delivery,
  type MovedPath,
  type SearchIndexFile,
  type WithheldReason,
} from "./impl.ts";
import { DELIVERY_INSTANCE_STATE } from "./instanceState.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import {
  ENTRIES,
  MARKED,
  STALE_STATUS_SCHEMA,
  STATUS_SCHEMA,
  TYPE_STATUS_SCHEMA,
  UNDELIVERED_COUNTS,
} from "./schemas.ts";
import { searchCollectionsSchema } from "./searchplan.ts";
import { checkDataWiring, checkEventsWiring, checkPathsWiring, type Wired } from "./wiring.ts";
export { DELIVERY_INSTANCE_STATE } from "./instanceState.ts";

export { DELIVERY_REASONS, PUBLISH_ALL_REASONS, type DeliveryReason, type PublishAllReason } from "./reasons.ts";

const dependenciesSchema = z
  .object({
    render: z.enum(["events", "background"]).default("background"),
    rendererReadsDocument: z.boolean().default(false),
    maxPerRender: z.number().int().positive().default(1000),
    renderTimeoutSeconds: z.number().int().positive().default(60),
    maxAttempts: z.number().int().positive().default(5),
    backoffSeconds: z.array(z.number().int().nonnegative()).min(1).default([60, 300, 900, 3600]),
    claimTtlSeconds: z.number().int().positive().default(300),
    maxAgeSeconds: z.number().int().positive().nullable().default(null),
    indexesDelayMs: z.number().int().nonnegative().default(1000),
  })
  .strict();

const siteUrlSchema = z.string().superRefine((value, ctx) => {
  try {
    normalizeSiteUrl(value);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
  }
});

const unlistedPathSchema = z.string().superRefine((value, ctx) => {
  const problem = unlistedPathProblem(value);
  if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
});

export const configSchema = z
  .object({
    types: z
      .record(
        z.string(),
        z
          .object({
            slugField: z.string().default("slug"),
            statusField: z.string().default("status"),
            publishedValue: z.string().default("published"),
            home: z.string().optional(),
            omitHiddenBlocks: z.array(z.string().min(1)).min(1).optional(),
          })
          .strict(),
      )
      .meta({ keys: "names" }),
    formats: z.array(z.string().min(1)).min(1).default(["html"]),
    prefix: z.string().default(""),
    prefixPrimary: z.boolean().default(false),
    fallback: z
      .boolean()
      .default(false)
      .describe(
        "Fills an empty field of a page, and of its entry in the index files, from the default language, while the page is public there too",
      ),
    reservedPaths: z.array(z.string().regex(/^(\/[A-Za-z0-9._-]+)+$/)).default([]),
    unlistedPaths: z
      .array(unlistedPathSchema)
      .default([])
      .describe(
        "Paths whose pages, each with everything below it, sitemap.xml, llms.txt, llms-full.txt and the search index leave out; the pages themselves are delivered as before. Those files name or contain every other delivered page, so list each folder here that only the web server protects",
      ),
    precompress: z.boolean().default(false),
    redirectedFiles: z
      .enum(["keep", "remove"])
      .default("keep")
      .describe(
        "What happens to the files of the last render once the renderer answers that the address is redirected; the files of a gone address are always removed",
      ),
    movedFilesSeconds: z
      .number()
      .int()
      .nonnegative()
      .default(120)
      .describe(
        "Seconds the files of a page stay at its old address after it moved and is delivered at the new one, so that the old address answers until the host has the redirect; keep it above the interval at which the front server fetches `redirects.json`. A withdrawal and a deletion remove the files at once. 0 removes them with the move",
      ),
    orphanScanSeconds: z.number().int().positive().nullable().default(86400),
    siteUrl: siteUrlSchema.optional(),
    sitemap: z.boolean().default(true),
    robots: z
      .union([
        z.literal(false),
        z
          .object({
            policy: z.enum(["allow", "disallow"]).optional(),
            extra: z
              .array(z.string().regex(/^[^\r\n]*$/, "a robots.txt line must not contain a line break"))
              .default([]),
          })
          .strict(),
      ])
      .prefault({}),
    llms: z
      .object({
        full: z.boolean().default(false),
        settings: z
          .object({
            type: z.string().default("settings"),
            titleField: z.string().default("title"),
            descriptionField: z.string().default("description"),
          })
          .strict()
          .prefault({}),
        titleField: z.string().default("title"),
        seoField: z.string().default("seo"),
        headings: z.record(z.string(), z.string()).meta({ keys: "names" }).default({}),
      })
      .strict()
      .prefault({}),
    search: z
      .object({
        enabled: z
          .boolean()
          .default(false)
          .describe(
            "Writes one search index file per locale, <prefix>_search/<locale>.json, from every delivered page that is not noindex, one that only the web server protects included unless unlistedPaths names it",
          ),
        maxTextChars: z
          .number()
          .int()
          .nonnegative()
          .nullable()
          .default(null)
          .describe(
            "The most characters of text a page puts into the search index, cut at a word end; null keeps all of it",
          ),
        warnBytes: z
          .number()
          .int()
          .positive()
          .default(4_194_304)
          .describe("The uncompressed size of a search index file above which an export logs a warning"),
        collections: searchCollectionsSchema,
      })
      .strict()
      .prefault({}),
    data: z
      .object({
        warnBytes: z
          .number()
          .int()
          .positive()
          .default(4_194_304)
          .describe("The uncompressed size of a data file above which an export logs a warning"),
        collections: z
          .record(
            z.string(),
            z
              .object({
                liveWhen: z
                  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
                  .meta({ keys: "names" })
                  .describe(
                    'The field values an entry has while it is public, such as { status: "published" }; {} makes every stored entry public',
                  ),
                fields: z
                  .array(z.union([z.string().min(1), z.object({ whole: z.string().min(1) }).strict()]))
                  .min(1)
                  .describe(
                    'The fields to publish, each by name; a member of a json field as openingHours[].day, a field of a referenced entry as department.name, the public data of a file in the media library by the field that names it, everything in a json field, also what is added to it later, as { whole: "openingHours" }',
                  ),
                sort: z
                  .array(z.string().min(1))
                  .default([])
                  .describe("The fields the entries are ordered by, -date for descending"),
                itemsPerFile: z
                  .number()
                  .int()
                  .positive()
                  .nullable()
                  .default(null)
                  .describe("Splits the entries into files of this many"),
                fallback: z
                  .boolean()
                  .default(false)
                  .describe("Fills an empty field from the default language, while the entry is public there too"),
              })
              .strict(),
          )
          .meta({ keys: "names" })
          .default({})
          .describe(
            "The collections whose public entries are written to <prefix>_data/<collection>/<locale>.json, readable by anyone",
          ),
      })
      .strict()
      .prefault({}),
    dependencies: dependenciesSchema.prefault({}),
  })
  .strict()
  .superRefine((value, ctx) => {
    const { renderTimeoutSeconds, claimTtlSeconds } = value.dependencies;
    const formats = value.formats.length;
    if (renderTimeoutSeconds * formats >= claimTtlSeconds) {
      ctx.addIssue({
        code: "custom",
        path: ["dependencies", "renderTimeoutSeconds"],
        message: `dependencies.renderTimeoutSeconds (${renderTimeoutSeconds}) times the ${formats} format(s) must be below dependencies.claimTtlSeconds (${claimTtlSeconds})`,
      });
    }
  });

/** A part of the blob store the module writes, by the prefix of its keys, and what the files there are to a backup. */
export interface BlobArea {
  prefix: string;
  /** `.*` for a prefix that does not end with `/`: every key that begins with it is part of the area. */
  rest?: ".*";
  /** `delivery`: files of the public site. */
  role: "delivery";
}

/** The parts of the blob store delivery/static writes with `input` as its config. A host names them in `blobAreas` of its `ops` hook. */
export function blobAreas(input: unknown): BlobArea[] {
  const { prefix } = z.object({ prefix: configSchema.shape.prefix }).parse(input);
  return [{ prefix, ...(prefix === "" || prefix.endsWith("/") ? {} : { rest: ".*" }), role: "delivery" }];
}

function documentId(ctx: Context): string | null {
  const result = boundaryCast<{ id?: unknown } | undefined>(ctx.result, "host");
  if (typeof result?.id === "string") return result.id;
  return typeof ctx.payload.id === "string" ? ctx.payload.id : null;
}

const WITHHELD_REASONS: readonly WithheldReason[] = ["redirected", "gone"];

function isWithheldReason(value: string): value is WithheldReason {
  return WITHHELD_REASONS.some((reason) => reason === value);
}

function changedIds(payload: Record<string, unknown>): string[] {
  const ids = Array.isArray(payload.ids) ? payload.ids.filter((v): v is string => typeof v === "string") : [];
  if (typeof payload.id === "string") ids.push(payload.id);
  return [...new Set(ids)];
}

function isMovedPath(value: unknown): value is MovedPath {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    typeof value.id === "string" &&
    typeof value.locale === "string" &&
    (value.from === null || typeof value.from === "string") &&
    (value.to === null || typeof value.to === "string")
  );
}

function previousResult(ctx: Context): Record<string, unknown> {
  return isRecord(ctx.result) ? ctx.result : {};
}

function exportedFile(file: SearchIndexFile): BinaryResult {
  const result = binaryResult(file.data, file.contentType, file.name);
  result.headers = { etag: `"${file.sha256}"`, "cache-control": "no-cache" };
  return result;
}

type Instance = Delivery & Wired & { render: "events" | "background"; logger: Logger; addresses?: AddressWait };

const ENVELOPE_INPUT = { type: "object", additionalProperties: true };
export default defineModule({
  name: "delivery/static",
  provides: [],
  requires: [CONTENT, RENDERER, BLOBSTORE, PERSISTENCE, SITE],
  optional: [EVENTS, MEDIA, MEDIA_VIEW, IMAGES, COMPLETENESS],
  instanceState: DELIVERY_INSTANCE_STATE,
  emits: [OUTPUT_STALE, INDEXES_STALE, LLMS_STALE, SEARCH_STALE, DATA_STALE, PATHS_CHANGED],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const db = maskedPersistence(deps.get(PERSISTENCE));
    const delivery = await createDeliveryStatic(config, {
      content: deps.get(CONTENT),
      completeness: deps.find(COMPLETENESS),
      site: deps.get(SITE),
      renderer: deps.get(RENDERER),
      blobs: deps.get(BLOBSTORE),
      db,
      sharedStore: db.exclusive === false,
      logger: deps.logger,
      events: deps.find(EVENTS),
      media: deps.find(MEDIA),
      mediaView: deps.find(MEDIA_VIEW),
      images: deps.find(IMAGES),
      localStart: deps.localStart === true,
    });
    return {
      ...delivery,
      logger: deps.logger,
      render: config.dependencies.render,
      llmsFull: config.llms.full,
      search: config.search.enabled,
      dataCollections: Object.keys(config.data.collections),
      dataMedia: mediaFieldsOf(planData(config, deps.get(CONTENT).model())),
    };
  },

  attach: (instance, kestrel) => {
    instance.addresses = createAddressWait(kestrel, instance.logger);
    checkDataWiring(kestrel, instance);
    if (checkPathsWiring(kestrel)) instance.announcePathsAfterStart();
    if (instance.render === "events") checkEventsWiring(kestrel, instance);
    else instance.exportChangedOptions();
  },

  quiesce: (instance) => instance.addresses?.end(),

  teardown: async (instance) => {
    await instance.close();
  },

  steps: (delivery) => ({
    markPaths: async (ctx: Context) => {
      const paths: unknown = isRecord(ctx.result) ? ctx.result.paths : undefined;
      if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === "string"))
        return ctx.fail("VALIDATION", "delivery.markPaths: result.paths must be a list of strings");
      const marked = await delivery.markPaths(paths);
      if (isErr(marked)) return ctx.fail(marked.error);
      return ok({ ...ctx, result: { ...previousResult(ctx), _markedPaths: marked.value } });
    },
    markWithheld: stepFactory((reason: string) => {
      if (!isWithheldReason(reason))
        throw new KestrelBootError(
          "delivery/static",
          `delivery.markWithheld takes one of ${WITHHELD_REASONS.join(", ")}, not "${reason}"`,
          "step-argument",
        );
      return async (ctx: Context) => {
        const marked = await delivery.markWithheld(reason);
        if (isErr(marked)) return ctx.fail(marked.error);
        return ok(ctx);
      };
    }),
    servedPaths: async (ctx: Context) => {
      const served = await delivery.servedPaths();
      if (isErr(served)) return ctx.fail(served.error);
      return ok({ ...ctx, result: served.value });
    },
    deliveredPaths: async (ctx: Context) =>
      ok({ ...ctx, deliveredPaths: (documents: readonly DocumentLocale[]) => delivery.deliveredPaths(documents) }),
    publish: stepFactory((type: string) => async (ctx: Context) => {
      const id = documentId(ctx);
      if (id === null)
        return ctx.fail("VALIDATION", "delivery.publish: no document id in the result or the event payload");
      const published = await delivery.publish(type, id);
      if (isErr(published)) return ctx.fail(published.error);
      return ok({ ...ctx, result: { ...previousResult(ctx), _delivery: published.value } });
    }),
    unpublish: stepFactory((type: string) => async (ctx: Context) => {
      const id = ctx.params.id ?? (typeof ctx.payload.id === "string" ? ctx.payload.id : undefined);
      if (!id) return ctx.fail("VALIDATION", "delivery.unpublish: no document id in params or the event payload");
      const removed = await delivery.unpublish(type, id);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok(ctx);
    }),
    readStatus: stepFactory((type: string) => async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const rows = await delivery.status(type, ctx.params.id);
      if (isErr(rows)) return ctx.fail(rows.error);
      return ok({ ...ctx, result: rows.value });
    }),
    publishAll: stepFactory((type: string) => async (ctx: Context) => {
      const complete = await (delivery.addresses?.complete(type) ?? ok());
      if (isErr(complete)) return ctx.fail(complete.error);
      const summary = await delivery.publishAll(type);
      if (isErr(summary)) return ctx.fail(summary.error);
      return ok({ ...ctx, result: summary.value });
    }),
    exportIndexes: async (ctx: Context) => {
      const exported = await delivery.exportIndexes();
      if (isErr(exported))
        return ctx.fail(
          transient(
            `delivery.exportIndexes: sitemap.xml, robots.txt and llms.txt were not written: ${exported.error.message}`,
            exported.error,
          ),
        );
      return ok({ ...ctx, result: { ...previousResult(ctx), _indexes: exported.value } });
    },
    exportLlmsFull: async (ctx: Context) => {
      const exported = await delivery.exportLlmsFull();
      if (isErr(exported))
        return ctx.fail(
          transient(
            `delivery.exportLlmsFull: llms-full.txt was not written: ${exported.error.message}`,
            exported.error,
          ),
        );
      return ok({ ...ctx, result: { ...previousResult(ctx), _llmsFull: exported.value } });
    },
    exportSearchIndex: async (ctx: Context) => {
      const exported = await delivery.exportSearchIndex();
      if (isErr(exported))
        return ctx.fail(
          transient(
            `delivery.exportSearchIndex: the search index was not written completely: ${exported.error.message}`,
            exported.error,
          ),
        );
      return ok({ ...ctx, result: { ...previousResult(ctx), _searchIndex: exported.value } });
    },
    exportData: async (ctx: Context) => {
      const { type } = ctx.payload;
      if (type !== undefined && typeof type !== "string")
        return ctx.fail("VALIDATION", "delivery.exportData: payload.type must be the name of a collection");
      const exported = await delivery.exportData(type);
      if (isErr(exported))
        return ctx.fail(
          transient(
            `delivery.exportData: the data files were not written completely: ${exported.error.message}`,
            exported.error,
          ),
        );
      return ok({ ...ctx, result: { ...previousResult(ctx), _data: exported.value } });
    },
    markDependents: stepFactory((type: string) => async (ctx: Context) => {
      const marked = await delivery.markDependents(type, changedIds(ctx.payload));
      if (isErr(marked)) return ctx.fail(marked.error);
      return ok({ ...ctx, result: { ...previousResult(ctx), _dependents: marked.value } });
    }),
    markMoved: async (ctx: Context) => {
      const moves: unknown = ctx.payload.moves;
      if (!Array.isArray(moves) || !moves.every(isMovedPath))
        return ctx.fail(
          "VALIDATION",
          "delivery.markMoved: payload.moves must be a list of { type, id, locale, from, to }",
        );
      const marked = await delivery.markMoved(moves);
      if (isErr(marked)) return ctx.fail(marked.error);
      return ok({ ...ctx, result: { ...previousResult(ctx), _moved: marked.value } });
    },
    markAll: stepFactory((type: string) => async (ctx: Context) => {
      const marked = await delivery.markAll(type);
      if (isErr(marked)) return ctx.fail(marked.error);
      return ok({ ...ctx, result: { ...previousResult(ctx), ...marked.value } });
    }),
    checkBuild: async (ctx: Context) => {
      const build = ctx.payload.build;
      if (typeof build !== "string" || build === "")
        return ctx.fail("VALIDATION", "delivery.checkBuild: payload.build must be a non-empty string");
      const restoredAt = isRecord(ctx.result) ? ctx.result._databaseRestoredAt : undefined;
      const checked = await delivery.checkBuild(build, typeof restoredAt === "number" ? restoredAt : null);
      if (isErr(checked)) return ctx.fail(checked.error);
      return ok({ ...ctx, result: checked.value });
    },
    republishOutput: async (ctx: Context) => {
      const { type, docId, locale } = ctx.payload;
      if (typeof type !== "string" || typeof docId !== "string" || typeof locale !== "string")
        return ctx.fail("VALIDATION", "delivery.republishOutput: payload needs type, docId and locale");
      const rendered = await delivery.republishOutput({ type, docId, locale });
      if (isErr(rendered)) return ctx.fail(rendered.error);
      return ok({ ...ctx, result: { ...previousResult(ctx), ...rendered.value } });
    },
    requestIndexes: async (ctx: Context) => {
      const requested = await delivery.requestIndexes();
      if (isErr(requested)) return ctx.fail(requested.error);
      return ok(ctx);
    },
    resumeStale: async (ctx: Context) => {
      const resumed = await delivery.resumeStale();
      if (isErr(resumed)) return ctx.fail(resumed.error);
      return ok({ ...ctx, result: resumed.value });
    },
    retryStale: async (ctx: Context) => {
      const retried = await delivery.retryStale();
      if (isErr(retried)) return ctx.fail(retried.error);
      return ok({ ...ctx, result: { ...previousResult(ctx), ...retried.value } });
    },
    readStaleStatus: async (ctx: Context) => {
      const status = await delivery.readStaleStatus();
      if (isErr(status)) return ctx.fail(status.error);
      return ok({ ...ctx, result: status.value });
    },
    readTypeStatus: stepFactory((type: string) => {
      if (!delivery.hasType(type))
        throw new KestrelBootError(
          "delivery/static",
          `delivery.readTypeStatus:${type}: the content model has no type "${type}"`,
          "step-argument",
        );
      return async (ctx: Context) => {
        const status = await delivery.readTypeStatus(type);
        if (isErr(status)) return ctx.fail(status.error);
        return ok({ ...ctx, result: status.value });
      };
    }),
    readIndexFile: stepFactory((name: string) => {
      if (!isIndexFileName(name))
        throw new KestrelBootError(
          "delivery/static",
          `delivery.readIndexFile reads one of ${INDEX_FILE_NAMES.join(", ")}, not "${name}"`,
          "step-argument",
        );
      return async (ctx: Context) => {
        const file = await delivery.readIndexFile(name);
        if (isErr(file)) return ctx.fail(file.error);
        if (file.value === null) return ctx.fail("NOT_FOUND", `delivery.readIndexFile: no ${name} has been exported`);
        return ok({ ...ctx, result: exportedFile(file.value) });
      };
    }),
    readSearchIndex: async (ctx: Context) => {
      const file = await delivery.readSearchIndex(ctx.params.file ?? "");
      if (isErr(file)) return ctx.fail(file.error);
      if (file.value === null)
        return ctx.fail("NOT_FOUND", "delivery.readSearchIndex: no search index of this name has been exported");
      return ok({ ...ctx, result: exportedFile(file.value) });
    },
    readData: async (ctx: Context) => {
      const file = await delivery.readData(ctx.params.collection ?? "", ctx.params.file ?? "");
      if (isErr(file)) return ctx.fail(file.error);
      if (file.value === null) return ctx.fail("NOT_FOUND", "delivery.readData: no data file of this name");
      return ok({ ...ctx, result: exportedFile(file.value) });
    },
  }),

  describe: () => ({
    markPaths: {
      effect: "write",
      summary:
        "Mark the live, failed and gone outputs at the paths in result.paths for a re-render (redirected ones are the job of delivery.markWithheld:redirected), and start it outside the request (adds `_markedPaths: { marked }` to the result)",
      reads: ["result.paths"],
      writes: ["result._markedPaths"],
      extendsOutput: { type: "object", properties: { _markedPaths: MARKED }, required: ["_markedPaths"] },
      errors: {
        400: "result.paths is missing or not a list of strings",
        503: "the marks or their jobs could not be written",
      },
    },
    markWithheld: (reason: string) => ({
      effect: "write" as const,
      summary: `Mark every output withheld as ${reason} for a re-render, also one a render still under way stores, start it outside the request and log how many it marked`,
      reads: [],
      writes: [],
      errors: { 503: "the marks or their jobs could not be written" },
    }),
    servedPaths: {
      effect: "read",
      summary: "The paths of every live, failed and withheld output of a delivered type and locale, as result.paths",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: { paths: { type: "array", items: { type: "string" } } },
        required: ["paths"],
      },
    },
    deliveredPaths: {
      effect: "read",
      summary: `Let the steps after it ask where the files of a page are stored at that moment, so that a redirect is published only once its target is delivered; run it in front of them, and trigger their pipeline on ${PATHS_CHANGED}`,
      reads: [],
      writes: ["deliveredPaths"],
    },
    publish: (type: string) => ({
      effect: "write" as const,
      summary: `Render and store published locales of a ${type} (adds \`_delivery\` to the result)`,
      reads: ["result.id?", "payload"],
      writes: ["result._delivery"],
      input: ENVELOPE_INPUT,
      extendsOutput: {
        type: "object",
        properties: { _delivery: { type: "array", items: STATUS_SCHEMA } },
        required: ["_delivery"],
      },
      errors: { 400: "no document id in the result or the event payload" },
    }),
    unpublish: (type: string) => ({
      effect: "write" as const,
      summary: `Remove rendered output of a ${type}`,
      reads: ["params.id", "payload"],
      writes: [],
      input: ENVELOPE_INPUT,
      errors: { 400: "no document id in params or the event payload" },
    }),
    readStatus: (type: string) => ({
      effect: "read" as const,
      summary: `Publish status per locale of a ${type}`,
      reads: ["params.id"],
      writes: ["result"],
      output: { type: "array", items: STATUS_SCHEMA },
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
    publishAll: (type: string) => ({
      effect: "write" as const,
      summary: `Re-render every ${type}, once the module behind site@1 has brought the addresses of the pages up to date`,
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          documents: { type: "number" },
          live: { type: "number" },
          errors: { type: "number" },
          withheld: { type: "number" },
        },
        required: ["documents", "live", "errors", "withheld"],
      },
      errors: {
        503: "a dependency failed, or the addresses of the pages were not up to date in time (`details.reason` `paths-building`, `paths-failed` or `paths-stopping`)",
      },
    }),
    exportIndexes: {
      effect: "write",
      summary:
        "Write sitemap.xml, robots.txt and llms.txt from the outputs that serve a file (live or error) of every delivered type, skipping noindex pages, and with `search.enabled` take the pages that are no longer among them out of the search index files, without waiting for a render (adds `_indexes: { entries }` to the result)",
      reads: [],
      writes: ["result._indexes"],
      extendsOutput: { type: "object", properties: { _indexes: ENTRIES }, required: ["_indexes"] },
      errors: { 503: "a file could not be written or a dependency failed" },
    },
    exportLlmsFull: {
      effect: "write",
      summary:
        "Write llms-full.txt from the stored HTML of the same entries when `llms.full` is set (adds `_llmsFull: { entries }` to the result)",
      reads: [],
      writes: ["result._llmsFull"],
      extendsOutput: { type: "object", properties: { _llmsFull: ENTRIES }, required: ["_llmsFull"] },
      errors: { 503: "the file could not be written or a dependency failed" },
    },
    exportSearchIndex: {
      effect: "write",
      summary:
        "Write one search index file per delivered locale, `_search/<locale>.json` under the prefix, from the stored HTML of the same entries when `search.enabled` is set (adds `_searchIndex: { entries }` to the result)",
      reads: [],
      writes: ["result._searchIndex"],
      extendsOutput: { type: "object", properties: { _searchIndex: ENTRIES }, required: ["_searchIndex"] },
      errors: { 503: "a file could not be written or a dependency failed" },
    },
    exportData: {
      effect: "write",
      summary:
        "Write the data files of the collection payload.type, or of every collection in `data.collections` without it, `_data/<collection>/<locale>.json` under the prefix, from the stored documents that are public now (adds `_data: { entries }` to the result)",
      reads: ["payload"],
      writes: ["result._data"],
      input: { type: "object", properties: { type: { type: "string" } }, required: [], additionalProperties: true },
      extendsOutput: { type: "object", properties: { _data: ENTRIES }, required: ["_data"] },
      errors: { 400: "payload.type is no string", 503: "a file could not be written or a dependency failed" },
    },
    markDependents: (type: string) => ({
      effect: "write" as const,
      summary: `Mark every published output whose last render read the changed ${type} (payload id and ids) for a re-render, and start it outside the request; with \`data.collections\`, ask for the data files that show ${type} as well (adds \`_dependents: { marked }\` to the result)`,
      reads: ["payload"],
      writes: ["result._dependents"],
      input: ENVELOPE_INPUT,
      extendsOutput: { type: "object", properties: { _dependents: MARKED }, required: ["_dependents"] },
      errors: { 503: "the marks or their jobs could not be written" },
    }),
    markMoved: {
      effect: "write",
      summary:
        "Mark the outputs of every delivered locale of every document in payload.moves (site.pathsMoved) for a re-render at its new path, and every output linking to one of them once it is delivered there, and start it outside the request (adds `_moved: { marked }` to the result)",
      reads: ["payload"],
      writes: ["result._moved"],
      input: {
        type: "object",
        properties: {
          moves: {
            type: "array",
            items: {
              type: "object",
              properties: {
                type: { type: "string" },
                id: { type: "string" },
                locale: { type: "string" },
                from: { type: ["string", "null"] },
                to: { type: ["string", "null"] },
              },
              required: ["type", "id", "locale", "from", "to"],
            },
          },
        },
        required: ["moves"],
        additionalProperties: true,
      },
      extendsOutput: { type: "object", properties: { _moved: MARKED }, required: ["_moved"] },
      errors: { 400: "payload.moves is missing or malformed", 503: "the marks or their jobs could not be written" },
    },
    markAll: (type: string) => ({
      effect: "write" as const,
      summary: `Mark every ${type} output for a re-render in the background, including documents that were never delivered (adds \`marked\` to the result)`,
      reads: [],
      writes: ["result"],
      extendsOutput: MARKED,
      errors: { 503: "the marks or their jobs could not be written" },
    }),
    checkBuild: {
      effect: "write",
      summary:
        "Mark every delivered output for a re-render when payload.build differs from the stored build or result._databaseRestoredAt, set by an earlier step, names a database restore not handled yet, then store both",
      reads: ["payload", "result._databaseRestoredAt?"],
      writes: ["result"],
      input: {
        type: "object",
        properties: { build: { type: "string", minLength: 1 } },
        required: ["build"],
        additionalProperties: true,
      },
      output: {
        type: "object",
        properties: { changed: { type: "boolean" }, restored: { type: "boolean" }, marked: { type: "integer" } },
        required: ["changed", "restored", "marked"],
      },
      errors: { 400: "payload.build is missing", 503: "the marks could not be written; the build is not stored" },
    },
    republishOutput: {
      effect: "write",
      summary:
        "Render one marked output (payload type, docId, locale) under a claim; a failed render is recorded on the output and answered as an error so the event delivery retries it",
      reads: ["payload"],
      writes: ["result"],
      input: {
        type: "object",
        properties: { type: { type: "string" }, docId: { type: "string" }, locale: { type: "string" } },
        required: ["type", "docId", "locale"],
        additionalProperties: true,
      },
      extendsOutput: {
        type: "object",
        properties: {
          rendered: { type: "boolean" },
          state: { type: ["string", "null"], enum: ["live", "error", "draft", "withheld", null] },
        },
        required: ["rendered", "state"],
      },
      errors: {
        400: "payload needs type, docId and locale",
        503: "the render failed or another render holds the output",
      },
    },
    requestIndexes: {
      effect: "write",
      summary:
        "Ask for a sitemap.xml, robots.txt and llms.txt export (and an llms-full.txt export with `llms.full` and a search index export with `search.enabled`) without running it here, and for the data files that show the path of a page",
      reads: [],
      writes: [],
      errors: { 503: 'with dependencies.render "events": the export request could not be queued' },
    },
    resumeStale: {
      effect: "write",
      summary:
        "Release expired render claims, unpublish the outputs of types and locales that are no longer delivered, remove old tombstones and orphaned dependency sets, start the re-renders a stopped process or a lost job left marked, and ask for the export of the index files, llms-full.txt, the search index and the data files that miss a change or may hold anything but what their last export wrote",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          released: { type: "integer" },
          swept: { type: "integer" },
          dispatched: { type: "integer" },
          aged: { type: "integer" },
          orphans: { type: "integer" },
          undelivered: UNDELIVERED_COUNTS,
        },
        required: ["released", "swept", "dispatched", "aged", "orphans", "undelivered"],
      },
    },
    retryStale: {
      effect: "write",
      summary:
        "Reset the attempts of every output whose re-render, or the deletion of whose files, failed maxAttempts times and start it again (adds `retried` to the result)",
      reads: [],
      writes: ["result"],
      extendsOutput: { type: "object", properties: { retried: { type: "integer" } }, required: ["retried"] },
    },
    readStaleStatus: {
      effect: "read",
      summary:
        "How many outputs wait for a re-render, failed it, are rendering or have unknown dependencies, the oldest mark, the renders this process abandoned at the timeout, the last index, llms-full.txt, search index and data exports, the outputs unpublished because their type or locale is no longer delivered, how many paths the last scan found that no status row owns, how many files still have to go, and how many renders and file deletions failed. Counts over every type; it names no entry and no address",
      reads: [],
      writes: ["result"],
      output: STALE_STATUS_SCHEMA,
      atomicSafe: true,
    },
    readTypeStatus: (type: string) => ({
      effect: "read" as const,
      summary: `The outputs of ${type} that need a look: the newest failed renders and file deletions with their address, error and attempts left, the redirected and gone ones, and the pages llms-full.txt lists without their text, each with the number of all. It names entries, so guard it with the permission of the type`,
      reads: [],
      writes: ["result"],
      output: TYPE_STATUS_SCHEMA,
      atomicSafe: true,
    }),
    readIndexFile: (name: string) => ({
      effect: "read" as const,
      summary: `Answer ${name} as the last export stored it under the prefix, with the content type the export writes it with, its sha256 as ETag and \`cache-control: no-cache\`; no permission check (the file is public) and it never starts an export`,
      reads: [],
      writes: ["result"],
      binary: true,
      errors: { 404: `no ${name} has been exported`, 503: "the blob store could not be read" },
    }),
    readSearchIndex: {
      effect: "read",
      summary:
        "Answer the search index file params.file, `<locale>.json` of a delivered locale, as the last export stored it, as application/json with its sha256 as ETag and `cache-control: no-cache`; no permission check (the file is public) and it never starts an export",
      reads: ["params.file"],
      writes: ["result"],
      binary: true,
      errors: {
        404: "the name is not the file of a delivered locale, the search is off or no export has written the file",
        503: "the blob store could not be read",
      },
    },
    readData: {
      effect: "read",
      summary:
        "Answer the data file params.file (`<locale>.json` or `<locale>.<part>.json`) of the collection params.collection as an export would write it now, built from the stored documents, as application/json with its sha256 as ETag and `cache-control: no-cache`; no permission check (the file is public)",
      reads: ["params.collection", "params.file"],
      writes: ["result"],
      binary: true,
      errors: {
        404: "the collection is not in `data.collections`, or it has no part of this name",
        503: "the documents could not be read",
      },
    },
  }),
});
