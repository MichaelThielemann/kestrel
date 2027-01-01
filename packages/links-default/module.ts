import { z } from "zod";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHZ, type AuthzError } from "@michaelthielemann/kestrel-contracts/authz";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { createLinksDefault, type LinkEntry, type Links } from "./impl.ts";
import { LINKS_INSTANCE_STATE } from "./instanceState.ts";
import { missingWriteCompanions } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
export { LINKS_INSTANCE_STATE } from "./instanceState.ts";

export const configSchema = z
  .object({
    timeoutMs: z.number().int().positive().default(10_000),
    concurrency: z.number().int().min(1).max(32).default(4),
    recheckAfterSeconds: z
      .number()
      .int()
      .min(0)
      .default(6 * 3600),
    userAgent: z.string().min(1).default("kestrel-links/0.1 (+link check)"),
    allowPrivate: z.boolean().default(false),
    maxLinksPerDocument: z.number().int().min(1).max(100_000).default(1000),
    checkBudgetSeconds: z.number().int().positive().default(3600),
    reportVerb: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional()
      .describe(
        "With it, links.report keeps only the rows whose collection the caller may <fromType>.<reportVerb> under the loaded authz module",
      ),
  })
  .strict();

type Instance = Links & {
  reportAccess?: (identity: Identity, type: string) => Promise<Result<boolean, AuthzError>>;
  reportTypes?: () => string[];
};

async function hiddenTypes(
  links: Instance,
  identity: Identity | undefined,
  types: Iterable<string>,
): Promise<Result<Set<string>, AuthzError>> {
  const hidden = new Set<string>();
  const access = links.reportAccess;
  if (access === undefined) return ok(hidden);
  for (const type of new Set(types)) {
    const decision = identity === undefined ? ok(false) : await access(identity, type);
    if (isErr(decision)) return decision;
    if (!decision.value) hidden.add(type);
  }
  return ok(hidden);
}

async function visibleRows(
  links: Instance,
  identity: Identity | undefined,
  rows: LinkEntry[],
): Promise<Result<LinkEntry[], AuthzError>> {
  const hidden = await hiddenTypes(
    links,
    identity,
    rows.map((row) => row.fromType),
  );
  if (isErr(hidden)) return hidden;
  return ok(rows.filter((row) => !hidden.value.has(row.fromType)));
}

const ENTRY = {
  type: "object",
  properties: {
    url: { type: "string" },
    fromType: { type: "string" },
    fromId: { type: "string" },
    field: { type: "string" },
    locale: { type: "string" },
    ok: { type: ["boolean", "null"] },
    status: { type: ["number", "null"] },
    error: { type: ["string", "null"] },
    checkedAt: { type: ["number", "null"] },
  },
  required: ["url", "fromType", "fromId", "field", "locale", "ok", "status", "error", "checkedAt"],
};

export default defineModule({
  name: "links/default",
  provides: [],
  requires: [CONTENT, PERSISTENCE],
  optional: [AUTHZ],
  instanceState: LINKS_INSTANCE_STATE,
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const authz = deps.find(AUTHZ);
    const verb = config.reportVerb;
    if (verb !== undefined && authz === undefined)
      throw new Error("links/default: reportVerb needs a module that provides authz@1");
    const content = deps.get(CONTENT);
    const links = await createLinksDefault(config, content, maskedPersistence(deps.get(PERSISTENCE)));
    if (verb === undefined || authz === undefined) return links;
    return Object.assign(links, {
      reportAccess: (identity: Identity, type: string) => authz.can(identity, `${type}.${verb}`),
      reportTypes: () => Object.keys(content.model().types),
    });
  },

  attach(_links, kestrel) {
    const missing = missingWriteCompanions(kestrel.describe(), "write-without-link-index", {
      write: {
        step: "links.extract",
        after: true,
        consequence: "the link index misses the links the save adds or removes until it is rebuilt",
      },
      remove: {
        step: "links.unextract",
        after: false,
        consequence: "the link index keeps the links of a deleted document until it is rebuilt",
      },
      removeTranslation: {
        step: "links.extract",
        after: true,
        consequence: "the link index keeps the links of the removed translation until it is rebuilt",
      },
    });
    for (const warning of missing) kestrel.warn?.(warning);
  },

  steps: (links) => ({
    extract: stepFactory((type: string) => async (ctx: Context) => {
      const result = boundaryCast<{ id?: unknown } | undefined>(ctx.result, "json");
      const id = result?.id;
      if (typeof id !== "string") throw new Error(`links.extract:${type}: no document id in result`);
      const extracted = await links.extract(type, id);
      if (isErr(extracted)) return ctx.fail(extracted.error);
      return ok(ctx);
    }),
    unextract: stepFactory((type: string) => async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const removed = await links.unextract(type, ctx.params.id);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok(ctx);
    }),
    check: async (ctx: Context) => {
      const result = await links.check();
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: result.value });
    },
    report: async (ctx: Context) => {
      const result = await links.report(first(ctx.payload.type));
      if (isErr(result)) return ctx.fail(result.error);
      const visible = await visibleRows(links, ctx.identity, result.value);
      if (isErr(visible)) return ctx.fail(visible.error);
      return ok({ ...ctx, result: visible.value });
    },
    reportScope: async (ctx: Context) => {
      const hidden = await hiddenTypes(links, ctx.identity, links.reportTypes?.() ?? []);
      if (isErr(hidden)) return ctx.fail(hidden.error);
      const filtered = links.reportAccess !== undefined && (ctx.identity === undefined || hidden.value.size > 0);
      const state = await links.checkState(hidden.value);
      if (isErr(state)) return ctx.fail(state.error);
      return ok({ ...ctx, result: { filtered, ...state.value } });
    },
    rebuild: async (ctx: Context) => {
      const result = await links.rebuild();
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: result.value });
    },
  }),

  describe: (links) => ({
    extract: (type: string) => ({
      effect: "write" as const,
      summary: `Index external links of ${type}`,
      reads: ["result.id"],
      writes: [],
      atomicSafe: true,
    }),
    unextract: (type: string) => ({
      effect: "write" as const,
      summary: `Drop indexed links of ${type}`,
      reads: ["params.id"],
      writes: [],
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
    check: {
      effect: "write",
      summary: "Check due links",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          urls: { type: "number" },
          checked: { type: "number" },
          broken: { type: "number" },
          skipped: { type: "number" },
        },
        required: ["urls", "checked", "broken", "skipped"],
      },
    },
    report: {
      effect: "read",
      summary: "Broken links; with reportVerb only those of collections the caller may <fromType>.<reportVerb>",
      reads: links.reportAccess === undefined ? [] : ["identity?"],
      writes: ["result"],
      query: { type: { type: "string" } },
      output: { type: "array", items: ENTRY },
      errors: { 400: "unknown type" },
      atomicSafe: true,
    },
    reportScope: {
      effect: "read",
      summary:
        "Whether links.report leaves rows out for the caller (filtered), how many of the caller's links no check has reached (unchecked) and when one was last checked (lastCheckedAt)",
      reads: links.reportAccess === undefined ? [] : ["identity?"],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          filtered: { type: "boolean" },
          unchecked: { type: "number" },
          lastCheckedAt: { type: ["number", "null"] },
        },
        required: ["filtered", "unchecked", "lastCheckedAt"],
      },
      atomicSafe: true,
    },
    rebuild: {
      effect: "write",
      summary: "Rebuild the link index",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: { documents: { type: "number" }, entries: { type: "number" } },
        required: ["documents", "entries"],
      },
    },
  }),
});
