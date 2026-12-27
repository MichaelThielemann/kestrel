import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, KestrelBootError } from "@michaelthielemann/kestrel";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step, StepFactory } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module, { configSchema, MAX_IDS } from "./module.ts";

function depsWith(db: ReturnType<typeof createFakePersistence>): Deps {
  return {
    get<T>(contract: Contract<T>): T {
      if (contract.name !== PERSISTENCE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(db, "host");
    },
    find: () => undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
}

async function setup(config: Record<string, unknown> = {}) {
  const instance = await module.setup(
    configSchema.parse({ types: ["transfer.finished", "account.updated"], ...config }),
    depsWith(createFakePersistence()),
  );
  return {
    instance,
    run: (pipeline: Parameters<typeof runPipeline>[0], input: Partial<Parameters<typeof runPipeline>[1]>) =>
      runPipeline(pipeline, input, { modules: [{ module, instance }], steps: AS, writes: WRITES }),
  };
}

const AS: Record<string, Step | StepFactory> = {
  "test.as": async (ctx: Context) => {
    const id = ctx.headers["x-test-user"];
    return ok(id === undefined ? ctx : { ...ctx, identity: { id, claims: {} } });
  },
};
const WRITES = { "test.as": ["identity?"] };

const list = definePipeline({ name: "list", steps: ["test.as", "inbox.list"] });
const unread = definePipeline({ name: "unread", steps: ["test.as", "inbox.unread"] });
const markRead = definePipeline({ name: "markRead", steps: ["test.as", "inbox.markRead"] });
const remove = definePipeline({ name: "remove", steps: ["test.as", "inbox.remove"] });
const removeUser = definePipeline({ name: "removeUser", steps: ["inbox.removeUser"] });
const prune = definePipeline({ name: "prune", steps: ["inbox.prune"] });
const finished = definePipeline({
  name: "finished",
  steps: ["inbox.deliver:transfer.finished?to=userId&params=kind,jobId,failed"],
});
const updated = definePipeline({ name: "updated", steps: ["inbox.deliver:account.updated?to=id&unlessActor=true"] });

function as(user: string, payload: Record<string, unknown> = {}) {
  return { headers: { "x-test-user": user }, payload };
}

function event(name: string, payload: Record<string, unknown>) {
  return { trigger: { kind: "event" as const, name }, payload };
}

async function messagesOf(
  run: Awaited<ReturnType<typeof setup>>["run"],
  user: string,
): Promise<Array<{ id: string; type: string; params: Record<string, unknown>; read: boolean }>> {
  const result = await run(list, as(user));
  if (
    typeof result.result !== "object" ||
    result.result === null ||
    !("items" in result.result) ||
    !Array.isArray(result.result.items)
  )
    throw new Error("no list");
  return boundaryCast<Array<{ id: string; type: string; params: Record<string, unknown>; read: boolean }>>(
    result.result.items,
    "json",
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("inbox/default deliver", () => {
  it("stores the type and only the listed parameters for the recipient", async () => {
    const { run } = await setup();
    const sent = await run(
      finished,
      event("transfer.finished", {
        eventId: "e1",
        jobId: "j1",
        userId: "u1",
        kind: "import",
        failed: 2,
        counts: { content: { created: 4 } },
        identity: { id: "someone" },
        ip: "10.0.0.1",
      }),
    );
    expect(sent).toMatchObject({ status: 200, result: { delivered: "stored" } });
    const [message] = await messagesOf(run, "u1");
    expect(message).toMatchObject({ type: "transfer.finished", read: false });
    expect(message?.params).toEqual({ kind: "import", jobId: "j1", failed: 2 });
    expect(Object.keys(message ?? {}).sort()).toEqual(["createdAt", "id", "params", "read", "type"]);
    expect(await messagesOf(run, "u2")).toEqual([]);
  });

  it("leaves out a parameter that is nested, too long, or missing", async () => {
    const { run } = await setup();
    await run(
      finished,
      event("transfer.finished", { eventId: "e1", userId: "u1", kind: { nested: true }, jobId: "x".repeat(257) }),
    );
    const [message] = await messagesOf(run, "u1");
    expect(message?.params).toEqual({});
  });

  it("counts a character of a parameter outside the first 65536 once", async () => {
    const { run } = await setup();
    const kept = "\u{1F600}".repeat(256);
    await run(finished, event("transfer.finished", { eventId: "e1", userId: "u1", kind: kept, jobId: `${kept}x` }));
    expect((await messagesOf(run, "u1"))[0]?.params).toEqual({ kind: kept });
  });

  it("reads a parameter through a dotted path", async () => {
    const { run } = await setup();
    const nested = definePipeline({
      name: "nested",
      steps: ["inbox.deliver:account.updated?to=id&params=counts.failed"],
    });
    await run(nested, event("user.updated", { eventId: "e1", id: "u1", counts: { failed: 3 } }));
    expect((await messagesOf(run, "u1"))[0]?.params).toEqual({ "counts.failed": 3 });
  });

  it("stores nothing when the actor is the recipient, and stores it for another actor or none", async () => {
    const { run } = await setup();
    expect(
      await run(updated, event("user.updated", { eventId: "e1", id: "u1", identity: { id: "u1", claims: {} } })),
    ).toMatchObject({ result: { delivered: "skipped", reason: "actor" } });
    expect(await messagesOf(run, "u1")).toEqual([]);
    await run(updated, event("user.updated", { eventId: "e2", id: "u1", identity: { id: "admin", claims: {} } }));
    await run(updated, event("user.updated", { eventId: "e3", id: "u1", identity: null }));
    expect(await messagesOf(run, "u1")).toHaveLength(2);
  });

  it("refuses a run no event started and names that in describe().errors", async () => {
    const { run, instance } = await setup();
    expect(
      await run(finished, { params: { userId: "u1" }, payload: { userId: "u1", eventId: "e1", kind: "import" } }),
    ).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(await messagesOf(run, "u1")).toEqual([]);
    const deliver = module.describe?.(instance).deliver;
    expect(typeof deliver === "function" ? deliver("transfer.finished?to=userId").errors?.[400] : undefined).toContain(
      "a run no event started",
    );
  });

  it("skips an event without a recipient and refuses one without an event id", async () => {
    const { run } = await setup();
    expect(await run(finished, event("transfer.finished", { eventId: "e1", kind: "import" }))).toMatchObject({
      result: { delivered: "skipped", reason: "no-recipient" },
    });
    expect(await run(finished, event("transfer.finished", { userId: "u1" }))).toMatchObject({
      status: 400,
      code: "VALIDATION",
    });
  });

  it("stores a redelivered event once", async () => {
    const { run } = await setup();
    const payload = { eventId: "e1", userId: "u1", kind: "export", jobId: "j1" };
    expect(await run(finished, event("transfer.finished", payload))).toMatchObject({ result: { delivered: "stored" } });
    expect(await run(finished, event("transfer.finished", payload))).toMatchObject({
      result: { delivered: "duplicate" },
    });
    expect(await messagesOf(run, "u1")).toHaveLength(1);
  });

  it("keeps at most maxPerUser messages and drops the oldest", async () => {
    vi.useFakeTimers();
    const { run } = await setup({ maxPerUser: 2 });
    for (const n of [1, 2, 3]) {
      vi.advanceTimersByTime(1000);
      await run(finished, event("transfer.finished", { eventId: `e${n}`, userId: "u1", jobId: `j${n}` }));
    }
    expect((await messagesOf(run, "u1")).map((message) => message.params.jobId)).toEqual(["j3", "j2"]);
  });

  it("expires a message after retentionDays", async () => {
    vi.useFakeTimers();
    const { run } = await setup({ retentionDays: 1 });
    await run(finished, event("transfer.finished", { eventId: "e1", userId: "u1" }));
    vi.advanceTimersByTime(86_399_000);
    expect(await messagesOf(run, "u1")).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(await messagesOf(run, "u1")).toHaveLength(0);
    expect(await run(prune, {})).toMatchObject({ result: { removed: 1 } });
  });
});

describe("inbox/default wiring", () => {
  async function steps() {
    const { instance } = await setup();
    const factory = module.steps?.(instance).deliver;
    return (arg: string) => () => Reflect.apply(factory ?? (() => undefined), undefined, [arg]);
  }

  it.each([
    ["an unknown type", "other.type?to=id", /not in the module's types/],
    ["no recipient", "account.updated", /"to" names the member/],
    ["a recipient under identity", "account.updated?to=identity.id", /says who raised the event/],
    ["a parameter under ip", "account.updated?to=id&params=ip", /says who raised the event/],
    ["a parameter under params", "account.updated?to=id&params=params.id", /says who raised the event/],
    ["a path that is no member name", "account.updated?to=a-b", /not a path/],
    ["a parameter twice", "account.updated?to=id&params=a,a", /twice/],
    ["an unknown argument", "account.updated?to=id&text=hello", /unknown argument "text"/],
    ["a non-boolean unlessActor", "account.updated?to=id&unlessActor=yes", /true or false/],
  ])("refuses %s at boot", async (_label, arg, message) => {
    const wire = await steps();
    expect(wire(arg)).toThrow(message);
  });

  const persistence = defineModule({
    name: "persistence/fake",
    provides: [PERSISTENCE],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return createFakePersistence();
    },
  });
  const bootWith = (steps: string[]) =>
    bootKestrel({
      config: {
        modules: [
          { use: "./persistence-fake.ts" },
          { use: "@michaelthielemann/kestrel-inbox-default", config: { types: ["account.updated"] } },
        ],
        triggers: [],
        http: null,
      },
      modules: { "./persistence-fake.ts": persistence, "@michaelthielemann/kestrel-inbox-default": module },
      pipelines: [definePipeline({ name: "wired", steps })],
      logger: silentLogger,
    });

  it("boots a step with a configured type and refuses a type outside types", async () => {
    await (await bootWith(["inbox.deliver:account.updated?to=id&unlessActor=true"])).stop();
    await expect(bootWith(["inbox.deliver:nope?to=id"])).rejects.toThrow(/not in the module's types/);
  });

  it("refuses a pipeline in which no earlier step signs the caller in", async () => {
    await expect(bootWith(["inbox.list"])).rejects.toBeInstanceOf(KestrelBootError);
  });

  it("requires a non-empty list of well-formed types and rejects unknown keys", () => {
    expect(() => configSchema.parse({})).toThrow();
    expect(() => configSchema.parse({ types: [] })).toThrow();
    expect(() => configSchema.parse({ types: ["Bad Type"] })).toThrow();
    expect(() => configSchema.parse({ types: ["a.b"], retention: 3 })).toThrow();
    expect(configSchema.parse({ types: ["a.b"] })).toMatchObject({ retentionDays: 30, maxPerUser: 100 });
  });
});

describe("inbox/default reading and removing", () => {
  async function seeded() {
    const { run } = await setup();
    for (const user of ["u1", "u2"])
      for (const n of [1, 2])
        await run(
          finished,
          event("transfer.finished", { eventId: `${user}:${n}`, userId: user, jobId: `${user}:${n}` }),
        );
    return run;
  }

  it("answers the caller's list with the total and the unread count", async () => {
    const run = await seeded();
    const page = await run(list, as("u1"));
    expect(page).toMatchObject({ status: 200, result: { total: 2, unread: 2 } });
    expect((await run(unread, as("u2"))).result).toEqual({ unread: 2 });
  });

  it("never takes a user id from the request", async () => {
    const run = await seeded();
    const spoofed = await run(list, {
      ...as("u1", { userId: "u2", id: "u2" }),
      params: { id: "u2" },
      query: { userId: "u2" },
    });
    expect(spoofed.status).toBe(200);
    expect((await messagesOf(run, "u1")).map((message) => message.params.jobId)).toEqual(
      expect.arrayContaining(["u1:1", "u1:2"]),
    );
    expect(JSON.stringify(spoofed.result)).not.toContain("u2:");
  });

  it("pages with limit and offset and caps the page size", async () => {
    const run = await seeded();
    expect(await run(list, as("u1", { limit: "1", offset: "1" }))).toMatchObject({
      result: { total: 2, items: [expect.anything()] },
    });
    expect(await run(list, as("u1", { limit: "100000" }))).toMatchObject({ status: 200, result: { total: 2 } });
  });

  it("marks the named messages read and counts what is still unread", async () => {
    const run = await seeded();
    const [first] = await messagesOf(run, "u1");
    expect(await run(markRead, as("u1", { ids: [first?.id] }))).toMatchObject({
      status: 200,
      result: { changed: 1, unread: 1 },
    });
    expect(await run(markRead, as("u1", { all: true }))).toMatchObject({ result: { changed: 1, unread: 0 } });
    expect((await messagesOf(run, "u1")).every((message) => message.read)).toBe(true);
  });

  it("changes nothing for the ids of another user's messages", async () => {
    const run = await seeded();
    const theirs = (await messagesOf(run, "u2")).map((message) => message.id);
    expect(await run(markRead, as("u1", { ids: theirs }))).toMatchObject({ result: { changed: 0 } });
    expect(await run(remove, as("u1", { ids: theirs }))).toMatchObject({ result: { removed: 0 } });
    expect(await messagesOf(run, "u2")).toHaveLength(2);
    expect((await messagesOf(run, "u2")).every((message) => !message.read)).toBe(true);
  });

  it("removes one message or all of them at once and for good", async () => {
    const run = await seeded();
    const [first] = await messagesOf(run, "u1");
    expect(await run(remove, as("u1", { ids: [first?.id] }))).toMatchObject({ result: { removed: 1, unread: 1 } });
    expect(await run(remove, as("u1", { all: true }))).toMatchObject({ result: { removed: 1, unread: 0 } });
    expect(await messagesOf(run, "u1")).toEqual([]);
    expect(await messagesOf(run, "u2")).toHaveLength(2);
  });

  it.each([
    ["neither ids nor all", {}],
    ["both ids and all", { ids: ["a"], all: true }],
    ["all that is not true", { all: false }],
    ["an empty list", { ids: [] }],
    ["ids that are no strings", { ids: [1] }],
    ["too many ids", { ids: Array.from({ length: MAX_IDS + 1 }, (_, n) => `id${n}`) }],
  ])("refuses %s with 400", async (_label, payload) => {
    const run = await seeded();
    expect(await run(markRead, as("u1", payload))).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(await run(remove, as("u1", payload))).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(await messagesOf(run, "u1")).toHaveLength(2);
  });

  it("refuses a caller without an identity with 401", async () => {
    const run = await seeded();
    for (const pipeline of [list, unread, markRead, remove])
      expect(await run(pipeline, { payload: { all: true } })).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
  });

  it("deletes the messages of a removed account only in a run its event started", async () => {
    const run = await seeded();
    expect(await run(removeUser, { params: { id: "u2" }, payload: { id: "u2" } })).toMatchObject({
      status: 400,
      code: "VALIDATION",
    });
    expect(await run(removeUser, event("user.deleted", {}))).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(await run(removeUser, event("user.deleted", { eventId: "d1", id: "u1" }))).toMatchObject({
      result: { removed: 2 },
    });
    expect(await messagesOf(run, "u2")).toHaveLength(2);
  });
});
