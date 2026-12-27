import { describe, expect, it } from "vitest";
import { createContext, type ContextInput } from "@michaelthielemann/kestrel/context";
import type { Identity } from "../authn.ts";
import type { Authz } from "../authz.ts";
import { err, failure, ok } from "../errors.ts";
import { expectErr, expectOk } from "../testing/result.ts";
import { recipientSteps } from "./recipient.ts";

const EDDA: Identity = { id: "u1", claims: { username: "edda", roles: ["editor"] } };
const load = async (userId: string) => ok(userId === EDDA.id ? EDDA : null);
const authzWith =
  (...granted: string[]) =>
  (): Authz => ({ can: async (_identity, permission) => ok(granted.includes(permission)) });
const ARGUMENT = "userId?permission=pages.manage";

const run = (payload: Record<string, unknown>, kind: ContextInput["trigger"]["kind"] = "event") =>
  createContext({ trigger: { kind, name: "workflow.missed" }, payload });

describe("authn.checkRecipient", () => {
  it("lets the run go on unchanged for an account that holds the permission, and writes no identity", async () => {
    const ctx = run({ userId: "u1" });
    expect(expectOk(await recipientSteps(load, authzWith("pages.manage")).checkRecipient(ARGUMENT)(ctx))).toBe(ctx);
    const nested = run({ planner: { id: "u1" } });
    expect(
      expectOk(
        await recipientSteps(load, authzWith("pages.manage")).checkRecipient("planner.id?permission=pages.manage")(
          nested,
        ),
      ),
    ).toBe(nested);
  });

  it("ends the run without an error for an account that is unknown or deactivated, and for one without the permission, naming the reason and no account", async () => {
    const steps = recipientSteps(load, authzWith("pages.publish"));
    expect(expectOk(await steps.checkRecipient(ARGUMENT)(run({ userId: "u2" }))).result).toEqual({
      skipped: "no-account",
    });
    expect(expectOk(await steps.checkRecipient(ARGUMENT)(run({ userId: "u1" }))).result).toEqual({
      skipped: "no-permission",
    });
  });

  it("fails the run when the account or the permission cannot be read, so its delivery is repeated", async () => {
    const down = failure("TRANSIENT", "the store is unreachable");
    expectErr(
      await recipientSteps(async () => err(down), authzWith("pages.manage")).checkRecipient(ARGUMENT)(
        run({ userId: "u1" }),
      ),
      "TRANSIENT",
    );
    expectErr(
      await recipientSteps(load, () => ({ can: async () => err(down) })).checkRecipient(ARGUMENT)(
        run({ userId: "u1" }),
      ),
      "TRANSIENT",
    );
  });

  it("fails a run that is no event run or names no account", async () => {
    const { checkRecipient } = recipientSteps(load, authzWith("pages.manage"));
    for (const kind of ["http", "cron"] as const)
      expectErr(await checkRecipient(ARGUMENT)(run({ userId: "u1" }, kind)), "FORBIDDEN");
    for (const payload of [{}, { userId: null }, { userId: "" }, { userId: 7 }, { userId: { id: "u1" } }])
      expectErr(await checkRecipient(ARGUMENT)(run(payload)), "VALIDATION");
  });

  it("refuses its wiring without a provider of authz@1, a payload path or a permission, and with an argument it does not know", () => {
    expect(() => recipientSteps(load, () => undefined).checkRecipient(ARGUMENT)).toThrow("authz@1");
    const { checkRecipient } = recipientSteps(load, authzWith());
    expect(() => checkRecipient("userId")).toThrow("?permission=");
    expect(() => checkRecipient("userId?permission=")).toThrow("?permission=");
    expect(() => checkRecipient("?permission=pages.manage")).toThrow("payload");
    expect(() => checkRecipient("userId?permission=pages.manage&role=editor")).toThrow('"role"');
  });
});
