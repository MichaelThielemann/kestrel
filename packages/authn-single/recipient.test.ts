import { describe, expect, it } from "vitest";
import { boot, KestrelBootError } from "@michaelthielemann/kestrel";
import { AUTHZ, type Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { z } from "zod";
import { hashPassword } from "./impl.ts";
import module from "./module.ts";

const authz = defineModule({
  name: "authz/test",
  provides: [AUTHZ],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async (): Promise<Authz> => ({
    can: async ({ claims }, permission) =>
      ok(permission === "pages.manage" && Array.isArray(claims.roles) && claims.roles.includes("admin")),
  }),
});

function booted(permission: string, withAuthz = true) {
  return boot({
    config: {
      modules: [
        { use: "authn", config: { username: "admin", passwordHash: hashPassword("secret"), roles: ["admin"] } },
        ...(withAuthz ? [{ use: "authz", config: {} }] : []),
      ],
      triggers: [],
      http: null,
    },
    modules: { authn: module, authz },
    pipelines: [definePipeline({ name: "notify", steps: [`authn.checkRecipient:userId?permission=${permission}`] })],
    logger: silentLogger,
    validateOutput: true,
  });
}

describe("authn/single: authn.checkRecipient", () => {
  it("lets the run go on for the one configured user with the permission and ends it for any other", async () => {
    const notify = async (permission: string, userId: string) =>
      (await booted(permission)).run("notify", {
        trigger: { kind: "event", name: "workflow.missed" },
        payload: { userId },
      });
    const passed = await notify("pages.manage", "admin");
    expect([passed.status, passed.result]).toEqual([200, undefined]);
    expect(await notify("pages.manage", "someone")).toMatchObject({ status: 200, result: { skipped: "no-account" } });
    expect(await notify("users.manage", "admin")).toMatchObject({ status: 200, result: { skipped: "no-permission" } });
  });

  it("refuses the boot without a provider of authz@1", async () => {
    await expect(booted("pages.manage", false)).rejects.toThrow(KestrelBootError);
    await expect(booted("pages.manage", false)).rejects.toThrow("authz@1");
  });
});
