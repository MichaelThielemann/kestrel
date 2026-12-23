import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import { incompleteCause, incompleteHint, type Incomplete } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import "@michaelthielemann/kestrel-contracts/revisions";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { NEVER_STORED } from "./impl.ts";
import { completeArgument, createJudge, refuseArgument, restoredAs, type JudgingInstance } from "./complete.judge.ts";
import type { ContentReason } from "./reasons.ts";
import { expectedOf, localeOf, payloadOf } from "./request.ts";

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /** The empty required places `content.complete` found in an entry that comes back from the trash; `content.dropTrash` adds them to the answer. */
      incompleteRestore?: Incomplete;
    }
  }
}

const STEP = "content.complete";
const ORIGINS = ["new", "trash", "revision"] as const;

/**
 * The step `content.complete:<type>[?<field>=<live>&initial=<state>]`: refuses the run when a required field would hold
 * nothing in a document that stands live after the write behind it. With `origin=trash` it refuses nothing: the entry
 * comes back in the state `initial`, or as it was where the type has no state of its own to fall back to, and
 * `content.dropTrash` names the gaps in the answer. With `origin=revision` the refusal says what became of the revision.
 * With `origin=new` it judges the request alone, whatever `params.id` names.
 */
export function completeStep(content: JudgingInstance) {
  const model = content.model();
  return stepFactory((arg: string) => {
    const { type, status, extra } = completeArgument(model, STEP, arg, ["origin"]);
    const origin = ORIGINS.find((candidate) => candidate === extra.origin);
    if (extra.origin !== undefined && origin === undefined) return refuseArgument(STEP, arg, `origin must be ${ORIGINS.slice(0, -1).join(", ")} or ${ORIGINS.slice(-1).join("")}`);
    if (origin === "trash" && status !== undefined && status.initial === undefined) return refuseArgument(STEP, arg, "origin=trash needs initial, the state an entry with an empty required field comes back in");
    const judge = createJudge(content, { type, ...(status === undefined ? {} : { status }) });

    return async (ctx: Context) => {
      const id = judge.single || origin === "new" ? undefined : ctx.params.id;
      const saved = judge.savedLocale(localeOf(ctx).locale);
      if (isErr(saved)) return ctx.fail(saved.error);
      const found = judge.single || id !== undefined ? await content.stored(type, id) : ok(null);
      if (isErr(found)) return ctx.fail(found.error);
      const stored = found.value;
      if (stored === null && id !== undefined && origin !== "trash") return ok(ctx);
      const expected = expectedOf(ctx);
      if (isErr(expected)) return expected;
      const current = stored?.().updatedAt ?? NEVER_STORED;
      if ((stored !== null || judge.single) && (expected.value.expectedUpdatedAt ?? current) !== current) return ok(ctx);

      const { incomplete, kept } = judge.judge({ saved: saved.value, stored, given: payloadOf(ctx) });
      if (incomplete === null) return ok(ctx);

      if (origin === "trash") {
        const state = restoredAs(status, stored);
        return ok({ ...ctx, ...(status === undefined || state === undefined ? {} : { payload: { ...ctx.payload, [status.field]: state } }), incompleteRestore: incomplete });
      }
      const name = judge.single ? type : id === undefined ? `a new ${type} entry` : `${type}/${id}`;
      const history = origin === "revision" && ctx.revisionParent !== undefined ? `; nothing was restored, revision ${ctx.revisionParent} stays in the history` : "";
      return ctx.fail(
        failure("VALIDATION", `content/default: ${name} cannot stand live: ${incompleteCause(incomplete)}${history}`, {
          details: { reason: "incomplete" satisfies ContentReason, ...incomplete },
          hint: incompleteHint(incomplete, kept),
        }),
      );
    };
  });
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
