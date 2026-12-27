import {
  type DeletePipelineRuns,
  type TranslationRefusals,
} from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { first, type Context, type Step } from "@michaelthielemann/kestrel/context";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import type { ContentDefault } from "./impl.ts";
import type { ContentReason } from "./reasons.ts";

export const TRANSLATION_REFUSALS_STEP = "content.translationRefusals";

type Instance = ContentDefault & { deletePipelineRuns?: DeletePipelineRuns };

const removeSpecs = (type: string): string[] => [
  `content.removeTranslation:${type}`,
  `content.removeTranslation:${type}?expectedUpdatedAt=required`,
];

export function translationRefusalsArgument(arg: string): { type: string; deletedBy: string } {
  const { target, raw } = parseStepArgument(arg);
  if (raw.deletedBy === undefined)
    throw new KestrelBootError(
      "content/default",
      `${TRANSLATION_REFUSALS_STEP}:${arg} needs ?deletedBy=<pipeline>`,
      "step-argument",
    );
  return { type: target, deletedBy: raw.deletedBy };
}

export function translationRefusalsStep(content: Instance, type: string, deletedBy: string): Step {
  return async (ctx: Context) => {
    const locale = first(ctx.payload.locale);
    const id = ctx.params.id;
    if (locale === undefined || id === undefined) return ok(ctx);
    const runs = content.deletePipelineRuns;
    if (runs === undefined) throw new Error("content/default: deletedBy is read in attach, which has not run");
    const step = removeSpecs(type).find((spec) => runs(deletedBy, spec));
    if (step === undefined) return ok(ctx);
    const removal = await content.translationRemoval(type, id, locale);
    if (isErr(removal)) return ctx.fail(removal.error);
    if (removal.value === "absent") return ok(ctx);
    const translation: TranslationRefusals = {
      locale,
      refusals:
        removal.value === "last" ? [{ reason: "lastTranslation" satisfies ContentReason, step, type, id, locale }] : [],
    };
    return ok({ ...ctx, result: { ...(isRecord(ctx.result) ? ctx.result : {}), translation } });
  };
}
