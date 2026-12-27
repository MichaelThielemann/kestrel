import { describe, expect, it } from "vitest";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createContext, type ContextInput } from "@michaelthielemann/kestrel/context";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Accounts } from "../accounts.ts";
import { failure } from "../errors.ts";
import { accountBeyondRights, actsForCaller, refusedAccountChange, roleBeyondRights } from "./account-rights.ts";

const identity = { id: "u-1", claims: {} };
const run = (kind: "http" | "event" | "cron", more: Record<string, unknown> = {}) => ({
  ...createContext(boundaryCast<ContextInput>({ trigger: { kind, name: "test" } }, "host")),
  ...more,
});
const deciding = (allowed: boolean): Accounts & { asked: unknown[] } => {
  const asked: unknown[] = [];
  return { asked, mayChange: async (caller, id) => (asked.push([caller?.id, id]), ok(allowed)) };
};

describe("whether a run acts for a caller", () => {
  it("is so for a request and an identity, not for the site's own work", () => {
    expect(actsForCaller(run("http"))).toBe(true);
    expect(actsForCaller(run("event", { identity }))).toBe(true);
    expect(actsForCaller(run("event"))).toBe(false);
    expect(actsForCaller(run("cron"))).toBe(false);
  });
});

describe("the refusal to change an account", () => {
  it("asks for the caller of the run and says neither rights nor roles of the account", async () => {
    const accounts = deciding(false);
    const refused = await refusedAccountChange(run("http", { identity }), accounts, "u-2", "authn/multi");
    expect(accounts.asked).toEqual([["u-1", "u-2"]]);
    expect(refused).toEqual(accountBeyondRights("authn/multi"));
    expect(refused).toMatchObject({ code: "FORBIDDEN", status: 403, details: { reason: "account-beyond-rights" } });
    expect(refused?.hint).toBeTruthy();
    expect(await refusedAccountChange(run("http"), accounts, "u-2", "authn/multi")).toEqual(refused);
    expect(accounts.asked[1]).toEqual([undefined, "u-2"]);
  });

  it("is none for an allowed change, the site's own work and without a provider", async () => {
    expect(await refusedAccountChange(run("http", { identity }), deciding(true), "u-2", "authn/multi")).toBeUndefined();
    expect(await refusedAccountChange(run("cron"), deciding(false), "u-2", "authn/multi")).toBeUndefined();
    expect(await refusedAccountChange(run("http"), undefined, "u-2", "authn/multi")).toBeUndefined();
  });

  it("is the failure of the comparison when that fails", async () => {
    const error = failure("TRANSIENT", "unreachable");
    expect(await refusedAccountChange(run("http"), { mayChange: async () => err(error) }, "u-2", "authn/multi")).toBe(
      error,
    );
  });
});

describe("the refusal to give roles", () => {
  it("names each of them", () => {
    expect(roleBeyondRights("authn/multi", ["admin"])).toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining('the role "admin" grants') as unknown,
      details: { reason: "role-beyond-rights", roles: ["admin"] },
    });
    expect(roleBeyondRights("authn/multi", ["admin", "chief"]).message).toContain('the roles "admin", "chief" grant');
  });
});
