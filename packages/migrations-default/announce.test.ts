import { describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { EVENTS, type EventData, type Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Migration } from "@michaelthielemann/kestrel-contracts/migrations";
import { MIGRATIONS_TEST_MODEL } from "@michaelthielemann/kestrel-contracts/migrations.contract.test";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { createMigrations, LEDGER, type MigrationsDefault } from "./impl.ts";
import module, { configSchema, type MigrationsInstance } from "./module.ts";

const exclaim = (id: string): Migration => ({
  id,
  collection: "pages",
  up: ({ document }) => ({ ...document, title: `${String(document.title)}!` }),
});
const broken: Migration = {
  id: "broken",
  collection: "pages",
  up: () => {
    throw new Error("no such block");
  },
};

interface Bus extends Events {
  raised: EventData[];
  listener?: () => Promise<void>;
}

function bus(listener?: () => Promise<void>): Bus {
  const raised: EventData[] = [];
  const events: Bus = {
    raised,
    ...(listener === undefined ? {} : { listener }),
    emit: async (_name, data) => {
      raised.push(data);
      await events.listener?.();
    },
    on: () => () => undefined,
  };
  return events;
}

async function stored(): Promise<FakePersistence> {
  const db = createFakePersistence();
  const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
  expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
  return db;
}

async function processOn(
  db: Persistence,
  migrations: Migration[],
  events: Events,
  { logger = silentLogger }: { logger?: Logger } = {},
): Promise<MigrationsDefault> {
  const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
  return createMigrations({ migrations, chunk: 50 }, { content, db, events, logger });
}

async function start(
  db: Persistence,
  migrations: Migration[],
  events: Events,
  mode: "apply" | "check" | "off",
  localStart = false,
): Promise<MigrationsInstance> {
  const providers = new Map<string, unknown>([
    [CONTENT.name, await createContentDefault(MIGRATIONS_TEST_MODEL, db)],
    [PERSISTENCE.name, db],
    [EVENTS.name, events],
  ]);
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => boundaryCast<T>(providers.get(contract.name), "host"),
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: ".",
    eventTriggers: [],
    localStart,
  };
  return boundaryCast<MigrationsInstance>(await module.setup(configSchema.parse({ migrations, mode }), deps), "host");
}

const never = (): Promise<never> => new Promise(() => undefined);

async function appliedAndEnded(db: FakePersistence, migrations: Migration[]): Promise<void> {
  let left = migrations.length;
  const createOne = db.createOne.bind(db);
  await new Promise<void>((resolve, reject) => {
    const dying: Persistence = {
      ...db,
      createOne: async (collection, data) => {
        const created = await createOne(collection, data);
        if (collection !== LEDGER || (left -= 1) > 0) return boundaryCast(created, "host");
        resolve();
        return never();
      },
    };
    processOn(dying, migrations, bus()).then((dead) => dead.apply(), reject);
  });
}

describe("migrations.applied of a process that ended between the ledger and the event", () => {
  it("is made up for by the next apply, also with nothing pending, and only once", async () => {
    const db = await stored();
    await appliedAndEnded(db, [exclaim("m1"), exclaim("m2")]);
    const events = bus();
    const next = await processOn(db, [exclaim("m1"), exclaim("m2")], events);
    expect(expectOk(await next.apply())).toEqual({ applied: [] });
    expect(events.raised).toEqual([{ migrations: ["m1", "m2"], documents: 2 }]);
    expectOk(await next.apply());
    expect(events.raised).toHaveLength(1);
  });

  it("is made up for in the one event of the migrations the next apply runs", async () => {
    const db = await stored();
    await appliedAndEnded(db, [exclaim("m1")]);
    const events = bus();
    const next = await processOn(db, [exclaim("m1"), exclaim("m2")], events);
    expect(expectOk(await next.apply())).toMatchObject({ applied: [{ id: "m2" }] });
    expect(events.raised).toEqual([{ migrations: ["m1", "m2"], documents: 2 }]);
  });

  it("is made up for also when the next migration fails", async () => {
    const db = await stored();
    await appliedAndEnded(db, [exclaim("m1")]);
    const events = bus();
    const next = await processOn(db, [exclaim("m1"), broken], events);
    expectErr(await next.apply(), "MIGRATION_FAILED");
    expect(events.raised).toEqual([{ migrations: ["m1"], documents: 1 }]);
  });

  it("is not made up for by a dry run", async () => {
    const db = await stored();
    await appliedAndEnded(db, [exclaim("m1")]);
    const events = bus();
    const next = await processOn(db, [exclaim("m1")], events);
    expectOk(await next.apply({ dry: true }));
    expect(events.raised).toEqual([]);
    expectOk(await next.apply());
    expect(events.raised).toHaveLength(1);
  });

  it.each(["apply", "check", "off"] as const)('is made up for by the next start in mode "%s"', async (mode) => {
    const db = await stored();
    await appliedAndEnded(db, [exclaim("m1")]);
    const events = bus();
    await start(db, [exclaim("m1")], events, mode);
    expect(events.raised).toEqual([{ migrations: ["m1"], documents: 1 }]);
    await start(db, [exclaim("m1")], events, mode);
    expect(events.raised).toHaveLength(1);
  });

  it('is all a start in mode "off" does: it applies nothing and names what is pending', async () => {
    const db = await stored();
    await appliedAndEnded(db, [exclaim("m1")]);
    const events = bus();
    const next = await start(db, [exclaim("m1"), exclaim("m2")], events, "off");
    expect(events.raised).toEqual([{ migrations: ["m1"], documents: 1 }]);
    expect(expectOk(await next.list())).toMatchObject({ applied: [{ id: "m1" }], pending: [{ id: "m2" }] });
    expect(next.waiting).toEqual([{ id: "m2", collection: "pages" }]);
  });

  it("may be raised by two processes that start at the same time, and by no later one", async () => {
    const db = await stored();
    await appliedAndEnded(db, [exclaim("m1")]);
    const events = bus();
    await Promise.all([1, 2].map(() => start(db, [exclaim("m1")], events, "apply")));
    expect(new Set(events.raised.map((data) => JSON.stringify(data)))).toEqual(
      new Set([JSON.stringify({ migrations: ["m1"], documents: 1 })]),
    );
    const before = events.raised.length;
    await start(db, [exclaim("m1")], events, "apply");
    expect(events.raised).toHaveLength(before);
  });
});

describe("migrations.applied and the ledger", () => {
  it("is not raised for a row an earlier release wrote", async () => {
    const db = await stored();
    await processOn(db, [], bus());
    expectOk(await db.createOne(LEDGER, { id: "m1", appliedAt: 1, documents: 3, durationMs: 1 }));
    const events = bus();
    await start(db, [exclaim("m1")], events, "apply");
    expect(events.raised).toEqual([]);
  });

  it("is raised again after a listener threw, which changes nothing in the answer of apply", async () => {
    const db = await stored();
    const lines: Array<{ message: string; data?: Record<string, unknown> }> = [];
    const logger: Logger = {
      ...silentLogger,
      error: (message, data) => void lines.push({ message, ...(data === undefined ? {} : { data }) }),
    };
    const events = bus(async () => {
      throw new AggregateError([new Error("the index is locked")], "events: 1 handler(s) failed");
    });
    const migrations = await processOn(db, [exclaim("m1")], events, { logger });
    expect(expectOk(await migrations.apply())).toMatchObject({ applied: [{ id: "m1", documents: 1 }] });
    expect(lines).toEqual([
      {
        message: expect.stringContaining("raised again by the next start and by the next migrations.apply") as unknown,
        data: expect.objectContaining({
          migrations: ["m1"],
          error: expect.stringContaining("the index is locked") as unknown,
        }) as unknown,
      },
    ]);
    delete events.listener;
    expect(expectOk(await migrations.apply())).toEqual({ applied: [] });
    expect(events.raised).toEqual([
      { migrations: ["m1"], documents: 1 },
      { migrations: ["m1"], documents: 1 },
    ]);
    expectOk(await migrations.apply());
    expect(events.raised).toHaveLength(2);
  });

  it("is raised again when it could not be noted as raised, which changes nothing in the answer of apply", async () => {
    const db = await stored();
    const errors: string[] = [];
    let refuses = true;
    const flaky: Persistence = {
      ...db,
      updateMany: async (collection, filter, patch) =>
        collection === LEDGER && refuses
          ? err(failure("TRANSIENT", "the disk is busy"))
          : db.updateMany(collection, filter, patch),
    };
    const events = bus();
    const migrations = await processOn(flaky, [exclaim("m1")], events, {
      logger: { ...silentLogger, error: (message) => void errors.push(message) },
    });
    expect(expectOk(await migrations.apply())).toMatchObject({ applied: [{ id: "m1" }] });
    expect(errors).toEqual([expect.stringContaining("could not be noted")]);
    refuses = false;
    expectOk(await migrations.apply());
    expectOk(await migrations.apply());
    expect(events.raised).toHaveLength(2);
  });
});

describe("a start on a copy of the data", () => {
  it.each(["apply", "check", "off"] as const)(
    'raises nothing, and the next start of the app on that copy in mode "%s" raises it once',
    async (mode) => {
      const db = await stored();
      await appliedAndEnded(db, [exclaim("m1")]);
      const events = bus();
      const migrations = [exclaim("m1"), exclaim("m2")];
      await start(db, migrations, events, "apply", true);
      expect(events.raised).toEqual([]);
      await start(db, migrations, events, mode);
      expect(events.raised).toEqual([{ migrations: ["m1", "m2"], documents: 2 }]);
      await start(db, migrations, events, mode);
      expect(events.raised).toHaveLength(1);
    },
  );

  it("raises nothing for a migrations.apply either", async () => {
    const db = await stored();
    const events = bus();
    const copy = await start(db, [exclaim("m1")], events, "off", true);
    expect(expectOk(await copy.apply())).toMatchObject({ applied: [{ id: "m1" }] });
    expectOk(await copy.apply());
    expect(events.raised).toEqual([]);
    await start(db, [exclaim("m1")], events, "off");
    expect(events.raised).toEqual([{ migrations: ["m1"], documents: 1 }]);
  });
});
