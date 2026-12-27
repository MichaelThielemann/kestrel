import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot } from "@michaelthielemann/kestrel";
import {
  defineModule,
  type AttachContext,
  type Deps,
  type ModuleDefinition,
} from "@michaelthielemann/kestrel/defineModule";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { EVENTS, type Events } from "@michaelthielemann/kestrel-contracts/events";
import { PERSISTENCE, type Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import auditPersistence from "@michaelthielemann/kestrel-audit-persistence";
import authnMulti, { configSchema as authnSchema } from "@michaelthielemann/kestrel-authn-multi";
import { createAuthnMulti, hashPassword } from "@michaelthielemann/kestrel-authn-multi/impl";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import inbox from "@michaelthielemann/kestrel-inbox-default";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import { FACTORS, RECOVERIES } from "./impl.ts";
import mfaTotp, { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const NEW_PASSWORD = "a replacement password";
const recovery = { username: "owner", passwordHash: hashPassword(NEW_PASSWORD) };
const EVENTS_RAISED = ["user.passwordSet", "user.secondFactorReset"];

const DELIVERIES = {
  "events-direct": { use: "@michaelthielemann/kestrel-events-direct", module: eventsDirect, config: {} },
  "events-queue": { use: "@michaelthielemann/kestrel-events-queue", module: eventsQueue, config: { pollMs: 10 } },
};

interface Entry extends Document {
  eventId: string;
  event: string;
  at: number;
  identityId: string;
  ip: string | null;
  params: Record<string, string>;
}

let directory = "";

beforeEach(() => {
  directory = tempDir("kestrel-recovery-event-");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

async function bootInstance(
  delivery: (typeof DELIVERIES)[keyof typeof DELIVERIES],
  options: { recover?: boolean; triggers?: boolean; logger?: Logger; probe?: ModuleDefinition } = {},
) {
  const configured = options.recover === true ? { recovery } : {};
  const triggers =
    options.triggers === false
      ? []
      : EVENTS_RAISED.flatMap((event) => [
          { event, pipeline: "record" },
          { event, pipeline: "notify" },
        ]);
  const kestrel = await boot({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: join(directory, "kestrel.db") } },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        ...(options.probe === undefined ? [] : [{ use: "./probe.ts", config: {} }]),
        { use: delivery.use, config: delivery.config },
        {
          use: "@michaelthielemann/kestrel-authn-multi",
          config: {
            bootstrap: { username: "owner", passwordHash: hashPassword("the owner's long password") },
            ...configured,
          },
        },
        { use: "@michaelthielemann/kestrel-mfa-totp", config: { secretKey: KEY, ...configured } },
        { use: "@michaelthielemann/kestrel-audit-persistence", config: {} },
        { use: "@michaelthielemann/kestrel-inbox-default", config: { types: ["account.changed"] } },
      ],
      triggers,
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistence,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      [delivery.use]: delivery.module,
      ...(options.probe === undefined ? {} : { "./probe.ts": options.probe }),
      "@michaelthielemann/kestrel-authn-multi": authnMulti,
      "@michaelthielemann/kestrel-mfa-totp": mfaTotp,
      "@michaelthielemann/kestrel-audit-persistence": auditPersistence,
      "@michaelthielemann/kestrel-inbox-default": inbox,
    },
    pipelines: [
      definePipeline({ name: "record", steps: ["audit.record"] }),
      definePipeline({ name: "notify", steps: ["inbox.deliver:account.changed?to=id"] }),
      definePipeline({ name: "forget", steps: ["mfa.forget"] }),
    ],
    logger: options.logger ?? silentLogger,
  });
  const db = kestrel.contracts.get(PERSISTENCE);
  const rows = async <T extends Document>(collection: string) => expectOk(await db.findMany<T>(collection, {})).items;
  return { kestrel, db, rows };
}

describe.each(Object.entries(DELIVERIES))("a recovery with %s", (_name, delivery) => {
  async function recorded(rows: <T extends Document>(collection: string) => Promise<T[]>) {
    await vi.waitFor(async () => {
      expect(await rows("audit_entries")).toHaveLength(2);
      expect(await rows("inbox_messages")).toHaveLength(2);
    });
    return rows<Entry>("audit_entries");
  }

  it("leaves one audit entry and one message per event that name neither account, host nor secret", async () => {
    const { kestrel, rows } = await bootInstance(delivery, { recover: true });
    await kestrel.start();

    const entries = await recorded(rows);
    await kestrel.stop();

    const [user] = await (async () => {
      const again = await bootInstance(delivery, { triggers: false });
      const users = await again.rows<Document>("authn_users");
      await again.kestrel.stop();
      return users;
    })();
    expect(
      entries
        .map(({ event, identityId, ip, params }) => ({ event, identityId, ip, params }))
        .sort((a, b) => a.event.localeCompare(b.event)),
    ).toEqual(EVENTS_RAISED.map((event) => ({ event, identityId: "recovery", ip: null, params: { id: user?.id } })));
    const stored = JSON.stringify(entries);
    for (const secret of [NEW_PASSWORD, ...recovery.passwordHash.split("$").slice(-2), "owner"])
      expect(stored).not.toContain(secret);
  });

  it("is recorded at the first start with a trigger when the boot that applied it had none", async () => {
    const before = Date.now();
    const applied = await bootInstance(delivery, { recover: true, triggers: false });
    await applied.kestrel.stop();
    const after = Date.now();

    const { kestrel, rows } = await bootInstance(delivery);
    await kestrel.start();
    const entries = await recorded(rows);
    await kestrel.stop();

    for (const entry of entries) {
      expect(entry.at).toBeGreaterThanOrEqual(before);
      expect(entry.at).toBeLessThanOrEqual(after);
    }
  });

  it("is recorded and told once when the event is sent a second time", async () => {
    const first = await bootInstance(delivery, { recover: true });
    await first.kestrel.start();
    await recorded(first.rows);
    const [user] = await first.rows<Document>("authn_users");
    for (const collection of ["authn_recoveries", RECOVERIES]) {
      for (const row of await first.rows<Document>(collection))
        expectOk(await first.db.updateOne(collection, row.id, { announced: false, userId: user?.id }));
    }
    await first.kestrel.stop();

    const seen: string[] = [];
    const second = await bootInstance(delivery);
    second.kestrel.observe({ runEnd: (run) => void seen.push(run.pipeline) });
    await second.kestrel.start();
    await vi.waitFor(() => expect(seen).toHaveLength(4));

    expect(await second.rows("audit_entries")).toHaveLength(2);
    expect(await second.rows("inbox_messages")).toHaveLength(2);
    expect(await second.rows(FACTORS)).toHaveLength(1);
    await second.kestrel.stop();
  });

  it.each([
    ["with mfa.forget run for it", true],
    ["without mfa.forget", false],
  ])("sends nothing for an account deleted while the events were pending, %s", async (_name, forget) => {
    const applied = await bootInstance(delivery, { recover: true, triggers: false });
    const [user] = await applied.rows<Document>("authn_users");
    const authn = await createAuthnMulti(authnSchema.parse({}), applied.db);
    expectOk(await authn.deleteUser(user?.id ?? ""));
    if (forget)
      expect(
        (
          await applied.kestrel.run("forget", {
            trigger: { kind: "event", name: "user.deleted" },
            payload: { id: user?.id },
          })
        ).status,
      ).toBe(200);
    await applied.kestrel.stop();

    const { kestrel, rows } = await bootInstance(delivery);
    await kestrel.start();
    await vi.waitFor(async () =>
      expect(await rows("mfa_recoveries")).toMatchObject([{ announced: true, userId: null }]),
    );
    const stored = [
      await rows("audit_entries"),
      await rows("inbox_messages"),
      await rows("authn_recoveries"),
      await rows("mfa_recoveries"),
    ];
    await kestrel.stop();

    expect(stored.slice(0, 2)).toEqual([[], []]);
    expect(JSON.stringify(stored)).not.toContain(user?.id);
  });

  it("clears the id of an account that is gone at a start without any trigger", async () => {
    const applied = await bootInstance(delivery, { recover: true, triggers: false });
    const [user] = await applied.rows<Document>("authn_users");
    for (const row of await applied.rows<Document>("authn_users"))
      expectOk(await applied.db.deleteOne("authn_users", row.id));
    await applied.kestrel.stop();

    const { kestrel, rows } = await bootInstance(delivery, { triggers: false });
    await vi.waitFor(async () => {
      for (const collection of ["authn_recoveries", RECOVERIES])
        expect(await rows(collection)).toMatchObject([{ announced: true, userId: null }]);
    });
    expect(JSON.stringify([await rows("authn_recoveries"), await rows(RECOVERIES)])).not.toContain(user?.id);
    await kestrel.stop();
  });

  it("keeps the entry of an existing account whose second factor is removed while the event is pending", async () => {
    const applied = await bootInstance(delivery, { recover: true, triggers: false });
    const [user] = await applied.rows<Document>("authn_users");
    expect(
      (await applied.kestrel.run("forget", { trigger: { kind: "event", name: "cli" }, payload: { id: user?.id } }))
        .status,
    ).toBe(200);
    await applied.kestrel.stop();

    const { kestrel, rows } = await bootInstance(delivery);
    await kestrel.start();
    const entries = await recorded(rows);
    await kestrel.stop();

    expect(entries.map((entry) => entry.event).sort()).toEqual(EVENTS_RAISED);
  });
});

describe("the second factor event of a recovery while the accounts cannot be read", () => {
  it("stays pending and nothing is sent", async () => {
    const applied = await bootInstance(DELIVERIES["events-queue"], { recover: true, triggers: false });
    await applied.kestrel.stop();
    const { kestrel, db, rows } = await bootInstance(DELIVERIES["events-queue"], { triggers: false });
    const raised: string[] = [];
    const warnings: string[] = [];
    const events: Events = { on: () => () => {}, emit: async (name) => void raised.push(name) };
    const unreadable = { listUsers: async () => err(failure("TRANSIENT", "the accounts are locked")) };
    const deps = boundaryCast<Deps>(
      {
        get: (contract: { name: string }) => (contract.name === PERSISTENCE.name ? db : unreadable),
        find: (contract: { name: string }) => (contract.name === EVENTS.name ? events : undefined),
        eventTriggers: [{ event: "user.secondFactorReset", pipeline: "record" }],
        logger: { ...silentLogger, warn: (message: string) => void warnings.push(message) },
      },
      "host",
    );

    const instance = await mfaTotp.setup(configSchema.parse({ secretKey: KEY }), deps);
    mfaTotp.attach?.(instance, boundaryCast<AttachContext>({ describe: () => ({ pipelines: [] }) }, "host"));
    await mfaTotp.teardown?.(instance);

    expect(raised).toEqual([]);
    const [row] = await rows<Document>(RECOVERIES);
    expect(row?.announced).toBe(false);
    expect(typeof row?.userId).toBe("string");
    expect(warnings).toEqual([expect.stringContaining("mfa/totp: could not read the accounts")]);
    await kestrel.stop();
  });
});

describe("a stop while neither event of a recovery can be handed over", () => {
  it("waits about a second for both modules together", async () => {
    const hanging = defineModule({
      name: "probe/hang",
      provides: [],
      requires: [EVENTS],
      configSchema: z.object({}).strict(),
      async setup(_config, deps) {
        for (const event of EVENTS_RAISED) deps.get(EVENTS).on(event, () => new Promise<void>(() => {}));
        return {};
      },
    });
    const { kestrel } = await bootInstance(DELIVERIES["events-direct"], { recover: true, probe: hanging });

    const before = performance.now();
    await kestrel.stop();

    expect(performance.now() - before).toBeLessThan(1900);
  });
});
