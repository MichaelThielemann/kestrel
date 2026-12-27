import { describe, expect, it } from "vitest";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { AttachContext, Deps, ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { hashPassword, USERS, type AuthnMulti } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const passwordHash = hashPassword("the first password");

async function setUp(db: Persistence, bootstrap?: { username: string; roles: string[] }): Promise<AuthnMulti> {
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== PERSISTENCE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(db, "host");
    },
    find: () => undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  return boundaryCast<AuthnMulti>(
    await module.setup(
      configSchema.parse({
        minPasswordLength: 8,
        ...(bootstrap === undefined ? {} : { bootstrap: { ...bootstrap, passwordHash } }),
      }),
      deps,
    ),
    "host",
  );
}

function warningsOf(instance: AuthnMulti): ModuleWarningInput[] {
  const reported: ModuleWarningInput[] = [];
  module.attach?.(
    instance,
    boundaryCast<AttachContext>(
      { describe: () => ({ pipelines: [] }), warn: (warning: ModuleWarningInput) => void reported.push(warning) },
      "host",
    ),
  );
  return reported;
}

describe("authn/multi creating the first account of the configuration", () => {
  it("stores its name and roles corrected and names the places in the configuration, not the account", async () => {
    const instance = await setUp(createFakePersistence(), { username: "ow\u0007ner ", roles: ["editor", " admin"] });
    expect(expectOk(await instance.listUsers())).toMatchObject([{ username: "owner", roles: ["editor", "admin"] }]);
    expect(expectOk(await instance.login({ username: "owner", password: "the first password" }))).not.toBeNull();
    const warnings = warningsOf(instance);
    expect(warnings).toEqual([
      {
        check: "bootstrap-corrected",
        message:
          "authn/multi: bootstrap.username, bootstrap.roles.1 of the configuration holds control characters, white space at its edges or letters outside Unicode NFC, so the first account is stored with the corrected form",
        hint: "write it in the corrected form in the configuration",
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain("owner");
  });

  it("says nothing about a name that is stored as it is written", async () => {
    expect(warningsOf(await setUp(createFakePersistence(), { username: "owner", roles: ["admin"] }))).toEqual([]);
  });

  it("stops the start when nothing is left of the name", async () => {
    await expect(setUp(createFakePersistence(), { username: "\u0007 ", roles: [] })).rejects.toThrow(
      "authn/multi: nothing is left of bootstrap.username without control characters and white space at its edges, so no first account can be created; set it to the name of the account",
    );
  });
});

describe("authn/multi comparing an account of an import with a stored one", () => {
  it("finds nothing to change between a name and its corrected form, unless the stored one is the uncorrected", async () => {
    const db = createFakePersistence();
    const instance = await setUp(db);
    const { id } = expectOk(
      await instance.createUser({ username: "Max", password: "the first password", roles: ["editor"] }),
    );
    const check = async (username: string, roles: string[]) =>
      expectOk(await instance.planImport({ id, username, roles, active: true })).status;
    expect(await check("Ma\u0007x", ["editor "])).toBe("unchanged");
    expectOk(await db.updateOne(USERS, id, { username: "Ma\u0007x", usernameKey: "ma\u0007x", roles: ["editor "] }));
    expect(await check("Ma\u0007x", ["editor "])).toBe("unchanged");
    expect(await check("Max", ["editor"])).toBe("changed");
  });
});
