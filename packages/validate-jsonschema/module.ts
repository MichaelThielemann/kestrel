import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/authn";
import "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import { markupFailure, MarkupRefused, type MarkupReason } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { NOTES_CORRECTIONS, noteCorrections, pointerTo, unmergedCorrections, type CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { VALIDATE } from "@michaelthielemann/kestrel-contracts/validate";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { ok } from "@michaelthielemann/kestrel/result";
import { checkStoredWiring, checkArgument } from "./argument.ts";
import { createValidator, type Validator } from "./impl.ts";
import { checkHtmlWrites } from "./rawHtml.ts";
import { correctedHtml, type CleanedHtml } from "./sanitize.ts";

export const configSchema = z
  .object({
    schemas: z.record(z.string(), z.union([z.string().min(1), z.record(z.string(), z.unknown())])).meta({ keys: "names" }),
    maxDepth: z.number().int().positive().default(32),
    maxNodes: z.number().int().positive().default(20_000),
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

const REFUSED = { 400: "a text with more than 512 elements inside each other, or more than 10,000 `<iframe>` elements and pieces of text in them (`details.reason` `markup-too-deep`, `frames-too-complex`)" };
const FIXES: Record<MarkupReason, string> = {
  "markup-too-deep": "paste the text without its formatting, or take out elements that only wrap others",
  "frames-too-complex": "take out the iframe elements, which cleaning takes out as well",
};

function refusedMarkup(field: string, stored: boolean, thrown: unknown): KestrelError {
  if (!(thrown instanceof MarkupRefused)) throw thrown;
  const path = pointerTo(field) + thrown.path;
  if (stored) return markupFailure(`validate/jsonschema: the HTML at ${path} keeps the entry in the trash`, thrown.reason, { field, path });
  return markupFailure(`validate/jsonschema: the HTML at ${path} was not stored`, thrown.reason, { field, path }, FIXES[thrown.reason]);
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
          return ctx.fail(refusedMarkup(field, stored, thrown));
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
          return ctx.fail(refusedMarkup(field, stored, thrown));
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
        if (result.refused !== undefined) return ctx.fail(refusedMarkup(field, stored, result.refused));
        const message = `${target}: ${result.problems.map((p) => `${p.path} ${p.message}`).join("; ")}`;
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
      return { errors: REFUSED, effect: "none" as const, summary: `Sanitize HTML at format:"html" positions of payload field ${target}${stored ? KEEPS_ADDRESSES : ""}`, reads: [], writes: [`payload.${field}?`, NOTES_CORRECTIONS], input: { type: "object", additionalProperties: true }, atomicSafe: true };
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
