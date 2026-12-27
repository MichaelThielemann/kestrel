import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/authn";
import "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import {
  MARKUP_FIXES,
  markupFailure,
  MarkupRefused,
  type MarkupReason,
} from "@michaelthielemann/kestrel-contracts/helpers/markup";
import {
  NOTES_CORRECTIONS,
  noteCorrections,
  pointerTo,
  unmergedCorrections,
  type CorrectedAt,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { DROP_UNDECLARED } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { refusedKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { RestoreOmission } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import { VALIDATE } from "@michaelthielemann/kestrel-contracts/validate";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { ok } from "@michaelthielemann/kestrel/result";
import { checkStoredWiring, checkArgument, findArgument } from "./argument.ts";
import { createValidator, SIZE_LIMITS, ValueTooLarge, type Inspection, type Validator } from "./impl.ts";
import type { RestoredInspection, StoredOrigin } from "./restored.ts";
import { answerable } from "./problems.ts";
import { checkHtmlWrites } from "./rawHtml.ts";
import { correctedHtml, type CleanedHtml } from "./sanitize.ts";

export const configSchema = z
  .object({
    schemas: z
      .record(z.string(), z.union([z.string().min(1), z.record(z.string(), z.unknown())]))
      .meta({ keys: "names" }),
    maxDepth: z.number().int().positive().default(SIZE_LIMITS.maxDepth),
    maxNodes: z.number().int().positive().default(SIZE_LIMITS.maxNodes),
    watch: z.boolean().default(false),
    rawHtml: z
      .record(z.string(), z.string().regex(/\S/, "needs a reason, such as where the HTML comes from"))
      .default({})
      .meta({ keys: "names" })
      .describe(
        "The fields, as <type>.<field>, that may store HTML as it was sent, each with the reason: the boot then starts with a pipeline that does not clean the field, and the output of the HTML is up to the site",
      ),
  })
  .strict();

const KEEPS_ADDRESSES = ", keeping the addresses of links as the trash holds them";
const JUDGES_RESTORED: Readonly<Record<StoredOrigin, string>> = {
  trash:
    ", whose bounds and choice options refuse nothing here, nor does what the schema does not declare any more, since an entry of the trash was stored already",
  revision:
    ", where what the schema does not declare any more refuses nothing, since an older version was stored already",
};

function summaryOf(arg: string, corrects: boolean): string {
  const { target, origin } = checkArgument(arg);
  const first = corrects
    ? `Correct the link addresses that the JSON Schema of payload field ${target} marks, then validate the field against it`
    : `Validate payload field ${target} against its JSON Schema`;
  return `${first}${origin === undefined ? "" : JUDGES_RESTORED[origin]}`;
}

const REFUSED = {
  400: "a text with more than 512 elements inside each other, or a field with more than 1,000 `<iframe>` elements and pieces of text in them, or with formatting around so many blocks that a browser would build more than 20,000 elements for it (`details.reason` `markup-too-deep`, `frames-too-complex`, `formatting-too-complex`)",
};
const OVER_SIZE = "a value over `maxDepth` or `maxNodes`, or with paths too long together";
const SANITIZE_REFUSED = { 400: `${REFUSED[400]}, or ${OVER_SIZE}` };

function refusedMarkup(ctx: Context, field: string, origin: StoredOrigin | undefined, thrown: unknown): KestrelError {
  if (!(thrown instanceof MarkupRefused)) throw thrown;
  const path = pointerTo(field) + thrown.path;
  const refusal =
    origin === "trash"
      ? markupFailure(`validate/jsonschema: the HTML at ${path} keeps the entry in the trash`, thrown.reason, {
          field,
          path,
        })
      : markupFailure(
          `validate/jsonschema: the HTML at ${path} was not stored`,
          thrown.reason,
          { field, path },
          MARKUP_FIXES[thrown.reason],
        );
  return refusedKept(ctx, "validate/jsonschema", [field], refusal.message) ?? refusal;
}

function refusedReason(v: Validator, html: string): MarkupReason | undefined {
  try {
    v.sanitizeHtml(html, true);
    return undefined;
  } catch (thrown) {
    if (!(thrown instanceof MarkupRefused)) throw thrown;
    return thrown.reason;
  }
}

function notListed({ problems, total, atLeast }: Inspection): string {
  if (total === undefined) return "";
  return atLeast === true
    ? `; and more, at least ${total} problems in all`
    : `; and ${total - problems.length} more, ${total} problems in all`;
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
    for (const warning of [
      ...checkStoredWiring(kestrel.describe()),
      ...v.warnings(),
      ...unmergedCorrections(kestrel.describe(), "validate/jsonschema"),
    ])
      kestrel.warn?.(warning);
    checkHtmlWrites(v, kestrel);
  },

  steps: (v) => ({
    sanitize: stepFactory((arg: string) => {
      const { target, field, origin } = checkArgument(arg, "validate.sanitize");
      if (!v.targets().includes(target)) throw new Error(`validate.sanitize: no schema configured for "${target}"`);
      const type = target.slice(0, target.indexOf("."));
      return async (ctx: Context) => {
        if (!(field in ctx.payload) || ctx.payload[field] === null) return ok(ctx);
        const corrected: CorrectedAt[] = [];
        let cleaned: unknown;
        try {
          cleaned = v.sanitize(
            target,
            ctx.payload[field],
            (path, text) => void corrected.push(...correctedHtml(pointerTo(field, ...path), text)),
            origin,
          );
        } catch (thrown) {
          if (!(thrown instanceof ValueTooLarge)) return ctx.fail(refusedMarkup(ctx, field, origin, thrown));
          const message = `${target}: / ${thrown.message}`;
          return ctx.fail(
            refusedKept(ctx, type, [field], message) ??
              failure("VALIDATION", message, {
                details: {
                  problems: [{ path: "/", message: thrown.message }],
                  fields: [{ field, message: thrown.message }],
                },
              }),
          );
        }
        return ok({
          ...noteCorrections(ctx, corrected, ctx.params.id ?? type),
          payload: { ...ctx.payload, [field]: cleaned },
        });
      };
    }),
    sanitizeHtml: stepFactory((arg: string) => {
      const { target: field, origin } = checkArgument(arg, "validate.sanitizeHtml");
      return async (ctx: Context) => {
        const value = ctx.payload[field];
        if (typeof value !== "string") return ok(ctx);
        let cleaned: CleanedHtml;
        try {
          cleaned = v.sanitizeHtml(value, origin === "trash");
        } catch (thrown) {
          return ctx.fail(refusedMarkup(ctx, field, origin, thrown));
        }
        return ok({
          ...noteCorrections(ctx, correctedHtml(pointerTo(field), cleaned)),
          payload: { ...ctx.payload, [field]: cleaned.html },
        });
      };
    }),
    findUnrestorable: stepFactory((arg: string) => {
      const { type, html } = findArgument(arg, v.targets());
      const targets = v.targets().filter((target) => target.startsWith(`${type}.`));
      return async (ctx: Context) => {
        const held = (field: string): unknown => ctx.payload[field] ?? null;
        const inside = targets.flatMap((target) => {
          const value = held(target.slice(type.length + 1));
          return value === null ? [] : v.omissions(target, value);
        });
        const texts = html.flatMap((field): RestoreOmission[] => {
          const value = held(field);
          const reason = typeof value === "string" ? refusedReason(v, value) : undefined;
          return reason === undefined ? [] : [{ field, reason }];
        });
        return ok(
          inside.length + texts.length === 0
            ? ctx
            : { ...ctx, restoreOmissions: [...(ctx.restoreOmissions ?? []), ...inside, ...texts] },
        );
      };
    }),
    check: stepFactory((arg: string) => {
      const { target, field, origin } = checkArgument(arg);
      if (!v.targets().includes(target)) throw new Error(`validate.check: no schema configured for "${target}"`);
      const inspect: (value: unknown) => RestoredInspection =
        origin === undefined ? (value) => v.inspect(target, value) : v.restoredInspector(target, origin);
      const corrects = origin !== "trash" && v.marksAddresses(target);
      const type = target.slice(0, target.indexOf("."));
      const corrected = (ctx: Context): Context => {
        const found = v.correctAddresses(target, ctx.payload[field], origin !== undefined);
        return found.value === ctx.payload[field]
          ? ctx
          : {
              ...noteCorrections(ctx, found.corrected, ctx.params.id ?? type),
              payload: { ...ctx.payload, [field]: found.value },
            };
      };
      return async (given: Context) => {
        if (!(field in given.payload) || given.payload[field] === null) return ok(given);
        const ctx = corrects ? corrected(given) : given;
        const result = inspect(ctx.payload[field]);
        if (result.ok) {
          return ok({
            ...ctx,
            ...(result.unoffered === undefined
              ? {}
              : {
                  unofferedRestore: [
                    ...new Set([
                      ...(ctx.unofferedRestore ?? []),
                      ...result.unoffered.map((path) => `${pointerTo(field)}${path}`),
                    ]),
                  ],
                }),
            ...(origin === undefined
              ? {}
              : { undeclaredRestore: { ...ctx.undeclaredRestore, [field]: result.undeclared ?? [] } }),
          });
        }
        if (result.refused !== undefined) return ctx.fail(refusedMarkup(ctx, field, origin, result.refused));
        const answered = answerable(result);
        const message = `${target}: ${answered.problems.map((p) => `${p.path} ${p.message}`).join("; ")}${notListed(result)}${origin === undefined ? leftOver(v, target, ctx.payload[field]) : ""}`;
        const kept = refusedKept(ctx, type, [field], message);
        if (kept !== undefined) return ctx.fail(kept);
        const details: Record<string, unknown> = { problems: answered.problems };
        if (result.total !== undefined) details.problemsTotal = result.total;
        if (result.atLeast === true) details.problemsTotalIsAtLeast = true;
        if (answered.unknownProperties.length > 0) details.unknownProperties = answered.unknownProperties;
        const rootProblems = answered.problems.filter((p) => p.path === "/");
        if (rootProblems.length > 0) details.fields = rootProblems.map((p) => ({ field, message: p.message }));
        return ctx.fail("VALIDATION", message, details);
      };
    }),
  }),

  describe: (v) => ({
    sanitize: (arg: string) => {
      const { target, field, origin } = checkArgument(arg, "validate.sanitize");
      return {
        errors: SANITIZE_REFUSED,
        effect: "none" as const,
        summary: `Sanitize HTML at format:"html" positions of payload field ${target}${origin === "trash" ? KEEPS_ADDRESSES : ""}${origin === undefined ? "" : ", leaving alone what the schema does not declare any more"}`,
        reads: [],
        writes: [`payload.${field}?`, NOTES_CORRECTIONS],
        input: { type: "object", additionalProperties: true },
        atomicSafe: true,
      };
    },
    sanitizeHtml: (arg: string) => {
      const { target: field, origin } = checkArgument(arg, "validate.sanitizeHtml");
      return {
        errors: REFUSED,
        effect: "none" as const,
        summary: `Sanitize the HTML payload field ${field}${origin === "trash" ? KEEPS_ADDRESSES : ""}`,
        reads: [],
        writes: [`payload.${field}?`, NOTES_CORRECTIONS],
        input: { type: "object", additionalProperties: true },
        atomicSafe: true,
      };
    },
    findUnrestorable: (arg: string) => ({
      effect: "none" as const,
      summary: `Add to restoreOmissions what the steps behind it would refuse of the ${parseStepArgument(arg).target} entry content.loadTrash put into the payload: each text in HTML that cleaning refuses and each part its schema refuses, or the whole field when it cannot do without them, so that content.requireRestorable asks about all of them at once`,
      reads: ["restoreOmissions?"],
      writes: ["restoreOmissions?"],
      input: { type: "object", additionalProperties: true },
      atomicSafe: true,
    }),
    check: (arg: string) => {
      const { target, field, origin } = checkArgument(arg);
      const corrects = origin !== "trash" && v.targets().includes(target) && v.marksAddresses(target);
      return {
        effect: "none" as const,
        summary: summaryOf(arg, corrects),
        reads: [
          ...(origin === undefined ? [] : ["undeclaredRestore?"]),
          ...(origin === "trash" ? ["unofferedRestore?"] : []),
        ],
        writes: [
          ...(origin === undefined ? [] : ["undeclaredRestore?"]),
          ...(origin === "trash" ? ["unofferedRestore?"] : []),
          ...(corrects ? [`payload.${field}?`, NOTES_CORRECTIONS] : []),
        ],
        input: { type: "object", additionalProperties: true },
        errors: {
          400: "schema violation (path and message per problem, and the properties the schema does not allow)",
        },
        atomicSafe: true,
      };
    },
  }),
});
