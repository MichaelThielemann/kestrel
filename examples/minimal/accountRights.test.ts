import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, silentLogger, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import authn from "@michaelthielemann/kestrel-authn-multi";
import authz from "@michaelthielemann/kestrel-authz-roles";
import content from "@michaelthielemann/kestrel-content-default";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import workflow from "@michaelthielemann/kestrel-workflow-default";
import mfa from "../../packages/mfa-totp/module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const PASSWORD = "a-long-enough-password";
const TAKEN_OVER = "a-password-somebody-else-chose";
const SIGNED = ["authn.requireUser", "authz.requireRole"];
const MAY = [...SIGNED, "authz.require:users.write"];
const KEEP = [...MAY, "authz.keepFields:users"];
const CUT = "authz.fields:users?shape=item";

const ROLES = {
  owner: ["*"],
  keeper: ["users.write", "pages.*"],
  halfSighted: ["users.write", "pages.*"],
  probe: ["users.write"],
  manager: ["users.write"],
  editor: ["pages.*"],
  reader: ["pages.read"],
  lookalike: ["users.write", "pages.read", "pages.write"],
};
const FIELDS = { probe: { users: ["id", "username"] }, halfSighted: { pages: ["id", "title"] } };

const ROUTES: Array<[string, string, PipelineDefinition["steps"]]> = [
  ["POST /login", "login", ["authn.login", "mfa.check"]],
  ["GET /me", "me", ["authn.requireUser", "authn.loadIdentity"]],
  [
    "GET /pages/:id",
    "readPage",
    [...SIGNED, "authz.require:pages.read", "content.get:pages", "authz.fields:pages?shape=item"],
  ],
  ["GET /roles", "listRoles", [...MAY, "authz.listRoles"]],
  ["GET /users", "listUsers", [...MAY, "authn.listUsers", "authz.fields:users?shape=array"]],
  ["GET /users/:id", "getUser", [...MAY, "authn.getUser", CUT]],
  ["POST /users", "createUser", [...KEEP, "authn.createUser", CUT]],
  ["PATCH /users/:id", "updateUser", [...KEEP, { atomic: ["authn.updateUser"] }, CUT]],
  ["DELETE /users/:id", "deleteUser", [...MAY, { atomic: ["authn.deleteUser"] }]],
  ["PUT /users/:id/password", "setPassword", [...MAY, "authn.setPassword"]],
  ["POST /users/:id/deactivate", "deactivateUser", [...MAY, { atomic: ["authn.deactivateUser"] }]],
  ["POST /users/:id/activate", "activateUser", [...MAY, "authn.activateUser"]],
  ["DELETE /users/:id/sessions", "endSessions", [...MAY, "authn.endSessions"]],
  ["DELETE /users/:id/factor", "resetFactor", [...MAY, "mfa.reset"]],
  ["POST /users/:id/factor/forget", "forgetFactor", [...MAY, "mfa.forget"]],
  [
    "POST /users/:id/actor",
    "reassignActor",
    [...MAY, "authn.requireAbsentUser", "authn.verifyUser:reassignTo", "workflow.reassignActor"],
  ],
  ["POST /import/users/:id", "importUser", [...KEEP, "authn.importUser", CUT]],
  ["POST /import/users/:id/plan", "planImport", [...KEEP, "authn.planImport"]],
  ["GET /sessions", "listSessions", [...SIGNED, "authn.listSessions"]],
  ["DELETE /sessions/:id", "endSession", [...SIGNED, "authn.endSession"]],
  ["POST /sign-up", "signUp", ["authn.createUser", "authz.fields:signUps?shape=item"]],
];

type Json = Record<string, unknown>;
interface Answer {
  status: number;
  body: Json;
}

const dir = tempDir("kestrel-account-rights-");
let kestrel: Kestrel;
let base = "";
let names = 0;
const tokens = new Map<string, string>();
const ids = new Map<string, string>();

async function send(who: string | undefined, route: string, body?: Json): Promise<Answer> {
  const [method = "GET", path = "/"] = route.split(" ");
  const token = who === undefined ? undefined : tokens.get(who);
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: boundaryCast<Json>(await response.json(), "json") };
}

const login = (username: string, password = PASSWORD) => send(undefined, "POST /login", { username, password });

async function account(role: string | undefined): Promise<{ id: string; username: string; token: string }> {
  const username = `${role ?? "nobody"}-${(names += 1)}`;
  const created = await send("owner", "POST /users", {
    username,
    password: PASSWORD,
    roles: role === undefined ? [] : [role],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const token = String((await login(username)).body.token);
  tokens.set(username, token);
  ids.set(username, String(created.body.id));
  return { id: String(created.body.id), username, token };
}

beforeAll(async () => {
  const modules: Array<[string, ModuleDefinition, Json]> = [
    ["store", persistence, { file: join(dir, "site.db") }],
    [
      "content",
      content,
      {
        types: {
          pages: {
            kind: "multi",
            fields: {
              title: { type: "text" },
              note: { type: "text" },
              status: { type: "enum", options: ["draft", "published"] },
            },
          },
        },
        locales: ["en"],
        defaultLocale: "en",
      },
    ],
    ["workflow", workflow, { collections: { pages: "default" } }],
    [
      "authz",
      authz,
      {
        roles: ROLES,
        fields: FIELDS,
        anonymousFields: { signUps: ["id"] },
        publicWrites: ["login", "signUp"],
        permissionlessPipelines: ["me", "listSessions", "endSession"],
      },
    ],
    [
      "authn",
      authn,
      {
        adminPermission: "users.write",
        bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["owner"] },
      },
    ],
    ["mfa", mfa, { secretKey: "ab".repeat(32), enforce: "none" }],
  ];
  kestrel = await boot({
    config: {
      modules: modules.map(([use, , config]) => ({ use, config })),
      triggers: ROUTES.map(([http, pipeline]) => ({ http, pipeline })),
      http: { port: 0, host: "127.0.0.1" },
    },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: ROUTES.map(([, name, steps]) => definePipeline({ name, steps })),
    logger: silentLogger,
  });
  base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
  const owner = await login("owner");
  tokens.set("owner", String(owner.body.token));
  ids.set("owner", String((await send("owner", "GET /me")).body.id));
  for (const role of Object.keys(ROLES)) if (role !== "owner") tokens.set(role, (await account(role)).token);
});

afterAll(async () => {
  await kestrel?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const BEYOND = { status: 403, body: { code: "FORBIDDEN", details: { reason: "account-beyond-rights" } } };
const beyondRole = (...roles: string[]) => ({
  status: 403,
  body: { code: "FORBIDDEN", details: { reason: "role-beyond-rights", roles } },
});

const CHANGES: Array<[string, (id: string) => string, (() => Json)?]> = [
  ["a password", (id) => `PUT /users/${id}/password`, () => ({ password: TAKEN_OVER })],
  ["a new name", (id) => `PATCH /users/${id}`, () => ({ username: `renamed-${randomUUID()}` })],
  ["other roles", (id) => `PATCH /users/${id}`, () => ({ roles: [] })],
  ["ended sessions", (id) => `DELETE /users/${id}/sessions`],
  ["a reset second factor", (id) => `DELETE /users/${id}/factor`],
  ["a forgotten second factor", (id) => `POST /users/${id}/factor/forget`],
  ["a deactivation", (id) => `POST /users/${id}/deactivate`],
  ["an activation", (id) => `POST /users/${id}/activate`],
  ["a deletion", (id) => `DELETE /users/${id}`],
];

describe("an account that manages users", () => {
  it("cannot sign in as an administrator by setting the password of one", async () => {
    const owner = await account("owner");
    expect((await send("probe", "GET /users")).body).toContainEqual({ id: owner.id, username: owner.username });
    const set = await send("probe", `PUT /users/${owner.id}/password`, { password: TAKEN_OVER });
    expect(set).toMatchObject(BEYOND);
    expect((await login(owner.username, TAKEN_OVER)).status).toBe(401);
    expect((await login(owner.username)).status).toBe(200);
  });

  it.each(CHANGES)(
    "is refused %s of an account with rights it does not have, and tells nothing of them",
    async (_what, route, body) => {
      const owner = await account("owner");
      const before = await send("owner", `GET /users/${owner.id}`);
      const answer = await send("manager", route(owner.id), body?.());
      expect(answer).toMatchObject(BEYOND);
      expect(JSON.stringify(answer.body)).not.toMatch(/owner|\*/);
      expect(await send("owner", `GET /users/${owner.id}`)).toEqual(before);
      expect((await send(owner.username, "GET /me")).status).toBe(200);
    },
  );

  it.each(CHANGES)("gives %s to an account whose rights it has, also by a wildcard", async (_what, route, body) => {
    for (const role of [undefined, "reader", "editor", "keeper"]) {
      const { id } = await account(role);
      expect((await send("keeper", route(id), body?.())).status, role).toBe(200);
    }
    expect((await send("owner", route((await account("owner")).id), body?.())).status).toBe(200);
  });

  it("needs the wildcard itself, not every right it stands for today", async () => {
    const editor = await account("editor");
    expect(await send("lookalike", `PUT /users/${editor.id}/password`, { password: TAKEN_OVER })).toMatchObject(BEYOND);
    expect(
      (await send("lookalike", `PUT /users/${(await account("reader")).id}/password`, { password: TAKEN_OVER })).status,
    ).toBe(200);
  });

  it("needs to see the fields the account sees, but not of an entry the account does not reach", async () => {
    expect(
      await send("halfSighted", `PUT /users/${(await account("editor")).id}/password`, { password: TAKEN_OVER }),
    ).toMatchObject(BEYOND);
    expect(
      (await send("halfSighted", `PUT /users/${(await account("halfSighted")).id}/password`, { password: TAKEN_OVER }))
        .status,
    ).toBe(200);
    expect(
      (await send("probe", `PUT /users/${(await account(undefined)).id}/password`, { password: TAKEN_OVER })).status,
    ).toBe(200);
  });

  it("answers an unknown account as before", async () => {
    for (const [, route, body] of CHANGES.slice(0, 2))
      expect((await send("manager", route(randomUUID()), body?.())).status).toBe(404);
  });

  it.each([
    ["POST /users", (): Json => ({ username: `new-${randomUUID()}`, password: PASSWORD })],
    ["POST /import/users/:id", (): Json => ({ username: `new-${randomUUID()}` })],
    ["POST /import/users/:id/plan", (): Json => ({ username: `new-${randomUUID()}` })],
  ])("grants by %s only roles whose rights it has", async (route, entry) => {
    const path = () => route.replace(":id", randomUUID());
    expect(await send("keeper", path(), { ...entry(), roles: ["editor", "owner"] })).toMatchObject(beyondRole("owner"));
    expect((await send("keeper", path(), { ...entry(), roles: ["editor", "reader"] })).status).toBe(200);
    expect((await send("manager", path(), entry())).status).toBe(200);
  });

  it("grants none of them to an account it may change, itself included", async () => {
    const reader = await account("reader");
    expect(await send("keeper", `PATCH /users/${reader.id}`, { roles: ["owner"] })).toMatchObject(beyondRole("owner"));
    const keeper = await account("keeper");
    expect(await send(keeper.username, `PATCH /users/${keeper.id}`, { roles: ["keeper", "owner"] })).toMatchObject(
      beyondRole("owner"),
    );
    expect((await send(keeper.username, `PATCH /users/${keeper.id}`, { username: `own-${randomUUID()}` })).status).toBe(
      200,
    );
  });

  it("sees and ends only sessions of its own", async () => {
    const owner = await account("owner");
    const handle = String(boundaryCast<Json[]>((await send(owner.username, "GET /sessions")).body, "json")[0]?.id);
    expect(JSON.stringify((await send("manager", "GET /sessions")).body)).not.toContain(handle);
    expect((await send("manager", `DELETE /sessions/${handle}`)).status).toBe(404);
    expect((await send(owner.username, "GET /me")).status).toBe(200);
  });

  it("does not replace an account in the history of the workflow while it exists", async () => {
    const { id } = await account("owner");
    expect((await send("manager", `POST /users/${id}/actor`, { reassignTo: null })).status).toBe(409);
    expect((await send("manager", `POST /users/${randomUUID()}/actor`, { reassignTo: null })).status).toBe(200);
  });

  it("learns per account and per role what the server takes from it", async () => {
    const owner = await account("owner");
    const editor = await account("editor");
    const listed = boundaryCast<Json[]>((await send("keeper", "GET /users")).body, "json");
    expect(listed.find((user) => user.id === owner.id)).toMatchObject({ _changeable: false });
    expect(listed.find((user) => user.id === editor.id)).toMatchObject({ _changeable: true });
    expect((await send("keeper", `GET /users/${owner.id}`)).body).toMatchObject({ _changeable: false });
    expect((await send("keeper", "GET /roles")).body).toMatchObject({
      roles: Object.keys(ROLES),
      grantableRoles: Object.keys(ROLES).filter((role) => role !== "owner"),
    });
  });
});

describe("a caller without an identity", () => {
  it("creates an account without a role, and none with rights it does not have", async () => {
    expect(
      await send(undefined, "POST /sign-up", { username: `new-${randomUUID()}`, password: PASSWORD, roles: ["owner"] }),
    ).toMatchObject(beyondRole("owner"));
    expect(
      (await send(undefined, "POST /sign-up", { username: `new-${randomUUID()}`, password: PASSWORD })).status,
    ).toBe(200);
  });
});
