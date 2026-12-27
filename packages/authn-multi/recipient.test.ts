import { describe, expect, it } from "vitest";
import { AUTHZ, type Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { AuthnMulti } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const byRole: Authz = {
  can: async ({ claims }, permission) =>
    ok(permission === "pages.manage" && Array.isArray(claims.roles) && claims.roles.includes("editor")),
};
const pipeline = definePipeline({ name: "notify", steps: ["authn.checkRecipient:userId?permission=pages.manage"] });

async function setUp(authz: Authz | null = byRole): Promise<AuthnMulti> {
  const db = createFakePersistence();
  const provided = <T>(contract: Contract<T>): T | undefined =>
    contract.name === PERSISTENCE.name
      ? boundaryCast<T>(db, "host")
      : contract.name === AUTHZ.name && authz !== null
        ? boundaryCast<T>(authz, "host")
        : undefined;
  const get = <T>(contract: Contract<T>): T => {
    const found = provided(contract);
    if (found === undefined) throw new Error(`no provider for "${contract.name}"`);
    return found;
  };
  return boundaryCast<AuthnMulti>(
    await module.setup(configSchema.parse({ minPasswordLength: 8 }), {
      get,
      find: provided,
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    }),
    "host",
  );
}

const notify = (instance: AuthnMulti, userId: string) =>
  runPipeline(
    pipeline,
    { trigger: { kind: "event", name: "workflow.missed" }, payload: { userId } },
    { modules: [{ module, instance }] },
  );

describe("authn/multi: authn.checkRecipient", () => {
  it("asks authz@1 with the current roles of the account and ends the run once it is deactivated or removed", async () => {
    const authn = await setUp();
    const user = async (username: string, roles: string[]) =>
      expectOk(await authn.createUser({ username, password: "long-enough", roles })).id;
    const [edda, finn] = [await user("edda", ["editor"]), await user("finn", ["viewer"])];
    expect((await notify(authn, edda)).result).toBeUndefined();
    expect(await notify(authn, finn)).toMatchObject({ status: 200, result: { skipped: "no-permission" } });
    expectOk(await authn.updateUser(finn, { roles: ["editor"] }));
    expect((await notify(authn, finn)).result).toBeUndefined();
    expectOk(await authn.setActive(edda, false));
    expect(await notify(authn, edda)).toMatchObject({ status: 200, result: { skipped: "no-account" } });
    expectOk(await authn.deleteUser(finn));
    expect(await notify(authn, finn)).toMatchObject({ status: 200, result: { skipped: "no-account" } });
  });

  it("does not start without a provider of authz@1", async () => {
    const authn = await setUp(null);
    await expect(async () => notify(authn, "u1")).rejects.toThrow("authz@1");
  });
});
