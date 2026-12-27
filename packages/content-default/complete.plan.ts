import "@michaelthielemann/kestrel-contracts/importGaps";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { isKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { NOT_NAMED } from "./complete.step.ts";
import { completeArgument, createJudge, judged, refuseArgument, type JudgingInstance } from "./complete.judge.ts";
import { localeOf, payloadOf } from "./request.ts";

const STEP = "content.planComplete";

/**
 * The step `content.planComplete:<type>[?<field>=<live>&initial=<state>][&guarded=true]` of the check of an import:
 * writes to `importGaps` what `content.complete` with `origin=import` finds when the entry is written over the document
 * `importCheck` names, and what becomes of the entry then. With `guarded=true` a stored state stays, as
 * `workflow.guard` keeps it. It refuses nothing but a language the model does not have.
 */
export function planCompleteStep(content: JudgingInstance) {
  const model = content.model();
  return stepFactory((arg: string) => {
    const { type, status, extra } = completeArgument(model, STEP, arg, ["guarded"]);
    if (extra.guarded !== undefined && extra.guarded !== "true")
      return refuseArgument(STEP, arg, "guarded must be true");
    if (status !== undefined && status.initial === undefined)
      return refuseArgument(STEP, arg, "it needs initial, the state an entry with an empty required field comes in");
    const judge = createJudge(content, { type, ...(status === undefined ? {} : { status }) });

    return async (ctx: Context) => {
      const { importCheck: check } = ctx;
      if (check === undefined)
        throw new Error(
          `${STEP}: no importCheck on the context (boot's dataflow check proves a preceding step sets it)`,
        );
      const saved = judge.savedLocale(localeOf(ctx).locale);
      if (isErr(saved)) return ctx.fail(saved.error);
      if (check.status === "unchanged") return ok(ctx);
      const found =
        judge.single || check.existingId !== undefined ? await content.stored(type, check.existingId) : ok(null);
      if (isErr(found)) return ctx.fail(found.error);
      const stored = found.value;
      const before = stored?.(saved.value) ?? null;
      const state = status === undefined ? null : (before?.[status.field] ?? null);
      const given = {
        ...payloadOf(ctx),
        ...(status !== undefined && extra.guarded === "true" && state !== null ? { [status.field]: state } : {}),
      };
      const elsewhere = (ctx.importedDocument?.locales ?? []).filter((locale) => locale !== saved.value);
      const save = {
        saved: saved.value,
        stored,
        keeps: true,
        elsewhere,
        keptFields: ctx.keptFields,
        follows:
          before === null &&
          ctx.importedDocument?.locales[0] !== undefined &&
          ctx.importedDocument.locales[0] !== saved.value,
      };

      const judgement = judged(
        () => {
          const { incomplete, shown } = judge.judge({ ...save, given });
          const offline =
            incomplete !== null &&
            status !== undefined &&
            !judge.isLive(before) &&
            judge.judge({ ...save, given: { ...given, [status.field]: status.initial } }).incomplete === null;
          return { incomplete, shown, offline };
        },
        {
          name: "the entry",
          unstated: status !== undefined && isKept(ctx.keptFields, status.field),
          keptFields: ctx.keptFields,
        },
      );
      if (isErr(judgement)) return ctx.fail(judgement.error);
      const { incomplete, shown, offline } = judgement.value;
      if (incomplete === null) return ok(ctx);
      const { gaps, total } = shown ?? NOT_NAMED;
      return ok({
        ...ctx,
        importGaps: offline
          ? {
              action: "offline" as const,
              ...(status?.perLocale === true ? {} : { shared: true as const }),
              gaps,
              total,
            }
          : { action: "skip" as const, gaps, total },
      });
    };
  });
}
