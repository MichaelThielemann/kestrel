import "@michaelthielemann/kestrel-contracts/authn";
import "@michaelthielemann/kestrel-contracts/transferContext";
import type { Manifest, ModuleWarningInput, PipelineStepManifest } from "@michaelthielemann/kestrel";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import "@michaelthielemann/kestrel-contracts/detachedTranslations";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import {
  correctedOutput,
  NOTES_CORRECTIONS,
  unmergedCorrections,
  withCorrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { correctFolder } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { BREAK_ADDRESSES, BREAK_REFERENCES } from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import {
  isLongerThan,
  LENGTH_LIMITS,
  tooLongSentence,
} from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { WORKFLOW } from "@michaelthielemann/kestrel-contracts/workflow";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { failure, KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { validateSchema } from "@michaelthielemann/kestrel/schema";
import { configSchema, type BulkConfig } from "./config.ts";
import { correctedStart } from "./corrections.ts";
import { LOCAL_START, type BulkStart, type Page, type SelectedEntry, type StartedAction } from "./control.ts";
import {
  compareWithManifest,
  factsOf,
  misplacedSteps,
  scheduledEvent,
  stepsOnSentBody,
  type BulkKind,
  type PipelineFacts,
} from "./derive.ts";
import { createBulkDefault, type BulkDefault } from "./impl.ts";
import {
  DEFAULT_LIMIT,
  JOB,
  JOB_DETAIL,
  JOBS_PAGE,
  MAX_LIMIT,
  MOVE_REQUEST,
  PAGE_QUERY,
  START_REQUEST,
} from "./schemas.ts";

export {
  BULK_ENTRY_REASONS,
  BULK_REQUEST_REASONS,
  BULK_STOP_CODES,
  type BulkEntryReason,
  type BulkRequestReason,
  type BulkStopCode,
} from "./reasons.ts";
export { configSchema } from "./config.ts";
export {
  deriveBulkPipelines,
  scheduledEvent,
  type BulkKind,
  type BulkRoute,
  type DerivedBulk,
  type DeriveLookup,
} from "./derive.ts";

const ACTION = /^[a-z][A-Za-z0-9-]{0,63}$/;
const SET = "set.";
const FIELD = /^[^.]+$/;
const START = "bulk.start";
const BODILESS: Partial<Record<BulkKind, string>> = {
  delete: "deletes its entries, which takes no body",
  deleteMedia: "deletes its entries, which takes no body",
  restore: "restores its entries as the trash holds them",
};

function setBy(raw: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(raw)
      .filter(([key]) => key.startsWith(SET))
      .map(([key, value]) => [key.slice(SET.length), value]),
  );
}

function startOf(arg: string, config: BulkConfig): { started: StartedAction; kind: BulkKind } {
  const { target: pipeline, raw } = parseStepArgument(arg);
  const route = config.routes.find((candidate) => candidate.pipeline === pipeline);
  if (route === undefined)
    throw new KestrelBootError(
      "bulk/default",
      `bulk.start:${arg}: "${pipeline}" is not a pipeline of the config's routes; name one of them (${config.routes.map((route) => route.pipeline).join(", ")})`,
      "step-argument",
    );
  const { action } = raw;
  const bodiless = BODILESS[route.kind];
  const refused = (why: string): KestrelBootError =>
    new KestrelBootError("bulk/default", `bulk.start:${arg}: ${why}`, "step-argument");
  if (route.kind === "restoreTranslation")
    throw refused(
      "the route restores the translations behind the documents of another one and has no start of its own; name the route of kind restore that names it in translations",
    );
  if (action === undefined || !ACTION.test(action))
    throw refused(
      `the argument names no action for the job to show; write it as ${pipeline}?action=publish, a name of letters, digits and hyphens that starts with a small letter`,
    );
  for (const key of Object.keys(raw)) {
    if (key === "action") continue;
    if (!key.startsWith(SET))
      throw refused(
        `the step does not know "${key}" in its argument; it takes action and, for a field of the body it sets, set.<field>=<value>`,
      );
    if (!FIELD.test(key.slice(SET.length)))
      throw refused(
        `"${key}" names no field of the body, which is a name without a dot; write it as set.<field>=<value>, such as set.status=published`,
      );
    if (bodiless !== undefined)
      throw refused(`"${key}" sets a field of the body, and ${pipeline} ${bodiless}; take it out of the argument`);
  }
  const set = setBy(raw);
  const folder = route.kind === "moveMedia" && set.folder !== undefined ? correctFolder(set.folder) : undefined;
  if (folder !== undefined && folder.changes.length > 0)
    throw refused(
      `"set.folder" names the folder "${set.folder ?? ""}", which is stored as "${folder.value}"; write it as set.folder=${encodeURIComponent(folder.value).replaceAll("%2F", "/")}`,
    );
  if (folder !== undefined && isLongerThan(folder.value, LENGTH_LIMITS.mediaFolder))
    throw refused(
      `"set.folder" ${tooLongSentence(folder.value, LENGTH_LIMITS.mediaFolder)}, so every start would be refused; name a shorter folder`,
    );
  return { started: { pipeline, action, set }, kind: route.kind };
}

function refusalOf(
  { spec, description }: PipelineStepManifest,
  pipeline: string,
  field: string,
  value: string,
): string | null {
  const input = description?.input;
  if (input === undefined) return null;
  const properties = isRecord(input.properties) ? input.properties : {};
  const taken = Object.hasOwn(properties, field) ? properties[field] : undefined;
  if (taken === undefined) {
    if (input.additionalProperties !== false) return null;
    const known = Object.keys(properties);
    return `"${SET}${field}" sets a field the step ${spec} of ${pipeline} does not take, so every entry would be refused; ${known.length === 0 ? "" : `name one it takes (${known.join(", ")}), or `}take it out of the argument`;
  }
  if (!isRecord(taken) || validateSchema(taken, value).length === 0) return null;
  return `"${SET}${field}" sets "${value}", which the step ${spec} of ${pipeline} does not take, so every entry would be refused; write a value that fits ${JSON.stringify(taken)}, or take it out of the argument`;
}

function commentRefusal(commentless: PipelineFacts["commentless"], field: string, value: string): string | null {
  if (commentless === undefined || field !== "comment" || value === "") return null;
  const { collection, transition } = commentless;
  return `"${SET}${field}" sets a comment, and the transition "${transition}" the action runs on "${collection}" takes none, so every entry would be refused; take it out of the argument, or set comment to "optional" for "${transition}" in the workflow of "${collection}"`;
}

function refusedSets({ pipelines }: Manifest, facts: ReadonlyMap<string, PipelineFacts>): string[] {
  const starts = new Set(
    pipelines.flatMap((pipeline) => pipeline.steps.filter((step) => step.name === START).map((step) => step.spec)),
  );
  return [...starts].flatMap((spec) => {
    const { target, raw } = parseStepArgument(spec.slice(START.length + 1));
    const judged = stepsOnSentBody(pipelines.find((pipeline) => pipeline.name === target)?.steps ?? []);
    return Object.entries(setBy(raw)).flatMap(([field, value]) => {
      const why =
        judged.map((step) => refusalOf(step, target, field, value)).find((refusal) => refusal !== null) ??
        commentRefusal(facts.get(target)?.commentless, field, value);
      return why === null ? [] : [`${spec}: ${why}`];
    });
  });
}

function callerOf(ctx: Context, step: string): string {
  if (!ctx.identity)
    throw new Error(`bulk.${step}: no identity on the context (boot's dataflow check proves a preceding step sets it)`);
  return ctx.identity.id;
}

function unwired({ pipelines, triggers }: Manifest, { routes, retentionDays }: BulkConfig): ModuleWarningInput[] {
  if (routes.length === 0) return [];
  const runs = (name: string, started: ReadonlyArray<{ pipeline: string }>): boolean =>
    pipelines.some(
      (pipeline) =>
        pipeline.steps.some((step) => step.name === name) &&
        started.some((trigger) => trigger.pipeline === pipeline.name),
    );
  const warnings: ModuleWarningInput[] = [];
  if (!runs("bulk.advance", [...triggers.crons, ...triggers.http, ...triggers.events])) {
    warnings.push({
      check: "retention",
      message: `bulk/default: no trigger starts a pipeline that runs bulk.advance, so a job that lost a run stands still and an ended job is kept with its entries beyond the ${retentionDays} days of retentionDays`,
      hint: "add a cron trigger, e.g. every minute, on a pipeline that runs bulk.advance",
    });
  }
  if (!runs("bulk.removeUser", triggers.events)) {
    warnings.push({
      check: "erasure",
      message:
        "bulk/default: no event starts a pipeline that runs bulk.removeUser, so the jobs of a deleted account stay stored with its id until they expire",
      hint: "add a trigger on user.deleted to a pipeline that runs bulk.removeUser",
    });
  }
  return warnings;
}

const isText = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isInteger(value) && value >= 0);
const isEntry = (value: unknown): value is SelectedEntry =>
  isRecord(value) &&
  isText(value.id) &&
  (value.updatedAt === undefined || typeof value.updatedAt === "number") &&
  (value.translationOf === undefined || isText(value.translationOf)) &&
  isCount(value[BREAK_REFERENCES]) &&
  isCount(value[BREAK_ADDRESSES]);
const isTexts = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every(isText);

function startRequest({ requestKey, selection, body, query }: Record<string, unknown>): BulkStart | null {
  if (!isText(requestKey) || requestKey === "" || !isRecord(selection) || !isText(selection.kind)) return null;
  const { kind, entries, job } = selection;
  if (job !== undefined && !isText(job)) return null;
  if (entries !== undefined && !(Array.isArray(entries) && entries.every(isEntry))) return null;
  if ((body !== undefined && !isRecord(body)) || (query !== undefined && !isTexts(query))) return null;
  return {
    requestKey,
    selection: { kind, ...(entries === undefined ? {} : { entries }), ...(job === undefined ? {} : { job }) },
    ...(body === undefined ? {} : { body }),
    ...(query === undefined ? {} : { query }),
  };
}

const COUNT = /^(0|[1-9][0-9]{0,6})$/;

function pageOf(ctx: Context): Page | null {
  const limit = first(ctx.query.limit) ?? String(DEFAULT_LIMIT);
  const offset = first(ctx.query.offset) ?? "0";
  if (!COUNT.test(limit) || !COUNT.test(offset) || Number(limit) < 1 || Number(limit) > MAX_LIMIT) return null;
  return { limit: Number(limit), offset: Number(offset) };
}

const PAGE_MALFORMED = `limit must be 1 to ${MAX_LIMIT} and offset a whole number`;
const OWN_ONLY = "Only the user who started the job reaches it; for everyone else it does not exist";
const NOT_OWN = "the caller has no such job";
const MISSING_ID = "missing id";
const LOAD_WRITES = ["actor", "params", "query", "body", "payload", "result?"];

/** The module `bulk/default`: one action on many entries as a stored job. */
export default defineModule({
  name: "bulk/default",
  provides: [],
  requires: [PERSISTENCE, EVENTS],
  optional: [CONTENT, MEDIA, WORKFLOW],
  configSchema,
  emits: ["bulk.finished"],
  emitsFromConfig: (config) => config.routes.map((route) => scheduledEvent(route.pipeline)),

  async setup(config, deps): Promise<BulkDefault> {
    return createBulkDefault(config, {
      db: maskedPersistence(deps.get(PERSISTENCE)),
      events: deps.get(EVENTS),
      content: deps.find(CONTENT),
      media: deps.find(MEDIA),
      workflow: deps.find(WORKFLOW),
      logger: deps.logger,
      localStart: deps.localStart === true,
    });
  },

  attach(bulk, kestrel) {
    const manifest = kestrel.describe();
    const problems = compareWithManifest(manifest, bulk.config.routes);
    if (problems.length > 0)
      throw new Error(
        `bulk/default: the bulk pipelines do not match the pipelines of the single entry: ${problems.map((problem) => `${problem.pipeline} ${problem.message}`).join("; ")}`,
      );
    const misplaced = misplacedSteps(manifest, bulk.config.routes);
    if (misplaced.length > 0) throw new Error(`bulk/default: ${misplaced.join("; ")}`);
    const facts = factsOf(manifest, bulk.config.routes, bulk.workflows);
    const refused = refusedSets(manifest, facts);
    if (refused.length > 0) throw new Error(`bulk/default: ${refused.join("; ")}`);
    bulk.attached.facts = facts;
    for (const warning of [...unwired(manifest, bulk.config), ...unmergedCorrections(manifest, "bulk/default")])
      kestrel.warn?.(warning);
    const unobserve = kestrel.observe({ runEnd: (event) => bulk.runs.runEnded(event) });
    return () => {
      unobserve();
      bulk.runs.stop();
    };
  },

  quiesce(bulk) {
    bulk.runs.stop();
  },

  async teardown(bulk) {
    bulk.runs.stop();
    await bulk.runs.idle();
  },

  steps: (bulk) => ({
    start: stepFactory((arg: string) => {
      const { started, kind } = startOf(arg, bulk.config);
      return async (ctx: Context) => {
        const request = startRequest(ctx.body);
        if (request === null)
          return ctx.fail(
            "VALIDATION",
            `bulk.start:${arg}: the body names a requestKey, a selection with its kind and entries, and optionally the body and query of each entry`,
          );
        const { noted, corrected } = correctedStart(ctx, request, kind);
        const job = await bulk.control.start(callerOf(ctx, "start"), started, corrected);
        if (isErr(job)) return ctx.fail(job.error);
        return ok({ ...noted, result: withCorrections(noted, job.value) });
      };
    }),

    list: async (ctx: Context) => {
      const page = pageOf(ctx);
      if (page === null) return ctx.fail("VALIDATION", `bulk.list: ${PAGE_MALFORMED}`);
      const listed = await bulk.control.list(callerOf(ctx, "list"), page);
      if (isErr(listed)) return ctx.fail(listed.error);
      return ok({ ...ctx, result: listed.value });
    },

    job: async (ctx: Context) => {
      const page = pageOf(ctx);
      if (page === null) return ctx.fail("VALIDATION", `bulk.job: ${PAGE_MALFORMED}`);
      if (!ctx.params.id) return ctx.fail("VALIDATION", "bulk.job: the route names no job in params.id");
      const read = await bulk.control.read(ctx.params.id, callerOf(ctx, "job"), page);
      if (isErr(read)) return ctx.fail(read.error);
      return ok({ ...ctx, result: read.value });
    },

    cancel: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "bulk.cancel: the route names no job in params.id");
      const cancelled = await bulk.control.cancel(ctx.params.id, callerOf(ctx, "cancel"));
      if (isErr(cancelled)) return ctx.fail(cancelled.error);
      return ok({ ...ctx, result: cancelled.value });
    },

    retry: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "bulk.retry: the route names no job in params.id");
      const retried = await bulk.control.retry(ctx.params.id, callerOf(ctx, "retry"));
      if (isErr(retried)) return ctx.fail(retried.error);
      return ok({ ...ctx, result: retried.value });
    },

    remove: async (ctx: Context) => {
      const { id } = ctx.params;
      if (!id) return ctx.fail("VALIDATION", "bulk.remove: the route names no job in params.id");
      const removed = await bulk.control.remove(id, callerOf(ctx, "remove"));
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok({ ...ctx, result: { id } });
    },

    advance: async (ctx: Context) => {
      const removed = await bulk.control.sweep();
      if (isErr(removed)) return ctx.fail(removed.error);
      if (bulk.rests)
        return ctx.fail({
          ...failure("TRANSIENT", `bulk.advance: ${LOCAL_START.message}`, {
            details: { reason: LOCAL_START.code },
            hint: LOCAL_START.fix,
          }),
          retryable: false,
        });
      const advanced = await bulk.runs.advance();
      if (isErr(advanced)) return ctx.fail(advanced.error);
      return ok({ ...ctx, result: { jobs: advanced.value.jobs, removed: removed.value } });
    },

    removeUser: async (ctx: Context) => {
      if (ctx.trigger.kind !== "event")
        return ctx.fail("VALIDATION", "bulk.removeUser: runs only in a run an event started");
      const { id } = ctx.payload;
      if (!isText(id) || id === "")
        return ctx.fail("VALIDATION", "bulk.removeUser: the event data carries no user id in id");
      const removed = await bulk.control.removeUser(id);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok({ ...ctx, result: { removed: removed.value } });
    },

    loadEntry: stepFactory((pipeline: string) => {
      if (!bulk.config.routes.some((route) => route.pipeline === pipeline))
        throw new KestrelBootError(
          "bulk/default",
          `bulk.loadEntry:${pipeline}: "${pipeline}" is not a pipeline of the config's routes; deriveBulkPipelines writes this step`,
          "step-argument",
        );
      return async (ctx: Context) => {
        const loaded = await bulk.runs.load(pipeline, ctx.trigger, ctx.payload, ctx.runId);
        if (isErr(loaded)) return ctx.fail(loaded.error);
        if ("skipped" in loaded.value)
          return { ...ctx, actor: { userId: "" }, params: {}, query: {}, body: {}, payload: {} }.done({});
        return ok({ ...ctx, ...loaded.value });
      };
    }),

    recordWrite: async (ctx: Context) => {
      const recorded = await bulk.runs.recordWrite(ctx.runId);
      if (isErr(recorded)) return ctx.fail(recorded.error);
      return ok(ctx);
    },

    recordCorrectedWrite: async (ctx: Context) => {
      const locale = isText(ctx.body.locale) ? ctx.body.locale : first(ctx.query.locale);
      const recorded = await bulk.runs.recordWrite(ctx.runId, ctx.corrections, locale);
      if (isErr(recorded)) return ctx.fail(recorded.error);
      return ok(ctx);
    },

    expectUntranslated: async (ctx: Context) => {
      if (!ctx.params.id)
        return ctx.fail(
          "VALIDATION",
          "bulk.expectUntranslated: no step in front of it put the document of the translation into params.id",
        );
      const expected = await bulk.runs.expectUntranslated(
        ctx.runId,
        ctx.params.id,
        isText(ctx.body.locale) ? ctx.body.locale : undefined,
      );
      if (isErr(expected)) return ctx.fail(expected.error);
      return ok(ctx);
    },

    recordRestore: async (ctx: Context) => {
      if (!ctx.params.id)
        return ctx.fail(
          "VALIDATION",
          "bulk.recordRestore: no step in front of it put the restored document into params.id",
        );
      const compared = first(ctx.query.expectedUpdatedAt);
      const answer: Record<string, unknown> = isRecord(ctx.result) ? ctx.result : {};
      const left = answer.updatedAt;
      const recorded = await bulk.runs.recordRestore(ctx.runId, {
        documentId: ctx.params.id,
        translations: (ctx.detachedTranslations ?? []).map(({ id, locale }) => ({ id, locale })),
        ...(compared === undefined ? {} : { found: Number(compared) }),
        ...(typeof left === "number" ? { left } : {}),
        corrected: ctx.corrections,
        incomplete: answer._incomplete,
        unoffered: answer._unoffered,
        undeclared: answer._undeclared,
        replaced: answer._replaced,
        ...(isText(ctx.body.locale) ? { locale: ctx.body.locale } : {}),
      });
      if (isErr(recorded)) return ctx.fail(recorded.error);
      return ok(ctx);
    },
  }),

  describe: (bulk) => ({
    start: (arg: string) => {
      const { target, raw } = parseStepArgument(arg);
      const moves =
        raw.action === undefined ||
        bulk.config.routes.some((route) => route.pipeline === target && route.kind === "moveMedia");
      const set = Object.entries(setBy(raw))
        .map(([field, value]) => `${field} to "${value}"`)
        .join(" and ");
      return {
        effect: "write" as const,
        summary: `Store the action ${raw.action ?? "<action>"} on the entries the body selects as a job of the caller and answer it at once; its entries run one by one through the pipeline ${target} in the background, with the rights the caller has at that time. A second request with the same requestKey gets the same job${set === "" ? "" : `. It sets ${set} in the body of every entry`}${moves ? ". The folder of a move is corrected once, for every entry, and the answer says so" : ""}`,
        reads: ["identity", "body"],
        writes: ["result", NOTES_CORRECTIONS],
        input: moves ? MOVE_REQUEST : START_REQUEST,
        output: correctedOutput(JOB),
        errors: {
          400: "a malformed body, or a selection of a kind the action does not know (`details.reason` `selection-kind`), one that names a job and entries (`selection-mixed`), of a job the caller does not have (`job-gone`) or that deleted no documents of the collection (`job-not-reversible`), without an entry (`no-entries`), with more than maxEntries (`too-many-entries`), with an entry twice (`duplicate-entry`) or without the version the action compares (`version-missing`), with a translation for an action that restores none (`translation-not-taken`), a move without a folder (`folder-missing`) or to one whose name is too long (`too-long`), a comment the transition does not take (`comment-not-taken`), a body that names a field the action sets with another value (`body-fixed`), or `dropUndeclared` (`undeclared-consent`), `omitFields` (`omit-consent`), `breakReferences` or `breakAddresses` (`reference-consent`) in the query of the entries",
          409: "the caller has maxOpenJobs jobs under way (`details.reason` `too-many-jobs`), named a job to take back that is still under way (`under-way`), used the requestKey for another job (`request-key-used`), or the job was removed while it was being stored, as when the account is deleted (`removed-meanwhile`)",
        },
      };
    },
    list: {
      effect: "read",
      summary: `The jobs the caller started, the newest first, with their counts and, for a stopped one, the reason. ${OWN_ONLY}`,
      reads: ["identity", "query"],
      writes: ["result"],
      query: PAGE_QUERY,
      output: JOBS_PAGE,
      errors: { 400: "an invalid limit or offset" },
    },
    job: {
      effect: "read",
      summary: `The caller's job params.id with its counts, one page of its failed entries with the reason of each, one page of the entries without an outcome, one page of the entries of which a value was stored in another form than the action gave it or the trash held it, and, for a restore, one page each of the entries with an empty required text, of those with a value that is no longer offered, of those with parts the site no longer declares and of those whose choice came back as another one; limit and offset hold for each. ${OWN_ONLY}`,
      reads: ["params.id", "identity", "query"],
      writes: ["result"],
      query: PAGE_QUERY,
      output: JOB_DETAIL,
      errors: { 400: "missing id, or an invalid limit or offset", 404: NOT_OWN },
    },
    cancel: {
      effect: "write",
      summary: `Start no further entry of the caller's job params.id; the one under way ends, and what was done stays. ${OWN_ONLY}`,
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: JOB,
      errors: { 400: MISSING_ID, 404: NOT_OWN, 409: "the job has ended (`details.reason` `ended`)" },
    },
    retry: {
      effect: "write",
      summary: `Let the caller's ended job params.id go on in the background: with its failed entries that may be tried again and with those left over by a cancel or a stop. ${OWN_ONLY}`,
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: JOB,
      errors: {
        400: MISSING_ID,
        404: NOT_OWN,
        409: "the job is under way (`details.reason` `under-way`), has nothing to try again (`nothing-to-retry`), or the caller has maxOpenJobs jobs under way (`too-many-jobs`)",
      },
    },
    remove: {
      effect: "write",
      summary: `Delete the caller's ended job params.id with its results; the entries themselves stay as they are. ${OWN_ONLY}`,
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      errors: { 400: MISSING_ID, 404: NOT_OWN, 409: "the job is under way (`details.reason` `under-way`)" },
    },
    advance: {
      effect: "write",
      summary:
        "Move every job under way on: start entries again whose run was lost or that failed for a passing reason, raise the next ones through events@1 and end the jobs that are through; raise bulk.finished again for the ended jobs it was not raised for; remove the jobs that ended more than retentionDays ago",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: { jobs: { type: "integer" }, removed: { type: "integer" } },
        required: ["jobs", "removed"],
      },
      errors: { 503: "the server runs on a copy of the data, where jobs rest (`details.reason` `local-start`)" },
    },
    removeUser: {
      effect: "write",
      summary:
        "End and delete every job of the user whose id the event data holds in `id`, e.g. on user.deleted; refuses a run no event started",
      reads: ["payload"],
      writes: ["result"],
      input: { type: "object", additionalProperties: true },
      output: { type: "object", properties: { removed: { type: "integer" } }, required: ["removed"] },
      errors: { 400: "a run no event started, or event data without a user id" },
    },
    loadEntry: (pipeline: string) => ({
      effect: "write" as const,
      summary: `Load the entry of a job the event of the pipeline ${pipeline} names (data jobId, entry, generation) into params, query, body and payload as a request for the single entry would carry it, claim it for this run and write the user who started the job to actor. Ends the run at once with an empty answer for a job that is gone or not running, an entry that has an outcome or is done already, an event of an earlier run of the entry and a claim another run holds`,
      reads: ["payload"],
      writes: LOAD_WRITES,
      input: {
        type: "object",
        properties: { jobId: { type: "string" }, entry: { type: "string" }, generation: { type: "integer" } },
        additionalProperties: true,
      },
      terminalOutput: { type: "object", properties: {}, required: [], additionalProperties: false },
      errors: {
        400: "the job was stored without the version of the entry, which the action compares (`details.reason` `version-missing`)",
        403: "not an event of this pipeline with an entry of a job",
      },
    }),
    recordWrite: {
      effect: "write",
      summary:
        "Note in the transaction of the write that the entry this run holds is written, so that it is not written twice after a restart; refuses a run that lost its entry, which undoes the transaction. deriveBulkPipelines puts it at the start of the atomic group of a delete, and behind the first events.emit of a medium it deletes, where it notes that the event was raised",
      reads: [],
      writes: [],
      atomicSafe: true,
      storesDocument: false,
      errors: { 409: "the run no longer holds its entry" },
    },
    recordCorrectedWrite: {
      effect: "write",
      summary:
        "bulk.recordWrite behind a step that may correct a value: it keeps those corrections with the job as well, which bulk.job answers without the values. deriveBulkPipelines puts it behind the content.update or content.set of the atomic group, and behind the first events.emit of a medium that media.update changed",
      reads: ["body", "query", "corrections?"],
      writes: [],
      atomicSafe: true,
      storesDocument: false,
      errors: { 409: "the run no longer holds its entry" },
    },
    expectUntranslated: {
      effect: "read",
      summary:
        "Refuse to bring a translation back from the trash when its document params.id holds content in the language body.locale, which somebody wrote meanwhile and the write behind it would replace. deriveBulkPipelines puts it behind content.loadTrash, which sets both",
      reads: ["params.id", "body"],
      writes: [],
      atomicSafe: true,
      errors: {
        400: "no document in params.id, or an unknown language",
        409: "the document holds content in the language (`details.reason` `translation-exists`), or the run no longer holds its entry",
      },
    },
    recordRestore: {
      effect: "write",
      summary:
        "Note in the transaction of the write that the entry this run holds is back from the trash, with its document params.id and the translations content.dropTrash left, which the next runs of the entry bring back, the texts the write corrected and the places result._incomplete, result._unoffered, result._undeclared and result._replaced name, which bulk.job answers; refuses a run that lost its entry, which undoes the transaction. deriveBulkPipelines puts it behind content.dropTrash",
      reads: ["params.id", "detachedTranslations", "query", "body", "result?", "corrections?"],
      writes: [],
      atomicSafe: true,
      storesDocument: false,
      errors: { 400: "no document in params.id", 409: "the run no longer holds its entry" },
    },
  }),
});
