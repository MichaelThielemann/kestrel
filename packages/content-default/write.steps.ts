import { isKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { Context } from "@michaelthielemann/kestrel/context";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import type { ContentDefault } from "./impl.ts";
import { answered, expectedOf, localeOf, writtenOf } from "./request.ts";
import { restoreStep } from "./trash.restore.ts";
import { consentOf, importConsentOf } from "./undeclared.guard.ts";
import { createArgument, planArgument, writeArgument } from "./writeArguments.ts";

/** The step `content.validate:<type>`. It passes over an empty field the run must leave as it is, since it does not read what is stored. */
export function validateStep(content: ContentDefault) {
  return (type: string) => async (ctx: Context) => {
    const given = writtenOf(ctx, content.model(), type);
    if (isErr(given)) return given;
    const result = content.validate(type, given.value, "create", localeOf(ctx));
    const errors = result.ok
      ? []
      : result.errors.filter(({ field }) => !isKept(ctx.keptFields, field) || Object.hasOwn(given.value, field));
    if (errors.length > 0)
      return ctx.fail("VALIDATION", `${type}: ${errors.map((e) => `${e.field} ${e.message}`).join("; ")}`, {
        fields: errors,
      });
    return ok(ctx);
  };
}

/** The step `content.create:<type>`. */
export function createStep(content: ContentDefault) {
  return (type: string) => async (ctx: Context) => {
    const given = writtenOf(ctx, content.model(), type);
    if (isErr(given)) return given;
    const created = await content.guarded.create(type, given.value, { ...localeOf(ctx), keptFields: ctx.keptFields });
    if (isErr(created)) return ctx.fail(created.error);
    return answered(ctx, type, created.value);
  };
}

/** The step `content.createWithId:<type>[?origin=import|trash]`. */
export function createWithIdStep(content: ContentDefault) {
  return (arg: string) => {
    const { type, origin } = createArgument(arg);
    if (origin === "trash") return restoreStep(content, `content.createWithId:${arg}`, type, "document");
    return async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const given = writtenOf(ctx, content.model(), type);
      if (isErr(given)) return given;
      const created = await content.imports.createWithId(type, ctx.params.id, given.value, {
        ...localeOf(ctx),
        keptFields: ctx.keptFields,
        draft: origin === "import",
      });
      if (isErr(created)) return ctx.fail(created.error);
      return answered(ctx, type, created.value);
    };
  };
}

/** The step `content.planImport:<type>[?creates][&completes]`. */
export function planImportStep(content: ContentDefault) {
  return (arg: string) => {
    const { type, creates, completes } = planArgument(arg);
    const single = content.model().types[type]?.kind === "single";
    return async (ctx: Context) => {
      if (!single && !ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const given = writtenOf(ctx, content.model(), type);
      if (isErr(given)) return given;
      const first = single ? ctx.importedDocument?.locales[0] : undefined;
      const translates = first !== undefined && first !== localeOf(ctx).locale;
      const planned = await content.imports.planImport(type, single ? undefined : ctx.params.id, given.value, {
        ...localeOf(ctx),
        keptFields: ctx.keptFields,
        creates,
        completes,
        translates,
        stored: ctx.unofferedRestore !== undefined,
      });
      if (isErr(planned)) return ctx.fail(planned.error);
      const { undeclared, ...importCheck } = planned.value;
      return ok({ ...ctx, importCheck, ...(undeclared === undefined ? {} : { importLoss: undeclared }) });
    };
  };
}

/** The step `content.set:<type>[?origin=import]`. With `origin=import` a stored document is updated, so that a field the payload leaves out stays. */
export function setStep(content: ContentDefault) {
  return (arg: string) => async (ctx: Context) => {
    const { type, imports } = writeArgument("set", arg);
    const expected = expectedOf(ctx);
    if (isErr(expected)) return expected;
    const consent = imports ? importConsentOf(ctx) : consentOf(ctx);
    if (isErr(consent)) return consent;
    const given = writtenOf(ctx, content.model(), type);
    if (isErr(given)) return given;
    const options = { ...localeOf(ctx), ...expected.value, ...consent.value, keptFields: ctx.keptFields };
    const found = imports ? await content.stored(type, undefined) : ok(null);
    if (isErr(found)) return ctx.fail(found.error);
    const stored =
      found.value === null
        ? await content.guarded.set(type, given.value, options)
        : await content.guarded.update(type, found.value().id, given.value, options);
    if (isErr(stored)) return ctx.fail(stored.error);
    return answered(ctx, type, stored.value);
  };
}

/** The step `content.update:<type>[?origin=trash|import]`. */
export function updateStep(content: ContentDefault) {
  return (arg: string) => {
    const { type, restores, imports } = writeArgument("update", arg);
    if (restores) return restoreStep(content, `content.update:${arg}`, type, "translation");
    return async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const expected = expectedOf(ctx);
      if (isErr(expected)) return expected;
      const consent = imports ? importConsentOf(ctx) : consentOf(ctx);
      if (isErr(consent)) return consent;
      const given = writtenOf(ctx, content.model(), type);
      if (isErr(given)) return given;
      const updated = await content.guarded.update(type, ctx.params.id, given.value, {
        ...localeOf(ctx),
        ...expected.value,
        ...consent.value,
        keptFields: ctx.keptFields,
      });
      if (isErr(updated)) return ctx.fail(updated.error);
      return answered(ctx, type, updated.value);
    };
  };
}
