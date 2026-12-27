import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import type { ContentDefault } from "./impl.ts";
import type { ContentReason } from "./reasons.ts";
import { expectArgument } from "./writeArguments.ts";

function expectedUpdatedAt(raw: Context["query"][string]): number | undefined {
  if (typeof raw === "number") return Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  const text = first(raw);
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined;
}

/** The step `content.expect:<type>[?optional]`: refuses the run unless the stored document of `params.id` still has the `updatedAt` of `?expectedUpdatedAt=`, with `optional` only a run that has the parameter; writes nothing. */
export function expectStep(content: ContentDefault) {
  return stepFactory((arg: string) => {
    const { type, optional } = expectArgument(arg);
    const definition = Object.hasOwn(content.model().types, type) ? content.model().types[type] : undefined;
    if (definition === undefined)
      throw new KestrelBootError(
        "content/default",
        `content.expect:${arg}: the content model has no type "${type}"`,
        "step-argument",
      );
    if (definition.kind === "single")
      throw new KestrelBootError(
        "content/default",
        `content.expect:${arg}: "${type}" is a single type, which has no id to compare; expect is for multi types`,
        "step-argument",
      );
    return async (ctx: Context) => {
      if (optional && ctx.query.expectedUpdatedAt === undefined) return ok(ctx);
      const expected = expectedUpdatedAt(ctx.query.expectedUpdatedAt);
      if (!ctx.params.id || expected === undefined)
        return ctx.fail(
          "VALIDATION",
          `content/default: expect:${type} needs params.id and expectedUpdatedAt, the updatedAt of the document as read`,
        );
      const stored = await content.get(type, ctx.params.id);
      if (isErr(stored)) return ctx.fail(stored.error);
      if (stored.value === null) return ctx.fail("NOT_FOUND", `${type}/${ctx.params.id} not found`);
      if (stored.value.updatedAt !== expected)
        return ctx.fail("CONFLICT", `${type}/${ctx.params.id} was changed since it was read`, {
          reason: "stale" satisfies ContentReason,
          updatedAt: stored.value.updatedAt,
        });
      return ok(ctx);
    };
  });
}
