import "@michaelthielemann/kestrel-contracts/authn";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { configSchema } from "./config.ts";
import { checkPipelineOf, compareWithManifest, scheduledEvent } from "./derive.ts";
import { createTransferDefault, type TransferDefault } from "./impl.ts";

export { configSchema } from "./config.ts";
export { checkPipelineOf, deriveTransferPipelines, moduleOfSteps, scheduledEvent, type DeriveLookup, type DerivedTransfer, type DeriveProblem, type NotChecked, type RouteKind, type TransferRoute } from "./derive.ts";

const MODES = ["migration", "import"];
const CONFLICT_MODES = ["skip", "overwrite", "stop"];
const COUNT = /^(0|[1-9][0-9]{0,6})$/;

const PART = /^(0|[1-9][0-9]{0,8})$/;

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

const JOB: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    phase: { type: "string", enum: ["uploading", "uploaded", "staging", "staged", "failed", "checking", "checked", "importing", "relinking", "finished", "cancelled"] },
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
    wave: { type: ["integer", "null"] },
    summary: SUMMARY,
    finishedAt: { type: ["integer", "null"] },
    progress: { type: "object", properties: { total: { type: "integer" }, settled: { type: "integer" } }, required: ["total", "settled"] },
    notChecked: { type: "array", items: { type: "object", properties: { pipeline: { type: "string" }, step: { type: "string" } }, required: ["pipeline", "step"] } },
  },
  required: ["id", "phase", "size", "received", "parts", "createdAt", "expiresAt", "failure", "manifest", "counts", "mode", "conflictMode", "includeBroken", "wave", "summary", "finishedAt", "notChecked"],
};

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
          problems: { type: "object", properties: { missing: MISSING, broken: MISSING, cycle: { type: "array", items: { type: "string" } }, defer: { type: "array", items: { type: "string" } }, path: { type: "object" } }, required: [] },
        },
        required: ["entry", "area", "collection", "locale", "sourceId", "targetId", "label", "check", "outcome", "reason", "passes", "attempts", "failure", "notes", "problems"],
      },
    },
    total: { type: "integer" },
  },
  required: ["items", "total"],
};

const ROUTE_WRITES = ["actor", "transferJob", "params", "body", "payload", "query", "files", "remap", "result?"];

export default defineModule({
  name: "transfer/default",
  provides: [],
  requires: [PERSISTENCE, BLOBSTORE, EVENTS],
  optional: [CONTENT, MEDIA],
  configSchema,
  emits: ["transfer.finished"],
  emitsFromConfig: (config) => config.routes.flatMap((route) => [scheduledEvent(route.pipeline), scheduledEvent(checkPipelineOf(route.pipeline))]),

  async setup(config, deps): Promise<TransferDefault> {
    const content = deps.find(CONTENT);
    const media = deps.find(MEDIA);
    return createTransferDefault(config, { db: deps.get(PERSISTENCE), blobs: deps.get(BLOBSTORE), events: deps.get(EVENTS), logger: deps.logger, ...(content === undefined ? {} : { content }), ...(media === undefined ? {} : { media }) });
  },

  attach(transfer, kestrel) {
    const { derived, problems } = compareWithManifest(kestrel.describe(), transfer.config.routes);
    if (problems.length > 0) throw new Error(`transfer/default: the import pipelines do not match their save pipelines: ${problems.map((problem) => `${problem.pipeline}${problem.step === undefined ? "" : ` (${problem.step})`} ${problem.message}`).join("; ")}`);
    transfer.attached.notChecked = derived.notChecked;
    transfer.attached.remapped = new Set(transfer.config.routes.filter((route) => route.collection !== undefined && derived.pipelines.some((pipeline) => pipeline.name === route.pipeline && JSON.stringify(pipeline.steps).includes(`"references.remap:${route.collection}"`))).flatMap((route) => (route.collection === undefined ? [] : [route.collection])));
    const unobserve = kestrel.observe({ runEnd: (event) => transfer.scheduler.runEnded(event) });
    return () => {
      unobserve();
      transfer.scheduler.stop();
    };
  },

  quiesce(transfer) {
    transfer.scheduler.stop();
  },

  async teardown(transfer) {
    transfer.scheduler.stop();
    await transfer.scheduler.idle();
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

    job: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const found = await transfer.job(ctx.params.id);
      if (isErr(found)) return ctx.fail(found.error);
      if (found.value === null) return ctx.fail("NOT_FOUND", "transfer/default: no such job");
      return ok({ ...ctx, result: found.value });
    },

    sweep: async (ctx: Context) => {
      const swept = await transfer.sweep();
      if (isErr(swept)) return ctx.fail(swept.error);
      return ok({ ...ctx, result: swept.value });
    },

    check: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const mode = ctx.body.mode;
      if (mode !== "migration" && mode !== "import") return ctx.fail("VALIDATION", "transfer.check: mode must be migration or import");
      const checked = await transfer.check(ctx.params.id, userOf(ctx, "check"), mode);
      if (isErr(checked)) return ctx.fail(checked.error);
      return ok({ ...ctx, result: checked.value });
    },

    confirm: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const conflictMode = ctx.body.conflictMode ?? "skip";
      const includeBroken = ctx.body.includeBroken ?? false;
      if ((conflictMode !== "skip" && conflictMode !== "overwrite" && conflictMode !== "stop") || typeof includeBroken !== "boolean") return ctx.fail("VALIDATION", "transfer.confirm: conflictMode must be skip, overwrite or stop, and includeBroken a boolean");
      const confirmed = await transfer.confirm(ctx.params.id, userOf(ctx, "confirm"), conflictMode, includeBroken);
      if (isErr(confirmed)) return ctx.fail(confirmed.error);
      return ok({ ...ctx, result: confirmed.value });
    },

    cancel: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const cancelled = await transfer.cancel(ctx.params.id);
      if (isErr(cancelled)) return ctx.fail(cancelled.error);
      return ok({ ...ctx, result: cancelled.value });
    },

    retry: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const retried = await transfer.retry(ctx.params.id, userOf(ctx, "retry"));
      if (isErr(retried)) return ctx.fail(retried.error);
      return ok({ ...ctx, result: retried.value });
    },

    report: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const limit = first(ctx.query.limit) ?? "100";
      const offset = first(ctx.query.offset) ?? "0";
      const outcome = first(ctx.query.outcome);
      if (!COUNT.test(limit) || !COUNT.test(offset) || Number(limit) < 1 || Number(limit) > 500) return ctx.fail("VALIDATION", "transfer.report: limit must be 1 to 500 and offset a whole number");
      const found = await transfer.job(ctx.params.id);
      if (isErr(found)) return ctx.fail(found.error);
      if (found.value === null) return ctx.fail("NOT_FOUND", "transfer/default: no such job");
      const report = await transfer.control.report(ctx.params.id, Number(limit), Number(offset), outcome);
      if (isErr(report)) return ctx.fail(report.error);
      return ok({ ...ctx, result: report.value });
    },

    advance: async (ctx: Context) => {
      const advanced = await transfer.scheduler.advance();
      if (isErr(advanced)) return ctx.fail(advanced.error);
      return ok({ ...ctx, result: advanced.value });
    },

    loadEntry: stepFactory((route: string) => {
      if (!transfer.config.routes.some((known) => known.pipeline === route)) throw new Error(`transfer.loadEntry: "${route}" is not an import pipeline of the config's routes`);
      return async (ctx: Context) => {
        const loaded = await transfer.scheduler.load(route, ctx.trigger, ctx.payload, ctx.runId);
        if (isErr(loaded)) return ctx.fail(loaded.error);
        if ("skipped" in loaded.value) return { ...ctx, actor: { userId: "" }, transferJob: { mode: "import" as const, report: () => undefined }, remap: { ids: {} } }.done({ skipped: loaded.value.skipped });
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
      summary: "Open an upload of a transfer file for the caller: its total size in bytes and its SHA-256; the parts follow with transfer.uploadPart",
      reads: ["identity", "body"],
      writes: ["result"],
      input: { type: "object", properties: { size: { type: "integer", minimum: 1 }, sha256: { type: "string", pattern: "^[0-9a-f]{64}$" } }, required: ["size", "sha256"], additionalProperties: false },
      output: JOB,
      errors: { 400: "missing or malformed size or sha256", 409: "the caller has maxOpenUploads uploads open", 413: "the size exceeds maxArchiveBytes" },
    },
    uploadPart: {
      summary: "Append part number `part` (from 0, in order, one file per part) to the caller's upload params.id; the part that completes the declared size checks the whole file against its SHA-256",
      reads: ["params.id", "identity", "payload", "files"],
      writes: ["result"],
      multipart: true,
      input: { type: "object", properties: { part: { type: "string", pattern: "^(0|[1-9][0-9]{0,8})$" } }, required: ["part"], additionalProperties: false },
      output: JOB,
      errors: { 400: "missing id or part, not exactly one file, an empty part, or a file that fails its SHA-256 (the upload is then failed)", 404: "no upload params.id of the caller", 409: "a part out of order, or an upload that takes no more parts", 413: "the part goes past the declared size" },
    },
    stage: {
      summary: "Read the caller's complete upload params.id as a transfer file (ZIP archive or JSON) with every safety check of the format and stage one entry per document locale, media item, framing and user; a refused file fails the job and names the reason",
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "the file is refused: details.reason names why (archive, format, format-version, invalid-entry, duplicate-id, checksum, limit)", 404: "no upload params.id of the caller", 409: "the upload is not complete or is staged already", 415: "the file is neither a ZIP archive nor JSON" },
    },
    job: {
      summary: "A transfer job: its phase, sizes, the manifest of a staged file and its counts per area, or why it failed",
      reads: ["params.id"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "missing id", 404: "no such job" },
    },
    sweep: {
      summary: "Remove uploads older than uploadTtlSeconds and staged, checked, finished or cancelled jobs older than jobRetentionDays, with their parts, entries and staged files; at most 100 per run",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { removed: { type: "integer" } }, required: ["removed"] },
    },
    check: {
      summary: "Start the check pass of the caller's staged (or already checked) job params.id: mode migration keeps the file's ids, import gives new ones. Every entry runs its check pipeline once, as the caller, and writes nothing; transfer.advance raises the entries",
      reads: ["params.id", "identity", "body"],
      writes: ["result"],
      input: { type: "object", properties: { mode: { type: "string", enum: MODES } }, required: ["mode"], additionalProperties: false },
      output: JOB,
      errors: { 400: "missing id or mode", 404: "no job params.id of the caller", 409: "the job is neither staged nor checked" },
    },
    confirm: {
      summary: "Start the import of the checked job params.id; only the user who created the job may. conflictMode skip (default) leaves changed and conflicting entries alone, overwrite writes over them, stop refuses to start while the check found any; includeBroken imports entries whose links or media ids point at nothing",
      reads: ["params.id", "identity", "body"],
      writes: ["result"],
      input: { type: "object", properties: { conflictMode: { type: "string", enum: CONFLICT_MODES }, includeBroken: { type: "boolean" } }, additionalProperties: false },
      output: JOB,
      errors: { 400: "missing id, or an invalid conflictMode or includeBroken", 403: "the caller did not create the job (`details.reason` `creator`)", 404: "no such job", 409: "the job is not checked, or stop mode and the check found conflicting, changed or invalid entries (`details.reason` `stop`)" },
    },
    cancel: {
      summary: "Cancel the job params.id in its check pass or import: no further entry runs; what was written stays",
      reads: ["params.id"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "missing id", 404: "no such job", 409: "the job is past cancelling" },
    },
    retry: {
      summary: "Schedule the failed entries of the finished job params.id again; only the user who created the job may",
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "missing id", 403: "the caller did not create the job (`details.reason` `creator`)", 404: "no such job", 409: "the job is not finished or has no failed entries" },
    },
    report: {
      summary: "One page of the report of job params.id, in entry order: per entry its area, ids, a label, the check verdict, the outcome and why, the passes it ran, its attempts and the failure",
      reads: ["params.id", "query"],
      writes: ["result"],
      query: { limit: { type: "integer", minimum: 1, maximum: 500 }, offset: { type: "integer", minimum: 0 }, outcome: { type: "string" } },
      output: REPORT,
      errors: { 400: "missing id, or an invalid limit or offset", 404: "no such job" },
    },
    advance: {
      summary: "Move every running job on: release entries whose run reported nothing for stuckAfterSeconds, raise up to raiseBatch entries of the current pass and wave through events@1, complete the check pass, plan the import, start the relink pass and finish jobs",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { jobs: { type: "integer" } }, required: ["jobs"] },
    },
    loadEntry: (route: string) => ({
      summary: `Load the entry the event of import route ${route} names (data jobId, entry, pass, nonce, generation) into body, payload, query, params and files as a request would carry it, claim it for this run, and write the job's creator to actor, the job's mode and its report to transferJob and the ids to rewrite to remap. Refuses any trigger but the route's own events; ends the run at once (skipped) for a cancelled job, a settled entry, a claim another run holds and a change to the importing account itself`,
      reads: ["payload"],
      writes: ROUTE_WRITES,
      input: { type: "object", properties: { jobId: { type: "string" }, entry: { type: "integer" }, pass: { type: "string" }, nonce: { type: "string" }, generation: { type: "integer" } }, additionalProperties: true },
      terminalOutput: { type: "object", properties: { skipped: { type: "string" } }, required: ["skipped"] },
      errors: { 403: "not an event of this route, an unknown job or entry, a wrong nonce, or an entry not scheduled for this pass" },
    }),
    recordCheck: {
      summary: "Record the verdict of the check steps (importCheck) and the references found (foundRefs) on the entry this check run holds",
      reads: ["importCheck?", "foundRefs?"],
      writes: [],
      errors: { 409: "the run holds no entry of a check pass" },
    },
  }),
});
