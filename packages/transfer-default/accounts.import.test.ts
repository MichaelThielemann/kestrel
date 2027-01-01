import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import { USERS, USERS_SCHEMA, type User } from "@michaelthielemann/kestrel-authn-multi/impl";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import { createPersistenceSqlite, type PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import type { ReportEntry } from "./control.ts";
import { deriveTransferPipelines, moduleOfSteps, type TransferRoute } from "./derive.ts";
import module from "./module.ts";
import { ENTRIES, ENTRIES_SCHEMA, type EntryRow } from "./store.ts";

const CLARA = "0d0d0d0d-0000-4000-8000-00000000000d";
const AGAIN = "0e0e0e0e-0000-4000-8000-00000000000e";
const SINCE = "skipped: changed-since-check";
const SAME = "skipped: same-account";
const NOT_NOTED = "skipped: version-not-noted";

type Point = "beforeUpdate" | "afterUpdate" | "beforeSwitch" | "afterSwitch";
const at = new Map<Point, () => Promise<KestrelError | void>>();

function once(point: Point, act: () => Promise<KestrelError | void>): void {
  at.set(point, async () => {
    at.delete(point);
    return act();
  });
}

const blobstore = defineModule({
  name: "blobstore/test",
  provides: [BLOBSTORE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakeBlobstore();
  },
});

const site = defineModule({
  name: "test/site",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({
    as: async (ctx: Context) =>
      ok({ ...ctx, identity: { id: ctx.headers["x-user-id"] ?? "", claims: { roles: ["owner"] } } }),
    at: stepFactory((point: string) => async (ctx: Context) => {
      const refused = await at.get(boundaryCast<Point>(point, "host"))?.();
      return refused === undefined ? ok(ctx) : ctx.fail(refused);
    }),
  }),
  describe: () => ({
    as: { summary: "the caller named by the x-user-id header", reads: [], writes: ["identity"] },
    at: () => ({ summary: "runs what the test does at this point", reads: [], writes: [] }),
  }),
});

const SIGNED = ["authn.requireUser", "authz.requireRole", "authz.require:users.manage"];
const SAVE: PipelineDefinition[] = [
  definePipeline({ name: "createUser", steps: [...SIGNED, "authn.createUser"] }),
  definePipeline({
    name: "updateUser",
    steps: [...SIGNED, "test.at:beforeUpdate", { atomic: ["authn.updateUser"] }, "test.at:afterUpdate"],
  }),
  definePipeline({
    name: "activateUser",
    steps: [...SIGNED, "test.at:beforeSwitch", "authn.activateUser", "test.at:afterSwitch"],
  }),
  definePipeline({
    name: "deactivateUser",
    steps: [...SIGNED, "test.at:beforeSwitch", { atomic: ["authn.deactivateUser"] }, "test.at:afterSwitch"],
  }),
];
const ROUTES: TransferRoute[] = [
  { pipeline: "importUser", save: "createUser", kind: "user" },
  { pipeline: "importUpdateUser", save: "updateUser", kind: "updateUser" },
  { pipeline: "importActivateUser", save: "activateUser", kind: "activateUser" },
  { pipeline: "importDeactivateUser", save: "deactivateUser", kind: "deactivateUser" },
];
const LOOKUP = {
  moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }]),
};
const as = (step: string): PipelineDefinition["steps"] => ["test.as", step];
const JOBS: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  definePipeline({ name: "createUpload", steps: as("transfer.createUpload") }),
  definePipeline({ name: "uploadPart", steps: as("transfer.uploadPart") }),
  definePipeline({ name: "stage", steps: as("transfer.stage") }),
  definePipeline({ name: "checkTransfer", steps: as("transfer.check") }),
  definePipeline({ name: "confirmTransfer", steps: as("transfer.confirm") }),
  definePipeline({ name: "retryTransfer", steps: as("transfer.retry") }),
  definePipeline({ name: "readJob", steps: as("transfer.job") }),
  definePipeline({ name: "readReport", steps: as("transfer.report") }),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

let kestrel: Kestrel;
let other: PersistenceSqlite;
let owner = "";
let clara = "";

const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

async function ask(pipeline: string, input: object = {}): Promise<Record<string, unknown>> {
  const answer = await kestrel.run(pipeline, {
    trigger: { kind: "http", name: "test" },
    headers: { "x-user-id": owner },
    ...input,
  });
  if (answer.status !== 200) throw new Error(`${pipeline}: ${answer.status} ${JSON.stringify(answer)}`);
  return record(answer.result);
}

async function seed(username: string, roles: string[]): Promise<string> {
  const body = { username, password: "a long enough password", roles };
  const seeded = await kestrel.run("seedUser", { trigger: { kind: "event", name: "seed" }, body });
  expect(seeded.status).toBe(200);
  return String(record(seeded.result).id);
}

beforeEach(async () => {
  const file = join(tempDir("kestrel-import-accounts-"), "site.db");
  const derived = deriveTransferPipelines(SAVE, ROUTES, LOOKUP);
  expect(derived.refused).toEqual([]);
  kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "persistence", config: { file } },
        { use: "blobstore", config: {} },
        { use: "site", config: {} },
        { use: "authz", config: { roles: { owner: ["*"], admin: ["users.*"], editor: ["pages.*"] } } },
        { use: "authn", config: {} },
        { use: "inmemory", config: {} },
        { use: "queue", config: { pollMs: 5, relayMs: 0, backoffSeconds: [0] } },
        { use: "transfer", config: { routes: ROUTES, stuckAfterSeconds: 60 } },
      ],
      triggers: derived.triggers,
      http: null,
    },
    modules: {
      persistence: persistenceModule,
      blobstore,
      site,
      authz: authzModule,
      authn: authnModule,
      inmemory: eventsInmemory,
      queue: eventsQueue,
      transfer: module,
    },
    pipelines: [...SAVE, ...derived.pipelines, ...JOBS],
    logger: silentLogger,
  });
  await kestrel.start();
  other = createPersistenceSqlite({ file });
  expectOk(await other.ensureCollection(USERS, USERS_SCHEMA));
  expectOk(await other.ensureCollection(ENTRIES, ENTRIES_SCHEMA));
  owner = await seed("owner", ["owner"]);
  clara = await seed("clara", ["admin"]);
});

afterEach(async () => {
  at.clear();
  await kestrel.stop();
  other.close();
});

const stored = async (id = clara) => expectOk(await other.findOne<User>(USERS, { id }));
const change = async (patch: Partial<User>): Promise<void> => {
  expect(expectOk(await other.updateMany<User>(USERS, { id: clara }, patch))).toBe(1);
};

async function createAgain(id: string, roles: string[]): Promise<void> {
  const before = await stored();
  if (before === null) throw new Error("the account is gone");
  expectOk(await other.deleteMany(USERS, { id: clara }));
  expectOk(await other.createOne<User>(USERS, { ...before, id, roles, createdAt: before.createdAt + 1 }));
}

async function until(id: string, phase: string): Promise<void> {
  for (let round = 0; round < 400; round++) {
    await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
    await new Promise((resolve) => setTimeout(resolve, 2));
    if ((await ask("readJob", { params: { id } })).phase === phase) return;
  }
  throw new Error(`the job never reached ${phase}`);
}

async function outcomes(id: string): Promise<string[]> {
  const { items } = boundaryCast<{ items: ReportEntry[] }>(
    await ask("readReport", { params: { id }, query: { limit: "500" } }),
    "json",
  );
  return items.map(({ outcome, reason }) => (outcome === "skipped" ? `${outcome}: ${reason}` : String(outcome)));
}

interface FileUser {
  id?: string;
  username?: string;
  roles?: string[];
  active?: boolean;
}

async function checked(...given: FileUser[]) {
  const users = given.map((user) => ({ id: CLARA, username: "clara", roles: ["editor"], active: true, ...user }));
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: { users: { count: users.length } },
  };
  const data = new TextEncoder().encode(JSON.stringify({ manifest, content: {}, media: [], users }));
  const body = { size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
  const id = String((await ask("createUpload", { body })).id);
  const files = [{ field: "file", filename: "site.json", contentType: "application/json", data }];
  await ask("uploadPart", { params: { id }, payload: { part: "0" }, files });
  await ask("stage", { params: { id } });
  await ask("checkTransfer", { params: { id }, body: { mode: "migration" } });
  await until(id, "checked");
  const confirm = () => ask("confirmTransfer", { params: { id }, body: { conflictMode: "overwrite" } });
  return {
    id,
    confirm,
    start: async () => {
      await confirm();
      await until(id, "finished");
      return outcomes(id);
    },
    retry: async () => {
      await ask("retryTransfer", { params: { id } });
      await until(id, "finished");
      return outcomes(id);
    },
  };
}

describe("an import that overwrites a stored account", () => {
  it("writes its roles and then its active flag when nobody changed it after the check", async () => {
    await change({ active: false });
    const activated = await checked({ active: true });
    expect(await activated.start()).toEqual(["updated", "updated"]);
    expect(await stored()).toMatchObject({ roles: ["editor"], active: true });
    const deactivated = await checked({ roles: ["admin"], active: false });
    expect(await deactivated.start()).toEqual(["updated", "updated"]);
    expect(await stored()).toMatchObject({ roles: ["admin"], active: false });
  });

  it("takes a new password for no change, and keeps it", async () => {
    const job = await checked({});
    await change({ passwordHash: "set after the check" });
    expect(await job.start()).toEqual(["updated", "updated"]);
    expect(await stored()).toMatchObject({ roles: ["editor"], passwordHash: "set after the check" });
  });
});

describe("an account that somebody changes between the check and the start of an import", () => {
  it.each<[string, Partial<User>]>([
    ["lost a role", { roles: [] }],
    ["got a role", { roles: ["admin", "editor"] }],
    ["was deactivated", { active: false }],
    ["was renamed", { username: "clara-2", usernameKey: "clara-2" }],
  ])("keeps what is stored when it %s", async (_what, patch) => {
    const job = await checked({ roles: ["owner"], active: true });
    await change(patch);
    const before = await stored();
    expect(await job.start()).toEqual([SINCE, SINCE]);
    expect(await stored()).toEqual(before);
  });

  it("keeps the active flag too when the file would only deactivate it", async () => {
    const job = await checked({ roles: ["admin"], active: false });
    await change({ roles: ["editor"] });
    expect(await job.start()).toEqual([SINCE, SINCE]);
    expect(await stored()).toMatchObject({ roles: ["editor"], active: true });
  });

  it.each([
    ["another id", AGAIN],
    ["the same id", ""],
  ])("keeps what is stored when it was deleted and created again under its name with %s", async (_what, id) => {
    const job = await checked({ roles: ["owner"], active: true });
    const again = id === "" ? clara : id;
    await createAgain(again, ["admin"]);
    const before = await stored(again);
    expect(await job.start()).toEqual([SINCE, SINCE]);
    expect(await stored(again)).toEqual(before);
  });

  it("is not created again when it was deleted", async () => {
    const job = await checked({});
    expectOk(await other.deleteMany(USERS, { id: clara }));
    expect(await job.start()).toEqual([SINCE, SINCE]);
    expect(expectOk(await other.count(USERS, {}))).toBe(1);
  });

  it("is not replaced when it was created only after the check", async () => {
    expectOk(await other.deleteMany(USERS, { id: clara }));
    const job = await checked({ roles: ["owner"] });
    const id = await seed("clara", ["editor"]);
    const [entry] = await job.start();
    expect(entry).not.toMatch(/created|updated/);
    expect(await stored(id)).toMatchObject({ roles: ["editor"], active: true });
    expect(await stored(CLARA)).toBeNull();
  });
});

describe("two entries of a file that stand for the same stored account", () => {
  const both = () =>
    checked(
      { id: clara, username: "clara-by-id", roles: ["editor"], active: true },
      { id: AGAIN, username: "clara", roles: ["owner"], active: false },
    );

  it("change it once, and the other one names the import as the cause, not somebody else", async () => {
    const job = await both();
    expect([...(await job.start())].sort()).toEqual([SAME, SAME, "updated", "updated"]);
    const { roles, active } = (await stored()) ?? {};
    expect([
      [["editor"], true],
      [["owner"], false],
    ]).toContainEqual([roles, active]);
  });

  it("leave the one that failed out on transfer.retry once the other one has changed the account", async () => {
    const job = await both();
    once("beforeUpdate", async () => failure("INTERNAL", "the run broke"));
    const first = (await job.start()).slice(0, 2);
    const failed = first.findIndex((outcome) => outcome.startsWith("failed"));
    expect(first[1 - failed]).toBe("updated");
    const before = await stored();
    expect((await job.retry())[failed]).toBe(SAME);
    expect(await stored()).toEqual(before);
  });

  it("are both left alone as changed when somebody changed the account after the check", async () => {
    const job = await both();
    await change({ roles: [] });
    expect(await job.start()).toEqual([SINCE, SINCE, SINCE, SINCE]);
    expect(await stored()).toMatchObject({ roles: [], active: true });
  });
});

describe("an account that another process changes while the import runs", () => {
  it("keeps its roles when they change right before the write", async () => {
    const job = await checked({ roles: ["owner"] });
    once("beforeUpdate", () => change({ roles: ["editor"] }));
    expect(await job.start()).toEqual([SINCE, SINCE]);
    expect(await stored()).toMatchObject({ roles: ["editor"], active: true });
  });

  it.each(["afterUpdate", "beforeSwitch"] as const)(
    "is not activated when it is deactivated between its two entries (%s)",
    async (point) => {
      const job = await checked({ active: true, roles: ["editor"] });
      once(point, () => change({ active: false }));
      expect(await job.start()).toEqual(["updated", SINCE]);
      expect(await stored()).toMatchObject({ roles: ["editor"], active: false });
    },
  );

  it.each([true, false])(
    "keeps its active flag when a role is taken away between its two entries, with active %s in the file",
    async (active) => {
      await change({ active: !active });
      const job = await checked({ active, roles: ["editor", "admin"] });
      once("beforeSwitch", () => change({ roles: [] }));
      expect(await job.start()).toEqual(["updated", SINCE]);
      expect(await stored()).toMatchObject({ roles: [], active: !active });
    },
  );
});

describe("a repeated run of an import that overwrites an account", () => {
  const lost = async () => failure("TRANSIENT", "the answer was lost");
  const broken = async () => failure("INTERNAL", "the run broke");

  it("goes on when only its own write is stored", async () => {
    await change({ active: false });
    const job = await checked({});
    once("afterUpdate", lost);
    once("afterSwitch", lost);
    expect(await job.start()).toEqual(["updated", "updated"]);
    expect(await stored()).toMatchObject({ roles: ["editor"], active: true });
  });

  it("does not give a role back that was taken away after its own write", async () => {
    const job = await checked({ roles: ["owner"] });
    once("afterUpdate", async () => {
      await change({ roles: [] });
      return lost();
    });
    expect(await job.start()).toEqual([SINCE, SINCE]);
    expect(await stored()).toMatchObject({ roles: [] });
  });

  it("does not take the state of the check for its own when somebody put it back after its write", async () => {
    const job = await checked({ roles: ["owner"] });
    once("afterUpdate", async () => {
      await change({ roles: ["admin"] });
      return lost();
    });
    expect(await job.start()).toEqual([SINCE, SINCE]);
    expect(await stored()).toMatchObject({ roles: ["admin"] });
  });

  it("does not activate an account again that was deactivated after its own write", async () => {
    await change({ active: false });
    const job = await checked({});
    once("afterSwitch", async () => {
      await change({ active: false });
      return lost();
    });
    expect(await job.start()).toEqual(["updated", SINCE]);
    expect(await stored()).toMatchObject({ active: false });
  });

  it.each<[string, Partial<User>, string, string[]]>([
    ["writes an account nobody changed meanwhile", {}, "updated", ["owner"]],
    ["leaves one alone that lost a role meanwhile", { roles: [] }, SINCE, []],
  ])("by transfer.retry %s", async (_what, patch, outcome, roles) => {
    const job = await checked({ roles: ["owner"] });
    once("beforeUpdate", broken);
    expect((await job.start())[0]).toMatch(/^failed/);
    if (patch.roles !== undefined) await change(patch);
    expect((await job.retry())[0]).toBe(outcome);
    expect(await stored()).toMatchObject({ roles });
  });

  it("writes nothing when another run took its entry over", async () => {
    const job = await checked({ roles: ["owner"] });
    const reached = vi.fn();
    once("beforeUpdate", async () => {
      expectOk(await other.updateMany<EntryRow>(ENTRIES, { jobId: job.id, area: "users" }, { runId: "another run" }));
      reached();
    });
    once("afterUpdate", async () => void reached());
    await job.confirm();
    await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reached).toHaveBeenCalledTimes(1);
    expect(await stored()).toMatchObject({ roles: ["admin"] });
  });
});

describe("a job whose check noted no state of the account", () => {
  const forget = async (): Promise<void> =>
    void expectOk(await other.updateMany<EntryRow>(ENTRIES, {}, { accountState: null }));

  it("changes no stored account, and names that as the cause at both entries", async () => {
    const job = await checked({ roles: ["owner"], active: false });
    await forget();
    expect(await job.start()).toEqual([NOT_NOTED, NOT_NOTED]);
    expect(await stored()).toMatchObject({ roles: ["admin"], active: true });
  });

  it("does not switch the active flag either when its roles are written already", async () => {
    const job = await checked({ active: false });
    once("afterUpdate", forget);
    expect(await job.start()).toEqual(["updated", NOT_NOTED]);
    expect(await stored()).toMatchObject({ roles: ["editor"], active: true });
  });
});
