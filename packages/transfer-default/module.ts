import "@michaelthielemann/kestrel-contracts/authn";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { binaryResult, first, stepFactory, type Context, type Step } from "@michaelthielemann/kestrel/context";
import { defineModule, type JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { blockFieldProblem } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { configSchema } from "./config.ts";
import { checkPipelineOf, compareWithManifest, exportsOmittingHiddenBlocks, manifestPipelines, scheduledEvent } from "./derive.ts";
import type { ExportRequest } from "./exports.ts";
import { createTransferDefault, type TransferDefault } from "./impl.ts";
import type { JobKind } from "./store.ts";
import type { Manifest } from "@michaelthielemann/kestrel";

export { configSchema } from "./config.ts";
export { checkPipelineOf, deriveTransferPipelines, moduleOfSteps, scheduledEvent, type DeriveLookup, type DerivedTransfer, type DeriveProblem, type ExportRoute, type NotChecked, type RouteKind, type TransferRoute } from "./derive.ts";

const MODES = ["migration", "import"];
const CONFLICT_MODES = ["skip", "overwrite", "stop"];
const COUNT = /^(0|[1-9][0-9]{0,6})$/;

const PART = /^(0|[1-9][0-9]{0,8})$/;

function kindOf(step: string, kind: string): JobKind {
  if (kind !== "import" && kind !== "export") throw new Error(`transfer.${step}: the kind must be import or export, not "${kind}"`);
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
    if (!COUNT.test(limit) || !COUNT.test(offset) || Number(limit) < 1 || Number(limit) > 500) return ctx.fail("VALIDATION", `transfer.${step}: limit must be 1 to 500 and offset a whole number`);
    const found = await transfer.job(ctx.params.id, kind);
    if (isErr(found)) return ctx.fail(found.error);
    if (found.value === null) return ctx.fail("NOT_FOUND", "transfer/default: no such job");
    const report = await transfer.control.report(ctx.params.id, Number(limit), Number(offset), outcome);
    if (isErr(report)) return ctx.fail(report.error);
    return ok({ ...ctx, result: report.value });
  };
}

function userOf(ctx: Context, step: string): string {
  if (!ctx.identity) throw new Error(`transfer.${step}: no identity on the context (boot's dataflow check proves a preceding step sets it)`);
  return ctx.identity.id;
}

const REFUSAL: JsonSchema = {
  type: ["object", "null"],
  properties: { reason: { type: "string" }, message: { type: "string" }, member: { type: "string" }, line: { type: "integer" }, limit: { type: "string" } },
  required: ["reason", "message"],
};

const SUMMARY: JsonSchema = { type: ["object", "null"], additionalProperties: { type: "object", additionalProperties: { type: "integer" } } };

const OVERWRITE_COUNTS: JsonSchema = {
  type: "object",
  properties: { neither: { type: "integer" }, includeBroken: { type: "integer" }, removeHiddenBlocks: { type: "integer" }, both: { type: "integer" } },
  required: ["neither", "includeBroken", "removeHiddenBlocks", "both"],
};

const OVERWRITE_SUMMARY: JsonSchema = {
  type: ["object", "null"],
  description: "After the check pass of an import: how many entries an import with conflictMode overwrite writes over stored ones, under each choice of includeBroken and removeHiddenBlocks (neither, includeBroken alone, removeHiddenBlocks alone, both), in total and per area of summary",
  properties: { total: OVERWRITE_COUNTS, areas: { type: "object", additionalProperties: OVERWRITE_COUNTS } },
  required: ["total", "areas"],
};

const OVERWRITE_PLAN: JsonSchema = {
  type: ["object", "null"],
  description: "After the check pass of an import: what an import with conflictMode overwrite does with the entry. With every option of requires on, action replace writes over the stored entry, write writes one not stored yet, unchanged and skip (with reason) leave it alone; without one of requires it is skipped instead",
  properties: {
    action: { type: "string", enum: ["replace", "write", "unchanged", "skip"] },
    reason: { type: ["string", "null"] },
    requires: { type: "array", items: { type: "string", enum: ["includeBroken", "removeHiddenBlocks"] } },
  },
  required: ["action", "reason", "requires"],
};

const JOB: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    kind: { type: "string", enum: ["import", "export"] },
    phase: { type: "string", enum: ["uploading", "uploaded", "staging", "staged", "failed", "checking", "checked", "importing", "relinking", "exporting", "packing", "finished", "cancelled"] },
    size: { type: "integer" },
    received: { type: "integer" },
    parts: { type: "integer" },
    createdAt: { type: "integer" },
    expiresAt: { type: "integer" },
    failure: REFUSAL,
    manifest: { type: ["object", "null"] },
    counts: {
      type: ["object", "null"],
      properties: { content: { type: "object", additionalProperties: { type: "integer" } }, media: { type: "integer" }, framing: { type: "integer" }, users: { type: "integer" } },
      required: ["content", "media", "framing", "users"],
    },
    mode: { type: ["string", "null"], enum: [...MODES, null] },
    conflictMode: { type: ["string", "null"], enum: [...CONFLICT_MODES, null] },
    includeBroken: { type: "boolean" },
    removeHiddenBlocks: { type: "boolean" },
    omitHiddenBlocks: { type: "boolean" },
    hiddenBlocks: { type: ["object", "null"], additionalProperties: { type: "integer" } },
    wave: { type: ["integer", "null"] },
    summary: SUMMARY,
    overwrite: OVERWRITE_SUMMARY,
    blocking: { type: ["integer", "null"], description: "In phase checked: how many entries the check pass found conflicting, changed or invalid; null in every other phase and for an export" },
    stopBlocked: { type: ["boolean", "null"], description: "In phase checked: whether transfer.confirm with conflictMode stop refuses to start, because blocking is above 0; null in every other phase and for an export" },
    finishedAt: { type: ["integer", "null"] },
    sha256: { type: ["string", "null"] },
    progress: { type: "object", properties: { total: { type: "integer" }, settled: { type: "integer" } }, required: ["total", "settled"] },
    notChecked: { type: "array", items: { type: "object", properties: { pipeline: { type: "string" }, step: { type: "string" } }, required: ["pipeline", "step"] } },
  },
  required: ["id", "kind", "phase", "size", "received", "parts", "createdAt", "expiresAt", "failure", "manifest", "counts", "mode", "conflictMode", "includeBroken", "removeHiddenBlocks", "omitHiddenBlocks", "hiddenBlocks", "wave", "summary", "overwrite", "blocking", "stopBlocked", "finishedAt", "notChecked"],
};

const HIDDEN_BLOCKS: JsonSchema = { type: "array", items: { type: "object", properties: { field: { type: "string" }, count: { type: ["integer", "null"] } }, required: ["field", "count"] } };

const MISSING: JsonSchema = { type: "array", items: { type: "object", properties: { field: { type: "string" }, target: { type: "string" }, id: { type: "string" }, via: { type: "string", enum: ["field", "body"] } }, required: ["field", "target", "id", "via"] } };

const REPORT: JsonSchema = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          entry: { type: "integer" },
          area: { type: "string", enum: ["content", "media", "framing", "users", "details", "flag"] },
          collection: { type: ["string", "null"] },
          locale: { type: ["string", "null"] },
          sourceId: { type: ["string", "null"] },
          targetId: { type: ["string", "null"] },
          label: { type: ["string", "null"] },
          check: { type: ["string", "null"], enum: ["new", "unchanged", "changed", "conflict", "invalid", null] },
          outcome: { type: ["string", "null"], enum: ["created", "updated", "unchanged", "skipped", "failed", "cancelled", "deferred", null] },
          reason: { type: ["string", "null"] },
          passes: { type: "array", items: { type: "string", enum: ["check", "import", "relink"] } },
          attempts: { type: "integer" },
          failure: { type: ["object", "null"], properties: { code: { type: "string" }, reason: { type: "string" }, step: { type: "string" }, message: { type: "string" }, fields: {} }, required: ["code"] },
          notes: { type: "array", items: { type: "object", properties: { reason: { type: "string" }, document: { type: "string" }, locale: { type: "string" }, field: { type: "string" }, value: { type: "string" }, written: { type: "string" } }, required: ["reason", "document"] } },
          problems: { type: "object", properties: { missing: MISSING, broken: MISSING, cycle: { type: "array", items: { type: "string" } }, defer: { type: "array", items: { type: "string" } }, path: { type: "object" }, hiddenBlocks: HIDDEN_BLOCKS }, required: [] },
          overwrite: OVERWRITE_PLAN,
        },
        required: ["entry", "area", "collection", "locale", "sourceId", "targetId", "label", "check", "outcome", "reason", "passes", "attempts", "failure", "notes", "problems", "overwrite"],
      },
    },
    total: { type: "integer" },
  },
  required: ["items", "total"],
};

function exportRequest(body: Record<string, unknown>): ExportRequest | null {
  const names = (value: unknown): string[] | undefined | null => (value === undefined ? undefined : Array.isArray(value) && value.every((item) => typeof item === "string") ? value.filter((item): item is string => typeof item === "string") : null);
  const flag = (value: unknown): boolean | undefined | null => (value === undefined ? undefined : typeof value === "boolean" ? value : null);
  const content = names(body.content);
  const locales = names(body.locales);
  const media = flag(body.media);
  const users = flag(body.users);
  const omitHiddenBlocks = flag(body.omitHiddenBlocks);
  if (content === null || locales === null || media === null || users === null || omitHiddenBlocks === null) return null;
  return { ...(content === undefined ? {} : { content }), ...(locales === undefined ? {} : { locales }), ...(media === undefined ? {} : { media }), ...(users === undefined ? {} : { users }), ...(omitHiddenBlocks === undefined ? {} : { omitHiddenBlocks }) };
}

function chunkSizes(manifest: Manifest, pipelines: readonly string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const pipeline of manifest.pipelines) {
    if (!pipelines.includes(pipeline.name)) continue;
    for (const step of pipeline.steps) {
      const limit: unknown = step.description?.query?.limit;
      const maximum: unknown = typeof limit === "object" && limit !== null && "maximum" in limit ? limit.maximum : undefined;
      if (typeof maximum === "number" && Number.isInteger(maximum) && maximum > 0) sizes.set(pipeline.name, Math.min(sizes.get(pipeline.name) ?? maximum, maximum));
    }
  }
  return sizes;
}

function declaresPage(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  const branches = [schema.oneOf, schema.anyOf, schema.allOf].flatMap((union): unknown[] => (Array.isArray(union) ? union : []));
  if (branches.some(declaresPage)) return true;
  return isRecord(schema.properties) && "items" in schema.properties && "total" in schema.properties;
}

function unlimitedPages(manifest: Manifest, pipelines: readonly string[], chunks: ReadonlyMap<string, number>): string[] {
  return manifest.pipelines
    .filter((pipeline) => pipelines.includes(pipeline.name) && !chunks.has(pipeline.name))
    .filter((pipeline) => pipeline.steps.some((step) => declaresPage(step.description?.output) || declaresPage(step.description?.extendsOutput)))
    .map((pipeline) => pipeline.name);
}

const ROUTE_WRITES = ["actor", "transferJob", "params", "body", "payload", "query", "files", "remap", "result?"];

export default defineModule({
  name: "transfer/default",
  provides: [],
  requires: [PERSISTENCE, BLOBSTORE, EVENTS],
  optional: [CONTENT, MEDIA],
  configSchema,
  emits: ["transfer.finished"],
  emitsFromConfig: (config) => [...config.routes.flatMap((route) => [scheduledEvent(route.pipeline), scheduledEvent(checkPipelineOf(route.pipeline))]), ...config.exports.map((route) => scheduledEvent(route.pipeline))],

  async setup(config, deps): Promise<TransferDefault> {
    const content = deps.find(CONTENT);
    const media = deps.find(MEDIA);
    for (const route of config.exports) {
      if (route.area === "content" && (content === undefined || route.collection === undefined || !Object.hasOwn(content.model().types, route.collection))) throw new Error(`transfer/default: the export pipeline ${route.pipeline} reads the collection "${route.collection ?? ""}", which no content@1 provider defines`);
      for (const field of route.blockFields ?? []) {
        const problem = content === undefined || route.collection === undefined ? null : blockFieldProblem(content.model(), route.collection, field);
        if (problem !== null) throw new Error(`transfer/default: the export pipeline ${route.pipeline} names "${field}" in blockFields: ${problem}`);
      }
      if (route.area === "media" && media === undefined) throw new Error(`transfer/default: the export pipeline ${route.pipeline} reads media, and no media@1 provider loads their files`);
    }
    return createTransferDefault(config, { db: deps.get(PERSISTENCE), blobs: deps.get(BLOBSTORE), events: deps.get(EVENTS), logger: deps.logger, ...(content === undefined ? {} : { content }), ...(media === undefined ? {} : { media }) });
  },

  attach(transfer, kestrel) {
    const manifest = kestrel.describe();
    const { derived, problems } = compareWithManifest(manifest, transfer.config.routes, transfer.config.exports);
    if (problems.length > 0) throw new Error(`transfer/default: the import pipelines do not match their save pipelines: ${problems.map((problem) => `${problem.pipeline}${problem.step === undefined ? "" : ` (${problem.step})`} ${problem.message}`).join("; ")}`);
    transfer.attached.notChecked = derived.notChecked;
    transfer.attached.remapped = new Set(transfer.config.routes.filter((route) => route.collection !== undefined && derived.pipelines.some((pipeline) => pipeline.name === route.pipeline && JSON.stringify(pipeline.steps).includes(`"references.remap:${route.collection}"`))).flatMap((route) => (route.collection === undefined ? [] : [route.collection])));
    const exportPipelines = transfer.config.exports.map((route) => route.pipeline);
    transfer.attached.chunks = chunkSizes(manifest, exportPipelines);
    const unlimited = unlimitedPages(manifest, exportPipelines, transfer.attached.chunks);
    if (unlimited.length > 0) throw new Error(`transfer/default: the export pipelines ${unlimited.join(", ")} answer pages ({ items, total }) but no read step declares a maximum for query.limit, so an export cannot read them in chunks`);
    for (const { route, fields } of exportsOmittingHiddenBlocks(manifestPipelines(manifest), transfer.config.exports)) {
      transfer.attached.omittedByRead.set(route.pipeline, fields);
      kestrel.warn?.({ check: "export-omits-hidden-blocks", pipeline: route.pipeline, message: `the export pipeline ${route.pipeline} mirrors ${route.read}, which runs site.omitHiddenBlocks: every file it writes leaves the hidden blocks out, and an import that overwrites with it removes them once its creator agrees; export from a read that does not omit them, and name the block fields in blockFields so that each export chooses with omitHiddenBlocks` });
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
      if (typeof size !== "number" || typeof sha256 !== "string") return ctx.fail("VALIDATION", "transfer.createUpload: size (bytes) and sha256 are required");
      const created = await transfer.createUpload(userOf(ctx, "createUpload"), size, sha256);
      if (isErr(created)) return ctx.fail(created.error);
      return ok({ ...ctx, result: created.value });
    },

    uploadPart: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const part = first(ctx.payload.part);
      if (part === undefined || !PART.test(part)) return ctx.fail("VALIDATION", "transfer.uploadPart: part must be the number of the part, starting at 0");
      const [file, ...more] = ctx.files;
      if (file === undefined || more.length > 0) return ctx.fail("VALIDATION", "transfer.uploadPart takes exactly one file per part");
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

    sweep: async (ctx: Context) => {
      const swept = await transfer.sweep();
      if (isErr(swept)) return ctx.fail(swept.error);
      return ok({ ...ctx, result: swept.value });
    },

    check: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const mode = ctx.body.mode;
      const omitHiddenBlocks = ctx.body.omitHiddenBlocks ?? false;
      if ((mode !== "migration" && mode !== "import") || typeof omitHiddenBlocks !== "boolean") return ctx.fail("VALIDATION", "transfer.check: mode must be migration or import, and omitHiddenBlocks a boolean");
      const checked = await transfer.check(ctx.params.id, userOf(ctx, "check"), mode, omitHiddenBlocks);
      if (isErr(checked)) return ctx.fail(checked.error);
      return ok({ ...ctx, result: checked.value });
    },

    confirm: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const conflictMode = ctx.body.conflictMode ?? "skip";
      const includeBroken = ctx.body.includeBroken ?? false;
      const removeHiddenBlocks = ctx.body.removeHiddenBlocks ?? false;
      if ((conflictMode !== "skip" && conflictMode !== "overwrite" && conflictMode !== "stop") || typeof includeBroken !== "boolean" || typeof removeHiddenBlocks !== "boolean") return ctx.fail("VALIDATION", "transfer.confirm: conflictMode must be skip, overwrite or stop, and includeBroken and removeHiddenBlocks booleans");
      const confirmed = await transfer.confirm(ctx.params.id, userOf(ctx, "confirm"), conflictMode, includeBroken, removeHiddenBlocks);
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

    advance: async (ctx: Context) => {
      const advanced = await transfer.scheduler.advance();
      if (isErr(advanced)) return ctx.fail(advanced.error);
      const exported = await transfer.exporter.advance();
      if (isErr(exported)) return ctx.fail(exported.error);
      return ok({ ...ctx, result: { jobs: advanced.value.jobs + exported.value.jobs } });
    },

    startExport: async (ctx: Context) => {
      const request = exportRequest(ctx.body);
      if (request === null) return ctx.fail("VALIDATION", "transfer.startExport: content and locales must be lists of names, media, users and omitHiddenBlocks booleans");
      const started = await transfer.exporter.start(userOf(ctx, "startExport"), request);
      if (isErr(started)) return ctx.fail(started.error);
      const view = await transfer.job(started.value.id);
      if (isErr(view)) return ctx.fail(view.error);
      return ok({ ...ctx, result: view.value });
    },

    exportPart: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const part = first(ctx.payload.part) ?? "0";
      if (!PART.test(part)) return ctx.fail("VALIDATION", "transfer.exportPart: part must be the number of the part, starting at 0");
      const read = await transfer.exporter.download(ctx.params.id, userOf(ctx, "exportPart"), Number(part));
      if (isErr(read)) return ctx.fail(read.error);
      const result = binaryResult(read.value.data, "application/octet-stream", `kestrel-export-${ctx.params.id}.zip${read.value.parts === 1 ? "" : `.${part}`}`);
      result.headers = { "x-kestrel-parts": String(read.value.parts) };
      return ok({ ...ctx, result });
    },

    loadExportChunk: stepFactory((pipeline: string) => {
      if (!transfer.config.exports.some((route) => route.pipeline === pipeline)) throw new Error(`transfer.loadExportChunk: "${pipeline}" is not an export pipeline of the config's exports`);
      return async (ctx: Context) => {
        const loaded = await transfer.exporter.load(pipeline, ctx.trigger, ctx.payload, ctx.runId);
        if (isErr(loaded)) return ctx.fail(loaded.error);
        if ("skipped" in loaded.value) return { ...ctx, actor: { userId: "" }, query: {}, payload: {} }.done({});
        return ok({ ...ctx, ...loaded.value });
      };
    }),

    appendExport: async (ctx: Context) => {
      const appended = await transfer.exporter.append(ctx.runId, ctx.result);
      if (isErr(appended)) return ctx.fail(appended.error);
      return ok(ctx);
    },

    loadEntry: stepFactory((route: string) => {
      if (!transfer.config.routes.some((known) => known.pipeline === route)) throw new Error(`transfer.loadEntry: "${route}" is not an import pipeline of the config's routes`);
      return async (ctx: Context) => {
        const loaded = await transfer.scheduler.load(route, ctx.trigger, ctx.payload, ctx.runId);
        if (isErr(loaded)) return ctx.fail(loaded.error);
        if ("skipped" in loaded.value) return { ...ctx, actor: { userId: "" }, transferJob: { mode: "import" as const, report: () => undefined }, remap: { ids: {} } }.done({});
        return ok({ ...ctx, ...loaded.value });
      };
    }),

    recordCheck: async (ctx: Context) => {
      const recorded = await transfer.scheduler.recordCheck(ctx.runId, ctx.importCheck, ctx.foundRefs);
      if (isErr(recorded)) return ctx.fail(recorded.error);
      return ok(ctx);
    },
  }),

  describe: () => ({
    createUpload: {
      effect: "write",
      summary: "Open an upload of a transfer file for the caller: its total size in bytes and its SHA-256; the parts follow with transfer.uploadPart",
      reads: ["identity", "body"],
      writes: ["result"],
      input: { type: "object", properties: { size: { type: "integer", minimum: 1 }, sha256: { type: "string", pattern: "^[0-9a-f]{64}$" } }, required: ["size", "sha256"], additionalProperties: false },
      output: JOB,
      errors: { 400: "missing or malformed size or sha256", 409: "the caller has maxOpenUploads uploads open", 413: "the size exceeds maxArchiveBytes" },
    },
    uploadPart: {
      effect: "write",
      summary: "Append part number `part` (from 0, in order, one file per part) to the caller's upload params.id; the part that completes the declared size checks the whole file against its SHA-256",
      reads: ["params.id", "identity", "payload", "files"],
      writes: ["result"],
      multipart: true,
      input: { type: "object", properties: { part: { type: "string", pattern: "^(0|[1-9][0-9]{0,8})$" } }, required: ["part"], additionalProperties: false },
      output: JOB,
      errors: { 400: "missing id or part, not exactly one file, an empty part, or a file that fails its SHA-256 (the upload is then failed)", 404: "no upload params.id of the caller", 409: "a part out of order, or an upload that takes no more parts", 413: "the part goes past the declared size" },
    },
    stage: {
      effect: "write",
      summary: "Read the caller's complete upload params.id as a transfer file (ZIP archive or JSON) with every safety check of the format and stage one entry per document locale, media item, framing and user; a refused file fails the job and names the reason",
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "the file is refused: details.reason names why (archive, format, format-version, invalid-entry, duplicate-id, checksum, limit)", 404: "no upload params.id of the caller", 409: "the upload is not complete or is staged already", 415: "the file is neither a ZIP archive nor JSON" },
    },
    job: {
      effect: "read",
      summary: "A transfer job: its phase, sizes, the manifest of a staged file and its counts per area, or why it failed",
      reads: ["params.id"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "missing id", 404: "no such job" },
    },
    sweep: {
      effect: "write",
      summary: "Remove uploads older than uploadTtlSeconds, finished, failed or cancelled exports older than exportTtlSeconds, and staged, checked, finished or cancelled jobs older than jobRetentionDays, with their parts, entries and staged files; at most 100 per run",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { removed: { type: "integer" } }, required: ["removed"] },
    },
    check: {
      effect: "write",
      summary: "Start the check pass of the caller's staged (or already checked) job params.id: mode migration keeps the file's ids, import gives new ones. Every entry runs its check pipeline once, as the caller, and writes nothing; transfer.advance raises the entries. omitHiddenBlocks (default false) drops the hidden blocks of the incoming documents from the blockFields each collection's export route names, as if the file were marked. For a collection the file marks as lacking hidden blocks, or whose hidden blocks omitHiddenBlocks drops, it counts the hidden blocks each stored document holds in those fields",
      reads: ["params.id", "identity", "body"],
      writes: ["result"],
      input: { type: "object", properties: { mode: { type: "string", enum: MODES }, omitHiddenBlocks: { type: "boolean" } }, required: ["mode"], additionalProperties: false },
      output: JOB,
      errors: { 400: "missing id or mode, an omitHiddenBlocks that is not a boolean, or omitHiddenBlocks when no collection of the file has an export route that names blockFields (`details.reason` `omit-hidden-blocks`)", 404: "no job params.id of the caller", 409: "the job is neither staged nor checked" },
    },
    confirm: {
      effect: "write",
      summary: "Start the import of the checked job params.id; only the user who created the job may. conflictMode skip (default) leaves changed and conflicting entries alone, overwrite writes over them, stop refuses to start while the check found any; includeBroken imports entries whose links or media ids point at nothing; removeHiddenBlocks, only with overwrite, lets it write over stored documents whose hidden blocks the file lacks, which it otherwise skips (reason hidden-blocks)",
      reads: ["params.id", "identity", "body"],
      writes: ["result"],
      input: { type: "object", properties: { conflictMode: { type: "string", enum: CONFLICT_MODES }, includeBroken: { type: "boolean" }, removeHiddenBlocks: { type: "boolean" } }, additionalProperties: false },
      output: JOB,
      errors: { 400: "missing id, an invalid conflictMode, includeBroken or removeHiddenBlocks, or removeHiddenBlocks with a conflictMode other than overwrite", 403: "the caller did not create the job (`details.reason` `creator`)", 404: "no such job", 409: "the job is not checked, or stop mode and the check found conflicting, changed or invalid entries (`details.reason` `stop`)" },
    },
    cancel: {
      effect: "write",
      summary: "Cancel the job params.id, an import that is staged, checked or in its check pass or import, or an export that is reading or packing: no further entry or chunk runs; what an import wrote stays, and the export's creator may start another",
      reads: ["params.id"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "missing id", 404: "no such job", 409: "the job is past cancelling" },
    },
    retry: {
      effect: "write",
      summary: "Schedule the failed entries of the finished job params.id again; only the user who created the job may",
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "missing id", 403: "the caller did not create the job (`details.reason` `creator`)", 404: "no such job", 409: "the job is not finished or has no failed entries" },
    },
    report: {
      effect: "read",
      summary: "One page of the report of job params.id, in entry order: per entry its area, ids, a label, the check verdict, the outcome and why, the passes it ran, its attempts, the failure and, after the check pass of an import, what an import with conflictMode overwrite does with it",
      reads: ["params.id", "query"],
      writes: ["result"],
      query: { limit: { type: "integer", minimum: 1, maximum: 500 }, offset: { type: "integer", minimum: 0 }, outcome: { type: "string" } },
      output: REPORT,
      errors: { 400: "missing id, or an invalid limit or offset", 404: "no such job" },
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
      errors: { 400: "missing id", 404: `no such job, or a job that is not of kind ${kind}`, 409: "the job is past cancelling" },
    }),
    readReport: (kind: string) => ({
      effect: "read" as const,
      summary: `One page of the report of job params.id of kind ${kind}, as transfer.report answers it; a job of the other kind answers like an unknown id`,
      reads: ["params.id", "query"],
      writes: ["result"],
      query: { limit: { type: "integer", minimum: 1, maximum: 500 }, offset: { type: "integer", minimum: 0 }, outcome: { type: "string" } },
      output: REPORT,
      errors: { 400: "missing id, or an invalid limit or offset", 404: `no such job, or a job that is not of kind ${kind}` },
    }),
    advance: {
      effect: "write",
      summary: "Move every running job on: release entries whose run reported nothing for stuckAfterSeconds, raise up to raiseBatch entries of the current pass and wave through events@1, complete the check pass, plan the import, start the relink pass and finish jobs; raise the next chunk of every export and pack an export whose reads are done",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { jobs: { type: "integer" } }, required: ["jobs"] },
    },
    loadEntry: (route: string) => ({
      effect: "write" as const,
      summary: `Load the entry the event of import route ${route} names (data jobId, entry, pass, nonce, generation) into body, payload, query, params and files as a request would carry it, claim it for this run, and write the job's creator to actor, the job's mode and its report to transferJob and the ids to rewrite to remap. Refuses any trigger but the route's own events; ends the run at once with an empty answer, which any field grant covers, for a cancelled job, a settled entry, a claim another run holds and a change to the importing account itself; the job's entries and report tell why`,
      reads: ["payload"],
      writes: ROUTE_WRITES,
      input: { type: "object", properties: { jobId: { type: "string" }, entry: { type: "integer" }, pass: { type: "string" }, nonce: { type: "string" }, generation: { type: "integer" } }, additionalProperties: true },
      terminalOutput: { type: "object", properties: {}, required: [], additionalProperties: false },
      errors: { 403: "not an event of this route, an unknown job or entry, a wrong nonce, or an entry not scheduled for this pass" },
    }),
    startExport: {
      effect: "write",
      summary: "Start an export for the caller: the collections named in content, media and users, in the locales named (all locales of the content model when none are). omitHiddenBlocks (default false) leaves the hidden blocks out of the blockFields of each chosen collection that names them and marks those collections in the manifest. transfer.advance reads it chunk by chunk through the export pipelines, as the caller, and packs it into an archive in parts",
      reads: ["identity", "body"],
      writes: ["result"],
      input: { type: "object", properties: { content: { type: "array", items: { type: "string" } }, media: { type: "boolean" }, users: { type: "boolean" }, locales: { type: "array", items: { type: "string" } }, omitHiddenBlocks: { type: "boolean" } }, additionalProperties: false },
      output: JOB,
      errors: { 400: "nothing chosen, a collection, media or users no export pipeline reads, a locale the site does not have, or omitHiddenBlocks without a chosen collection whose export route names blockFields", 409: "an export of the caller is still running (`details.reason` `limit`)" },
    },
    exportPart: {
      effect: "read",
      summary: "Part `part` (from 0, default 0) of the caller's finished export params.id as binary; the header x-kestrel-parts and the job's parts, size and sha256 tell how many parts there are and what the whole file must match",
      reads: ["params.id", "identity", "payload"],
      writes: ["result"],
      binary: true,
      query: { part: { type: "integer", minimum: 0 } },
      errors: { 400: "missing id or a malformed part", 403: "the caller did not start the export (`details.reason` `creator`)", 404: "no such export, or no such part", 409: "the export is not finished (`details.reason` `phase`)" },
    },
    loadExportChunk: (pipeline: string) => ({
      effect: "write" as const,
      summary: `Load the chunk of an export the event of export pipeline ${pipeline} names (data jobId, nonce, generation), claim it for this run, and write the export's creator to actor and the chunk's limit, offset and locale to query and payload, as a list request would carry them. Refuses any trigger but the pipeline's own events; ends the run at once with an empty answer, which any field grant covers, for a cancelled or finished export, an event another one replaced and a claim another run holds`,
      reads: ["payload"],
      writes: ["actor", "query", "payload", "result?"],
      input: { type: "object", properties: { jobId: { type: "string" }, nonce: { type: "string" }, generation: { type: "integer" } }, additionalProperties: true },
      terminalOutput: { type: "object", properties: {}, required: [], additionalProperties: false },
      errors: { 403: "not an event of this pipeline, an unknown export, a wrong nonce, or a chunk of another pipeline" },
    }),
    appendExport: {
      effect: "write",
      summary: "Add the items the read steps answered (a page, a list or one document), as cut for the caller, to the export whose chunk this run holds, with the file of every media item loaded through media@1, and move the export on to its next chunk; writes nothing on the context, so it may follow authz.fields",
      reads: ["result"],
      writes: [],
      errors: { 409: "the run holds no chunk of an export" },
    },
    recordCheck: {
      effect: "write",
      summary: "Record the verdict of the check steps (importCheck) and the references found (foundRefs) on the entry this check run holds",
      reads: ["importCheck?", "foundRefs?"],
      writes: [],
      errors: { 409: "the run holds no entry of a check pass" },
    },
  }),
});
