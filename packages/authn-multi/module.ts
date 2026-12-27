import { z } from "zod";
import { ACCOUNTS } from "@michaelthielemann/kestrel-contracts/accounts";
import { AUTHN } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHZ, type Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { RIGHTS } from "@michaelthielemann/kestrel-contracts/rights";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { NOTES_CORRECTIONS, unmergedCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { announceRecoveries } from "@michaelthielemann/kestrel-contracts/helpers/events.recovery";
import { correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { refusedSentFields } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { LENGTH_LIMITS, SIGN_IN_NAME_MAX_LENGTH } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { guardStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import "@michaelthielemann/kestrel-contracts/verifiedUser";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { recipientStepDescriptions, recipientSteps } from "@michaelthielemann/kestrel-contracts/helpers/recipient";
import { actorStepDescriptions, actorSteps } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import {
  clearedSessionCookie,
  sessionCookie,
  sessionStepDescriptions,
  sessionSteps,
  NOT_AUTHENTICATED,
} from "@michaelthielemann/kestrel-contracts/helpers/session";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type JsonSchema, type ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { customFailure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { storage } from "./storage.ts";
import { actsForCaller } from "@michaelthielemann/kestrel-contracts/helpers/account-rights";
import { answerRead, answerUser, createUser, refusedChange, refusedGift, refusedRoles, str } from "./account-steps.ts";
import { bootstrapWarning } from "./corrections.ts";
import { accountFindings, type AccountStanding } from "./findings.ts";
import { createAuthnMulti, sessionId, RECOVERIES, type AuthnMulti } from "./impl.ts";
import {
  BEYOND_ACCOUNT,
  BEYOND_ROLES,
  fixedRoles,
  IMPORTED_FIELDS,
  IMPORTED_USER_INPUT,
  importedUser,
  KEPT_FIELD,
  NO_ACCOUNT,
  NO_GRANTOR,
  READ_USER_OUTPUT,
  ROLES,
  TOO_LONG,
  USERNAME,
  WRITABLE_FIELDS,
  WRITTEN_USER_OUTPUT,
} from "./inputs.ts";
import type { AuthnReason } from "./reasons.ts";
import { isRolesRow } from "./recovery.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
export { AUTHN_REASONS, type AuthnReason } from "./reasons.ts";

const SESSION_TIMES_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    remainingSeconds: { type: "number" },
    idleTimeoutSeconds: { type: ["number", "null"] },
    idleRemainingSeconds: { type: ["number", "null"] },
  },
  required: ["remainingSeconds", "idleTimeoutSeconds", "idleRemainingSeconds"],
};

const SESSION_LIST_SCHEMA: JsonSchema = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      createdAt: { type: "number" },
      lastSeenAt: { type: ["number", "null"] },
      current: { type: "boolean" },
    },
    required: ["id", "createdAt", "lastSeenAt", "current"],
  },
};

function payloadPath(ctx: Context, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((value, segment) => (isRecord(value) ? value[segment] : undefined), ctx.payload);
}

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const USER_REFERENCE_SCHEMA: JsonSchema = {
  type: ["string", "object", "null"],
  properties: { id: { type: "string" }, name: { type: "string" } },
  required: ["id"],
};

function nestedInputSchema(path: string, leaf: JsonSchema): JsonSchema {
  return path
    .split(".")
    .reduceRight<JsonSchema>(
      (acc, key) => ({ type: "object", properties: { [key]: acc }, additionalProperties: true }),
      leaf,
    );
}

export const configSchema = z
  .object({
    identifier: z.enum(["username", "email"]).default("username"),
    minPasswordLength: z.number().int().min(8).default(12),
    sessionTtlSeconds: z.number().int().positive().default(86400),
    idleTimeoutSeconds: z
      .number()
      .int()
      .min(120)
      .optional()
      .describe(
        "End a session after this many seconds without a request, up to 60 seconds earlier; unset, only sessionTtlSeconds ends it",
      ),
    secureCookie: z
      .boolean()
      .default(true)
      .describe("Mark the session cookie Secure; turn off only to sign in over plain HTTP during development"),
    adminPermission: z
      .string()
      .min(1)
      .default("users.manage")
      .describe(
        "The permission that makes a user an admin; the last active holder of it cannot be deactivated, deleted or stripped of it",
      ),
    hashFormat: z
      .enum(["scrypt", "scrypt2"])
      .default("scrypt2")
      .describe(
        'The format new password hashes are written in. "scrypt2" (N=16384, r=8, p=5) also rehashes an older hash at the next successful login or password confirmation; kestrel before 6.1.0 cannot read such hashes. Keep it once set: after switching back to "scrypt", accounts with a scrypt2 hash answer more slowly than unknown names',
      ),
    bootstrap: z
      .object({
        username: z.string().min(1),
        passwordHash: z
          .string()
          .regex(/^scrypt2?\$/)
          .describe("secret"),
        roles: z.array(z.string()).default([]),
      })
      .strict()
      .optional(),
    recovery: z
      .object({
        username: z.string().min(1),
        passwordHash: z
          .string()
          .regex(/^scrypt2?\$/)
          .describe("secret"),
        roles: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional()
      .describe(
        "Emergency access after a lockout: at the next start, sets passwordHash, and roles when given, on the existing account named username and ends its sessions, once per value; remove it once the account has signed in",
      ),
    storageMigrations: z
      .enum(["check", "apply"])
      .default("check")
      .describe(
        'What setup does with stored data in an older storage shape: "check" refuses to start and names the migration, "apply" runs authn-multi:username-key at start-up',
      ),
  })
  .strict();

function credentials(payload: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(payload).filter((e): e is [string, string] => typeof e[1] === "string"));
}

/** The status `authn.requireRecentAuth` answers when the session's last password check is too old. */
export const REAUTH_REQUIRED_STATUS = 403;

function windowSeconds(arg: string): number {
  if (!/^[1-9]\d*$/.test(arg))
    throw new Error(`authn.requireRecentAuth:${arg}: the window must be a positive whole number of seconds`);
  return Number(arg);
}

type Instance = AuthnMulti & {
  readonly recoveryFor: string | null;
  readonly logger: Logger;
  readonly authz: Authz | undefined;
  readonly bootstrapWarning: ModuleWarningInput | undefined;
  readonly declaredRoles: readonly string[] | undefined;
  readonly standing: AccountStanding;
  announce?: () => () => Promise<void>;
  settle?: (() => Promise<void>) | undefined;
  settling?: Promise<void> | undefined;
};

const RECOVERY_EVENT = "user.passwordSet";
const RECOVERY_ROLES_EVENT = "user.rolesSet";

function recoverySetWarning(module: string, username: string): ModuleWarningInput {
  return {
    check: "recovery-set",
    message: `${module}: recovery is set for account "${username}", so anyone who can change the configuration can take over the account through it`,
    hint: "remove recovery from the configuration once the account has signed in",
  };
}

const SIGN_IN_NAME: JsonSchema = { type: "string", maxLength: SIGN_IN_NAME_MAX_LENGTH };

const NAME_TAKEN =
  "another user holds the username, trimmed, in NFC and ignoring letter case (`details.field` `username`)";

const IDENTITY_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    claims: {
      type: "object",
      properties: { username: { type: "string" }, roles: { type: "array", items: { type: "string" } } },
      required: ["username", "roles"],
      additionalProperties: true,
    },
  },
  required: ["id", "claims"],
};

export default defineModule({
  name: "authn/multi",
  provides: [AUTHN, ACCOUNTS],
  requires: [PERSISTENCE],
  optional: [AUTHZ, RIGHTS, EVENTS],
  emits: [RECOVERY_EVENT, RECOVERY_ROLES_EVENT],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const guarded = await guardStorage(storage(), { db: deps.get(PERSISTENCE), mode: config.storageMigrations });
    if (isErr(guarded)) throw new Error(guarded.error.message);
    const rights = deps.find(RIGHTS);
    const authn = await createAuthnMulti(
      config,
      deps.get(PERSISTENCE),
      Date.now,
      deps.find(AUTHZ),
      deps.logger,
      rights,
    );
    const ungrantable = await authn.ungrantableRoles();
    const adminRoles = await authn.adminRoles();
    if (isErr(ungrantable)) throw new Error(`authn/multi: setup failed: ${ungrantable.error.message}`);
    if (isErr(adminRoles)) throw new Error(`authn/multi: setup failed: ${adminRoles.error.message}`);
    const standing: AccountStanding = {
      adminPermission: config.adminPermission,
      compared: rights !== undefined || deps.find(AUTHZ) === undefined,
      ungrantable: ungrantable.value,
      adminRoles: adminRoles.value,
      rolesWith: (permissions) => rights?.rolesWith(permissions) ?? [],
    };
    const instance: Instance = {
      ...authn,
      declaredRoles: rights?.listRoles(),
      standing,
      recoveryFor: config.recovery === undefined ? null : correctName(config.recovery.username).value,
      logger: deps.logger,
      authz: deps.find(AUTHZ),
      bootstrapWarning: bootstrapWarning(config.bootstrap),
    };
    const db = deps.get(PERSISTENCE);
    const events = deps.find(EVENTS);
    const accounts = async (): Promise<Result<ReadonlySet<string>, KestrelError>> => {
      const listed = await authn.listUsers();
      return isErr(listed) ? listed : ok(new Set(listed.value.map((user) => user.id)));
    };
    const heard = (event: string): string | undefined =>
      deps.eventTriggers.some((entry) => entry.event === event) ? event : undefined;
    instance.announce = () =>
      announceRecoveries({
        db,
        events,
        accounts,
        collection: RECOVERIES,
        event: RECOVERY_EVENT,
        eventOf: (id) => heard(isRolesRow(id) ? RECOVERY_ROLES_EVENT : RECOVERY_EVENT),
        module: "authn/multi",
        logger: deps.logger,
      });
    return instance;
  },

  quiesce: (authn) => {
    authn.settling = authn.settle?.();
  },

  teardown: (authn) => authn.settling ?? authn.settle?.(),

  attach: (authn, kestrel) => {
    authn.settle = authn.announce?.();
    for (const warning of [
      ...(authn.bootstrapWarning === undefined ? [] : [authn.bootstrapWarning]),
      ...unmergedCorrections(kestrel.describe(), "authn/multi"),
      ...accountFindings(authn.standing, kestrel.describe()),
    ])
      kestrel.warn?.(warning);
    if (authn.recoveryFor === null) return;
    const warning = recoverySetWarning("authn/multi", authn.recoveryFor);
    if (kestrel.warn) kestrel.warn(warning);
    else logWarn(authn.logger, warning.message, { check: warning.check, hint: warning.hint });
  },

  steps: (authn) => ({
    login: async (ctx: Context) => {
      const session = await authn.login(credentials(ctx.payload));
      if (isErr(session)) return ctx.fail(session.error);
      if (!session.value)
        return ctx.fail("UNAUTHENTICATED", "invalid credentials", {
          username: credentials(ctx.payload)[authn.identifier] ?? "",
        });
      const responseHeaders = { "set-cookie": sessionCookie(session.value.token, authn.sessionCookie) };
      return ok({
        ...ctx,
        token: session.value.token,
        identity: session.value.identity,
        responseHeaders,
        result: session.value,
      });
    },
    ...sessionSteps(authn, () => authn.sessionCookie),
    loadSession: async (ctx: Context) => {
      if (!ctx.token) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      const times = await authn.sessionTimes(ctx.token);
      if (isErr(times)) return ctx.fail(times.error);
      if (!times.value) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      return ok({ ...ctx, result: times.value });
    },

    verifyUser: stepFactory((path: string) => async (ctx: Context) => {
      const raw = payloadPath(ctx, path);
      if (raw === null || raw === undefined) return ok({ ...ctx, verifiedUser: null });
      const id = typeof raw === "string" ? raw : isRecord(raw) && typeof raw.id === "string" ? raw.id : undefined;
      if (id === undefined)
        return ctx.fail("VALIDATION", `authn.verifyUser:${path}: expected a user id, { id }, or null`);
      const user = await authn.getUser(id);
      if (isErr(user)) return ctx.fail(user.error);
      if (!user.value) return ctx.fail("NOT_FOUND", `user ${id} not found`);
      if (!user.value.active) return ctx.fail("VALIDATION", `authn.verifyUser:${path}: user is not active`);
      return ok({ ...ctx, verifiedUser: { id: user.value.id, name: user.value.username } });
    }),
    requireAbsentUser: async (ctx: Context) => {
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error(
          "authn.requireAbsentUser: no params.id (boot's dataflow check already proved this route always provides it)",
        );
      if (!USER_ID.test(id)) return ctx.fail("VALIDATION", "authn.requireAbsentUser: params.id is not a user id");
      const user = await authn.getUser(id);
      if (isErr(user)) return ctx.fail(user.error);
      if (user.value) return ctx.fail("CONFLICT", `user ${id} still exists`);
      return ok(ctx);
    },
    createUser: async (ctx: Context) => {
      const refusal = refusedSentFields(ctx, "users", WRITABLE_FIELDS);
      if (refusal !== undefined) return ctx.fail(refusal);
      const roles = Array.isArray(ctx.payload.roles)
        ? ctx.payload.roles.filter((r): r is string => typeof r === "string")
        : [];
      return createUser(authn, ctx, roles, () => refusedRoles(authn, ctx, roles));
    },
    createUserWithRoles: stepFactory((arg: string) => {
      const roles = fixedRoles(arg, authn.declaredRoles);
      return async (ctx: Context) => {
        const refusal = refusedSentFields(ctx, "users", WRITABLE_FIELDS);
        if (refusal !== undefined) return ctx.fail(refusal);
        if (ctx.payload.roles !== undefined)
          return ctx.fail("VALIDATION", "this pipeline fixes the roles of the account; send none", {
            reason: "roles-fixed" satisfies AuthnReason,
            field: "roles",
          });
        return createUser(authn, ctx, roles);
      };
    }),
    ...actorSteps((id) => authn.actorIdentity(id)),
    ...recipientSteps(
      (id) => authn.actorIdentity(id),
      () => authn.authz,
    ),
    importUser: async (ctx: Context) => {
      const refusal = refusedSentFields(ctx, "users", IMPORTED_FIELDS);
      if (refusal !== undefined) return ctx.fail(refusal);
      const user = importedUser(ctx);
      if (typeof user === "string") return ctx.fail("VALIDATION", `authn.importUser: ${user}`);
      const check = () => refusedGift(authn, ctx, user.roles);
      const beyond = await check();
      if (beyond !== undefined) return ctx.fail(beyond);
      const created = await authn.importUser(user, check);
      if (isErr(created)) return ctx.fail(created.error);
      return ok(answerUser(ctx, user, created.value));
    },
    planImport: async (ctx: Context) => {
      const refusal = refusedSentFields(ctx, "users", IMPORTED_FIELDS);
      if (refusal !== undefined) return ctx.fail(refusal);
      const user = importedUser(ctx);
      if (typeof user === "string") return ctx.fail("VALIDATION", `authn.planImport: ${user}`);
      const beyond = await refusedGift(authn, ctx, user.roles);
      if (beyond !== undefined) return ctx.fail(beyond);
      const planned = await authn.planImport(user);
      if (isErr(planned)) return ctx.fail(planned.error);
      return ok({ ...ctx, importCheck: planned.value });
    },
    listUsers: async (ctx: Context) => {
      const users = await authn.listUsers();
      if (isErr(users)) return ctx.fail(users.error);
      return answerRead(authn, ctx, users.value, (read) => read);
    },
    getUser: async (ctx: Context) => {
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error(
          "authn.getUser: no params.id (boot's dataflow check already proved this route always provides it)",
        );
      const user = await authn.getUser(id);
      if (isErr(user)) return ctx.fail(user.error);
      if (!user.value) return ctx.fail("NOT_FOUND", `user ${id} not found`);
      return answerRead(authn, ctx, [user.value], ([read]) => read);
    },
    updateUser: async (ctx: Context) => {
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error(
          "authn.updateUser: no params.id (boot's dataflow check already proved this route always provides it)",
        );
      const refusal = refusedSentFields(ctx, "users", WRITABLE_FIELDS);
      if (refusal !== undefined) return ctx.fail(refusal);
      const username = str(ctx.payload.username);
      const roles = Array.isArray(ctx.payload.roles)
        ? ctx.payload.roles.filter((r): r is string => typeof r === "string")
        : undefined;
      if (username === undefined && roles === undefined) return ctx.fail("VALIDATION", "username or roles is required");
      const patch = { ...(username === undefined ? {} : { username }), ...(roles === undefined ? {} : { roles }) };
      const updated = await authn.updateUser(
        id,
        patch,
        async () => (await refusedChange(authn, ctx, id)) ?? refusedRoles(authn, ctx, roles ?? [], id),
      );
      if (isErr(updated)) return ctx.fail(updated.error);
      return ok(answerUser(ctx, patch, updated.value));
    },
    deleteUser: async (ctx: Context) => {
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error(
          "authn.deleteUser: no params.id (boot's dataflow check already proved this route always provides it)",
        );
      if (ctx.identity?.id === id) return ctx.fail("VALIDATION", "you cannot delete yourself");
      const beyond = await refusedChange(authn, ctx, id);
      if (beyond !== undefined) return ctx.fail(beyond);
      const wanted = ctx.payload.reassignTo;
      if (wanted !== undefined && wanted !== null && typeof wanted !== "string")
        return ctx.fail("VALIDATION", "reassignTo must be a user id or null");
      let reassignTo: { id: string; name: string } | null = null;
      if (typeof wanted === "string") {
        if (wanted === id) return ctx.fail("VALIDATION", "reassignTo must not be the deleted user");
        const target = await authn.getUser(wanted);
        if (isErr(target)) return ctx.fail(target.error);
        if (!target.value) return ctx.fail("NOT_FOUND", `user ${wanted} not found`);
        if (!target.value.active) return ctx.fail("VALIDATION", "reassignTo must be an active user");
        reassignTo = { id: target.value.id, name: target.value.username };
      }
      const deleting = await authn.getUser(id);
      if (isErr(deleting)) return ctx.fail(deleting.error);
      const result = await authn.deleteUser(id);
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: { ok: true, username: deleting.value?.username ?? "", reassignTo } });
    },
    setPassword: async (ctx: Context) => {
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error(
          "authn.setPassword: no params.id (boot's dataflow check already proved this route always provides it)",
        );
      if (ctx.identity?.id === id)
        return ctx.fail("VALIDATION", "change your own password with changePassword, which needs the current one");
      const check = () => refusedChange(authn, ctx, id);
      const beyond = await check();
      if (beyond !== undefined) return ctx.fail(beyond);
      const password = str(ctx.payload.password);
      if (!password) return ctx.fail("VALIDATION", "password is required");
      const result = await authn.setPassword(id, password, check, { keepNewer: !actsForCaller(ctx) });
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: { ok: true } });
    },
    changePassword: async (ctx: Context) => {
      if (!ctx.identity) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      const current = str(ctx.payload.currentPassword);
      const next = str(ctx.payload.newPassword);
      if (!current || !next) return ctx.fail("VALIDATION", "currentPassword and newPassword are required");
      const result = await authn.changePassword(ctx.identity.id, current, next, ctx.token);
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: { ok: true } });
    },
    deactivateUser: async (ctx: Context) => {
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error(
          "authn.deactivateUser: no params.id (boot's dataflow check already proved this route always provides it)",
        );
      if (ctx.identity?.id === id) return ctx.fail("VALIDATION", "you cannot deactivate yourself");
      const result = await authn.setActive(id, false, () => refusedChange(authn, ctx, id));
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: { ok: true } });
    },
    activateUser: async (ctx: Context) => {
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error(
          "authn.activateUser: no params.id (boot's dataflow check already proved this route always provides it)",
        );
      const result = await authn.setActive(id, true, () => refusedChange(authn, ctx, id));
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: { ok: true } });
    },
    cleanupSessions: async (ctx: Context) => {
      const removed = await authn.cleanupSessions();
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok({ ...ctx, result: { removed: removed.value } });
    },
    endSessions: async (ctx: Context) => {
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error(
          "authn.endSessions: no params.id (boot's dataflow check already proved this route always provides it)",
        );
      if (ctx.identity?.id === id)
        return ctx.fail("VALIDATION", "you cannot end your own sessions through a route that acts on another user");
      const beyond = await refusedChange(authn, ctx, id);
      if (beyond !== undefined) return ctx.fail(beyond);
      const ended = await authn.endSessions(id);
      if (isErr(ended)) return ctx.fail(ended.error);
      return ok({ ...ctx, result: { ok: true } });
    },
    listSessions: async (ctx: Context) => {
      if (!ctx.identity || !ctx.token) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      const sessions = await authn.listSessions(ctx.identity.id, ctx.token);
      if (isErr(sessions)) return ctx.fail(sessions.error);
      return ok({ ...ctx, result: sessions.value });
    },
    endSession: async (ctx: Context) => {
      if (!ctx.identity || !ctx.token) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error(
          "authn.endSession: no params.id (boot's dataflow check already proved this route always provides it)",
        );
      const current = id === sessionId(ctx.token);
      const result = await authn.endSession(ctx.identity.id, id);
      if (isErr(result)) return ctx.fail(result.error);
      const responseHeaders = current ? { "set-cookie": clearedSessionCookie(authn.sessionCookie) } : undefined;
      return ok({ ...ctx, ...(responseHeaders ? { responseHeaders } : {}), result: { ok: true, current } });
    },
    endOtherSessions: async (ctx: Context) => {
      if (!ctx.identity || !ctx.token) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      const result = await authn.endOtherSessions(ctx.identity.id, ctx.token);
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: { ok: true, ended: result.value } });
    },
    requireRecentAuth: stepFactory((arg: string) => {
      const seconds = windowSeconds(arg);
      return async (ctx: Context) => {
        if (!ctx.token) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
        const recent = await authn.recentlyAuthenticated(ctx.token, seconds);
        if (isErr(recent)) return ctx.fail(recent.error);
        if (!recent.value)
          return ctx.fail(
            customFailure("REAUTH_REQUIRED", REAUTH_REQUIRED_STATUS, "confirm your password to continue", {
              details: { maxAgeSeconds: seconds },
            }),
          );
        return ok(ctx);
      };
    }),
    confirmPassword: async (ctx: Context) => {
      if (!ctx.token) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      const password = str(ctx.payload.password);
      if (!password) return ctx.fail("VALIDATION", "password is required");
      const confirmed = await authn.confirmPassword(ctx.token, password);
      if (isErr(confirmed)) return ctx.fail(confirmed.error);
      if (!confirmed.value) return ctx.fail("VALIDATION", "the password is wrong");
      return ok({ ...ctx, result: { ok: true } });
    },
  }),

  describe: () => ({
    login: {
      effect: "write",
      summary: "Log in with credentials; the token comes back in the body and in an HttpOnly session cookie",
      reads: [],
      writes: ["token", "identity", "responseHeaders", "result"],
      input: {
        type: "object",
        properties: {
          username: SIGN_IN_NAME,
          email: SIGN_IN_NAME,
          password: { type: "string" },
          code: { type: "string", maxLength: LENGTH_LIMITS.oneTimeCode },
        },
        required: ["password"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { token: { type: "string" }, identity: IDENTITY_OUTPUT },
        required: ["token", "identity"],
      },
      errors: { 401: "invalid credentials" },
    },
    ...sessionStepDescriptions,
    loadIdentity: {
      effect: "none",
      summary: "Current identity",
      reads: ["identity"],
      writes: ["result"],
      output: IDENTITY_OUTPUT,
      errors: { 401: "not authenticated" },
    },
    loadSession: {
      effect: "read",
      summary:
        "The caller's session times: seconds until its fixed end, the idle limit, and seconds until the idle limit ends it (both null without idleTimeoutSeconds); the step itself moves no clock",
      reads: ["token"],
      writes: ["result"],
      output: SESSION_TIMES_SCHEMA,
      errors: { 401: "not authenticated" },
    },
    verifyUser: (path: string) => ({
      effect: "read" as const,
      summary: `Verify the user reference at payload.${path}: it must be a user id, { id }, or null. Writes its canonical { id, name } to verifiedUser, or null when there was none to verify. authn.verifyUser:reassignTo reads payload.reassignTo; authn.verifyUser:result.reassignTo reads payload.result.reassignTo, the shape an event hands over`,
      reads: [`payload.${path}`],
      writes: ["verifiedUser"],
      input: nestedInputSchema(path, USER_REFERENCE_SCHEMA),
      errors: {
        400: "the value is neither a user id, { id } nor null, or the user is not active",
        404: "user not found",
      },
      atomicSafe: true,
    }),
    requireAbsentUser: {
      effect: "read",
      summary:
        "Require that params.id is the id of no user, active or not; the guard of the routes that clean up after a deleted user. An id that is not a UUID, the form of every user id, is refused",
      reads: ["params.id"],
      writes: [],
      errors: { 400: "params.id is not a user id", 409: "the user still exists" },
      atomicSafe: true,
    },
    createUser: {
      effect: "write",
      summary: "Create a user; its roles may grant only rights the caller has",
      reads: ["identity?"],
      writes: ["result", NOTES_CORRECTIONS],
      input: {
        type: "object",
        properties: { username: USERNAME, password: { type: "string" }, roles: ROLES },
        required: ["username", "password"],
        additionalProperties: false,
      },
      output: WRITTEN_USER_OUTPUT,
      errors: {
        400: `invalid input, ${KEPT_FIELD}, or ${TOO_LONG}`,
        401: NO_ACCOUNT,
        403: BEYOND_ROLES,
        409: NAME_TAKEN,
      },
    },
    createUserWithRoles: (arg: string) => ({
      effect: "write" as const,
      summary: `Create a user with the roles ${arg.split(",").join(", ")}, which the pipeline declares, so they are not compared with the rights of the caller, such as one who signs up; a request that names roles is refused`,
      reads: [],
      writes: ["result", NOTES_CORRECTIONS],
      input: {
        type: "object",
        properties: { username: USERNAME, password: { type: "string" } },
        required: ["username", "password"],
        additionalProperties: true,
      },
      output: WRITTEN_USER_OUTPUT,
      errors: {
        400: `invalid input, ${KEPT_FIELD}, a name of more than ${LENGTH_LIMITS.accountName} characters, or roles in the request (\`details.reason\` \`roles-fixed\`)`,
        409: NAME_TAKEN,
      },
    }),
    ...actorStepDescriptions,
    ...recipientStepDescriptions,
    importUser: {
      effect: "write",
      summary:
        "Create the user of an imported entry under params.id, deactivated and with a password nobody knows; an administrator sets a password and activates it. Only a lower-case UUID is accepted as id, and only roles that grant rights the caller has",
      reads: ["params.id", "identity?"],
      writes: ["result", NOTES_CORRECTIONS],
      input: IMPORTED_USER_INPUT,
      output: WRITTEN_USER_OUTPUT,
      errors: {
        400: `the id is not a lower-case UUID, the name or a role is empty, ${KEPT_FIELD}, or ${TOO_LONG}`,
        401: NO_ACCOUNT,
        403: BEYOND_ROLES,
        409: "the id is taken (`details.reason` `exists`) or another user has the name, trimmed, in NFC and ignoring letter case (`username`)",
      },
    },
    planImport: {
      effect: "read",
      summary:
        "Compare an imported user with the stored user of params.id, else with the one whose name matches trimmed, in NFC and ignoring letter case, and write the verdict to importCheck; writes nothing else",
      reads: ["params.id", "identity?"],
      writes: ["importCheck"],
      input: IMPORTED_USER_INPUT,
      errors: {
        400: `the id is not a lower-case UUID, the name or a role is empty, or ${KEPT_FIELD}`,
        401: NO_ACCOUNT,
        403: BEYOND_ROLES,
      },
    },
    listUsers: {
      effect: "read",
      summary: "List users, each with whether the caller may change it (`_changeable`)",
      reads: ["identity?"],
      writes: ["result"],
      output: { type: "array", items: READ_USER_OUTPUT },
    },
    getUser: {
      effect: "read",
      summary: "One user, with whether the caller may change it (`_changeable`)",
      reads: ["params.id", "identity?"],
      writes: ["result"],
      output: READ_USER_OUTPUT,
      errors: { 404: "user not found" },
    },
    updateUser: {
      effect: "write",
      summary:
        "Rename a user or set their roles (a role change ends their sessions); a caller needs every right of the user and of the roles it adds",
      reads: ["params.id", "identity?"],
      writes: ["result", NOTES_CORRECTIONS],
      input: { type: "object", properties: { username: USERNAME, roles: ROLES }, additionalProperties: false },
      output: WRITTEN_USER_OUTPUT,
      errors: {
        400: `neither username nor roles given, an empty one, ${KEPT_FIELD}, or ${TOO_LONG}`,
        401: NO_ACCOUNT,
        403: `${BEYOND_ACCOUNT}, or ${BEYOND_ROLES}`,
        404: "user not found",
        409: `another user holds the username, trimmed, in NFC and ignoring letter case (\`CONFLICT\`, \`details.field\` \`username\`), the last active admin would lose the admin permission (\`LAST_ADMIN\`), or ${NO_GRANTOR}`,
      },
      atomicSafe: true,
    },
    deleteUser: {
      effect: "write",
      summary:
        "Delete a user and their sessions for good; `reassignTo` names the active user their authored history moves to, without it the history is anonymised. A caller needs every right of the user",
      reads: ["identity", "params.id", "payload.reassignTo"],
      writes: ["result"],
      input: { type: "object", properties: { reassignTo: { type: ["string", "null"] } }, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          username: { type: "string" },
          reassignTo: {
            type: ["object", "null"],
            properties: { id: { type: "string" }, name: { type: "string" } },
            required: ["id", "name"],
          },
        },
        required: ["ok", "username", "reassignTo"],
      },
      errors: {
        400: "cannot delete yourself, or a `reassignTo` that is the deleted user, inactive or not a user id",
        401: NO_ACCOUNT,
        403: BEYOND_ACCOUNT,
        404: "user not found, or `reassignTo` names no user",
        409: `the last active admin cannot be deleted (\`LAST_ADMIN\`), or ${NO_GRANTOR}`,
      },
      atomicSafe: true,
    },
    setPassword: {
      effect: "write",
      summary:
        "Set another user's password (ends their sessions); one's own password changes only through changePassword. A caller needs every right of the user",
      reads: ["identity?", "params.id"],
      writes: ["result"],
      input: {
        type: "object",
        properties: { password: { type: "string" } },
        required: ["password"],
        additionalProperties: false,
      },
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: {
        400: "password missing or too short, or the caller's own account",
        401: NO_ACCOUNT,
        403: BEYOND_ACCOUNT,
        404: "user not found",
        409: "only in a run without a caller, such as one a mailed link started: the password changed meanwhile, so this one was not set",
      },
    },
    changePassword: {
      effect: "write",
      summary: "Change own password",
      reads: ["identity", "token?"],
      writes: ["result"],
      input: {
        type: "object",
        properties: { currentPassword: { type: "string" }, newPassword: { type: "string" } },
        required: ["currentPassword", "newPassword"],
        additionalProperties: false,
      },
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: {
        400: "wrong current password (`details.field` `current`), missing fields, or new one too short",
        401: "not authenticated",
      },
    },
    deactivateUser: {
      effect: "write",
      summary: "Deactivate a user (ends their sessions); a caller needs every right of the user",
      reads: ["identity?", "params.id"],
      writes: ["result"],
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: {
        400: "cannot deactivate yourself",
        401: NO_ACCOUNT,
        403: BEYOND_ACCOUNT,
        404: "user not found",
        409: `the last active admin cannot be deactivated (\`LAST_ADMIN\`), or ${NO_GRANTOR}`,
      },
      atomicSafe: true,
    },
    activateUser: {
      effect: "write",
      summary: "Activate a user; a caller needs every right of the user",
      reads: ["params.id", "identity?"],
      writes: ["result"],
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: { 401: NO_ACCOUNT, 403: BEYOND_ACCOUNT, 404: "user not found" },
    },
    cleanupSessions: {
      effect: "write",
      summary: "Remove expired sessions",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { removed: { type: "number" } }, required: ["removed"] },
    },
    endSessions: {
      effect: "write",
      summary:
        "End every session of the user in params.id, e.g. after its second factor was reset; the caller's own id is refused, and a caller needs every right of the user",
      reads: ["identity?", "params.id"],
      writes: ["result"],
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: { 400: "the caller's own id", 401: NO_ACCOUNT, 403: BEYOND_ACCOUNT },
    },
    listSessions: {
      effect: "read",
      summary:
        "The caller's own live sessions, newest first: when each began, when it last made a request (null without idleTimeoutSeconds) and which one is the caller's; the id is an opaque handle for authn.endSession, never a token",
      reads: ["identity", "token"],
      writes: ["result"],
      output: SESSION_LIST_SCHEMA,
      errors: { 401: "not authenticated" },
    },
    endSession: {
      effect: "write",
      summary:
        "End one of the caller's own sessions, named by params.id; another user's session answers 404 like an unknown one. Ending the caller's current session also removes the session cookie",
      reads: ["identity", "token", "params.id"],
      writes: ["responseHeaders?", "result"],
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, current: { type: "boolean" } },
        required: ["ok", "current"],
      },
      errors: { 401: "not authenticated", 404: "the caller has no such session" },
    },
    endOtherSessions: {
      effect: "write",
      summary: "End every session of the caller but the current one, and answer how many it ended",
      reads: ["identity", "token"],
      writes: ["result"],
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, ended: { type: "number" } },
        required: ["ok", "ended"],
      },
      errors: { 401: "not authenticated" },
    },
    requireRecentAuth: (arg: string) => ({
      effect: "read" as const,
      summary: `Require that the session's password was checked within the last ${arg} seconds, at login or through authn.confirmPassword; otherwise 403 REAUTH_REQUIRED`,
      reads: ["token"],
      writes: [],
      errors: { 401: "not authenticated", 403: "the last password check is older than the window (`REAUTH_REQUIRED`)" },
    }),
    confirmPassword: {
      effect: "write",
      summary: "Confirm the caller's password; marks the session as freshly authenticated for authn.requireRecentAuth",
      reads: ["token"],
      writes: ["result"],
      input: {
        type: "object",
        properties: { password: { type: "string" } },
        required: ["password"],
        additionalProperties: false,
      },
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: { 400: "the password is missing or wrong", 401: "not authenticated" },
    },
  }),
});
