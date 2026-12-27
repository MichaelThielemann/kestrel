import "@michaelthielemann/kestrel-contracts/authn";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import { CONTENT_LOCALES } from "@michaelthielemann/kestrel-contracts/content-locales";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { binaryResult, first, stepFactory, type Context, type Step } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { blockFieldProblem } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { configSchema } from "./config.ts";
import {
  checkPipelineOf,
  compareWithManifest,
  exportsOmittingHiddenBlocks,
  manifestPipelines,
  scheduledEvent,
} from "./derive.ts";
import type { ExportRequest } from "./exports.ts";
import { createTransferDefault, RUNNING_LIMIT, type TransferDefault } from "./impl.ts";
import {
  CONFLICT_MODES,
  EXPORT_REQUEST,
  EXPORT_REQUEST_MALFORMED,
  EXPORT_REQUEST_REFUSALS,
  JOB,
  MODES,
  OMITTABLE_BLOCK_FIELDS,
  REPORT,
  RUNNING,
} from "./schemas.ts";
import type { JobKind } from "./store.ts";
import type { Manifest } from "@michaelthielemann/kestrel";

export {
  TRANSFER_ENTRY_REASONS,
  TRANSFER_JOB_REASONS,
  TRANSFER_LIMITS,
  TRANSFER_REQUEST_REASONS,
  type TransferEntryReason,
  type TransferJobReason,
  type TransferLimit,
  type TransferRequestReason,
} from "./reasons.ts";
export { configSchema } from "./config.ts";
export {
  checkPipelineOf,
  deriveTransferPipelines,
  moduleOfSteps,
  scheduledEvent,
  type DeriveLookup,
  type DerivedTransfer,
  type DeriveProblem,
  type ExportRoute,
  type NotChecked,
  type RouteKind,
  type TransferRoute,
} from "./derive.ts";

/** A part of the blob store the module writes, by the prefix of its keys, and what the files there are to a backup. */
export interface BlobArea {
  prefix: string;
  /** `transient`: files of a running transfer. A backup leaves them out, and an import whose files are gone ends as `failed` with reason `file-missing`. */
  role: "transient";
}

/** The parts of the blob store transfer/default writes with `input` as its config. A host names them in `blobAreas` of its `ops` hook. */
export function blobAreas(input: unknown): BlobArea[] {
  return [{ prefix: z.object({ prefix: configSchema.shape.prefix }).parse(input).prefix, role: "transient" }];
}

const COUNT = /^(0|[1-9][0-9]{0,6})$/;

const RECORDED: readonly string[] = ["importCheck", "foundRefs", "importLoss", "importGaps"];
const NO_CHECKED_ENTRY = { 409: "the run holds no entry of a check pass" };
const recordSummary = (found: string): string =>
  `Record on the entry this check run holds what the check steps before it wrote, ${found}: importCheck (the verdict), foundRefs after references.remap, importLoss after content.planImport, importGaps after content.planComplete, separated by commas; deriveTransferPipelines fills them in`;
const PART = /^(0|[1-9][0-9]{0,8})$/;

function kindOf(step: string, kind: string): JobKind {
  if (kind !== "import" && kind !== "export")
    throw new Error(`transfer.${step}: the kind must be import or export, not "${kind}"`);
  return kind;
}

function readJob(transfer: TransferDefault, kind?: JobKind): Step {
  return async (ctx) => {
    if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
    const found = await transfer.job(ctx.params.id, kind);
    if (isErr(found)) return ctx.fail(found.error);
    if (found.value === null) return ctx.fail("NOT_FOUND", "transfer/default: no such job");
    return ok({ ...ctx, result: found.value });
  };
}

function readRunning(transfer: TransferDefault, kind?: JobKind): Step {
  return async (ctx) => {
    const running = await transfer.running(userOf(ctx, "running"), kind);
    if (isErr(running)) return ctx.fail(running.error);
    return ok({ ...ctx, result: running.value });
  };
}

function cancelJob(transfer: TransferDefault, kind?: JobKind): Step {
  return async (ctx) => {
    if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
    const cancelled = await transfer.cancel(ctx.params.id, kind);
    if (isErr(cancelled)) return ctx.fail(cancelled.error);
    return ok({ ...ctx, result: cancelled.value });
  };
}

function readReport(transfer: TransferDefault, step: string, kind?: JobKind): Step {
  return async (ctx) => {
    if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
    const limit = first(ctx.query.limit) ?? "100";
    const offset = first(ctx.query.offset) ?? "0";
    const outcome = first(ctx.query.outcome);
    if (!COUNT.test(limit) || !COUNT.test(offset) || Number(limit) < 1 || Number(limit) > 500)
      return ctx.fail("VALIDATION", `transfer.${step}: limit must be 1 to 500 and offset a whole number`);
    const refused = await transfer.reportRefusal(ctx.params.id, ctx.identity?.id, kind);
    if (refused !== null) return ctx.fail(refused);
    const report = await transfer.control.report(ctx.params.id, Number(limit), Number(offset), outcome);
    if (isErr(report)) return ctx.fail(report.error);
    return ok({ ...ctx, result: report.value });
  };
}

function userOf(ctx: Context, step: string): string {
  if (!ctx.identity)
    throw new Error(
      `transfer.${step}: no identity on the context (boot's dataflow check proves a preceding step sets it)`,
    );
  return ctx.identity.id;
}

function exportRequest(body: Record<string, unknown>): ExportRequest | null {
  const names = (value: unknown): string[] | undefined | null =>
    value === undefined
      ? undefined
      : Array.isArray(value) && value.every((item) => typeof item === "string")
        ? value.filter((item): item is string => typeof item === "string")
        : null;
  const flag = (value: unknown): boolean | undefined | null =>
    value === undefined ? undefined : typeof value === "boolean" ? value : null;
  const content = names(body.content);
  const locales = names(body.locales);
  const media = flag(body.media);
  const users = flag(body.users);
  const omitHiddenBlocks = flag(body.omitHiddenBlocks);
  if (content === null || locales === null || media === null || users === null || omitHiddenBlocks === null)
    return null;
  return {
    ...(content === undefined ? {} : { content }),
    ...(locales === undefined ? {} : { locales }),
    ...(media === undefined ? {} : { media }),
    ...(users === undefined ? {} : { users }),
    ...(omitHiddenBlocks === undefined ? {} : { omitHiddenBlocks }),
  };
}

function chunkSizes(manifest: Manifest, pipelines: readonly string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const pipeline of manifest.pipelines) {
    if (!pipelines.includes(pipeline.name)) continue;
    for (const step of pipeline.steps) {
      const limit: unknown = step.description?.query?.limit;
      const maximum: unknown =
        typeof limit === "object" && limit !== null && "maximum" in limit ? limit.maximum : undefined;
      if (typeof maximum === "number" && Number.isInteger(maximum) && maximum > 0)
        sizes.set(pipeline.name, Math.min(sizes.get(pipeline.name) ?? maximum, maximum));
    }
  }
  return sizes;
}

function declaresPage(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  const branches = [schema.oneOf, schema.anyOf, schema.allOf].flatMap((union): unknown[] =>
    Array.isArray(union) ? union : [],
  );
  if (branches.some(declaresPage)) return true;
  return isRecord(schema.properties) && "items" in schema.properties && "total" in schema.properties;
}

function unlimitedPages(
  manifest: Manifest,
  pipelines: readonly string[],
  chunks: ReadonlyMap<string, number>,
): string[] {
  return manifest.pipelines
    .filter((pipeline) => pipelines.includes(pipeline.name) && !chunks.has(pipeline.name))
    .filter((pipeline) =>
      pipeline.steps.some(
        (step) => declaresPage(step.description?.output) || declaresPage(step.description?.extendsOutput),
      ),
    )
    .map((pipeline) => pipeline.name);
}

const ROUTE_WRITES = [
  "actor",
  "transferJob",
  "params",
  "body",
  "payload",
  "query",
  "files",
  "remap",
  "importedDocument?",
  "removeUndeclared?",
  "acceptsBroken?",
  "result?",
];

export default defineModule({
  name: "transfer/default",
  provides: [],
  requires: [PERSISTENCE, BLOBSTORE, EVENTS],
  optional: [CONTENT, CONTENT_LOCALES, MEDIA, COMPLETENESS],
  configSchema,
  emits: ["transfer.finished", "transfer.failed"],
  emitsFromConfig: (config) => [
    ...config.routes.flatMap((route) => [
      scheduledEvent(route.pipeline),
      scheduledEvent(checkPipelineOf(route.pipeline)),
    ]),
    ...config.exports.map((route) => scheduledEvent(route.pipeline)),
  ],

  async setup(config, deps): Promise<TransferDefault> {
    const content = deps.find(CONTENT);
    const contentLocales = deps.find(CONTENT_LOCALES);
    const media = deps.find(MEDIA);
    const completeness = deps.find(COMPLETENESS);
    for (const route of config.exports) {
      if (
        route.area === "content" &&
        (content === undefined ||
          route.collection === undefined ||
          !Object.hasOwn(content.model().types, route.collection))
      )
        throw new Error(
          `transfer/default: the export pipeline ${route.pipeline} reads the collection "${route.collection ?? ""}", which no content@1 provider defines`,
        );
      for (const field of route.blockFields ?? []) {
        const problem =
          content === undefined || route.collection === undefined
            ? null
            : blockFieldProblem(content.model(), route.collection, field);
        if (problem !== null)
          throw new Error(
            `transfer/default: the export pipeline ${route.pipeline} names "${field}" in blockFields: ${problem}`,
          );
      }
      if (route.area === "media" && media === undefined)
        throw new Error(
          `transfer/default: the export pipeline ${route.pipeline} reads media, and no media@1 provider loads their files`,
        );
    }
    return createTransferDefault(config, {
      db: maskedPersistence(deps.get(PERSISTENCE)),
      blobs: deps.get(BLOBSTORE),
      events: deps.get(EVENTS),
      logger: deps.logger,
      ...(content === undefined ? {} : { content }),
      ...(contentLocales === undefined ? {} : { contentLocales }),
      ...(media === undefined ? {} : { media }),
      ...(completeness === undefined ? {} : { completeness }),
    });
  },

  attach(transfer, kestrel) {
    const manifest = kestrel.describe();
    const { derived, problems } = compareWithManifest(manifest, transfer.config.routes, transfer.config.exports);
    if (problems.length > 0)
      throw new Error(
        `transfer/default: the import pipelines do not match their save pipelines: ${problems.map((problem) => `${problem.pipeline}${problem.step === undefined ? "" : ` (${problem.step})`} ${problem.message}`).join("; ")}`,
      );
    transfer.attached.notChecked = derived.notChecked;
    transfer.attached.remapped = new Set(
      transfer.config.routes
        .filter(
          (route) =>
            route.collection !== undefined &&
            derived.pipelines.some(
              (pipeline) =>
                pipeline.name === route.pipeline &&
                JSON.stringify(pipeline.steps).includes(`"references.remap:${route.collection}"`),
            ),
        )
        .flatMap((route) => (route.collection === undefined ? [] : [route.collection])),
    );
    const exportPipelines = transfer.config.exports.map((route) => route.pipeline);
    transfer.attached.chunks = chunkSizes(manifest, exportPipelines);
    const unlimited = unlimitedPages(manifest, exportPipelines, transfer.attached.chunks);
    if (unlimited.length > 0)
      throw new Error(
        `transfer/default: the export pipelines ${unlimited.join(", ")} answer pages ({ items, total }) but no read step declares a maximum for query.limit, so an export cannot read them in chunks`,
      );
    for (const { route, fields } of exportsOmittingHiddenBlocks(manifestPipelines(manifest), transfer.config.exports)) {
      transfer.attached.omittedByRead.set(route.pipeline, fields);
      kestrel.warn?.({
        check: "export-omits-hidden-blocks",
        pipeline: route.pipeline,
        message: `the export pipeline ${route.pipeline} mirrors ${route.read}, which runs site.omitHiddenBlocks, so every file it writes leaves the hidden blocks out, and an import that overwrites with it removes them once its creator agrees`,
        hint: "export from a read that does not omit them, and name the block fields in blockFields, so that each export chooses with omitHiddenBlocks",
      });
    }
    transfer.attached.kestrelVersion = manifest.core.version;
    const unobserve = kestrel.observe({
      runEnd: (event) => {
        transfer.scheduler.runEnded(event);
        transfer.exporter.runEnded(event);
      },
    });
    return () => {
      unobserve();
      transfer.scheduler.stop();
      transfer.exporter.stop();
    };
  },

  quiesce(transfer) {
    transfer.scheduler.stop();
    transfer.exporter.stop();
  },

  async teardown(transfer) {
    transfer.scheduler.stop();
    transfer.exporter.stop();
    await Promise.all([transfer.scheduler.idle(), transfer.exporter.idle()]);
  },

  steps: (transfer) => ({
    createUpload: async (ctx: Context) => {
      const size = ctx.body.size;
      const sha256 = ctx.body.sha256;
      if (typeof size !== "number" || typeof sha256 !== "string")
        return ctx.fail("VALIDATION", "transfer.createUpload: size (bytes) and sha256 are required");
      const created = await transfer.createUpload(userOf(ctx, "createUpload"), size, sha256);
      if (isErr(created)) return ctx.fail(created.error);
      return ok({ ...ctx, result: created.value });
    },

    uploadPart: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const part = first(ctx.payload.part);
      if (part === undefined || !PART.test(part))
        return ctx.fail("VALIDATION", "transfer.uploadPart: part must be the number of the part, starting at 0");
      const [file, ...more] = ctx.files;
      if (file === undefined || more.length > 0)
        return ctx.fail("VALIDATION", "transfer.uploadPart takes exactly one file per part");
      const appended = await transfer.appendPart(ctx.params.id, userOf(ctx, "uploadPart"), Number(part), file.data);
      if (isErr(appended)) return ctx.fail(appended.error);
      return ok({ ...ctx, result: appended.value });
    },

    stage: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const staged = await transfer.stage(ctx.params.id, userOf(ctx, "stage"));
      if (isErr(staged)) return ctx.fail(staged.error);
      return ok({ ...ctx, result: staged.value });
    },

    job: readJob(transfer),

    running: readRunning(transfer),

    sweep: async (ctx: Context) => {
      const swept = await transfer.sweep();
      if (isErr(swept)) return ctx.fail(swept.error);
      return ok({ ...ctx, result: swept.value });
    },

    check: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const mode = ctx.body.mode;
      const omitHiddenBlocks = ctx.body.omitHiddenBlocks ?? false;
      if ((mode !== "migration" && mode !== "import") || typeof omitHiddenBlocks !== "boolean")
        return ctx.fail(
          "VALIDATION",
          "transfer.check: mode must be migration or import, and omitHiddenBlocks a boolean",
        );
      const checked = await transfer.check(ctx.params.id, userOf(ctx, "check"), mode, omitHiddenBlocks);
      if (isErr(checked)) return ctx.fail(checked.error);
      return ok({ ...ctx, result: checked.value });
    },

    confirm: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const conflictMode = ctx.body.conflictMode ?? "skip";
      const includeBroken = ctx.body.includeBroken ?? false;
      const { removeHiddenBlocks = false, removeUndeclared = false } = ctx.body;
      if (
        (conflictMode !== "skip" && conflictMode !== "overwrite" && conflictMode !== "stop") ||
        typeof includeBroken !== "boolean" ||
        typeof removeHiddenBlocks !== "boolean" ||
        typeof removeUndeclared !== "boolean"
      )
        return ctx.fail(
          "VALIDATION",
          "transfer.confirm: conflictMode must be skip, overwrite or stop, and includeBroken, removeHiddenBlocks and removeUndeclared booleans",
        );
      const confirmed = await transfer.confirm(
        ctx.params.id,
        userOf(ctx, "confirm"),
        conflictMode,
        includeBroken,
        removeHiddenBlocks,
        removeUndeclared,
      );
      if (isErr(confirmed)) return ctx.fail(confirmed.error);
      return ok({ ...ctx, result: confirmed.value });
    },

    cancel: cancelJob(transfer),

    retry: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const retried = await transfer.retry(ctx.params.id, userOf(ctx, "retry"));
      if (isErr(retried)) return ctx.fail(retried.error);
      return ok({ ...ctx, result: retried.value });
    },

    report: readReport(transfer, "report"),

    readJob: stepFactory((kind: string) => readJob(transfer, kindOf("readJob", kind))),

    cancelJob: stepFactory((kind: string) => cancelJob(transfer, kindOf("cancelJob", kind))),

    readReport: stepFactory((kind: string) => readReport(transfer, "readReport", kindOf("readReport", kind))),

    readRunning: stepFactory((kind: string) => readRunning(transfer, kindOf("readRunning", kind))),

    advance: async (ctx: Context) => {
      let advanced: Awaited<ReturnType<typeof transfer.scheduler.advance>> | undefined;
      try {
        advanced = await transfer.scheduler.advance();
      } finally {
        if (advanced === undefined || isErr(advanced)) transfer.exporter.advanceLater();
      }
      if (isErr(advanced)) return ctx.fail(advanced.error);
      const exported = await transfer.exporter.advance();
      if (isErr(exported)) return ctx.fail(exported.error);
      return ok({ ...ctx, result: { jobs: advanced.value.jobs + exported.value.jobs } });
    },

    startExport: async (ctx: Context) => {
      const request = exportRequest(ctx.body);
      if (request === null) return ctx.fail("VALIDATION", `transfer.startExport: ${EXPORT_REQUEST_MALFORMED}`);
      const started = await transfer.exporter.start(userOf(ctx, "startExport"), request);
      if (isErr(started)) return ctx.fail(started.error);
      const view = await transfer.job(started.value.id);
      if (isErr(view)) return ctx.fail(view.error);
      return ok({ ...ctx, result: view.value });
    },

    describeExport: async (ctx: Context) => {
      const request = exportRequest(ctx.body);
      if (request === null) return ctx.fail("VALIDATION", `transfer.describeExport: ${EXPORT_REQUEST_MALFORMED}`);
      const described = transfer.exporter.describe(request);
      if (isErr(described)) return ctx.fail(described.error);
      return ok({ ...ctx, result: { omittableBlockFields: described.value.omittableBlockFields } });
    },

    exportPart: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const part = first(ctx.payload.part) ?? "0";
      if (!PART.test(part))
        return ctx.fail("VALIDATION", "transfer.exportPart: part must be the number of the part, starting at 0");
      const read = await transfer.exporter.download(ctx.params.id, userOf(ctx, "exportPart"), Number(part));
      if (isErr(read)) return ctx.fail(read.error);
      const result = binaryResult(
        read.value.data,
        "application/octet-stream",
        `kestrel-export-${ctx.params.id}.zip${read.value.parts === 1 ? "" : `.${part}`}`,
      );
      result.headers = { "x-kestrel-parts": String(read.value.parts) };
      return ok({ ...ctx, result });
    },

    loadExportChunk: stepFactory((pipeline: string) => {
      if (!transfer.config.exports.some((route) => route.pipeline === pipeline))
        throw new Error(`transfer.loadExportChunk: "${pipeline}" is not an export pipeline of the config's exports`);
      return async (ctx: Context) => {
        const loaded = await transfer.exporter.load(pipeline, ctx.trigger, ctx.payload, ctx.runId);
        if (isErr(loaded)) return ctx.fail(loaded.error);
        if ("skipped" in loaded.value) return { ...ctx, actor: { userId: "" }, query: {}, payload: {} }.done({});
        return ok({ ...ctx, ...loaded.value });
      };
    }),

    appendExport: async (ctx: Context) => {
      const appended = await transfer.exporter.append(ctx.runId, ctx.result, ctx.keptFields);
      if (isErr(appended)) return ctx.fail(appended.error);
      return ok(ctx);
    },

    loadEntry: stepFactory((route: string) => {
      if (!transfer.config.routes.some((known) => known.pipeline === route))
        throw new Error(`transfer.loadEntry: "${route}" is not an import pipeline of the config's routes`);
      return async (ctx: Context) => {
        const loaded = await transfer.scheduler.load(route, ctx.trigger, ctx.payload, ctx.runId);
        if (isErr(loaded)) return ctx.fail(loaded.error);
        if ("skipped" in loaded.value)
          return {
            ...ctx,
            actor: { userId: "" },
            transferJob: { mode: "import" as const, report: () => undefined },
            remap: { ids: {} },
          }.done({});
        return ok({ ...ctx, ...loaded.value });
      };
    }),

    recordWrite: async (ctx: Context) => {
      const recorded = await transfer.scheduler.recordWrite(ctx.runId, ctx.result);
      if (isErr(recorded)) return ctx.fail(recorded.error);
      return ok(
        ctx.query.expectedUpdatedAt === undefined
          ? ctx
          : { ...ctx, query: { ...ctx.query, expectedUpdatedAt: recorded.value } },
      );
    },

    recordCheck: stepFactory((arg: string) => {
      const keys = arg.split(",");
      const unknown = keys.some((key) => !RECORDED.includes(key)) || !keys.includes("importCheck");
      if (unknown)
        throw new KestrelBootError(
          "transfer/default",
          `transfer.recordCheck:${arg}: the argument lists what the check steps before it write, importCheck and any of foundRefs, importLoss and importGaps, separated by commas; deriveTransferPipelines writes it`,
          "step-argument",
        );
      return async (ctx: Context) => {
        const recorded = await transfer.scheduler.recordCheck(ctx.runId, {
          check: ctx.importCheck,
          loss: keys.includes("importLoss") ? ctx.importLoss : undefined,
          refs: keys.includes("foundRefs") ? ctx.foundRefs : undefined,
          gaps: keys.includes("importGaps") ? ctx.importGaps : undefined,
        });
        if (isErr(recorded)) return ctx.fail(recorded.error);
        return ok(ctx);
      };
    }),
  }),

  describe: () => ({
    createUpload: {
      effect: "write",
      summary:
        "Open an upload of a transfer file for the caller: its total size in bytes and its SHA-256; the parts follow with transfer.uploadPart. While the caller has an upload of the same size and SHA-256 open, that one is the answer and is kept for another uploadTtlSeconds: the next part is number `parts` and starts at byte `received`",
      reads: ["identity", "body"],
      writes: ["result"],
      input: {
        type: "object",
        properties: {
          size: { type: "integer", minimum: 1 },
          sha256: { type: "string", pattern: "^[0-9a-f]{64}$", maxLength: 64 },
        },
        required: ["size", "sha256"],
        additionalProperties: false,
      },
      output: JOB,
      errors: {
        400: "missing or malformed size or sha256",
        409: "the caller has maxOpenUploads other uploads open (`details.reason` `too-many-uploads`, with id, size, received, createdAt and expiresAt of each in `details.uploads`)",
        413: "the size exceeds maxArchiveBytes",
      },
    },
    uploadPart: {
      effect: "write",
      summary:
        "Append part number `part` (from 0, in order, one file per part) to the caller's upload params.id; the part that completes the declared size checks the whole file against its SHA-256",
      reads: ["params.id", "identity", "payload", "files"],
      writes: ["result"],
      multipart: true,
      input: {
        type: "object",
        properties: { part: { type: "string", pattern: "^(0|[1-9][0-9]{0,8})$", maxLength: 9 } },
        required: ["part"],
        additionalProperties: false,
      },
      output: JOB,
      errors: {
        400: "missing id or part, not exactly one file, an empty part, or a file that fails its SHA-256 (the upload is then failed)",
        404: "no upload params.id of the caller",
        409: "a part out of order (`details.reason` `order`), or an upload that takes no more parts (`phase`, with `details.phase`)",
        413: "the part goes past the declared size",
      },
    },
    stage: {
      effect: "write",
      summary:
        "Read the caller's complete upload params.id as a transfer file (ZIP archive or JSON) with every safety check of the format and stage one entry per document locale, media item, framing and user; a refused file fails the job and names the reason",
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: JOB,
      errors: {
        400: "the file is refused: details.reason names why (archive, format, format-version, invalid-entry, duplicate-id, checksum, limit)",
        404: "no upload params.id of the caller",
        409: "the upload is not complete or is staged already (`details.reason` `phase`, with `details.phase`)",
        415: "the file is neither a ZIP archive nor JSON",
      },
    },
    job: {
      effect: "read",
      summary:
        "A transfer job: its phase, sizes, the manifest of a staged file and its counts per area, or why it failed",
      reads: ["params.id"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "missing id", 404: "no such job" },
    },
    running: {
      effect: "read",
      summary: `The transfer jobs of either kind that have not ended yet (every phase but finished, failed and cancelled), oldest first, at most ${RUNNING_LIMIT}: per job its id, kind, phase, when it was created and whether the caller created it; total counts them all`,
      reads: ["identity"],
      writes: ["result"],
      output: RUNNING,
    },
    sweep: {
      effect: "write",
      summary:
        "Remove uploads older than uploadTtlSeconds, finished, failed or cancelled exports older than exportTtlSeconds, and staged, checked, finished or cancelled jobs older than jobRetentionDays, with their parts, entries and staged files; at most 100 per run",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { removed: { type: "integer" } }, required: ["removed"] },
    },
    check: {
      effect: "write",
      summary:
        "Start the check pass of the caller's staged (or already checked) job params.id: mode migration keeps the file's ids, import gives new ones. Every entry runs its check pipeline once, as the caller, and writes nothing; the entries are raised in the background once the step has answered. omitHiddenBlocks (default false) drops the hidden blocks of the incoming documents from the blockFields each collection's export route names, as if the file were marked. For a collection the file marks as lacking hidden blocks, or whose hidden blocks omitHiddenBlocks drops, it counts the hidden blocks each stored document holds in those fields",
      reads: ["params.id", "identity", "body"],
      writes: ["result"],
      input: {
        type: "object",
        properties: { mode: { type: "string", enum: MODES }, omitHiddenBlocks: { type: "boolean" } },
        required: ["mode"],
        additionalProperties: false,
      },
      output: JOB,
      errors: {
        400: "missing id or mode, an omitHiddenBlocks that is not a boolean, or omitHiddenBlocks when no collection of the file has an export route that names blockFields (`details.reason` `omit-hidden-blocks`)",
        404: "no job params.id of the caller",
        409: "the job is neither staged nor checked, or was cancelled before the check began (`details.reason` `phase`, with `details.phase`)",
      },
    },
    confirm: {
      effect: "write",
      summary:
        "Start the import of the checked job params.id, which is planned and run in the background once the step has answered; only the user who created the job may. conflictMode skip (default) leaves changed and conflicting entries alone, overwrite writes over them, stop refuses to start while the check found any; includeBroken imports entries whose ref fields, links or media ids point at nothing; removeHiddenBlocks, only with overwrite, lets it write over stored documents whose hidden blocks the file lacks, which it otherwise skips (reason hidden-blocks); removeUndeclared imports an entry of the file without what the site does not declare, and lets overwrite delete such parts of stored documents; it otherwise skips these entries (reasons undeclared-in-file, undeclared-content)",
      reads: ["params.id", "identity", "body"],
      writes: ["result"],
      input: {
        type: "object",
        properties: {
          conflictMode: { type: "string", enum: CONFLICT_MODES },
          includeBroken: { type: "boolean" },
          removeHiddenBlocks: { type: "boolean" },
          removeUndeclared: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: JOB,
      errors: {
        400: "missing id, an invalid conflictMode, includeBroken, removeHiddenBlocks or removeUndeclared, or removeHiddenBlocks with a conflictMode other than overwrite (`details.reason` `remove-hidden-blocks`)",
        403: "the caller did not create the job (`details.reason` `creator`)",
        404: "no such job",
        409: "the job is not checked (`details.reason` `phase`, with `details.phase`), or stop mode and the check found conflicting, changed or invalid entries (`details.reason` `stop`)",
      },
    },
    cancel: {
      effect: "write",
      summary:
        "Cancel the job params.id, an upload that is not staged yet, an import that is staged, checked or in its check pass or import, or an export that is reading or packing: no further entry or chunk runs; the parts of an upload are removed, what an import wrote stays, and the export's creator may start another",
      reads: ["params.id"],
      writes: ["result"],
      output: JOB,
      errors: {
        400: "missing id",
        404: "no such job",
        409: "the job is past cancelling (`details.reason` `phase`, with `details.phase`)",
      },
    },
    retry: {
      effect: "write",
      summary:
        "Schedule the failed entries of the finished job params.id again, which run in the background once the step has answered; only the user who created the job may",
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: JOB,
      errors: {
        400: "missing id",
        403: "the caller did not create the job (`details.reason` `creator`)",
        404: "no such job",
        409: "the job is not finished, or was cancelled before the retry began (`details.reason` `phase`, with `details.phase`), or has no failed entries (`none-failed`)",
      },
    },
    report: {
      effect: "read",
      summary:
        "One page of the report of job params.id, in entry order, for an export only the entries it failed at: per entry its area, ids, a label, the check verdict, the outcome and why, the passes it ran, its attempts, the failure and, after the check pass of an import, what an import with conflictMode overwrite does with it",
      reads: ["params.id", "query", "identity?"],
      writes: ["result"],
      query: {
        limit: { type: "integer", minimum: 1, maximum: 500 },
        offset: { type: "integer", minimum: 0 },
        outcome: { type: "string" },
      },
      output: REPORT,
      errors: {
        400: "missing id, or an invalid limit or offset",
        403: "the caller did not start the export (`details.reason` `creator`)",
        404: "no such job",
      },
    },
    readJob: (kind: string) => ({
      effect: "read" as const,
      summary: `A transfer job of kind ${kind}: its phase, sizes, the manifest of a staged file and its counts per area, or why it failed; a job of the other kind answers like an unknown id`,
      reads: ["params.id"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "missing id", 404: `no such job, or a job that is not of kind ${kind}` },
    }),
    cancelJob: (kind: string) => ({
      effect: "write" as const,
      summary: `Cancel the job params.id of kind ${kind}, as transfer.cancel does; a job of the other kind answers like an unknown id and stays as it is`,
      reads: ["params.id"],
      writes: ["result"],
      output: JOB,
      errors: {
        400: "missing id",
        404: `no such job, or a job that is not of kind ${kind}`,
        409: "the job is past cancelling (`details.reason` `phase`, with `details.phase`)",
      },
    }),
    readReport: (kind: string) => ({
      effect: "read" as const,
      summary: `One page of the report of job params.id of kind ${kind}, as transfer.report answers it; a job of the other kind answers like an unknown id`,
      reads: ["params.id", "query", "identity?"],
      writes: ["result"],
      query: {
        limit: { type: "integer", minimum: 1, maximum: 500 },
        offset: { type: "integer", minimum: 0 },
        outcome: { type: "string" },
      },
      output: REPORT,
      errors: {
        400: "missing id, or an invalid limit or offset",
        403: "the job is an export the caller did not start (`details.reason` `creator`)",
        404: `no such job, or a job that is not of kind ${kind}`,
      },
    }),
    readRunning: (kind: string) => ({
      effect: "read" as const,
      summary: `The transfer jobs of kind ${kind} that have not ended yet, as transfer.running lists them`,
      reads: ["identity"],
      writes: ["result"],
      output: RUNNING,
    }),
    advance: {
      effect: "write",
      summary:
        "Move every running job on: release entries whose run reported nothing for stuckAfterSeconds, raise up to raiseBatch entries per job of the current pass and wave through events@1, complete the check pass, plan the import, start the next wave and the relink pass and finish jobs, one step after the other until an entry of the job runs; raise the next chunk of every export and pack an export whose reads are done",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { jobs: { type: "integer" } }, required: ["jobs"] },
    },
    loadEntry: (route: string) => ({
      effect: "write" as const,
      summary: `Load the entry the event of import route ${route} names (data jobId, entry, pass, nonce, generation) into body, payload, query, params and files as a request would carry it, claim it for this run, and write the job's creator to actor, the job's mode and its report to transferJob and the ids to rewrite to remap. Refuses any trigger but the route's own events; ends the run at once with an empty answer, which any field grant covers, for a job that is gone or cancelled, a settled entry, an event of the job for an earlier run of the entry, a claim another run holds and a change to the importing account itself; the job's entries and report tell why`,
      reads: ["payload"],
      writes: ROUTE_WRITES,
      input: {
        type: "object",
        properties: {
          jobId: { type: "string" },
          entry: { type: "integer" },
          pass: { type: "string" },
          nonce: { type: "string" },
          generation: { type: "integer" },
        },
        additionalProperties: true,
      },
      terminalOutput: { type: "object", properties: {}, required: [], additionalProperties: false },
      errors: {
        403: "not an event of this route, a wrong nonce, the job of an export, an entry the job does not have, or one not scheduled for this pass",
      },
    }),
    startExport: {
      effect: "write",
      summary:
        "Start an export for the caller: the collections named in content, media and users, in the locales named (all locales of the content model when none are). omitHiddenBlocks (default false) leaves the hidden blocks out of the blockFields of each chosen collection that names them and marks those collections in the manifest. transfer.advance reads it chunk by chunk through the export pipelines, as the caller, and packs it into an archive in parts",
      reads: ["identity", "body"],
      writes: ["result"],
      input: EXPORT_REQUEST,
      output: JOB,
      errors: {
        400: EXPORT_REQUEST_REFUSALS,
        409: "an export of the caller is still running (`details.reason` `export-running`)",
      },
    },
    describeExport: {
      effect: "read",
      summary:
        "What transfer.startExport would do with the same body, without starting it: per chosen collection whose export route names blockFields, those fields, the ones omitHiddenBlocks leaves the hidden blocks out of. An empty omittableBlockFields means transfer.startExport refuses omitHiddenBlocks for that choice; every validation refusal (400) of transfer.startExport answers here the same; the running-export limit (409) is not predicted",
      reads: ["body"],
      writes: ["result"],
      input: EXPORT_REQUEST,
      output: {
        type: "object",
        properties: { omittableBlockFields: OMITTABLE_BLOCK_FIELDS },
        required: ["omittableBlockFields"],
      },
      errors: { 400: EXPORT_REQUEST_REFUSALS },
    },
    exportPart: {
      effect: "read",
      summary:
        "Part `part` (from 0, default 0) of the caller's finished export params.id as binary; the header x-kestrel-parts and the job's parts, size and sha256 tell how many parts there are and what the whole file must match",
      reads: ["params.id", "identity", "payload"],
      writes: ["result"],
      binary: true,
      query: { part: { type: "integer", minimum: 0 } },
      errors: {
        400: "missing id or a malformed part",
        403: "the caller did not start the export (`details.reason` `creator`)",
        404: "no such export, or no such part",
        409: "the export is not finished (`details.reason` `phase`, with `details.phase`)",
      },
    },
    loadExportChunk: (pipeline: string) => ({
      effect: "write" as const,
      summary: `Load the chunk of an export the event of export pipeline ${pipeline} names (data jobId, nonce, generation), claim it for this run, and write the export's creator to actor and the chunk's limit, offset and locale to query and payload, as a list request would carry them. Refuses any trigger but the pipeline's own events; ends the run at once with an empty answer, which any field grant covers, for an export that is gone, cancelled or finished, an event another one replaced or whose chunk is read, and a claim another run holds`,
      reads: ["payload"],
      writes: ["actor", "query", "payload", "result?"],
      input: {
        type: "object",
        properties: { jobId: { type: "string" }, nonce: { type: "string" }, generation: { type: "integer" } },
        additionalProperties: true,
      },
      terminalOutput: { type: "object", properties: {}, required: [], additionalProperties: false },
      errors: {
        403: "not an event of this pipeline, a wrong nonce, the job of an import, or a chunk of another pipeline",
      },
    }),
    appendExport: {
      effect: "write",
      summary:
        "Add the items the read steps answered (a page, a list or one document), to the export whose chunk this run holds, with the file of every media item loaded through media@1, and move the export on to its next chunk; refuse it when keptFields leaves out a field the file would hold",
      reads: ["result"],
      writes: [],
      errors: { 403: "the account may not see every field of the area", 409: "the run holds no chunk of an export" },
    },
    recordWrite: {
      effect: "write",
      summary:
        "Note on the entries of the document this import run has just written which version the write left (updatedAt of the result), so that the import does not take its own writes for somebody else's change; a further write of the same run is held to that version. deriveTransferPipelines puts it after every step that writes a document",
      reads: ["result", "query"],
      writes: ["query"],
      atomicSafe: true,
      storesDocument: false,
      errors: { 409: "the run no longer holds its entry" },
    },
    recordCheck: (arg: string) => ({
      effect: "write" as const,
      summary: recordSummary(arg),
      reads: [
        "importCheck?",
        ...(arg.includes("foundRefs") ? ["foundRefs?"] : []),
        ...(arg.includes("importLoss") ? ["importLoss?"] : []),
        ...(arg.includes("importGaps") ? ["importGaps?"] : []),
      ],
      writes: [],
      errors: NO_CHECKED_ENTRY,
    }),
  }),
});
