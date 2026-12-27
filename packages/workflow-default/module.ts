import { createPacer } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHZ, type AuthzError } from "@michaelthielemann/kestrel-contracts/authz";
import "@michaelthielemann/kestrel-contracts/keptFields";
import "@michaelthielemann/kestrel-contracts/revisions";
import "@michaelthielemann/kestrel-contracts/transferContext";
import "@michaelthielemann/kestrel-contracts/verifiedUser";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { EVENTS, type Events } from "@michaelthielemann/kestrel-contracts/events";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { WORKFLOW, type WorkflowActor, type WorkflowError } from "@michaelthielemann/kestrel-contracts/workflow";
import {
  correctedOutput,
  unmergedCorrections,
  withCorrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctSentTexts, storableTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { isKept, keptFailure, refusedSentFields } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import {
  ADDS_TO_TRANSLATION,
  deletePipelineSteps,
  missingTranslationAnswers,
  translationOf,
  type DeletePipelineRuns,
} from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { first, stepFactory, type Context, type Step, type StepResult } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { bootProblems, reassignsExisting, runsStep, unevenComments, wiredByHalves } from "./checks.ts";
import { configSchema, expandWorkflows } from "./definitions.ts";
import {
  applyInput,
  APPLY_QUERY,
  DUE_OUTPUT,
  ENTRY,
  EVENT_INPUT,
  SKIPPED,
  HISTORY_PAGE,
  LOCALE_QUERY,
  REASSIGN,
  SCHEDULE,
  SCHEDULE_INPUT,
  STATUS,
  guardArgument,
  historyQuery,
  plainArgument,
  transitionArgument,
  translationRefusalsArgument,
  type GuardArgument,
  type TransitionArgument,
} from "./describe.ts";
import { shownHistory, shownStatus } from "./shown.ts";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { createWorkflowDefault, type Located, type WorkflowDefault } from "./impl.ts";
import {
  createMissedSchedules,
  emitMissedStep,
  loadMissedStep,
  MISSED_EVENT,
  MISSED_OUTPUT,
  MISSED_SKIPPED,
  type MissedSchedules,
} from "./missed.ts";
import type { WorkflowReason } from "./reasons.ts";
export { MISSED_EVENT } from "./missed.ts";
export { WORKFLOW_REASONS, type WorkflowReason } from "./reasons.ts";

/** The event `workflow.emitDue` raises once per due schedule it claimed. */
export const DUE_EVENT = "workflow.due";

type Can = (identity: Identity, permission: string) => Promise<Result<boolean, AuthzError>>;

type Instance = WorkflowDefault & {
  events: Events | undefined;
  can: Can | undefined;
  missed: MissedSchedules;
  deletePipelineRuns?: DeletePipelineRuns;
};

export { configSchema } from "./definitions.ts";

const MAX_LIMIT = 100;

function actorOf(ctx: Context): WorkflowActor {
  if (!ctx.identity)
    throw new Error(
      "workflow/default: no identity on the context (boot's dataflow check proves a preceding step sets it)",
    );
  const username = ctx.identity.claims.username;
  const name = ctx.identity.claims.name;
  return {
    id: ctx.identity.id,
    name: typeof username === "string" ? username : typeof name === "string" ? name : null,
  };
}

function localeOf(ctx: Context, workflow: WorkflowDefault, routed: boolean): string {
  return (routed ? ctx.params.locale : undefined) ?? first(ctx.payload.locale) ?? workflow.defaultLocale;
}

function located(workflow: WorkflowDefault, collection: string, ctx: Context, routed = false): Located | null {
  return workflow.locate({ collection, documentId: ctx.params.id ?? "", locale: localeOf(ctx, workflow, routed) });
}

function countOf(ctx: Context, key: string): number | undefined {
  const raw = ctx.payload[key];
  const value = typeof raw === "number" ? raw : Number(first(raw) ?? Number.NaN);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

const removalGuardSpec = (collection: string): string => `workflow.guard:${collection}?write=removeTranslation`;

async function liveStateOf(workflow: WorkflowDefault, target: Located): Promise<Result<string | null, WorkflowError>> {
  if (!target.workflow.localized) return ok(null);
  const stored = await workflow.storedState(target);
  if (isErr(stored)) return stored;
  const state = stored.value.state;
  return ok(state !== null && target.workflow.definition.states[state]?.live === true ? state : null);
}

function translationRefusalsStep(workflow: Instance, collection: string, deletedBy: string): Step {
  const step = removalGuardSpec(collection);
  return async (ctx) => {
    const translation = translationOf(ctx.result);
    const id = ctx.params.id;
    if (translation === undefined || id === undefined) return ok(ctx);
    const runs = workflow.deletePipelineRuns;
    if (runs === undefined) throw new Error("workflow/default: deletedBy is read in attach, which has not run");
    if (!runs(deletedBy, step)) return ok(ctx);
    const target = workflow.locate({ collection, documentId: id, locale: translation.locale });
    if (target === null) return ok(ctx);
    const state = await liveStateOf(workflow, target);
    if (isErr(state)) return ctx.fail(state.error);
    if (state.value === null) return ok(ctx);
    const refusals = [
      ...translation.refusals,
      { reason: "live" satisfies WorkflowReason, step, type: collection, id, locale: translation.locale },
    ];
    return ok({
      ...ctx,
      result: {
        ...boundaryCast<Record<string, unknown>>(ctx.result, "json"),
        translation: { ...translation, refusals },
      },
    });
  };
}

function guardStep(workflow: Instance, argument: GuardArgument): Step {
  const definition = workflow.workflows[argument.collection]?.definition;
  if (definition === undefined)
    throw new Error(`workflow.guard:${argument.collection}: no workflow for "${argument.collection}"`);
  return async (ctx) => {
    const target = located(workflow, argument.collection, ctx, true);
    if (target === null) return ok(ctx);
    const { field, initial, states } = definition;
    const refusal = refusedSentFields(ctx, argument.collection, [field]);
    if (refusal !== undefined) return ctx.fail(refusal);
    const kept = isKept(ctx.keptFields, field);
    const refuse = (reason: WorkflowReason, message: string, state: string | null) =>
      ctx.fail("CONFLICT", `workflow/default: ${message}`, kept ? { reason } : { reason, state });
    const set = (value: string) => ok({ ...ctx, payload: { ...ctx.payload, [field]: value } });

    if (argument.write === "removeTranslation") {
      const live = await liveStateOf(workflow, target);
      if (isErr(live)) return ctx.fail(live.error);
      if (live.value !== null)
        return refuse(
          "live",
          `the ${target.target.locale} translation is live; take it offline before removing it`,
          live.value,
        );
      return ok(ctx);
    }

    const given = Object.hasOwn(ctx.payload, field) ? ctx.payload[field] : undefined;
    const imported = argument.origin === "import";
    const restored = argument.origin === "trash";
    const migration = imported && ctx.transferJob?.mode === "migration" ? ctx.transferJob : undefined;
    const replace = (written: string) => {
      migration?.report({
        reason: "state-not-kept",
        document: ctx.params.id ?? "",
        locale: target.target.locale,
        field,
        value: textOf(given),
        written,
      });
      return set(written);
    };
    const keepIfAllowed = async (): Promise<StepResult> => {
      if (given === undefined || given === initial) return set(initial);
      if (
        typeof given === "string" &&
        states[given] !== undefined &&
        ctx.identity !== undefined &&
        workflow.can !== undefined
      ) {
        const permissions = new Set(
          Object.values(definition.transitions)
            .filter((transition) => transition.to === given)
            .map((transition) => transition.permission),
        );
        for (const permission of permissions) {
          const allowed = await workflow.can(ctx.identity, permission);
          if (isErr(allowed)) return ctx.fail(allowed.error);
          if (allowed.value) return set(given);
        }
      }
      return replace(initial);
    };
    const startFresh = () => {
      if (migration !== undefined || restored) return keepIfAllowed();
      if (imported || given === undefined) return set(initial);
      if (given !== initial)
        return refuse(
          "transition-required",
          kept
            ? `the state of a new ${argument.collection} changes only with a transition`
            : `a new ${argument.collection} starts in "${initial}"; change "${field}" with a transition`,
          null,
        );
      return ok(ctx);
    };

    if (ctx.params.id === undefined) return startFresh();
    const stored = await workflow.storedState(target);
    if (isErr(stored)) return ctx.fail(stored.error);
    if (!stored.value.exists) return imported || restored ? startFresh() : ok(ctx);
    const state = stored.value.state;
    if (state !== null && states[state]?.locked === true)
      return refuse(
        "locked",
        `the document is in ${kept ? "a state" : `"${state}"`}, which only a transition leaves`,
        state,
      );
    if (state === null) return startFresh();
    if (given === undefined || given === state) return ok(ctx);
    if (imported || restored) return replace(state);
    if (ctx.revisionParent !== undefined) return set(state);
    return refuse(
      "transition-required",
      kept
        ? "the state of the document changes only with a transition"
        : `"${field}" is "${state}"; change it with a transition`,
      state,
    );
  };
}

const stateFieldOf = (workflow: WorkflowDefault, collection: string): string =>
  workflow.workflows[collection]?.definition.field ?? "";

function hiddenState(
  ctx: Context,
  workflow: WorkflowDefault,
  { collection, transition }: TransitionArgument,
  outcome: string,
): ReturnType<typeof keptFailure> | undefined {
  const field = stateFieldOf(workflow, collection);
  return isKept(ctx.keptFields, field)
    ? keptFailure("kept-field", `workflow/default: "${transition}" ${outcome}`, [field])
    : undefined;
}

function applyStep(workflow: WorkflowDefault, argument: TransitionArgument): Step {
  return async (ctx) => {
    if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
    const raw = ctx.query.expectedUpdatedAt;
    const text = typeof raw === "number" ? String(raw) : first(raw);
    if (text !== undefined && !/^\d+$/.test(text))
      return ctx.fail(
        "VALIDATION",
        "workflow/default: expectedUpdatedAt must be the updatedAt of the document as read, a non-negative integer",
      );
    const refusal = hiddenState(ctx, workflow, argument, "did not run");
    if (refusal !== undefined) return ctx.fail(refusal);
    const comment = typeof ctx.body.comment === "string" ? storableTexts(ctx.body.comment) : null;
    const done = await workflow.run({
      target: { collection: argument.collection, documentId: ctx.params.id, locale: localeOf(ctx, workflow, false) },
      transition: argument.transition,
      actor: actorOf(ctx),
      comment,
      keptFields: ctx.keptFields,
      ...(text === undefined ? {} : { expectedUpdatedAt: Number(text) }),
    });
    if (isErr(done)) return ctx.fail(done.error);
    return ok({
      ...ctx,
      result: withCorrections(correctSentTexts(ctx), { ...done.value.document, _workflow: done.value.entry }),
    });
  };
}

const GUARD_ERRORS = {
  409: "the write would change the workflow state, the document is in a locked state, or the translation is live",
};

function guardSummary(arg: string): string {
  return `Before a content write of ${parseStepArgument(arg).target}: refuse a change of the workflow state, keep the stored state on a restore or an import, start a migrated document in the file's state only where the job's creator may move it there and report every state not kept, put a document or translation back from the trash in its state only where the caller may move it there, and refuse to remove a live translation`;
}

export default defineModule({
  name: "workflow/default",
  provides: [WORKFLOW],
  requires: [PERSISTENCE, CONTENT],
  optional: [EVENTS, AUTHZ, COMPLETENESS],
  emits: [DUE_EVENT, MISSED_EVENT],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const content = deps.get(CONTENT);
    const workflows = expandWorkflows(config, content.model());
    const completeness = deps.find(COMPLETENESS);
    const db = maskedPersistence(deps.get(PERSISTENCE));
    const workflow = await createWorkflowDefault(config, workflows, {
      db,
      content,
      logger: deps.logger,
      ...(completeness === undefined ? {} : { completeness }),
    });
    const authz = deps.find(AUTHZ);
    const can: Can | undefined =
      authz === undefined ? undefined : (identity, permission) => authz.can(identity, permission);
    return Object.assign(workflow, { events: deps.find(EVENTS), can, missed: createMissedSchedules(config, { db }) });
  },

  attach(workflow, kestrel) {
    const problems = bootProblems(kestrel.describe(), workflow.workflows, workflow.events !== undefined);
    if (problems.length > 0) throw new Error(problems.join("\n"));
    const manifest = kestrel.describe();
    workflow.reportsMissed = runsStep(manifest, "workflow.emitMissed");
    workflow.deletePipelineRuns = deletePipelineSteps(manifest, "workflow/default", ["workflow.translationRefusals"]);
    for (const warning of [
      ...wiredByHalves(manifest),
      ...reassignsExisting(manifest),
      ...unevenComments(manifest, workflow.workflows),
      ...unmergedCorrections(manifest, "workflow/default"),
    ])
      kestrel.warn?.(warning);
    const localized = Object.keys(workflow.workflows).filter(
      (collection) => workflow.workflows[collection]?.localized === true,
    );
    const refusing = (deletedBy: string, removed: readonly string[]) =>
      removed.filter(
        (type) => localized.includes(type) && workflow.deletePipelineRuns?.(deletedBy, removalGuardSpec(type)) === true,
      );
    for (const warning of missingTranslationAnswers(
      manifest,
      "workflow.translationRefusals",
      refusing,
      "translation-refusals-without-workflow",
      "it does not say that a live translation keeps that pipeline from removing it",
    ))
      kestrel.warn?.(warning);
  },

  steps: (workflow) => ({
    guard: stepFactory((arg: string) => guardStep(workflow, guardArgument(arg, workflow.workflows))),
    translationRefusals: stepFactory((arg: string) => {
      const { collection, deletedBy } = translationRefusalsArgument(arg, workflow.workflows);
      return translationRefusalsStep(workflow, collection, deletedBy);
    }),
    apply: stepFactory((arg: string) => applyStep(workflow, transitionArgument("apply", arg, workflow.workflows))),

    status: stepFactory((arg: string) => {
      const { collection } = plainArgument("status", arg, workflow.workflows);
      return async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const target = { collection, documentId: ctx.params.id, locale: localeOf(ctx, workflow, false) };
        if (workflow.locate(target) === null)
          return ctx.fail("NOT_FOUND", `workflow/default: locale "${target.locale}" is not configured`, {
            reason: "unknown-locale" satisfies WorkflowReason,
          });
        const status = await workflow.status(target, actorOf(ctx));
        if (isErr(status)) return ctx.fail(status.error);
        if (status.value === null)
          return ctx.fail("NOT_FOUND", `workflow/default: no ${collection} "${ctx.params.id}" in that locale`);
        return ok({ ...ctx, result: shownStatus(ctx.keptFields, stateFieldOf(workflow, collection), status.value) });
      };
    }),

    history: stepFactory((arg: string) => {
      const { collection } = plainArgument("history", arg, workflow.workflows);
      return async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const limit = Math.min(countOf(ctx, "limit") ?? MAX_LIMIT, MAX_LIMIT);
        const offset = countOf(ctx, "offset");
        const page = await workflow.history(
          { collection, documentId: ctx.params.id, locale: localeOf(ctx, workflow, false) },
          { limit, ...(offset === undefined ? {} : { offset }) },
        );
        if (isErr(page)) return ctx.fail(page.error);
        return ok({ ...ctx, result: shownHistory(ctx.keptFields, stateFieldOf(workflow, collection), page.value) });
      };
    }),

    schedule: stepFactory((arg: string) => {
      const argument = transitionArgument("schedule", arg, workflow.workflows, true);
      const { collection, transition } = argument;
      return async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const refusal = hiddenState(ctx, workflow, argument, "was not planned");
        if (refusal !== undefined) return ctx.fail(refusal);
        const at = ctx.body.at;
        if (typeof at !== "number")
          return ctx.fail("VALIDATION", "workflow/default: at must be a time in milliseconds");
        const planned = await workflow.schedule(
          { collection, documentId: ctx.params.id, locale: localeOf(ctx, workflow, false) },
          transition,
          at,
          actorOf(ctx),
        );
        if (isErr(planned)) return ctx.fail(planned.error);
        return ok({ ...ctx, result: planned.value });
      };
    }),

    unschedule: stepFactory((arg: string) => {
      const argument = transitionArgument("unschedule", arg, workflow.workflows, true);
      const { collection, transition } = argument;
      return async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const refusal = hiddenState(ctx, workflow, argument, "keeps its plan, if there is one");
        if (refusal !== undefined) return ctx.fail(refusal);
        const removed = await workflow.unschedule(
          { collection, documentId: ctx.params.id, locale: localeOf(ctx, workflow, false) },
          transition,
        );
        if (isErr(removed)) return ctx.fail(removed.error);
        return ok({ ...ctx, result: { removed: removed.value } });
      };
    }),

    emitDue: async (ctx: Context) => {
      const events = workflow.events;
      if (events === undefined)
        throw new Error("workflow.emitDue: no events@1 provider (boot's workflow check refuses the pipeline)");
      const claimed = await workflow.claimDue();
      if (isErr(claimed)) return ctx.fail(claimed.error);
      const failed: { scheduleId: string; message: string }[] = [];
      const pace = createPacer();
      for (const schedule of claimed.value.won) {
        await pace();
        const params = { id: schedule.documentId, locale: schedule.locale };
        try {
          await events.emit(DUE_EVENT, {
            ...params,
            collection: schedule.collection,
            transition: schedule.transition,
            scheduleId: schedule.id,
            params,
          });
        } catch (error) {
          failed.push({ scheduleId: schedule.id, message: error instanceof Error ? error.message : String(error) });
        }
      }
      return ok({
        ...ctx,
        result: { emitted: claimed.value.won.length - failed.length, late: claimed.value.late, failed },
      });
    },

    applyScheduled: stepFactory((arg: string) => {
      const { collection } = plainArgument("applyScheduled", arg, workflow.workflows);
      return async (ctx: Context) => {
        if (ctx.payload.collection !== collection) return ctx.done({ skipped: "collection" });
        const scheduleId = ctx.payload.scheduleId;
        if (typeof scheduleId !== "string")
          return ctx.fail("VALIDATION", "workflow.applyScheduled: no scheduleId in the event payload");
        const outcome = await workflow.applyScheduled(scheduleId);
        if (isErr(outcome)) return ctx.fail(outcome.error);
        if ("ran" in outcome.value)
          return ok({ ...ctx, result: { ...outcome.value.ran.document, _workflow: outcome.value.ran.entry } });
        if ("missed" in outcome.value) return ctx.done({ skipped: "missed", blocked: outcome.value.missed });
        return ctx.done({ skipped: "gone" });
      };
    }),

    emitMissed: emitMissedStep(workflow),
    loadMissed: stepFactory((arg: string) =>
      loadMissedStep(workflow, plainArgument("loadMissed", arg, workflow.workflows).collection),
    ),

    remove: stepFactory((arg: string) => {
      const { collection } = plainArgument("remove", arg, workflow.workflows);
      return async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const target = located(workflow, collection, ctx, true);
        const stored = target === null ? null : await workflow.storedState(target);
        if (stored !== null && isErr(stored)) return ctx.fail(stored.error);
        const documentStays = stored !== null && stored.value.exists;
        if (documentStays && target !== null && !target.workflow.localized) return ok(ctx);
        const removed = await workflow.remove(
          collection,
          ctx.params.id,
          documentStays && target !== null ? target.target.locale : undefined,
        );
        if (isErr(removed)) return ctx.fail(removed.error);
        return ok(ctx);
      };
    }),

    reassignActor: async (ctx: Context) => {
      const fromId = ctx.params.id ?? (typeof ctx.payload.id === "string" ? ctx.payload.id : null);
      if (fromId === null)
        return ctx.fail("VALIDATION", "workflow.reassignActor: no user id in params.id or the event payload");
      const to = ctx.verifiedUser;
      if (to === undefined)
        throw new Error(
          "workflow.reassignActor: no verifiedUser (boot's dataflow check proves a preceding step provides it)",
        );
      if (to !== null && to.id === fromId)
        return ctx.fail("VALIDATION", "workflow.reassignActor: reassignTo must not be the former actor");
      const changed = await workflow.reassignActor(fromId, to);
      if (isErr(changed)) return ctx.fail(changed.error);
      return ok({ ...ctx, result: { from: fromId, to, workflow: changed.value } });
    },
  }),

  describe: (workflow) => ({
    translationRefusals: (arg: string) => ({
      effect: "read" as const,
      summary: `Add "live" to result.translation where the ${parseStepArgument(arg).target} translation is live, so workflow.guard of ${parseStepArgument(arg).raw.deletedBy ?? "the pipeline ?deletedBy names"} refuses to remove it`,
      reads: ["params.id?", "result.translation?"],
      writes: [ADDS_TO_TRANSLATION],
      extendsOutput: { type: "object", properties: {}, required: [] },
      atomicSafe: true,
    }),
    guard: (arg: string) =>
      parseStepArgument(arg).raw.origin === "import"
        ? {
            effect: "read" as const,
            summary: guardSummary(arg),
            reads: ["params.id?", "params.locale?", "payload", "revisionParent?", "identity?", "transferJob?"],
            writes: ["payload?"],
            query: LOCALE_QUERY,
            errors: GUARD_ERRORS,
            atomicSafe: true,
          }
        : {
            effect: "read" as const,
            summary: guardSummary(arg),
            reads:
              parseStepArgument(arg).raw.origin === "trash"
                ? ["params.id?", "params.locale?", "payload", "revisionParent?", "identity?"]
                : ["params.id?", "params.locale?", "payload", "revisionParent?"],
            writes: ["payload?"],
            query: LOCALE_QUERY,
            errors: GUARD_ERRORS,
            atomicSafe: true,
          },
    apply: (arg: string) => ({
      effect: "write" as const,
      summary: `Run the transition named by ?transition= on a ${parseStepArgument(arg).target} document: check staleness, state and conditions, write the state, record the history entry under _workflow`,
      reads: ["params.id", "identity"],
      writes: ["result"],
      query: APPLY_QUERY,
      input: applyInput(arg, workflow.workflows),
      extendsOutput: correctedOutput({ type: "object", properties: { _workflow: ENTRY }, required: ["_workflow"] }),
      errors: {
        400: "missing id, unknown locale, a malformed expectedUpdatedAt, a missing required comment (`details.reason` `comment`), or a comment the transition does not take (`comment-not-taken`)",
        404: "no such document",
        409: "stale, the state does not allow the transition, or a condition blocks it",
      },
      atomicSafe: true,
    }),
    status: (arg: string) => ({
      effect: "read" as const,
      summary: `The workflow state of a ${parseStepArgument(arg).target} document and locale, the transitions it allows for the caller and its schedules`,
      reads: ["params.id", "identity"],
      writes: ["result"],
      query: LOCALE_QUERY,
      output: STATUS,
      errors: { 400: "missing id", 404: "no such document or locale" },
      atomicSafe: true,
    }),
    history: (arg: string) => ({
      effect: "read" as const,
      summary: `The transitions of a ${parseStepArgument(arg).target} document and locale, newest first`,
      reads: ["params.id"],
      writes: ["result"],
      query: historyQuery(MAX_LIMIT),
      output: HISTORY_PAGE,
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
    schedule: (arg: string) => ({
      effect: "write" as const,
      summary: `Plan the transition named by ?transition= on a ${parseStepArgument(arg).target} document for a later time, replacing an earlier plan of it`,
      reads: ["params.id", "identity"],
      writes: ["result"],
      query: LOCALE_QUERY,
      input: SCHEDULE_INPUT,
      output: SCHEDULE,
      errors: {
        400: 'missing id, a time not in the future, or a state the caller does not see (details.reason "kept-field")',
        404: "no such document or locale",
        409: "the transition does not start from the state the document will be in",
      },
      atomicSafe: true,
    }),
    unschedule: (arg: string) => ({
      effect: "write" as const,
      summary: `Remove the plan of the transition named by ?transition= on a ${parseStepArgument(arg).target} document`,
      reads: ["params.id"],
      writes: ["result"],
      query: LOCALE_QUERY,
      output: { type: "object", properties: { removed: { type: "boolean" } }, required: ["removed"] },
      errors: { 400: 'missing id, or a state the caller does not see (details.reason "kept-field")' },
      atomicSafe: true,
    }),
    emitDue: {
      effect: "write",
      summary:
        "Claim the due schedules and raise workflow.due once per schedule, each on its own; a failed delivery is listed in failed and runs again once its claim expired; mark a schedule into the live state that is too late as missed",
      reads: [],
      writes: ["result"],
      output: DUE_OUTPUT,
      atomicSafe: false,
    },
    applyScheduled: (arg: string) => ({
      effect: "write" as const,
      summary: `On workflow.due for ${parseStepArgument(arg).target}: run the planned transition with the planner as scheduledBy and delete the schedule, or mark it missed`,
      reads: ["payload"],
      writes: ["result"],
      input: EVENT_INPUT,
      extendsOutput: { type: "object", properties: { _workflow: ENTRY }, required: ["_workflow"] },
      terminalOutput: SKIPPED,
      errors: { 400: "no scheduleId in the event payload" },
      atomicSafe: true,
    }),
    emitMissed: {
      effect: "write",
      summary:
        "Raise workflow.missed once per schedule marked missed, each on its own, and add the count to the result as missed; an event that failed or could not be recorded is listed in failed and raised again under the same eventId once its claim expired",
      reads: [],
      writes: ["result.missed"],
      extendsOutput: MISSED_OUTPUT,
      atomicSafe: false,
    },
    loadMissed: (arg: string) => ({
      effect: "read" as const,
      summary: `On workflow.missed for ${parseStepArgument(arg).target}: read the schedule again and put the account that planned it into the payload as userId; end the run when the schedule was removed or planned anew, or names no account`,
      reads: ["payload"],
      writes: ["payload", "result?"],
      input: EVENT_INPUT,
      terminalOutput: MISSED_SKIPPED,
      errors: { 400: "no scheduleId in the event payload" },
      atomicSafe: true,
    }),
    remove: (arg: string) => ({
      effect: "write" as const,
      summary: `After a ${parseStepArgument(arg).target} document or translation was removed: drop its history and schedules`,
      reads: ["params.id", "params.locale?"],
      writes: [],
      query: LOCALE_QUERY,
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
    reassignActor: {
      effect: "write",
      summary:
        "Replace the account in `params.id` or the event payload's `id` in workflow history and schedules with the `verifiedUser` a preceding step verified, or with the anonymous actor",
      reads: ["params.id", "payload", "verifiedUser"],
      writes: ["result"],
      input: EVENT_INPUT,
      output: REASSIGN,
      errors: { 400: "no user id, or the former actor again" },
      atomicSafe: true,
    },
  }),
});
