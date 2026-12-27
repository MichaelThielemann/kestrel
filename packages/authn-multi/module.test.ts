import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AUTHN_STEP_KEYS,
  authnStepsContractTests,
  writesByStepOf,
} from "@michaelthielemann/kestrel-contracts/authn.steps.contract.test";
import { AUTHZ, type Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { AttachContext, Deps, ModuleWarningInput, StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createAuthnMulti, hashPassword, type AuthnMulti } from "./impl.ts";
import {
  ACCOUNT_HEADER,
  BACKGROUND_HEADER,
  OTHER_ACCOUNT_REASON,
} from "@michaelthielemann/kestrel-contracts/helpers/session";
import module, { configSchema } from "./module.ts";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";

authnStepsContractTests(async () => {
  const { instance } = await boot();
  const credentials = { username: "alice", password: "long-enough" };
  await runPipeline(
    definePipeline({ name: "createUser", steps: ["authn.createUser"] }),
    { body: credentials },
    { modules: [{ module, instance }] },
  );
  return {
    modules: [{ module, instance }],
    credentials,
    sessionTtlSeconds: 86400,
    writesByStep: writesByStepOf("authn", module.describe!(instance), AUTHN_STEP_KEYS),
  };
});

function makeDeps(db: ReturnType<typeof createFakePersistence>): Deps {
  const providers = new Map<string, unknown>([[PERSISTENCE.name, db]]);
  return {
    get<T>(contract: Contract<T>): T {
      if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
}

async function boot(): Promise<{ instance: AuthnMulti }> {
  const db = createFakePersistence();
  const instance = boundaryCast<AuthnMulti>(
    await module.setup(configSchema.parse({ minPasswordLength: 8 }), makeDeps(db)),
    "host",
  );
  return { instance };
}

describe("authn/multi setup", () => {
  it("hands deps.logger on, so a single admin account is warned about at boot", async () => {
    const db = createFakePersistence();
    const authz: Authz = {
      can: async (identity) => ok(Array.isArray(identity.claims.roles) && identity.claims.roles.includes("admin")),
    };
    const warnings: string[] = [];
    const deps: Deps = {
      ...makeDeps(db),
      find: <T>(contract: Contract<T>): T | undefined =>
        boundaryCast<T | undefined>(contract.name === AUTHZ.name ? authz : undefined, "host"),
      logger: { ...silentLogger, warn: (message) => void warnings.push(message) },
    };
    const config = configSchema.parse({ minPasswordLength: 8 });
    const first = boundaryCast<AuthnMulti>(await module.setup(config, { ...deps, logger: silentLogger }), "host");
    await first.createUser({ username: "admin", password: "long-enough", roles: ["admin"] });
    await module.setup(config, deps);
    expect(warnings).toHaveLength(1);
  });

  it("accepts recovery as { username, passwordHash } with a scrypt hash, keeps the hash secret, and applies it at setup", async () => {
    const passwordHash = hashPassword("the new password");
    expect(configSchema.safeParse({ recovery: { username: "owner", passwordHash } }).success).toBe(true);
    expect(configSchema.safeParse({ recovery: { username: "owner", passwordHash: "plain text" } }).success).toBe(false);
    expect(configSchema.safeParse({ recovery: { username: "", passwordHash } }).success).toBe(false);
    expect(configSchema.safeParse({ recovery: { username: "owner", passwordHash, role: "admin" } }).success).toBe(
      false,
    );
    expect(configSchema.safeParse({ recovery: { username: "owner", passwordHash, roles: ["admin"] } }).success).toBe(
      true,
    );
    expect(configSchema.shape.recovery.unwrap().shape.passwordHash.description).toBe("secret");

    const db = createFakePersistence();
    const first = boundaryCast<AuthnMulti>(
      await module.setup(configSchema.parse({ minPasswordLength: 8 }), makeDeps(db)),
      "host",
    );
    await first.createUser({ username: "owner", password: "the old password" });
    const warnings: string[] = [];
    const deps: Deps = { ...makeDeps(db), logger: { ...silentLogger, warn: (message) => void warnings.push(message) } };
    const instance = boundaryCast<AuthnMulti>(
      await module.setup(
        configSchema.parse({ minPasswordLength: 8, recovery: { username: "owner", passwordHash } }),
        deps,
      ),
      "host",
    );
    expect(await instance.login({ username: "owner", password: "the new password" })).toMatchObject({
      ok: true,
      value: { identity: { claims: { username: "owner" } } },
    });
    expect(warnings).toEqual(['authn/multi: recovery set a new password for account "owner" and ended its sessions']);

    const reported: ModuleWarningInput[] = [];
    module.attach?.(
      instance,
      boundaryCast<AttachContext>(
        { describe: () => ({ pipelines: [] }), warn: (warning: ModuleWarningInput) => void reported.push(warning) },
        "host",
      ),
    );
    expect(reported).toEqual([
      {
        check: "recovery-set",
        message:
          'authn/multi: recovery is set for account "owner", so anyone who can change the configuration can take over the account through it',
        hint: "remove recovery from the configuration once the account has signed in",
      },
    ]);
    expect(warnings).toHaveLength(1);
    module.attach?.(instance, boundaryCast<AttachContext>({ describe: () => ({ pipelines: [] }) }, "host"));
    expect(warnings[1]).toBe(reported[0]?.message);
  });

  it("reports no boot warning without recovery", async () => {
    const instance = boundaryCast<AuthnMulti>(
      await module.setup(configSchema.parse({ minPasswordLength: 8 }), makeDeps(createFakePersistence())),
      "host",
    );
    const reported: ModuleWarningInput[] = [];
    module.attach?.(
      instance,
      boundaryCast<AttachContext>(
        { describe: () => ({ pipelines: [] }), warn: (warning: ModuleWarningInput) => void reported.push(warning) },
        "host",
      ),
    );
    expect(reported).toEqual([]);
  });

  it("writes scrypt2 hashes unless hashFormat asks for the three-part format, and accepts a scrypt2 bootstrap hash", async () => {
    expect(configSchema.parse({}).hashFormat).toBe("scrypt2");
    expect(configSchema.parse({ hashFormat: "scrypt" }).hashFormat).toBe("scrypt");
    expect(configSchema.safeParse({ hashFormat: "bcrypt" }).success).toBe(false);
    const db = createFakePersistence();
    const bootstrap = { username: "admin", passwordHash: hashPassword("bootstrap-pw", { format: "scrypt2" }) };
    const instance = boundaryCast<AuthnMulti>(
      await module.setup(configSchema.parse({ hashFormat: "scrypt2", bootstrap }), makeDeps(db)),
      "host",
    );
    expect(await instance.login({ username: "admin", password: "bootstrap-pw" })).toMatchObject({
      ok: true,
      value: { identity: { claims: { username: "admin" } } },
    });
    expect((await instance.createUser({ username: "bob", password: "long-enough-pw" })).ok).toBe(true);
    const bob = await db.findOne<{ id: string; passwordHash: string }>("authn_users", { username: "bob" });
    expect(bob.ok && bob.value?.passwordHash.startsWith("scrypt2$16384$8$5$")).toBe(true);
  });
});

function problems(details: Record<string, unknown> | undefined): Array<{ path: string; message: string }> {
  return boundaryCast<{ problems: Array<{ path: string; message: string }> }>(details, "json").problems;
}

const loginPipeline = definePipeline({ name: "login", steps: ["authn.login"] });
const identifyPipeline = definePipeline({ name: "identify", steps: ["authn.identifyUser"] });
const requirePipeline = definePipeline({ name: "require", steps: ["authn.requireUser"] });
const loadIdentityPipeline = definePipeline({
  name: "loadIdentity",
  steps: ["authn.requireUser", "authn.loadIdentity"],
});
const logoutPipeline = definePipeline({ name: "logout", steps: ["authn.requireUser", "authn.logout"] });
const createUserPipeline = definePipeline({ name: "createUser", steps: ["authn.createUser"] });
const listUsersPipeline = definePipeline({ name: "listUsers", steps: ["authn.listUsers"] });
const getUserPipeline = definePipeline({ name: "getUser", steps: ["authn.getUser"] });
const setPasswordPipeline = definePipeline({ name: "setPassword", steps: ["authn.setPassword"] });
const changePasswordPipeline = definePipeline({
  name: "changePassword",
  steps: ["authn.requireUser", "authn.changePassword"],
});
const updateUserPipeline = definePipeline({ name: "updateUser", steps: ["authn.updateUser"] });
const deleteUserPipeline = definePipeline({ name: "deleteUser", steps: ["authn.requireUser", "authn.deleteUser"] });
const EXPOSE_VERIFIED_USER: Record<string, Step> = {
  "test.exposeVerifiedUser": async (ctx: Context) => ok({ ...ctx, result: ctx.verifiedUser ?? null }),
};
const verifyUserPipeline = definePipeline({
  name: "verifyUser",
  steps: ["authn.verifyUser:reassignTo", "test.exposeVerifiedUser"],
});
const verifyUserEventPipeline = definePipeline({
  name: "verifyUserEvent",
  steps: ["authn.verifyUser:result.reassignTo", "test.exposeVerifiedUser"],
});
const deleteUserAsAdminPipeline = definePipeline({ name: "deleteUserAsAdmin", steps: ["authn.deleteUser"] });
const deactivateUserPipeline = definePipeline({ name: "deactivateUser", steps: ["authn.deactivateUser"] });
const activateUserPipeline = definePipeline({ name: "activateUser", steps: ["authn.activateUser"] });
const requireAbsentUserPipeline = definePipeline({ name: "requireAbsentUser", steps: ["authn.requireAbsentUser"] });
const cleanupSessionsPipeline = definePipeline({ name: "cleanupSessions", steps: ["authn.cleanupSessions"] });

describe("authn/multi module steps via runPipeline", () => {
  it("createUser creates an account", async () => {
    const { instance } = await boot();
    const res = await runPipeline(
      createUserPipeline,
      { body: { username: "alice", password: "long-enough", roles: ["editor"] } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
    expect(boundaryCast<{ username: string }>(res.result, "json").username).toBe("alice");
  });

  it("login, identifyUser, requireUser, loadIdentity, changePassword and logout round-trip", async () => {
    const { instance } = await boot();
    const created = await runPipeline(
      createUserPipeline,
      { body: { username: "bob", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    expect(created.status).toBe(200);

    const loggedIn = await runPipeline(
      loginPipeline,
      { body: { username: "bob", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    expect(loggedIn.status).toBe(200);
    const token = boundaryCast<{ token: string }>(loggedIn.result, "json").token;
    const headers = { authorization: `Bearer ${token}` };

    const identified = await runPipeline(identifyPipeline, { headers }, { modules: [{ module, instance }] });
    expect(identified.status).toBe(200);

    const required = await runPipeline(requirePipeline, { headers }, { modules: [{ module, instance }] });
    expect(required.status).toBe(200);

    const loaded = await runPipeline(loadIdentityPipeline, { headers }, { modules: [{ module, instance }] });
    expect(loaded.status).toBe(200);
    expect(boundaryCast<{ id: string }>(loaded.result, "json").id).toBeTypeOf("string");

    const changed = await runPipeline(
      changePasswordPipeline,
      { headers, body: { currentPassword: "long-enough", newPassword: "even-longer" } },
      { modules: [{ module, instance }] },
    );
    expect(changed.status).toBe(200);

    const loggedOut = await runPipeline(logoutPipeline, { headers }, { modules: [{ module, instance }] });
    expect(loggedOut.status).toBe(200);
  });

  it("listUsers, getUser, setPassword, deactivateUser, activateUser and cleanupSessions", async () => {
    const { instance } = await boot();
    const created = await runPipeline(
      createUserPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const id = boundaryCast<{ id: string }>(created.result, "json").id;

    const listed = await runPipeline(listUsersPipeline, {}, { modules: [{ module, instance }] });
    expect(listed.status).toBe(200);
    expect(boundaryCast<unknown[]>(listed.result, "json").length).toBe(1);

    const got = await runPipeline(getUserPipeline, { params: { id } }, { modules: [{ module, instance }] });
    expect(got.status).toBe(200);
    expect(boundaryCast<{ id: string }>(got.result, "json").id).toBe(id);

    const passwordSet = await runPipeline(
      setPasswordPipeline,
      { params: { id }, body: { password: "brand-new-pass" } },
      { modules: [{ module, instance }] },
    );
    expect(passwordSet.status).toBe(200);

    const deactivated = await runPipeline(
      deactivateUserPipeline,
      { params: { id } },
      { modules: [{ module, instance }] },
    );
    expect(deactivated.status).toBe(200);

    const activated = await runPipeline(activateUserPipeline, { params: { id } }, { modules: [{ module, instance }] });
    expect(activated.status).toBe(200);

    const cleaned = await runPipeline(cleanupSessionsPipeline, {}, { modules: [{ module, instance }] });
    expect(cleaned.status).toBe(200);
    expect(boundaryCast<{ removed: number }>(cleaned.result, "json").removed).toBe(0);
  });

  it("updateUser renames a user and answers 409 for a name that is taken", async () => {
    const { instance } = await boot();
    const created = await runPipeline(
      createUserPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const id = boundaryCast<{ id: string }>(created.result, "json").id;
    await runPipeline(
      createUserPipeline,
      { body: { username: "dora", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );

    const renamed = await runPipeline(
      updateUserPipeline,
      { params: { id }, body: { username: "caro", roles: ["editor"] } },
      { modules: [{ module, instance }] },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.result).toMatchObject({ id, username: "caro", roles: ["editor"] });

    const taken = await runPipeline(
      updateUserPipeline,
      { params: { id }, body: { username: "dora" } },
      { modules: [{ module, instance }] },
    );
    expect(taken).toMatchObject({ status: 409, code: "CONFLICT" });

    const variant = await runPipeline(
      updateUserPipeline,
      { params: { id }, body: { username: "Dora" } },
      { modules: [{ module, instance }] },
    );
    expect(variant).toMatchObject({ status: 409, code: "CONFLICT" });
    const duplicate = await runPipeline(
      createUserPipeline,
      { body: { username: "DORA", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    expect(duplicate).toMatchObject({ status: 409, code: "CONFLICT" });

    const unknownField = await runPipeline(
      updateUserPipeline,
      { params: { id }, body: { email: "x@example.org" } },
      { modules: [{ module, instance }] },
    );
    expect(unknownField.status).toBe(400);
    expect(problems(unknownField.details)[0]?.path).toBe("$.email");
  });

  it("deleteUser removes a user but never the caller themselves", async () => {
    const { instance } = await boot();
    const created = await runPipeline(
      createUserPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const id = boundaryCast<{ id: string }>(created.result, "json").id;
    const loggedIn = await runPipeline(
      loginPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const headers = { authorization: `Bearer ${boundaryCast<{ token: string }>(loggedIn.result, "json").token}` };

    const self = await runPipeline(
      deleteUserPipeline,
      { params: { id }, headers },
      { modules: [{ module, instance }] },
    );
    expect(self).toMatchObject({ status: 400, code: "VALIDATION" });

    const other = await runPipeline(
      createUserPipeline,
      { body: { username: "dora", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const otherId = boundaryCast<{ id: string }>(other.result, "json").id;
    const deleted = await runPipeline(
      deleteUserPipeline,
      { params: { id: otherId }, headers },
      { modules: [{ module, instance }] },
    );
    expect(deleted.status).toBe(200);
    const gone = await runPipeline(getUserPipeline, { params: { id: otherId } }, { modules: [{ module, instance }] });
    expect(gone).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  it("deleteUser reports the deleted login name and the reassign target it resolved, and none without one", async () => {
    const { instance } = await boot();
    const carol = await runPipeline(
      createUserPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const carolId = boundaryCast<{ id: string }>(carol.result, "json").id;
    const dora = await runPipeline(
      createUserPipeline,
      { body: { username: "dora", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const doraId = boundaryCast<{ id: string }>(dora.result, "json").id;
    const erin = await runPipeline(
      createUserPipeline,
      { body: { username: "erin", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const erinId = boundaryCast<{ id: string }>(erin.result, "json").id;

    const reassigned = await runPipeline(
      deleteUserAsAdminPipeline,
      { params: { id: carolId }, body: { reassignTo: doraId } },
      { modules: [{ module, instance }] },
    );
    expect(reassigned.status).toBe(200);
    expect(reassigned.result).toEqual({ ok: true, username: "carol", reassignTo: { id: doraId, name: "dora" } });

    const anonymised = await runPipeline(
      deleteUserAsAdminPipeline,
      { params: { id: erinId } },
      { modules: [{ module, instance }] },
    );
    expect(anonymised.result).toEqual({ ok: true, username: "erin", reassignTo: null });
  });

  it("deleteUser keeps the user when the reassign target is unknown, inactive, themselves or not an id", async () => {
    const { instance } = await boot();
    const carol = await runPipeline(
      createUserPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const carolId = boundaryCast<{ id: string }>(carol.result, "json").id;
    const dora = await runPipeline(
      createUserPipeline,
      { body: { username: "dora", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const doraId = boundaryCast<{ id: string }>(dora.result, "json").id;
    await runPipeline(deactivateUserPipeline, { params: { id: doraId } }, { modules: [{ module, instance }] });

    const unknown = await runPipeline(
      deleteUserAsAdminPipeline,
      { params: { id: carolId }, body: { reassignTo: "nobody" } },
      { modules: [{ module, instance }] },
    );
    expect(unknown).toMatchObject({ status: 404, code: "NOT_FOUND" });

    const inactive = await runPipeline(
      deleteUserAsAdminPipeline,
      { params: { id: carolId }, body: { reassignTo: doraId } },
      { modules: [{ module, instance }] },
    );
    expect(inactive).toMatchObject({ status: 400, code: "VALIDATION" });

    const itself = await runPipeline(
      deleteUserAsAdminPipeline,
      { params: { id: carolId }, body: { reassignTo: carolId } },
      { modules: [{ module, instance }] },
    );
    expect(itself).toMatchObject({ status: 400, code: "VALIDATION" });

    const wrongType = await runPipeline(
      deleteUserAsAdminPipeline,
      { params: { id: carolId }, body: { reassignTo: 7 } },
      { modules: [{ module, instance }] },
    );
    expect(wrongType).toMatchObject({ status: 400, code: "VALIDATION" });

    expect(
      (await runPipeline(getUserPipeline, { params: { id: carolId } }, { modules: [{ module, instance }] })).status,
    ).toBe(200);
    provesObjectBinding("authn/multi", "deleteUser");
  });

  it("requireAbsentUser answers 409 CONFLICT for an active or a deactivated user and passes for a user id that names no user", async () => {
    const { instance } = await boot();
    const created = await runPipeline(
      createUserPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const id = boundaryCast<{ id: string }>(created.result, "json").id;

    const active = await runPipeline(
      requireAbsentUserPipeline,
      { params: { id } },
      { modules: [{ module, instance }] },
    );
    expect(active).toMatchObject({ status: 409, code: "CONFLICT" });

    await runPipeline(deactivateUserPipeline, { params: { id } }, { modules: [{ module, instance }] });
    const inactive = await runPipeline(
      requireAbsentUserPipeline,
      { params: { id } },
      { modules: [{ module, instance }] },
    );
    expect(inactive).toMatchObject({ status: 409, code: "CONFLICT" });

    await runPipeline(deleteUserAsAdminPipeline, { params: { id } }, { modules: [{ module, instance }] });
    const gone = await runPipeline(requireAbsentUserPipeline, { params: { id } }, { modules: [{ module, instance }] });
    expect(gone.status).toBe(200);

    const unknown = await runPipeline(
      requireAbsentUserPipeline,
      { params: { id: randomUUID() } },
      { modules: [{ module, instance }] },
    );
    expect(unknown.status).toBe(200);
  });

  it("requireAbsentUser refuses an id that is not a UUID with 400 VALIDATION", async () => {
    const { instance } = await boot();
    for (const id of ["never-existed", "mallory", "authn.login", "login", "", "1234"]) {
      const res = await runPipeline(requireAbsentUserPipeline, { params: { id } }, { modules: [{ module, instance }] });
      expect(res, id).toMatchObject({ status: 400, code: "VALIDATION" });
    }
  });

  function verify(pipeline: PipelineDefinition, body: Record<string, unknown>, instance: unknown) {
    return runPipeline(
      pipeline,
      { body },
      {
        modules: [{ module, instance }],
        steps: EXPOSE_VERIFIED_USER,
        writes: { "test.exposeVerifiedUser": ["result"] },
      },
    );
  }

  it("verifyUser:reassignTo writes the canonical name even when the payload names a different one, and null without a target", async () => {
    const { instance } = await boot();
    const created = await runPipeline(
      createUserPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const id = boundaryCast<{ id: string }>(created.result, "json").id;

    const named = await verify(verifyUserPipeline, { reassignTo: { id, name: "someone-else" } }, instance);
    expect(named.status).toBe(200);
    expect(named.result).toEqual({ id, name: "carol" });

    const bareId = await verify(verifyUserPipeline, { reassignTo: id }, instance);
    expect(bareId.status).toBe(200);
    expect(bareId.result).toEqual({ id, name: "carol" });

    const noTarget = await verify(verifyUserPipeline, {}, instance);
    expect(noTarget.status).toBe(200);
    expect(noTarget.result).toBeNull();
  });

  it("verifyUser:reassignTo rejects an unknown or inactive target, and a malformed reassignTo", async () => {
    const { instance } = await boot();
    const created = await runPipeline(
      createUserPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const id = boundaryCast<{ id: string }>(created.result, "json").id;
    await runPipeline(deactivateUserPipeline, { params: { id } }, { modules: [{ module, instance }] });

    const unknown = await verify(verifyUserPipeline, { reassignTo: "nobody" }, instance);
    expect(unknown).toMatchObject({ status: 404, code: "NOT_FOUND" });

    const inactive = await verify(verifyUserPipeline, { reassignTo: id }, instance);
    expect(inactive).toMatchObject({ status: 400, code: "VALIDATION" });

    const malformed = await verify(verifyUserPipeline, { reassignTo: 7 }, instance);
    expect(malformed).toMatchObject({ status: 400, code: "VALIDATION" });
  });

  it("verifyUser:result.reassignTo reads the shape an authn.deleteUser event hands over, and only that path", async () => {
    const { instance } = await boot();
    const created = await runPipeline(
      createUserPipeline,
      { body: { username: "carol", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const id = boundaryCast<{ id: string }>(created.result, "json").id;

    const handedOver = await verify(
      verifyUserEventPipeline,
      { result: { ok: true, reassignTo: { id, name: "someone-else" } } },
      instance,
    );
    expect(handedOver.status).toBe(200);
    expect(handedOver.result).toEqual({ id, name: "carol" });

    const noTarget = await verify(verifyUserEventPipeline, { result: { ok: true, reassignTo: null } }, instance);
    expect(noTarget.status).toBe(200);
    expect(noTarget.result).toBeNull();

    const topLevelIgnored = await verify(verifyUserEventPipeline, { reassignTo: id }, instance);
    expect(topLevelIgnored.status).toBe(200);
    expect(topLevelIgnored.result).toBeNull();
  });

  it("login answers 400 VALIDATION when a field has the wrong type", async () => {
    const { instance } = await boot();
    const res = await runPipeline(
      loginPipeline,
      { body: { username: ["a"], password: "x" } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    expect(problems(res.details)[0]?.path).toBe("$.username");
  });

  it("createUser answers 400 VALIDATION on an unexpected field (additionalProperties: false)", async () => {
    const { instance } = await boot();
    const res = await runPipeline(
      createUserPipeline,
      { body: { username: "dan", password: "long-enough", extra: true } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    expect(problems(res.details)[0]?.path).toBe("$.extra");
  });
});

describe("authn/multi: atomicSafe is pinned", () => {
  it("matches the shipped table", async () => {
    const { instance } = await boot();
    const describeMap = boundaryCast<Record<string, StepDescription | ((arg: string) => StepDescription)>>(
      module.describe!(instance),
      "host",
    );
    const expected: Record<string, boolean> = {
      verifyUser: true,
      requireAbsentUser: true,
      updateUser: true,
      deactivateUser: true,
      deleteUser: true,
      requireUser: false,
      loadIdentity: false,
      login: false,
      logout: false,
    };
    for (const [name, expect_] of Object.entries(expected)) {
      const description = describeMap[name];
      const resolved = typeof description === "function" ? description("x") : description;
      expect(resolved?.atomicSafe === true, `${name}.atomicSafe`).toBe(expect_);
    }
  });
});

describe("authn/multi idle limit through the steps", () => {
  const loadSessionPipeline = definePipeline({
    name: "loadSession",
    steps: ["authn.requireUser", "authn.loadSession"],
  });
  const identifyOnly = definePipeline({ name: "identify", steps: ["authn.identifyUser", "authn.loadIdentity"] });

  async function signedIn(
    idleTimeoutSeconds?: number,
  ): Promise<{ instance: AuthnMulti; token: string; clock: { t: number } }> {
    const clock = { t: 1_000_000 };
    const config = configSchema.parse({
      minPasswordLength: 8,
      ...(idleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds }),
    });
    const instance = await createAuthnMulti(config, createFakePersistence(), () => clock.t);
    await runPipeline(
      createUserPipeline,
      { body: { username: "bob", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    const loggedIn = await runPipeline(
      loginPipeline,
      { body: { username: "bob", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    return { instance, token: boundaryCast<{ token: string }>(loggedIn.result, "json").token, clock };
  }

  it("leaves the idle clock running for requireUser and identifyUser with the background header, and moves it on without", async () => {
    const { instance, token, clock } = await signedIn(900);
    const run = (pipeline: PipelineDefinition, headers: Record<string, string>) =>
      runPipeline(
        pipeline,
        { headers: { authorization: `Bearer ${token}`, ...headers } },
        { modules: [{ module, instance }] },
      );
    clock.t += 600_000;
    const quiet = await run(loadSessionPipeline, { [BACKGROUND_HEADER]: "1" });
    expect(quiet.status).toBe(200);
    expect(quiet.result).toEqual({ remainingSeconds: 85_800, idleTimeoutSeconds: 900, idleRemainingSeconds: 300 });
    expect((await run(identifyOnly, { [BACKGROUND_HEADER]: "1" })).status).toBe(200);
    const active = await run(loadSessionPipeline, {});
    expect(active.result).toEqual({ remainingSeconds: 85_800, idleTimeoutSeconds: 900, idleRemainingSeconds: 900 });
    clock.t += 901_000;
    expect((await run(loadSessionPipeline, { [BACKGROUND_HEADER]: "1" })).status).toBe(401);
    expect((await run(identifyOnly, {})).status).toBe(401);
  });

  it("treats an empty background header as an ordinary request", async () => {
    const { instance, token, clock } = await signedIn(900);
    clock.t += 600_000;
    const res = await runPipeline(
      loadSessionPipeline,
      { headers: { authorization: `Bearer ${token}`, [BACKGROUND_HEADER]: " " } },
      { modules: [{ module, instance }] },
    );
    expect(res.result).toEqual({ remainingSeconds: 85_800, idleTimeoutSeconds: 900, idleRemainingSeconds: 900 });
  });

  it("answers loadSession without an idle limit when none is configured, and 401 without a session", async () => {
    const { instance, token } = await signedIn();
    const res = await runPipeline(
      loadSessionPipeline,
      { headers: { authorization: `Bearer ${token}` } },
      { modules: [{ module, instance }] },
    );
    expect(res.result).toEqual({ remainingSeconds: 86_400, idleTimeoutSeconds: null, idleRemainingSeconds: null });
    const bare = await runPipeline(
      definePipeline({ name: "bare", steps: ["authn.loadSession"] }),
      {},
      { modules: [{ module, instance }] },
    );
    expect(bare.status).toBe(401);
  });

  it("leaves the idle clock running for a request refused for another account, and moves it on for the right one", async () => {
    const { instance, token, clock } = await signedIn(900);
    const run = (account: string) =>
      runPipeline(
        loadSessionPipeline,
        { headers: { authorization: `Bearer ${token}`, [ACCOUNT_HEADER]: account } },
        { modules: [{ module, instance }] },
      );
    const me = await runPipeline(
      loadIdentityPipeline,
      { headers: { authorization: `Bearer ${token}`, [BACKGROUND_HEADER]: "1" } },
      { modules: [{ module, instance }] },
    );
    const id = boundaryCast<{ id: string }>(me.result, "json").id;
    clock.t += 600_000;
    expect((await run("someone-else")).status).toBe(409);
    const quiet = await runPipeline(
      loadSessionPipeline,
      { headers: { authorization: `Bearer ${token}`, [BACKGROUND_HEADER]: "1" } },
      { modules: [{ module, instance }] },
    );
    expect(quiet.result).toMatchObject({ idleRemainingSeconds: 300 });
    expect((await run(id)).result).toMatchObject({ idleRemainingSeconds: 900 });
  });

  it("takes idleTimeoutSeconds only as a whole number of at least 120 and adds no default", () => {
    expect(configSchema.parse({}).idleTimeoutSeconds).toBeUndefined();
    expect(configSchema.parse({ idleTimeoutSeconds: 900 }).idleTimeoutSeconds).toBe(900);
    expect(() => configSchema.parse({ idleTimeoutSeconds: 119 })).toThrow();
    expect(() => configSchema.parse({ idleTimeoutSeconds: 900.5 })).toThrow();
  });
});

type ClaimsSchema = {
  properties: Record<string, { type: string; items?: { type: string } }>;
  required: string[];
  additionalProperties: boolean;
};

function declaredClaims(instance: unknown, step: "login" | "loadIdentity"): ClaimsSchema {
  const described = boundaryCast<
    Record<string, { output: { properties: Record<string, { properties?: { claims: ClaimsSchema } } & ClaimsSchema> } }>
  >(module.describe!(boundaryCast<never>(instance, "host")), "host");
  const output = described[step]?.output;
  if (!output) throw new Error(`${step} declares no output`);
  const claims =
    step === "login"
      ? output.properties.identity?.properties?.claims
      : boundaryCast<ClaimsSchema>(output.properties.claims, "host");
  if (!claims) throw new Error(`${step} declares no claims`);
  return claims;
}

function conforms(value: unknown, schema: { type: string; items?: { type: string } }): boolean {
  if (schema.type === "array") return Array.isArray(value) && value.every((item) => typeof item === schema.items?.type);
  return typeof value === schema.type;
}

function expectDeclared(claims: Record<string, unknown>, schema: ClaimsSchema): void {
  expect(Object.keys(claims).sort()).toEqual(Object.keys(schema.properties).sort());
  expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort());
  for (const [key, property] of Object.entries(schema.properties))
    expect(conforms(claims[key], property), key).toBe(true);
}

describe("authn/multi declared claims", () => {
  it("login and loadIdentity declare every claim the identity carries, and require each of them", async () => {
    const { instance } = await boot();
    await runPipeline(
      createUserPipeline,
      { body: { username: "bob", password: "long-enough", roles: ["editor"] } },
      { modules: [{ module, instance }] },
    );
    const loggedIn = await runPipeline(
      loginPipeline,
      { body: { username: "bob", password: "long-enough" } },
      { modules: [{ module, instance }] },
    );
    expect(loggedIn.status).toBe(200);
    const login = boundaryCast<{ token: string; identity: { claims: Record<string, unknown> } }>(
      loggedIn.result,
      "json",
    );
    expectDeclared(login.identity.claims, declaredClaims(instance, "login"));

    const loaded = await runPipeline(
      loadIdentityPipeline,
      { headers: { authorization: `Bearer ${login.token}` } },
      { modules: [{ module, instance }] },
    );
    expect(loaded.status).toBe(200);
    expectDeclared(
      boundaryCast<{ claims: Record<string, unknown> }>(loaded.result, "json").claims,
      declaredClaims(instance, "loadIdentity"),
    );
    expect(declaredClaims(instance, "loadIdentity")).toEqual(declaredClaims(instance, "login"));
  });
});

describe("authn/multi account named by the request", () => {
  it("refuses a read and a write once the session is another account's, without naming either in the answer or the log", async () => {
    const { instance } = await boot();
    const signIn = async (username: string) => {
      await runPipeline(
        createUserPipeline,
        { body: { username, password: "long-enough" } },
        { modules: [{ module, instance }] },
      );
      const loggedIn = await runPipeline(
        loginPipeline,
        { body: { username, password: "long-enough" } },
        { modules: [{ module, instance }] },
      );
      return boundaryCast<{ token: string; identity: { id: string } }>(loggedIn.result, "json");
    };
    const alice = await signIn("alice");
    const bob = await signIn("robert");
    const lines: string[] = [];
    const record = (message: string, data?: Record<string, unknown>): void =>
      void lines.push(`${message} ${JSON.stringify(data)}`);
    const logger = {
      step: (entry: unknown): void => void lines.push(JSON.stringify(entry)),
      info: record,
      warn: record,
      error: record,
    };
    for (const [pipeline, name] of [
      [identifyPipeline, "GET /me"],
      [requirePipeline, "PUT /me"],
    ] as const) {
      const run = (token: string) =>
        runPipeline(
          pipeline,
          {
            trigger: { kind: "http", name },
            headers: { authorization: `Bearer ${token}`, [ACCOUNT_HEADER]: alice.identity.id },
          },
          { modules: [{ module, instance }], logger },
        );
      expect((await run(alice.token)).status).toBe(200);
      const refused = await run(bob.token);
      expect(refused).toMatchObject({ status: 409, code: "CONFLICT", details: { reason: OTHER_ACCOUNT_REASON } });
      expect(lines.length).toBeGreaterThan(0);
      const seen = JSON.stringify(refused) + lines.join("\n");
      for (const secret of [alice.identity.id, bob.identity.id, "alice", "robert"]) expect(seen).not.toContain(secret);
    }
    const signedOut = await runPipeline(
      identifyPipeline,
      { headers: { [ACCOUNT_HEADER]: alice.identity.id } },
      { modules: [{ module, instance }] },
    );
    expect(signedOut.status).toBe(401);
  });
});
