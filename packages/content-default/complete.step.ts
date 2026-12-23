import type { Manifest } from "@michaelthielemann/kestrel";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import { incompleteCause, incompleteHint, type Incomplete } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import "@michaelthielemann/kestrel-contracts/revisions";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { completeArgument, createJudge, refuseArgument, type JudgingInstance } from "./complete.judge.ts";
import type { ContentReason } from "./reasons.ts";
import { localeOf, payloadOf } from "./request.ts";

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /** The empty required places `content.complete` found in an entry that comes back from the trash; `content.dropTrash` adds them to the answer. */
      incompleteRestore?: Incomplete;
    }
  }
}

const STEP = "content.complete";
const ORIGINS = ["trash", "revision"] as const;

/**
 * The step `content.complete:<type>[?<field>=<live>&initial=<state>]`: refuses the run when a required field would hold
 * nothing in a document that stands live after the write behind it. With `origin=trash` it refuses nothing: the entry
 * comes back in the state `initial`, or as it was where the type has no state of its own to fall back to, and
 * `content.dropTrash` names the gaps in the answer. With `origin=revision` the refusal says what became of the revision.
 */
export function completeStep(content: JudgingInstance) {
  const model = content.model();
  return stepFactory((arg: string) => {
    const { type, status, extra } = completeArgument(model, STEP, arg, ["origin"]);
    const origin = ORIGINS.find((candidate) => candidate === extra.origin);
    if (extra.origin !== undefined && origin === undefined) return refuseArgument(STEP, arg, `origin must be ${ORIGINS.join(" or ")}`);
    if (origin === "trash" && status !== undefined && status.initial === undefined) return refuseArgument(STEP, arg, "origin=trash needs initial, the state an entry with an empty required field comes back in");
    const judge = createJudge(content, { type, ...(status === undefined ? {} : { status }) });

    return async (ctx: Context) => {
      const id = judge.single ? undefined : ctx.params.id;
      const saved = judge.savedLocale(localeOf(ctx).locale);
      if (isErr(saved)) return ctx.fail(saved.error);
      const found = judge.single || id !== undefined ? await judge.read(id, saved.value) : ok(null);
      if (isErr(found)) return ctx.fail(found.error);
      const before = found.value;
      if (before === null && id !== undefined && origin !== "trash") return ok(ctx);

      const judged = await judge.judge({ id, saved: saved.value, before, given: payloadOf(ctx) });
      if (isErr(judged)) return ctx.fail(judged.error);
      const { incomplete, kept } = judged.value;
      if (incomplete === null) return ok(ctx);

      if (origin === "trash") {
        const offline = status?.initial !== undefined && (status.perLocale || before === null) ? { payload: { ...ctx.payload, [status.field]: status.initial } } : {};
        return ok({ ...ctx, ...offline, incompleteRestore: incomplete });
      }
      const name = judge.single ? type : id === undefined ? `a new ${type} entry` : `${type}/${id}`;
      const history = origin === "revision" ? `; nothing was restored, revision ${ctx.revisionParent ?? "to restore"} stays in the history` : "";
      return ctx.fail(
        failure("VALIDATION", `content/default: ${name} cannot stand live: ${incompleteCause(incomplete)}${history}`, {
          details: { reason: "incomplete" satisfies ContentReason, ...incomplete },
          hint: incompleteHint(incomplete, kept),
        }),
      );
    };
  });
}

const argumentOf = (spec: string): string => spec.slice(spec.indexOf(":") + 1);

/**
 * Fails the boot for a pipeline that runs `content.complete` without an origin before `content.createWithId` of the same
 * type. Without one, the step leaves an id nothing is stored under to the write, which answers 404 when it is an update.
 */
export function checkCompleteWiring(manifest: Manifest): void {
  const problems = manifest.pipelines.flatMap((pipeline) =>
    pipeline.steps.flatMap((step, index) => {
      if (step.name !== STEP) return [];
      const { target, raw } = parseStepArgument(argumentOf(step.spec));
      const write = pipeline.steps.slice(index + 1).find((later) => later.name === "content.createWithId" && argumentOf(later.spec) === target);
      if (write === undefined || raw.origin === "trash") return [];
      return [`pipeline "${pipeline.name}" runs ${step.spec} before ${write.spec} and needs origin=trash: an id that is not stored is judged only with it, and ${write.spec} would store the document unjudged`];
    }),
  );
  if (problems.length > 0) throw new Error(`content/default: ${problems.join("; ")}`);
}

const GAPS_SCHEMA: JsonSchema = {
  type: "array",
  items: { type: "object", properties: { locale: { type: "string" }, paths: { type: "array", items: { type: "string" }, description: "JSON Pointers into the document, such as /title or /body/2/props/title" }, total: { type: "number" } }, required: ["paths", "total"] },
};
/** What `content.dropTrash` adds to the answer for an entry that came back with empty required fields. */
export const INCOMPLETE_OUTPUT: JsonSchema = {
  type: "object",
  properties: { _incomplete: { type: "object", description: "the empty required fields the restored entry has, one entry of gaps per language; missing when it has none or did not stand live", properties: { locale: { type: "string" }, gaps: GAPS_SCHEMA, total: { type: "number" } }, required: ["gaps", "total"] } },
  required: [],
};

/** What `content.complete` does for one argument, and why it answers 400, for its description. */
export function completeTexts(arg: string): { origin: string | undefined; summary: string; refusal: string } {
  const { target, raw } = parseStepArgument(arg);
  if (raw.origin !== "trash") {
    return {
      origin: raw.origin,
      summary: `Refuse a write of ${target} after which a document stands live with an empty required field, its own or one inside a field; a draft and a document taken offline pass`,
      refusal: "a required field of a live document is empty (`details.reason` `incomplete`, the places in `details.gaps`), or an unknown locale",
    };
  }
  return {
    origin: raw.origin,
    summary: `Judge a ${target} entry that comes back from the trash and refuse nothing: one that would stand live with an empty required field comes back in the state ${raw.initial ?? "it had"}, and content.dropTrash names the empty fields in the answer`,
    refusal: "unknown locale",
  };
}
