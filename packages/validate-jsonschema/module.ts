import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/authn";
import "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import { MARKUP_FIXES, markupFailure, MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { NOTES_CORRECTIONS, noteCorrections, pointerTo, unmergedCorrections, type CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { DROP_UNDECLARED } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { refusedKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { VALIDATE } from "@michaelthielemann/kestrel-contracts/validate";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { ok } from "@michaelthielemann/kestrel/result";
import { checkStoredWiring, checkArgument } from "./argument.ts";
import { createValidator, SIZE_LIMITS, type Validator } from "./impl.ts";
import { checkHtmlWrites } from "./rawHtml.ts";
import { correctedHtml, type CleanedHtml } from "./sanitize.ts";

export const configSchema = z
  .object({
    schemas: z.record(z.string(), z.union([z.string().min(1), z.record(z.string(), z.unknown())])).meta({ keys: "names" }),
    maxDepth: z.number().int().positive().default(SIZE_LIMITS.maxDepth),
    maxNodes: z.number().int().positive().default(SIZE_LIMITS.maxNodes),
    watch: z.boolean().default(false),
    rawHtml: z.record(z.string(), z.string().regex(/\S/, "needs a reason, such as where the HTML comes from")).default({}).meta({ keys: "names" }).describe("The fields, as <type>.<field>, that may store HTML as it was sent, each with the reason: the boot then starts with a pipeline that does not clean the field, and the output of the HTML is up to the site"),
  })
  .strict();

const KEEPS_ADDRESSES = ", keeping the addresses of links as the trash holds them";

function summaryOf(arg: string, corrects: boolean): string {
  const { target, stored } = checkArgument(arg);
  const first = corrects ? `Correct the link addresses that the JSON Schema of payload field ${target} marks, then validate the field against it` : `Validate payload field ${target} against its JSON Schema`;
  return `${first}${stored ? ", whose bounds and choice options refuse nothing here, since an entry of the trash was stored already" : ""}`;
}

const REFUSED = { 400: "a text with more than 512 elements inside each other, or a field with more than 1,000 `<iframe>` elements and pieces of text in them (`details.reason` `markup-too-deep`, `frames-too-complex`)" };

function refusedMarkup(ctx: Context, field: string, stored: boolean, thrown: unknown): KestrelError {
  if (!(thrown instanceof MarkupRefused)) throw thrown;
  const path = pointerTo(field) + thrown.path;
  const refusal = stored
    ? markupFailure(`validate/jsonschema: the HTML at ${path} keeps the entry in the trash`, thrown.reason, { field, path })
    : markupFailure(`validate/jsonschema: the HTML at ${path} was not stored`, thrown.reason, { field, path }, MARKUP_FIXES[thrown.reason]);
  return refusedKept(ctx, "validate/jsonschema", [field], refusal.message) ?? refusal;
}

function leftOver(v: Validator, target: string, value: unknown): string {
  const found = v.undeclared(target, value, 0);
  if ("unread" in found || found.total === 0) return "";
  const [parts, them] = found.total === 1 ? ["1 part of it is", "it"] : [`${found.total} parts of it are`, "them"];
  return `; ${parts} not declared: leave ${them} out, and where the stored entry holds ${them}, send ${DROP_UNDECLARED} with the number the save then names`;
}

export default defineModule({
  name: "validate/jsonschema",
  provides: [VALIDATE, COMPLETENESS],
  requires: [],
  configSchema,

  async setup(config, deps): Promise<Validator> {
    return createValidator(config, deps.root, deps.logger);
  },

  teardown: (v) => v.close(),

  attach: (v, kestrel) => {
    for (const warning of [...checkStoredWiring(kestrel.describe()), ...v.warnings(), ...unmergedCorrections(kestrel.describe(), "validate/jsonschema")]) kestrel.warn?.(warning);
    checkHtmlWrites(v, kestrel);
  },

  steps: (v) => ({
    sanitize: stepFactory((arg: string) => {
      const { target, field, stored } = checkArgument(arg, "validate.sanitize");
      if (!v.targets().includes(target)) throw new Error(`validate.sanitize: no schema configured for "${target}"`);
      const type = target.slice(0, target.indexOf("."));
      return async (ctx: Context) => {
        if (!(field in ctx.payload) || ctx.payload[field] === null) return ok(ctx);
        const corrected: CorrectedAt[] = [];
        let cleaned: unknown;
        try {
          cleaned = v.sanitize(target, ctx.payload[field], (path, text) => void corrected.push(...correctedHtml(pointerTo(field, ...path), text)), stored);
        } catch (thrown) {
          return ctx.fail(refusedMarkup(ctx, field, stored, thrown));
        }
        return ok({ ...noteCorrections(ctx, corrected, ctx.params.id ?? type), payload: { ...ctx.payload, [field]: cleaned } });
      };
    }),
    sanitizeHtml: stepFactory((arg: string) => {
      const { target: field, stored } = checkArgument(arg, "validate.sanitizeHtml");
      return async (ctx: Context) => {
        const value = ctx.payload[field];
        if (typeof value !== "string") return ok(ctx);
        let cleaned: CleanedHtml;
        try {
          cleaned = v.sanitizeHtml(value, stored);
        } catch (thrown) {
          return ctx.fail(refusedMarkup(ctx, field, stored, thrown));
        }
        return ok({ ...noteCorrections(ctx, correctedHtml(pointerTo(field), cleaned)), payload: { ...ctx.payload, [field]: cleaned.html } });
      };
    }),
    check: stepFactory((arg: string) => {
      const { target, field, stored } = checkArgument(arg);
      if (!v.targets().includes(target)) throw new Error(`validate.check: no schema configured for "${target}"`);
      const inspect = stored ? v.storedInspector(target) : (value: unknown) => v.inspect(target, value);
      const corrects = !stored && v.marksAddresses(target);
      const type = target.slice(0, target.indexOf("."));
      const corrected = (ctx: Context): Context => {
        const found = v.correctAddresses(target, ctx.payload[field]);
        return found.value === ctx.payload[field] ? ctx : { ...noteCorrections(ctx, found.corrected, ctx.params.id ?? type), payload: { ...ctx.payload, [field]: found.value } };
      };
      return async (given: Context) => {
        if (!(field in given.payload) || given.payload[field] === null) return ok(given);
        const ctx = corrects ? corrected(given) : given;
        const result = inspect(ctx.payload[field]);
        if (result.ok) return ok(result.unoffered === undefined ? ctx : { ...ctx, unofferedRestore: [...new Set([...(ctx.unofferedRestore ?? []), ...result.unoffered.map((path) => `${pointerTo(field)}${path}`)])] });
        if (result.refused !== undefined) return ctx.fail(refusedMarkup(ctx, field, stored, result.refused));
        const message = `${target}: ${result.problems.map((p) => `${p.path} ${p.message}`).join("; ")}${stored ? "" : leftOver(v, target, ctx.payload[field])}`;
        const kept = refusedKept(ctx, type, [field], message);
        if (kept !== undefined) return ctx.fail(kept);
        const details: Record<string, unknown> = { problems: result.problems };
        if (result.unknownProperties.length > 0) details.unknownProperties = result.unknownProperties;
        const rootProblems = result.problems.filter((p) => p.path === "/");
        if (rootProblems.length > 0) details.fields = rootProblems.map((p) => ({ field, message: p.message }));
        return ctx.fail("VALIDATION", message, details);
      };
    }),
  }),

  describe: (v) => ({
    sanitize: (arg: string) => {
      const { target, field, stored } = checkArgument(arg, "validate.sanitize");
      return { errors: REFUSED, effect: "none" as const, summary: `Sanitize HTML at format:"html" positions of payload field ${target}${stored ? `${KEEPS_ADDRESSES}, and leaving alone what the schema does not declare any more` : ""}`, reads: [], writes: [`payload.${field}?`, NOTES_CORRECTIONS], input: { type: "object", additionalProperties: true }, atomicSafe: true };
    },
    sanitizeHtml: (arg: string) => {
      const { target: field, stored } = checkArgument(arg, "validate.sanitizeHtml");
      return { errors: REFUSED, effect: "none" as const, summary: `Sanitize the HTML payload field ${field}${stored ? KEEPS_ADDRESSES : ""}`, reads: [], writes: [`payload.${field}?`, NOTES_CORRECTIONS], input: { type: "object", additionalProperties: true }, atomicSafe: true };
    },
    check: (arg: string) => {
      const { target, field, stored } = checkArgument(arg);
      const corrects = !stored && v.targets().includes(target) && v.marksAddresses(target);
      return { effect: "none" as const, summary: summaryOf(arg, corrects), reads: stored ? ["unofferedRestore?"] : [], writes: stored ? ["unofferedRestore?"] : corrects ? [`payload.${field}?`, NOTES_CORRECTIONS] : [], input: { type: "object", additionalProperties: true }, errors: { 400: "schema violation (path and message per problem, and the properties the schema does not allow)" }, atomicSafe: true };
    },
  }),
});
