import { z } from "zod";
import { NOT_AUTHENTICATED } from "@michaelthielemann/kestrel-contracts/helpers/session";
import { ACCOUNTS, type Accounts } from "@michaelthielemann/kestrel-contracts/accounts";
import { AUTHN, type Authn } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHZ } from "@michaelthielemann/kestrel-contracts/authz";
import "@michaelthielemann/kestrel-contracts/knownDevice";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { refusedAccountChange } from "@michaelthielemann/kestrel-contracts/helpers/account-rights";
import { announceRecoveries } from "@michaelthielemann/kestrel-contracts/helpers/events.recovery";
import {
  customFailure,
  err,
  failure,
  type KestrelError,
  type Result,
} from "@michaelthielemann/kestrel-contracts/errors";
import { correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { LENGTH_LIMITS, SIGN_IN_NAME_MAX_LENGTH } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { Manifest } from "@michaelthielemann/kestrel";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { createMfaTotp, recoverFactor, RECOVERIES, type FindAccount, type MfaTotp } from "./impl.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

export const configSchema = z
  .object({
    issuer: z.string().min(1).default("Kestrel").describe("The name an authenticator app shows next to the account"),
    secretKey: z.string().min(1).describe("secret"),
    previousSecretKeys: z.array(z.string().min(1)).default([]).describe("secret"),
    enforce: z
      .union([z.enum(["all", "none"]), z.object({ permissions: z.array(z.string().min(1)).min(1) }).strict()])
      .default("all")
      .describe(
        "Who must set up a second factor before signing in: all, none, or { permissions } for the accounts holding one of them",
      ),
    recoveryCodes: z.number().int().min(5).max(20).default(10),
    maxFailures: z
      .number()
      .int()
      .min(3)
      .max(100)
      .default(10)
      .describe("Wrong codes in a row after which the factor is locked"),
    lockSeconds: z
      .number()
      .int()
      .positive()
      .default(900)
      .describe("How long the first lock lasts; each further one lasts twice as long, at most a day"),
    knownDeviceMaxFailures: z
      .number()
      .int()
      .min(3)
      .max(1000)
      .optional()
      .describe(
        "Wrong codes in a row from known devices after which their path is locked; five times maxFailures when unset",
      ),
    knownDeviceLockSeconds: z
      .number()
      .int()
      .positive()
      .default(86_400)
      .describe("How long the lock of the known devices' path lasts"),
    requireEnrollmentCode: z
      .boolean()
      .default(false)
      .describe(
        "Whether an account that never had a factor also needs an enrollment code, issued by a reset, to set one up",
      ),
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
        "Emergency access after a lockout: at the next start, removes the second factor of the account named username, once per value; give it the same value as the recovery of the authn module and remove it once the account has signed in",
      ),
  })
  .strict();

/** The status of every refusal that concerns the second factor rather than the password. */
export const SECOND_FACTOR_STATUS = 401;

type Instance = MfaTotp & {
  authn: Authn;
  accounts: Accounts | undefined;
  compared: boolean;
  logger: Logger;
  recoveryFor: string | null;
  announce?: () => () => Promise<void>;
  settle?: (() => Promise<void>) | undefined;
  settling?: Promise<void> | undefined;
};

const RECOVERY_EVENT = "user.secondFactorReset";

function loginsWithoutCheck(manifest: Manifest): string[] {
  return manifest.pipelines
    .filter((pipeline) =>
      pipeline.steps.some((step, i) => step.name === "authn.login" && pipeline.steps[i + 1]?.name !== "mfa.check"),
    )
    .map((pipeline) => pipeline.name);
}

function credentials(payload: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(payload).filter((e): e is [string, string] => typeof e[1] === "string"));
}

function usernameOf(ctx: Context): string {
  const claimed = ctx.identity?.claims.username;
  if (typeof claimed === "string") return claimed;
  const given = ctx.payload.username ?? ctx.payload.email;
  return typeof given === "string" ? given : "";
}

function listsUsers(value: Authn): value is Authn & { listUsers(): Promise<unknown> } {
  return typeof Reflect.get(value, "listUsers") === "function";
}

async function listAccounts(
  authn: Authn & { listUsers(): Promise<unknown> },
): Promise<Result<unknown[], KestrelError<"TRANSIENT">>> {
  const listed = await authn.listUsers();
  if (!isRecord(listed) || listed.ok !== true || !Array.isArray(listed.value)) {
    const message =
      isRecord(listed) && isRecord(listed.error) && typeof listed.error.message === "string"
        ? listed.error.message
        : "no list of accounts";
    return err(
      failure("TRANSIENT", `could not read the accounts: ${message}`, isRecord(listed) ? { cause: listed.error } : {}),
    );
  }
  const accounts: unknown[] = listed.value;
  return ok(accounts);
}

function accountFinder(authn: Authn): FindAccount {
  if (!listsUsers(authn))
    throw new Error(
      "mfa/totp: recovery needs an authn@1 module that lists its accounts (listUsers), such as authn/multi",
    );
  return async (username) => {
    const listed = await listAccounts(authn);
    if (isErr(listed)) return listed;
    for (const user of listed.value)
      if (isRecord(user) && user.username === username && typeof user.id === "string") return ok(user.id);
    return ok(null);
  };
}

async function accountIds(authn: Authn): Promise<Result<ReadonlySet<string>, KestrelError>> {
  if (!listsUsers(authn)) return err(failure("INTERNAL", "the authn@1 module does not list its accounts (listUsers)"));
  const listed = await listAccounts(authn);
  if (isErr(listed)) return listed;
  return ok(new Set(listed.value.flatMap((user) => (isRecord(user) && typeof user.id === "string" ? [user.id] : []))));
}

function endsSessions(value: Authn): value is Authn & { endSessions(userId: string): Promise<unknown> } {
  return typeof Reflect.get(value, "endSessions") === "function";
}

async function endSessionsOf(authn: Authn, userId: string): Promise<Result<void, KestrelError<"TRANSIENT">>> {
  if (!endsSessions(authn)) return ok();
  const ended = await authn.endSessions(userId);
  if (isRecord(ended) && ended.ok === true) return ok();
  const cause = isRecord(ended) ? ended.error : undefined;
  const why =
    isRecord(cause) && typeof cause.message === "string" ? cause.message : "the authn@1 module gave no reason";
  return err(
    failure(
      "TRANSIENT",
      `mfa/totp: the second factor is reset, but sessions opened with it may still be open, and no enrollment code was answered: ${why}`,
      { cause, hint: "reset the second factor again; that ends the sessions and answers a new code" },
    ),
  );
}

const NO_ACCOUNT = "the caller has no active account any more";
const BEYOND_ACCOUNT = "the user has rights the caller does not have (`details.reason` `account-beyond-rights`)";

const CREDENTIALS_INPUT = {
  type: "object",
  properties: {
    username: { type: "string", maxLength: SIGN_IN_NAME_MAX_LENGTH },
    email: { type: "string", maxLength: SIGN_IN_NAME_MAX_LENGTH },
    password: { type: "string" },
    enrollmentCode: { type: "string", maxLength: LENGTH_LIMITS.oneTimeCode },
  },
  required: ["password"],
  additionalProperties: false,
} as const;

export default defineModule({
  name: "mfa/totp",
  provides: [],
  requires: [PERSISTENCE, AUTHN],
  optional: [ACCOUNTS, AUTHZ, EVENTS],
  emits: [RECOVERY_EVENT],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const db = deps.get(PERSISTENCE);
    const authn = deps.get(AUTHN);
    const mfa = await createMfaTotp(config, db, Date.now, deps.find(AUTHZ));
    if (config.recovery) await recoverFactor(db, config.recovery, accountFinder(authn), deps.logger);
    const accounts = deps.find(ACCOUNTS);
    const instance: Instance = {
      ...mfa,
      authn,
      accounts,
      compared: accounts !== undefined || !listsUsers(authn),
      logger: deps.logger,
      recoveryFor: config.recovery === undefined ? null : correctName(config.recovery.username).value,
    };
    const events = deps.find(EVENTS);
    const listening = events !== undefined && deps.eventTriggers.some((entry) => entry.event === RECOVERY_EVENT);
    instance.announce = () =>
      announceRecoveries({
        db,
        events: listening ? events : undefined,
        accounts: () => accountIds(authn),
        collection: RECOVERIES,
        event: RECOVERY_EVENT,
        module: "mfa/totp",
        logger: deps.logger,
      });
    return instance;
  },

  quiesce: (mfa) => {
    mfa.settling = mfa.settle?.();
  },

  teardown: (mfa) => mfa.settling ?? mfa.settle?.(),

  attach: (mfa, kestrel) => {
    if (mfa.recoveryFor !== null) {
      const warning = {
        check: "recovery-set",
        message: `mfa/totp: recovery is set for account "${mfa.recoveryFor}", so until the account has signed in, anyone who knows its password can set up its second factor`,
        hint: "remove recovery from the configuration once the account has signed in",
      };
      if (kestrel.warn) kestrel.warn(warning);
      else logWarn(mfa.logger, warning.message, { check: warning.check, hint: warning.hint });
    }
    if (!mfa.compared) {
      kestrel.warn?.({
        check: "rights-not-compared",
        message:
          "mfa/totp: the module that provides authn@1 has several accounts but does not provide accounts@1, so mfa.reset and mfa.forget remove the second factor of any account for every caller a pipeline lets through",
        hint: "use an authn module that provides accounts@1 as well, such as authn/multi, or give the permission in front of these steps only to accounts that may do everything",
      });
    }
    if (!endsSessions(mfa.authn)) {
      for (const { name } of kestrel
        .describe()
        .pipelines.filter(({ steps }) => steps.some((step) => step.name === "mfa.reset"))) {
        kestrel.warn?.({
          check: "sessions-not-ended",
          pipeline: name,
          message: `mfa/totp: pipeline "${name}" runs mfa.reset, but the module that provides authn@1 has no endSessions, so the sessions opened with the old second factor stay open after the reset`,
          hint: "use an authn module with endSessions(userId), such as authn/multi, or give the project's own module that method",
        });
      }
    }
    const problems = loginsWithoutCheck(kestrel.describe()).map(
      (pipeline) =>
        `mfa/totp: pipeline "${pipeline}" runs authn.login without mfa.check right after it – a sign-in through it would open a session with the password alone; put mfa.check directly after authn.login`,
    );
    if (problems.length > 0) throw new Error(problems.join("\n"));
    mfa.settle = mfa.announce?.();
  },

  steps: (mfa) => ({
    check: async (ctx: Context) => {
      if (!ctx.identity || !ctx.token) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      const code = typeof ctx.payload.code === "string" ? ctx.payload.code : undefined;
      const checked = await mfa.check(ctx.identity, code, {
        knownDevice: ctx.knownDevice !== undefined,
        deviceId: ctx.knownDevice?.id,
      });
      if (isErr(checked)) return ctx.fail(checked.error);
      const outcome = checked.value;
      if (outcome.kind === "pass") {
        if (outcome.recoveryCodes === undefined) return ok(ctx);
        const base = isRecord(ctx.result) ? ctx.result : {};
        return ok({ ...ctx, result: { ...base, recoveryCodes: outcome.recoveryCodes } });
      }
      const ended = await mfa.authn.logout(ctx.token);
      if (isErr(ended)) return ctx.fail(ended.error);
      const username = usernameOf(ctx);
      if (outcome.reason === "locked")
        return ctx.fail("RATE_LIMITED", `too many wrong codes, retry in ${outcome.retryAfterSeconds}s`, {
          retryAfterSeconds: outcome.retryAfterSeconds,
          username,
        });
      if (outcome.reason === "required")
        return ctx.fail(
          customFailure("SECOND_FACTOR_REQUIRED", SECOND_FACTOR_STATUS, "enter the code of your second factor", {
            details: { username },
          }),
        );
      if (outcome.reason === "setup-required")
        return ctx.fail(
          customFailure("SECOND_FACTOR_SETUP_REQUIRED", SECOND_FACTOR_STATUS, "set up a second factor to sign in", {
            details: { username },
          }),
        );
      return ctx.fail("UNAUTHENTICATED", "invalid credentials", { username });
    },
    startSetup: async (ctx: Context) => {
      const given = credentials(ctx.payload);
      const session = await mfa.authn.login(given);
      if (isErr(session)) return ctx.fail(session.error);
      if (!session.value) return ctx.fail("UNAUTHENTICATED", "invalid credentials", { username: usernameOf(ctx) });
      const ended = await mfa.authn.logout(session.value.token);
      if (isErr(ended)) return ctx.fail(ended.error);
      const code = typeof ctx.payload.enrollmentCode === "string" ? ctx.payload.enrollmentCode : undefined;
      const started = await mfa.startSetup(session.value.identity, code);
      if (isErr(started)) return ctx.fail(started.error);
      return ok({ ...ctx, identity: session.value.identity, result: started.value });
    },
    reset: async (ctx: Context) => {
      const id = ctx.params.id;
      if (id === undefined)
        throw new Error("mfa.reset: no params.id (boot's dataflow check already proved this route always provides it)");
      if (ctx.identity?.id === id)
        return ctx.fail("VALIDATION", "you cannot reset your own second factor; sign in with a recovery code instead");
      const beyond = await refusedAccountChange(ctx, mfa.accounts, id, "mfa/totp");
      if (beyond !== undefined) return ctx.fail(beyond);
      const reset = await mfa.reset(id);
      if (isErr(reset)) return ctx.fail(reset.error);
      const ended = await endSessionsOf(mfa.authn, id);
      if (isErr(ended)) return ctx.fail(ended.error);
      return ok({ ...ctx, result: { ok: true, enrollmentCode: reset.value.enrollmentCode } });
    },
    forget: async (ctx: Context) => {
      const id = ctx.params.id ?? (typeof ctx.payload.id === "string" ? ctx.payload.id : undefined);
      if (id === undefined) return ctx.fail("VALIDATION", "mfa.forget: no user id in params.id or the event payload");
      const beyond = await refusedAccountChange(ctx, mfa.accounts, id, "mfa/totp");
      if (beyond !== undefined) return ctx.fail(beyond);
      const forgotten = await mfa.forget(id);
      if (isErr(forgotten)) return ctx.fail(forgotten.error);
      return ok(ctx);
    },
    listEnrolled: async (ctx: Context) => {
      const withFactor = await mfa.usersWithFactor();
      if (isErr(withFactor)) return ctx.fail(withFactor.error);
      return ok({ ...ctx, result: [...withFactor.value].sort() });
    },
    listFactorStates: async (ctx: Context) => {
      const states = await mfa.factorStates();
      if (isErr(states)) return ctx.fail(states.error);
      return ok({
        ...ctx,
        result: Object.fromEntries([...states.value].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      });
    },
  }),

  describe: () => ({
    check: {
      effect: "write",
      summary:
        "After authn.login: check the second factor with payload.code (a time-based or a recovery code). A refusal ends the session the login opened; a code that confirms a new factor adds result.recoveryCodes, shown once. From a known device, wrong codes neither count towards nor wait for the factor's lock; they count towards a lock of the known devices' path, knownDeviceMaxFailures in a row for knownDeviceLockSeconds. A device counts as known only once its knownDevice.id passed a check of this factor; a reset forgets these devices",
      reads: ["identity", "token", "knownDevice?"],
      writes: ["result?"],
      input: {
        type: "object",
        properties: { code: { type: "string", maxLength: LENGTH_LIMITS.oneTimeCode } },
        additionalProperties: true,
      },
      extendsOutput: {
        type: "object",
        properties: { recoveryCodes: { type: "array", items: { type: "string" } } },
        required: [],
      },
      errors: {
        401: "the code is wrong or used (`UNAUTHENTICATED`), a code is needed (`SECOND_FACTOR_REQUIRED`), or the account must set up a second factor first (`SECOND_FACTOR_SETUP_REQUIRED`)",
        429: "too many wrong codes in a row; the factor, or for a known device the known devices' path, is locked for a while (`RATE_LIMITED`)",
      },
    },
    startSetup: {
      effect: "write",
      summary:
        "Check the password through authn@1 and start setting up a second factor: answers the new secret and its otpauth URI to the caller it identified; the next login with a code for it confirms it",
      reads: ["identity?"],
      writes: ["identity", "result"],
      input: CREDENTIALS_INPUT,
      output: {
        type: "object",
        properties: { secret: { type: "string" }, uri: { type: "string" } },
        required: ["secret", "uri"],
      },
      errors: {
        401: "invalid credentials",
        403: "the account needs the enrollment code a reset issued (`ENROLLMENT_CODE_REQUIRED`, `details.enrollmentCodeGiven` false when the body carried none)",
        409: "the account already has a second factor",
      },
    },
    reset: {
      effect: "write",
      summary:
        "Remove another user's second factor, end every session of that user after it when the authn@1 module has endSessions, and answer the one-time enrollment code the owner needs to set up a new one. A caller needs every right of the user",
      reads: ["identity?", "params.id"],
      writes: ["result"],
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, enrollmentCode: { type: "string" } },
        required: ["ok", "enrollmentCode"],
      },
      errors: { 400: "the caller's own account", 401: NO_ACCOUNT, 403: BEYOND_ACCOUNT },
    },
    forget: {
      effect: "write",
      summary:
        "Remove the second factor of the user in params.id or the event payload's id, e.g. on user.deleted. A caller needs every right of the user",
      reads: ["params.id?", "payload.id?", "identity?"],
      writes: [],
      input: { type: "object", properties: { id: { type: ["string", "null"] } }, additionalProperties: true },
      errors: { 400: "no user id", 401: NO_ACCOUNT, 403: BEYOND_ACCOUNT },
    },
    listEnrolled: {
      effect: "read",
      summary: "The ids of the users with a confirmed second factor",
      reads: [],
      writes: ["result"],
      output: { type: "array", items: { type: "string" } },
    },
    listFactorStates: {
      effect: "read",
      summary:
        "The second-factor state of every user with a stored factor, by user id: confirmed, pending (set up or reset, not confirmed yet) or none; a user missing from it has none. The step checks no permission itself: a pipeline puts authz.require:users.manage in front of it",
      reads: [],
      writes: ["result"],
      output: { type: "object", additionalProperties: { type: "string", enum: ["none", "pending", "confirmed"] } },
    },
  }),
});
