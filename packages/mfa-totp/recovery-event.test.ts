import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boot } from "@michaelthielemann/kestrel";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { PERSISTENCE, type Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import auditPersistence from "@michaelthielemann/kestrel-audit-persistence";
import authnMulti from "@michaelthielemann/kestrel-authn-multi";
import { hashPassword } from "@michaelthielemann/kestrel-authn-multi/impl";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import inbox from "@michaelthielemann/kestrel-inbox-default";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import { FACTORS, RECOVERIES } from "./impl.ts";
import mfaTotp from "./module.ts";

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
  directory = mkdtempSync(join(tmpdir(), "kestrel-recovery-event-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

async function bootInstance(delivery: (typeof DELIVERIES)[keyof typeof DELIVERIES], options: { recover?: boolean; triggers?: boolean; logger?: Logger } = {}) {
  const configured = options.recover === true ? { recovery } : {};
  const triggers = options.triggers === false ? [] : EVENTS_RAISED.flatMap((event) => [{ event, pipeline: "record" }, { event, pipeline: "notify" }]);
  const kestrel = await boot({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: join(directory, "kestrel.db") } },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        { use: delivery.use, config: delivery.config },
        { use: "@michaelthielemann/kestrel-authn-multi", config: { bootstrap: { username: "owner", passwordHash: hashPassword("the owner's long password") }, ...configured } },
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
      "@michaelthielemann/kestrel-authn-multi": authnMulti,
      "@michaelthielemann/kestrel-mfa-totp": mfaTotp,
      "@michaelthielemann/kestrel-audit-persistence": auditPersistence,
      "@michaelthielemann/kestrel-inbox-default": inbox,
    },
    pipelines: [definePipeline({ name: "record", steps: ["audit.record"] }), definePipeline({ name: "notify", steps: ["inbox.deliver:account.changed?to=id"] })],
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
    expect(entries.map(({ event, identityId, ip, params }) => ({ event, identityId, ip, params })).sort((a, b) => a.event.localeCompare(b.event))).toEqual(
      EVENTS_RAISED.map((event) => ({ event, identityId: "recovery", ip: null, params: { id: user?.id } })),
    );
    const stored = JSON.stringify(entries);
    for (const secret of [NEW_PASSWORD, ...recovery.passwordHash.split("$").slice(-2), "owner"]) expect(stored).not.toContain(secret);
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
    for (const collection of ["authn_recoveries", RECOVERIES]) {
      for (const row of await first.rows<Document>(collection)) expectOk(await first.db.updateOne(collection, row.id, { announced: false }));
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
});
