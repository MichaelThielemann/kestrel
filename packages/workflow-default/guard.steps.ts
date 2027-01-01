import "@michaelthielemann/kestrel-contracts/keptFields";
import "@michaelthielemann/kestrel-contracts/revisions";
import "@michaelthielemann/kestrel-contracts/transferContext";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { AuthzError } from "@michaelthielemann/kestrel-contracts/authz";
import type { WorkflowError } from "@michaelthielemann/kestrel-contracts/workflow";
import { translationOf, type DeletePipelineRuns } from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { isKept, refusedSentFields } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { first, type Context, type Step, type StepResult } from "@michaelthielemann/kestrel/context";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { GuardArgument } from "./describe.ts";
import type { Located, WorkflowDefault } from "./impl.ts";
import type { WorkflowReason } from "./reasons.ts";

/** Whether an account holds a permission, as `authz@1` answers it. */
export type Can = (identity: Identity, permission: string) => Promise<Result<boolean, AuthzError>>;

type GuardedWorkflow = WorkflowDefault & { can: Can | undefined; deletePipelineRuns?: DeletePipelineRuns };

export function localeOf(ctx: Context, workflow: WorkflowDefault, routed: boolean): string {
  return (routed ? ctx.params.locale : undefined) ?? first(ctx.payload.locale) ?? workflow.defaultLocale;
}

export function located(workflow: WorkflowDefault, collection: string, ctx: Context, routed = false): Located | null {
  return workflow.locate({ collection, documentId: ctx.params.id ?? "", locale: localeOf(ctx, workflow, routed) });
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export const removalGuardSpec = (collection: string): string => `workflow.guard:${collection}?write=removeTranslation`;

async function liveStateOf(workflow: WorkflowDefault, target: Located): Promise<Result<string | null, WorkflowError>> {
  if (!target.workflow.localized) return ok(null);
  const stored = await workflow.storedState(target);
  if (isErr(stored)) return stored;
  const state = stored.value.state;
  return ok(state !== null && target.workflow.definition.states[state]?.live === true ? state : null);
}

export function translationRefusalsStep(workflow: GuardedWorkflow, collection: string, deletedBy: string): Step {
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

export function guardStep(workflow: GuardedWorkflow, argument: GuardArgument): Step {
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

export const GUARD_ERRORS = {
  409: "the write would change the workflow state, the document is in a locked state, or the translation is live",
};

export function guardSummary(arg: string): string {
  return `Before a content write of ${parseStepArgument(arg).target}: refuse a change of the workflow state, keep the stored state on a restore or an import, start a migrated document in the file's state only where the job's creator may move it there and report every state not kept, put a document or translation back from the trash in its state only where the caller may move it there, and refuse to remove a live translation`;
}
