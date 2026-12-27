import { z } from "zod";
import { NOT_AUTHENTICATED } from "@michaelthielemann/kestrel-contracts/helpers/session";
import "@michaelthielemann/kestrel-contracts/authn";
import "@michaelthielemann/kestrel-contracts/searchedFields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { AUTHZ } from "@michaelthielemann/kestrel-contracts/authz";
import { RIGHTS } from "@michaelthielemann/kestrel-contracts/rights";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import {
  cutAnswer,
  deepFreeze,
  FIELD_PATH,
  parseFieldsArgument,
  RESOURCE,
  unsearchableField,
  unsortableField,
  wholeMembers,
} from "./fields.ts";
import { createAuthzRoles, DEFAULT_ROLELESS_PIPELINES, type AuthzRoles } from "./impl.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { unreadableDepth } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { AuthzReason } from "./reasons.ts";
export { AUTHZ_REASONS, type AuthzReason } from "./reasons.ts";

const UNREADABLE_FIELD = "unreadable-field" satisfies AuthzReason;

const READ_PERMISSION = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.read$/;

const fieldGrants = z
  .record(
    z.string().regex(RESOURCE, 'a resource is a name such as "media"'),
    z
      .array(z.string().regex(FIELD_PATH, 'a field path is "name", "name.sub" or "name[].sub", e.g. "variants[].path"'))
      .min(1),
  )
  .meta({ keys: "names" });

export const configSchema = z
  .object({
    roles: z
      .record(z.string(), z.array(z.string().regex(/^(\*|[a-z0-9_-]+(\.[a-z0-9_-]+)*(\.\*)?)$/)))
      .meta({ keys: "names" }),
    roleClaim: z.string().min(1).default("roles"),
    anonymous: z
      .array(
        z
          .string()
          .regex(
            READ_PERMISSION,
            'anonymous may hold only read permissions such as "pages.read"; a wildcard or a permission that writes, manages or lists is for roles',
          ),
      )
      .default([]),
    anonymousFields: fieldGrants.default({}),
    fields: z.record(z.string(), fieldGrants).meta({ keys: "names" }).default({}),
    rolelessPipelines: z
      .array(z.string().min(1))
      .default([...DEFAULT_ROLELESS_PIPELINES])
      .describe(
        "Pipelines that need a signed-in caller but serve an account without a configured role; every other such pipeline must run authz.requireRole",
      ),
    publicWrites: z
      .array(z.string().min(1))
      .default([])
      .describe(
        "Pipelines an HTTP trigger runs that are meant to let a caller without an identity change state, such as a login; boot fails for every other pipeline an HTTP trigger runs in which such a caller reaches a step that writes",
      ),
    permissionlessPipelines: z
      .array(z.string().min(1))
      .default([...DEFAULT_ROLELESS_PIPELINES])
      .describe(
        "Pipelines an HTTP trigger runs that need a signed-in caller and may run without an authz.require step, so that any account with a configured role may call them; every other such pipeline is reported as a boot warning",
      ),
    unlimitedPublicWrites: z
      .array(z.string().min(1))
      .default([])
      .describe(
        "Pipelines in publicWrites that run without ratelimit.check up front on purpose, because something in front of the server limits them; while a module registers ratelimit.check, boot fails for every other pipeline in publicWrites that does not run it before its first step outside ratelimit",
      ),
  })
  .strict()
  .superRefine((config, issues) => {
    for (const role of Object.keys(config.fields)) {
      if (!Object.hasOwn(config.roles, role))
        issues.addIssue({
          code: "custom",
          path: ["fields", role],
          message: `fields names role "${role}", which roles does not define`,
        });
    }
  });

function fieldsTarget(arg: string) {
  const target = parseFieldsArgument(arg);
  if (target === undefined)
    throw new Error(
      `authz/roles: authz.fields:${arg} – write authz.fields:<resource>?shape=<item|list|array|file>, e.g. authz.fields:media?shape=list`,
    );
  return target;
}

const noGrant = (resource: string): string =>
  `no field grant on ${resource} for a caller without an identity or a configured role`;

function payloadPath(ctx: Context, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((value, segment) => (isRecord(value) ? value[segment] : undefined), ctx.payload);
}

function resultBase(ctx: Context, step: string): Record<string, unknown> {
  if (ctx.result === undefined) return {};
  if (isRecord(ctx.result)) return ctx.result;
  throw new Error(`authz.${step}: expected ctx.result to be an object or undefined, got ${typeof ctx.result}`);
}

export default defineModule({
  name: "authz/roles",
  provides: [AUTHZ, RIGHTS],
  requires: [],
  configSchema,

  async setup(cfg): Promise<AuthzRoles> {
    return createAuthzRoles(cfg);
  },

  attach: (authz, kestrel) => authz.attach(kestrel),

  steps: (authz: AuthzRoles) => ({
    require: stepFactory((permission: string) => async (ctx: Context) => {
      if (!ctx.identity)
        return authz.canAnonymous(permission) ? ok(ctx) : ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      const allowed = await authz.can(ctx.identity, permission);
      if (isErr(allowed)) return ctx.fail(allowed.error);
      if (!allowed.value) return ctx.fail("FORBIDDEN", `missing permission ${permission}`);
      return ok(ctx);
    }),

    requireRole: async (ctx: Context) => {
      if (!ctx.identity) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      if (!authz.hasRole(ctx.identity)) return ctx.fail("FORBIDDEN", "this account has no role");
      return ok(ctx);
    },

    describePipelineAccess: async (ctx: Context) => {
      const base = resultBase(ctx, "describePipelineAccess");
      return ok({ ...ctx, result: { ...base, pipelineAccess: authz.describePipelineAccess(ctx.identity) } });
    },

    listRoles: async (ctx: Context) => {
      const base = resultBase(ctx, "listRoles");
      return ok({
        ...ctx,
        result: { ...base, roles: authz.listRoles(), grantableRoles: authz.grantableRoles(ctx.identity) },
      });
    },

    fields: stepFactory((arg: string) => {
      const { resource, shape } = fieldsTarget(arg);
      return async (ctx: Context) => {
        const tree = authz.fieldsFor(ctx.identity, resource);
        if (tree === "all") return ok(ctx);
        if (tree === undefined) return ctx.fail("FORBIDDEN", noGrant(resource));
        if (shape === "list") {
          const field = unsortableField(ctx.payload.sort, tree);
          if (field !== undefined)
            return ctx.fail("VALIDATION", `authz.fields:${resource}: cannot sort by "${field}"`, {
              reason: UNREADABLE_FIELD,
              field,
            });
          const searched = unsearchableField(ctx.searchedFields, tree);
          if (searched !== undefined)
            return ctx.fail("VALIDATION", `authz.fields:${resource}: cannot search or filter by "${searched}"`, {
              reason: UNREADABLE_FIELD,
              field: searched,
            });
        }
        if (ctx.result === undefined) return ok(ctx);
        try {
          return ok({ ...ctx, result: deepFreeze(cutAnswer(ctx.result, shape, tree)) });
        } catch (thrown) {
          return ctx.fail(unreadableDepth("authz/roles", resource, ctx.result, thrown));
        }
      };
    }),

    keepFields: stepFactory((resource: string) => {
      if (!RESOURCE.test(resource))
        throw new Error(
          `authz/roles: authz.keepFields:${resource} – write authz.keepFields:<resource>, e.g. authz.keepFields:pages`,
        );
      return async (ctx: Context) => {
        const tree = authz.fieldsFor(ctx.identity, resource);
        if (tree === "all") return ok(ctx);
        if (tree === undefined) return ctx.fail("FORBIDDEN", noGrant(resource));
        return ok({ ...ctx, keptFields: { except: wholeMembers(tree) } });
      };
    }),

    validateRoles: stepFactory((path: string) => async (ctx: Context) => {
      const raw = payloadPath(ctx, path);
      if (raw === null || raw === undefined) return ok(ctx);
      if (!Array.isArray(raw) || !raw.every((role): role is string => typeof role === "string")) {
        return ctx.fail("VALIDATION", `authz.validateRoles:${path}: expected an array of role names`);
      }
      const known = new Set(authz.listRoles());
      const unknown = raw.filter((role) => !known.has(correctName(role).value));
      if (unknown.length > 0)
        return ctx.fail(
          "VALIDATION",
          `authz.validateRoles:${path}: unknown role name(s) ${unknown.map((role) => `"${role}"`).join(", ")}`,
          { unknown },
        );
      return ok(ctx);
    }),
  }),

  describe: (authz: AuthzRoles) => ({
    require: (permission: string) => ({
      effect: "none" as const,
      summary: `Requires permission ${permission}`,
      reads: ["identity?"],
      writes: [],
      security: "required" as const,
      errors: { 401: "not authenticated", 403: `missing permission ${permission}` },
    }),
    requireRole: {
      effect: "none",
      summary:
        "Requires a signed-in caller holding at least one configured role; an account without one may only run the pipelines rolelessPipelines names",
      reads: ["identity?"],
      writes: [],
      errors: { 401: "not authenticated", 403: "this account has no role" },
    },
    describePipelineAccess: {
      effect: "none",
      summary: "Per booted pipeline, whether the caller passes its authz.require steps",
      reads: ["identity?"],
      writes: ["result.pipelineAccess"],
      extendsOutput: {
        type: "object",
        properties: {
          pipelineAccess: {
            type: "object",
            additionalProperties: { type: "string", enum: ["granted", "denied", "unknown"] },
          },
        },
        required: ["pipelineAccess"],
      },
    },
    listRoles: {
      effect: "none",
      summary:
        "The configured role names, in config order, and in grantableRoles those whose rights the caller has all of, so that it may give them to an account",
      reads: ["identity?"],
      writes: ["result.roles", "result.grantableRoles"],
      extendsOutput: {
        type: "object",
        properties: {
          roles: { type: "array", items: { type: "string" } },
          grantableRoles: { type: "array", items: { type: "string" } },
        },
        required: ["roles", "grantableRoles"],
      },
    },
    fields: (arg: string) => {
      const target = parseFieldsArgument(arg);
      const resource = target?.resource ?? arg;
      const summary = `Keep only the ${resource} fields the caller may see: anonymousFields.${resource} without an identity or a configured role; otherwise everything when one of its roles has no field grant for ${resource}, else the union of its roles' grants and the anonymous one`;
      const errors = { 403: noGrant(resource) };
      if (target === undefined)
        return { effect: "none" as const, summary, reads: ["identity?", "result?"], writes: ["result?"], errors };
      const narrows = { shape: target.shape, answers: authz.answersOf(target.resource) };
      if (target.shape !== "list")
        return {
          effect: "none" as const,
          summary,
          reads: ["identity?", "result?"],
          writes: ["result?"],
          errors,
          narrows,
        };
      return {
        effect: "none" as const,
        summary: `${summary}; a caller kept to a grant may sort only by a field it names whole or by id, createdAt and updatedAt, and may search only the fields it names whole when the listing before this step reports the fields it searched`,
        reads: ["identity?", "result?", "payload.sort?", "searchedFields?"],
        writes: ["result?"],
        query: { sort: { type: "string", description: "field name, prefix - for descending" } },
        errors: {
          ...errors,
          400: "a sort by a field, or a search or filter over a field, the caller's grant does not name whole",
        },
        narrows,
      };
    },
    keepFields: (resource: string) => ({
      effect: "none" as const,
      summary: `Name the fields of ${resource} the caller may change, those authz.fields:${resource} lets it read whole, so that the write behind this step leaves every other field as it is and refuses a request that sends one; a caller kept to no grant may change every field`,
      reads: ["identity?"],
      writes: ["keptFields?"],
      errors: { 403: noGrant(resource) },
    }),
    validateRoles: (path: string) => ({
      effect: "none" as const,
      summary: `Validate the role names at payload.${path} against the configured roles, each in the form an account stores it in, so white space at its edges and control characters do not count; an absent value passes. authz.validateRoles:roles reads payload.roles, the shape authn.createUser and authn.updateUser accept`,
      reads: [`payload.${path}`],
      writes: [],
      input: { type: "object", additionalProperties: true },
      errors: { 400: "the value is not an array of known role names" },
    }),
  }),
});
