import { afterEach, describe, expect, it, vi } from "vitest";
import { EVENTS, type EventData, type Events } from "@michaelthielemann/kestrel-contracts/events";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { PERSISTENCE, type Document, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { AttachContext, Deps } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { createAuthnMulti, hashPassword, RECOVERIES, USERS } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const NEW_PASSWORD = "a replacement password";
const passwordHash = hashPassword(NEW_PASSWORD);

interface Raised {
  name: string;
  data: EventData;
}

interface Row extends Document {
  announced?: boolean | null;
  eventId?: string | null;
  userId?: string | null;
  appliedAt: number;
}

function recordingBus(emit: () => Promise<void> = async () => {}): Events & { raised: Raised[] } {
  const raised: Raised[] = [];
  return {
    raised,
    on: () => () => {},
    async emit(name, data) {
      raised.push({ name, data });
      await emit();
    },
  };
}

function recordingLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const keep = (message: string, meta?: Record<string, unknown>): void =>
    void lines.push(`${message} ${JSON.stringify(meta ?? {})}`);
  return { lines, step() {}, info: keep, warn: keep, error: keep };
}

interface Start {
  recovery?: string | undefined;
  username?: string;
  events?: Events | undefined;
  trigger?: string | undefined;
  logger?: Logger;
}

async function store() {
  const db = createFakePersistence();
  await start(db, {});
  return db;
}

async function start(
  db: ReturnType<typeof createFakePersistence>,
  { recovery, username = "owner", events, trigger, logger = silentLogger }: Start,
) {
  const deps = boundaryCast<Deps>(
    {
      get: (contract: { name: string }) => (contract.name === PERSISTENCE.name ? db : undefined),
      find: (contract: { name: string }) => (contract.name === EVENTS.name ? events : undefined),
      eventTriggers: trigger === undefined ? [] : [{ event: trigger, pipeline: "record" }],
      logger,
    },
    "host",
  );
  const config = configSchema.parse({
    minPasswordLength: 8,
    bootstrap: { username: "owner", passwordHash: hashPassword("the old long password") },
    ...(recovery === undefined ? {} : { recovery: { username, passwordHash: recovery } }),
  });
  const instance = await module.setup(config, deps);
  module.attach?.(
    instance,
    boundaryCast<AttachContext>({ describe: () => ({ pipelines: [] }), warn: () => {} }, "host"),
  );
  return { stop: async () => void (await module.teardown?.(instance)) };
}

async function run(db: ReturnType<typeof createFakePersistence>, options: Start) {
  await (await start(db, options)).stop();
}

const rows = async (db: ReturnType<typeof createFakePersistence>) =>
  expectOk(await db.findMany<Row>(RECOVERIES, {})).items;
const listening = "user.passwordSet";

afterEach(() => {
  vi.useRealTimers();
});

describe("the event of an applied recovery", () => {
  it("is raised once per applied value, with the actor recovery, the account id and nothing secret", async () => {
    const db = await store();
    const events = recordingBus();
    const logger = recordingLogger();

    await run(db, { recovery: passwordHash, events, trigger: listening, logger });
    await run(db, { recovery: passwordHash, events, trigger: listening, logger });
    await run(db, { events, trigger: listening, logger });

    const [user] = expectOk(await db.findMany<{ id: string }>(USERS, {})).items;
    const [row] = await rows(db);
    expect(events.raised).toEqual([
      {
        name: "user.passwordSet",
        data: {
          eventId: row?.eventId,
          event: "user.passwordSet",
          at: row?.appliedAt,
          identity: { id: "recovery" },
          params: {},
          id: user?.id,
          ip: null,
        },
      },
    ]);
    expect(row?.announced).toBe(true);
    const written = JSON.stringify(events.raised) + logger.lines.join("\n");
    for (const secret of [NEW_PASSWORD, ...passwordHash.split("$").slice(-2)]) expect(written).not.toContain(secret);
  });

  it("is raised for each further value", async () => {
    const db = await store();
    const events = recordingBus();

    await run(db, { recovery: passwordHash, events, trigger: listening });
    await run(db, { recovery: hashPassword("yet another password"), events, trigger: listening });

    expect(events.raised).toHaveLength(2);
    expect(new Set(events.raised.map((raised) => raised.data.eventId)).size).toBe(2);
  });

  it.each([
    ["a name no account has", { recovery: passwordHash, username: "nobody" }],
    ["a hash that checks no password", { recovery: "scrypt$0000$0000" }],
  ])("is not raised for %s", async (_name, options) => {
    const db = await store();
    const events = recordingBus();

    await run(db, { ...options, events, trigger: listening });

    expect(events.raised).toEqual([]);
    expect(await rows(db)).toEqual([]);
  });

  it.each([
    ["no events module", { events: undefined, trigger: listening }],
    ["no trigger for it", { events: recordingBus(), trigger: undefined }],
  ])(
    "waits with %s for the first start with a trigger and carries the time of the recovery",
    async (_name, options) => {
      const db = await store();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);

      await run(db, { recovery: passwordHash, ...options });
      expect((await rows(db))[0]?.announced).toBe(false);
      expect(options.events?.raised ?? []).toEqual([]);

      vi.setSystemTime(9_000_000);
      const events = recordingBus();
      await run(db, { events, trigger: listening });

      expect(events.raised.map((raised) => raised.data.at)).toEqual([1_000_000]);
      expect((await rows(db))[0]?.announced).toBe(true);
    },
  );

  it("is tried again with the same eventId after a failed emit, without refusing the start", async () => {
    const db = await store();
    const logger = recordingLogger();
    const broken = recordingBus(async () => {
      throw new Error("the queue is read-only");
    });

    await run(db, { recovery: passwordHash, events: broken, trigger: listening, logger });
    expect((await rows(db))[0]?.announced).toBe(false);
    expect(logger.lines.join("\n")).toContain(
      "authn/multi: the user.passwordSet event of a recovery could not be sent; the next start tries again",
    );

    const events = recordingBus();
    await run(db, { events, trigger: listening });

    expect(events.raised.map((raised) => raised.data.eventId)).toEqual(
      broken.raised.map((raised) => raised.data.eventId),
    );
    expect((await rows(db))[0]?.announced).toBe(true);
  });

  it("does not delay the start when emit never resolves, and a stop gives up on it", async () => {
    const db = await store();
    const events = recordingBus(() => new Promise<void>(() => {}));

    const started = await start(db, { recovery: passwordHash, events, trigger: listening });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopped = started.stop();
    await vi.advanceTimersByTimeAsync(1000);
    await stopped;

    expect((await rows(db))[0]?.announced).toBe(false);
  });

  it("is not raised for a recovery stored without the event fields", async () => {
    const db = await store();
    expectOk(await db.createOne(RECOVERIES, { id: "applied-by-an-earlier-release", appliedAt: 5 }));
    const events = recordingBus();

    await run(db, { events, trigger: listening });

    expect(events.raised).toEqual([]);
  });

  it("keeps the account id only until the event is sent", async () => {
    const db = await store();

    await run(db, { recovery: passwordHash });
    const [user] = expectOk(await db.findMany<{ id: string }>(USERS, {})).items;
    expect((await rows(db))[0]?.userId).toBe(user?.id);
    await run(db, { events: recordingBus(), trigger: listening });

    expect((await rows(db))[0]).toMatchObject({ announced: true, userId: null });
  });

  it("is not raised for an account deleted while it was pending, whose id the row then no longer holds", async () => {
    const db = await store();
    await run(db, { recovery: passwordHash });
    const authn = await createAuthnMulti(configSchema.parse({ minPasswordLength: 8 }), db);
    const [user] = expectOk(await db.findMany<{ id: string }>(USERS, {})).items;

    expectOk(await authn.deleteUser(user?.id ?? ""));
    const events = recordingBus();
    await run(db, { events, trigger: listening });

    expect(events.raised).toEqual([]);
    expect(JSON.stringify(await rows(db))).not.toContain(user?.id);
    expect(await rows(db)).toHaveLength(1);
  });

  it("stays pending while the accounts cannot be read", async () => {
    const db = await store();
    await run(db, { recovery: passwordHash });
    const events = recordingBus();
    const logger = recordingLogger();
    let reads = 0;
    const unreadable: ReturnType<typeof createFakePersistence> = {
      ...db,
      findMany: boundaryCast<Persistence["findMany"]>(
        (...[collection, filter, options]: Parameters<Persistence["findMany"]>) =>
          collection === USERS && ++reads > 0
            ? Promise.resolve(err(failure("TRANSIENT", "the accounts are locked")))
            : db.findMany(collection, filter, options),
        "host",
      ),
    };

    await run(unreadable, { events, trigger: listening, logger });

    expect(reads).toBeGreaterThan(0);
    expect(events.raised).toEqual([]);
    const [row] = await rows(db);
    expect(row?.announced).toBe(false);
    expect(typeof row?.userId).toBe("string");
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]).toContain(
      "authn/multi: could not read the accounts, so the user.passwordSet events of recoveries stay pending; the next start tries again",
    );
    expect(logger.lines[0]).toContain('"error":"the accounts are locked","code":"TRANSIENT"');
    expect(logger.lines[0]).not.toContain(String(row?.userId));
  });

  it("names the cause of every database call that fails, and no account of a deleted user", async () => {
    const db = await store();
    await run(db, { recovery: passwordHash });
    const [user] = expectOk(await db.findMany<{ id: string }>(USERS, {})).items;
    const locked = err(
      failure("TRANSIENT", "store: could not answer", {
        cause: new Error("database is locked"),
        details: { reason: "storage-busy" },
      }),
    );
    const written = async (broken: Partial<typeof db>) => {
      const logger = recordingLogger();
      await run({ ...db, ...broken }, { events: recordingBus(), trigger: listening, logger });
      return logger.lines;
    };
    const cause =
      '"error":"store: could not answer","cause":"database is locked","code":"TRANSIENT","reason":"storage-busy"';

    const unread = await written({
      findMany: boundaryCast<Persistence["findMany"]>(
        (...[collection, filter, options]: Parameters<Persistence["findMany"]>) =>
          collection === RECOVERIES && "announced" in filter
            ? Promise.resolve(locked)
            : db.findMany(collection, filter, options),
        "host",
      ),
    });
    expect(unread).toEqual([
      expect.stringContaining(
        "authn/multi: could not read the recoveries whose user.passwordSet event is still to be sent; the next start tries again",
      ),
    ]);
    expect(unread[0]).toContain(cause);

    const unmarked = await written({
      updateOne: boundaryCast<Persistence["updateOne"]>(
        (...[collection, id, patch]: Parameters<Persistence["updateOne"]>) =>
          collection === RECOVERIES ? Promise.resolve(locked) : db.updateOne(collection, id, patch),
        "host",
      ),
    });
    expect(unmarked).toEqual([
      expect.stringContaining(
        "authn/multi: sent the user.passwordSet event of a recovery but could not record that; the next start tries again",
      ),
    ]);
    expect(unmarked[0]).toContain(cause);

    expectOk(await db.deleteOne(USERS, user?.id ?? ""));
    const uncleared = await written({
      updateMany: boundaryCast<Persistence["updateMany"]>(
        (...[collection, filter, patch]: Parameters<Persistence["updateMany"]>) =>
          collection === RECOVERIES ? Promise.resolve(locked) : db.updateMany(collection, filter, patch),
        "host",
      ),
    });
    expect(uncleared).toEqual([
      expect.stringContaining(
        "authn/multi: could not clear the recovery of a deleted account; the next start tries again",
      ),
    ]);
    expect(uncleared[0]).toContain(cause);
    expect(uncleared[0]).not.toContain(user?.id);
  });
});
