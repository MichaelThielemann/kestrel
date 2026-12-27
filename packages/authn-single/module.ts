import { z } from "zod";
import { AUTHN } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHZ, type Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { LENGTH_LIMITS, SIGN_IN_NAME_MAX_LENGTH } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { recipientStepDescriptions, recipientSteps } from "@michaelthielemann/kestrel-contracts/helpers/recipient";
import {
  sessionCookie,
  sessionStepDescriptions,
  sessionSteps,
} from "@michaelthielemann/kestrel-contracts/helpers/session";
import { actorStepDescriptions, actorSteps } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import type { Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { createAuthnSingle, type AuthnSingle } from "./impl.ts";

export const configSchema = z
  .object({
    username: z.string().min(1),
    passwordHash: z
      .string()
      .regex(/^scrypt2?\$/)
      .describe("secret"),
    sessionTtlSeconds: z.number().int().positive().default(86400),
    secureCookie: z
      .boolean()
      .default(true)
      .describe("Mark the session cookie Secure; turn off only to sign in over plain HTTP during development"),
    roles: z.array(z.string()).default([]),
  })
  .strict();

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function credentials(payload: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(payload).filter((e): e is [string, string] => typeof e[1] === "string"));
}

const IDENTITY_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    claims: {
      type: "object",
      properties: { roles: { type: "array", items: { type: "string" } } },
      required: ["roles"],
      additionalProperties: true,
    },
  },
  required: ["id", "claims"],
};

type Instance = AuthnSingle & { readonly authz: Authz | undefined };

export default defineModule({
  name: "authn/single",
  provides: [AUTHN],
  requires: [],
  optional: [AUTHZ],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    return { ...createAuthnSingle(config), authz: deps.find(AUTHZ) };
  },

  steps: (authn) => ({
    login: async (ctx: Context) => {
      const session = await authn.login(credentials(ctx.payload));
      if (isErr(session)) return ctx.fail(session.error);
      if (!session.value)
        return ctx.fail("UNAUTHENTICATED", "invalid credentials", { username: str(ctx.payload.username) });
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
    ...actorSteps((id) => authn.actorIdentity(id)),
    ...recipientSteps(
      (id) => authn.actorIdentity(id),
      () => authn.authz,
    ),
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
          username: { type: "string", maxLength: SIGN_IN_NAME_MAX_LENGTH },
          password: { type: "string" },
          code: { type: "string", maxLength: LENGTH_LIMITS.oneTimeCode },
        },
        required: ["username", "password"],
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
    ...actorStepDescriptions,
    ...recipientStepDescriptions,
  }),
});
