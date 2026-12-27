import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { bootSite, type Site, type SiteOptions } from "./__fixtures__/site.ts";
import module from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const START = 1_800_000_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CLAIM = 10 * MINUTE;

const sites: Site[] = [];
const dirs: string[] = [];

async function site(options: SiteOptions = {}): Promise<Site> {
  const booted = await bootSite(module, options);
  sites.push(booted);
  return booted;
}

function databaseFile(): string {
  const dir = tempDir("kestrel-missed-schedule-");
  dirs.push(dir);
  return join(dir, "site.db");
}

const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});

afterEach(async () => {
  for (const booted of sites.splice(0)) await booted.kestrel.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

async function emptyPlanned(s: Site, user = "edda"): Promise<{ page: string; plan: string; at: number }> {
  const page = await s.addPage(user);
  const at = Date.now() + MINUTE;
  const plan = await s.plan(user, page, at);
  expect((await s.run("updatePage", user, { params: { id: page }, body: { title: "" } })).status).toBe(200);
  return { page, plan, at };
}

const INCOMPLETE = { code: "incomplete", details: { locale: "de", total: 1 } };

describe("a schedule that is missed", () => {
  it("raises workflow.missed once, with a fixed payload, and the person who planned it gets one message", async () => {
    const s = await site();
    await s.addUser("edda", ["editor"]);
    const { page, plan, at } = await emptyPlanned(s);
    pass(2 * MINUTE);
    expect(await s.cron()).toEqual({ emitted: 1, late: 0, failed: [], missed: { emitted: 1, failed: [] } });
    expect(s.missed).toEqual([
      {
        eventId: plan,
        id: page,
        locale: "de",
        collection: "pages",
        transition: "publish",
        scheduleId: plan,
        plannedAt: at,
        blocked: INCOMPLETE,
        params: { id: page, locale: "de" },
      },
    ]);
    expect(await s.inbox("edda")).toMatchObject([
      {
        type: "workflow.missed",
        params: {
          collection: "pages",
          id: page,
          locale: "de",
          transition: "publish",
          plannedAt: at,
          "blocked.code": "incomplete",
          "blocked.details.locale": "de",
          "blocked.details.total": 1,
        },
      },
    ]);
    pass(DAY);
    expect(await s.cron()).toEqual({ emitted: 0, late: 0, failed: [], missed: { emitted: 0, failed: [] } });
    expect(s.missed).toHaveLength(1);
    expect(await s.inbox("edda")).toHaveLength(1);
    expect(await s.inbox("owner")).toEqual([]);
  });

  it("lets the server answer between two schedules that are missed at once", async () => {
    const s = await site();
    await s.addUser("edda", ["editor"]);
    for (let n = 0; n < 4; n++) await emptyPlanned(s);
    pass(2 * MINUTE);
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1000));
    let seen = 0;
    let most = 0;
    let watching = true;
    const watch = (): void => {
      most = Math.max(most, s.missed.length - seen);
      seen = s.missed.length;
      if (watching) setImmediate(watch);
    };
    setImmediate(watch);
    try {
      expect(await s.cron()).toMatchObject({ missed: { emitted: 4, failed: [] } });
    } finally {
      watching = false;
      now.mockRestore();
    }
    most = Math.max(most, s.missed.length - seen);
    expect(most).toBe(1);
  });

  it("raises nothing for a publication that runs", async () => {
    const s = await site();
    await s.addUser("edda", ["editor"]);
    await s.plan("edda", await s.addPage("edda"), Date.now() + MINUTE);
    pass(2 * MINUTE);
    expect(await s.cron()).toMatchObject({ emitted: 1, missed: { emitted: 0 } });
    expect(s.missed).toEqual([]);
  });

  it("raises it when the plan is claimed too late, and when its event arrives too late", async () => {
    let held = 0;
    const s = await site({
      tampering: {
        events: (events) => {
          const emit = events.emit.bind(events);
          events.emit = async (name, data) => {
            if (name === "workflow.due") pass(held);
            return emit(name, data);
          };
        },
      },
    });
    await s.addUser("edda", ["editor"]);
    const claimedLate = await s.plan("edda", await s.addPage("edda"), Date.now() + MINUTE);
    pass(DAY + 2 * MINUTE);
    expect(await s.cron()).toEqual({ emitted: 0, late: 1, failed: [], missed: { emitted: 1, failed: [] } });
    const arrivesLate = await s.plan("edda", await s.addPage("edda"), Date.now() + MINUTE);
    pass(2 * MINUTE);
    held = DAY;
    expect(await s.cron()).toEqual({ emitted: 1, late: 0, failed: [], missed: { emitted: 1, failed: [] } });
    expect(s.missed.map(({ eventId, blocked }) => [eventId, blocked])).toEqual(
      [claimedLate, arrivesLate].map((id) => [id, { code: "late", details: { latenessSeconds: DAY / 1000 } }]),
    );
    expect((await s.inbox("edda")).map(({ params }) => params["blocked.details.latenessSeconds"])).toEqual([
      DAY / 1000,
      DAY / 1000,
    ]);
  });

  it("raises it for a page that no longer exists and for one that went online by hand", async () => {
    const s = await site();
    await s.addUser("edda", ["editor"]);
    const at = Date.now() + MINUTE;
    const [gone, live] = [await s.addPage("edda"), await s.addPage("edda")];
    await s.plan("edda", gone, at);
    await s.plan("edda", live, at + 1);
    expect((await s.run("deletePageAlone", "edda", { params: { id: gone } })).status).toBe(200);
    expect((await s.run("publishPage", "edda", { params: { id: live } })).status).toBe(200);
    pass(2 * MINUTE);
    await s.cron();
    expect(s.missed.map(({ id, blocked }) => [id, blocked])).toEqual([
      [gone, { code: "gone", details: {} }],
      [live, { code: "state", details: {} }],
    ]);
    expect(await s.inbox("edda")).toHaveLength(2);
  });

  it("raises nothing while the commit that marks it fails, and once after the next run that succeeds", async () => {
    let refused = false;
    const s = await site({ tampering: { refuseCommit: () => refused } });
    await s.addUser("edda", ["editor"]);
    const { page, plan } = await emptyPlanned(s);
    pass(2 * MINUTE);
    refused = true;
    expect(await s.cron()).toMatchObject({ emitted: 1, missed: { emitted: 0, failed: [] } });
    refused = false;
    expect(await s.cron()).toMatchObject({ emitted: 0, missed: { emitted: 0 } });
    expect(s.missed).toEqual([]);
    expect((await s.run("pageWorkflow", "edda", { params: { id: page } })).result).toMatchObject({
      schedules: [{ id: plan, state: "pending", blocked: null }],
    });
    pass(CLAIM + 1);
    expect(await s.cron()).toMatchObject({ emitted: 1, missed: { emitted: 1 } });
    expect(s.missed.map(({ eventId }) => eventId)).toEqual([plan]);
    expect(await s.inbox("edda")).toHaveLength(1);
  });

  it("raises it again under the same id after a failed emit, and the inbox keeps one message", async () => {
    let down = true;
    const s = await site({
      tampering: {
        events: (events) => {
          const emit = events.emit.bind(events);
          events.emit = async (name, data) => {
            await emit(name, data);
            if (name === "workflow.missed" && down) throw new Error("bus down");
          };
        },
      },
    });
    await s.addUser("edda", ["editor"]);
    const { plan } = await emptyPlanned(s);
    pass(2 * MINUTE);
    expect(await s.cron()).toMatchObject({
      missed: { emitted: 0, failed: [{ scheduleId: plan, message: "bus down" }] },
    });
    down = false;
    expect(await s.cron()).toMatchObject({ missed: { emitted: 0, failed: [] } });
    pass(CLAIM + 1);
    expect(await s.cron()).toMatchObject({ missed: { emitted: 1, failed: [] } });
    pass(CLAIM + 1);
    expect(await s.cron()).toMatchObject({ missed: { emitted: 0 } });
    expect(s.missed.map(({ eventId }) => eventId)).toEqual([plan, plan]);
    expect(await s.inbox("edda")).toHaveLength(1);
  });

  it("raises the others when one cannot be recorded as raised, and that one again", async () => {
    let failing = true;
    const s = await site({
      tampering: {
        persistence: (db) => {
          const updateMany = db.updateMany.bind(db);
          db.updateMany = async (collection, filter, patch) => {
            if (failing && collection === "workflow_schedules" && "announced" in patch && patch.announced === true) {
              failing = false;
              return err(failure("TRANSIENT", "database is locked"));
            }
            return updateMany(collection, filter, patch);
          };
        },
      },
    });
    await s.addUser("edda", ["editor"]);
    const plans = [(await emptyPlanned(s)).plan, (await emptyPlanned(s)).plan];
    pass(2 * MINUTE);
    expect(await s.cron()).toMatchObject({ missed: { emitted: 1, failed: [{ scheduleId: plans[0] }] } });
    pass(CLAIM + 1);
    expect(await s.cron()).toMatchObject({ missed: { emitted: 1, failed: [] } });
    expect(s.missed.map(({ eventId }) => eventId)).toEqual([...plans, plans[0]]);
    expect(await s.inbox("edda")).toHaveLength(2);
  });

  it("names no person in the event, in the parameters of the message and in the log", async () => {
    const lines: unknown[] = [];
    const keep = (message: string, data?: Record<string, unknown>) => void lines.push([message, data]);
    const logger: Logger = { step: (entry) => void lines.push(entry), info: keep, warn: keep, error: keep };
    const s = await site({ logger });
    const mona = await s.addUser("mona", ["editor"]);
    lines.length = 0;
    await emptyPlanned(s, "mona");
    pass(2 * MINUTE);
    await s.cron();
    const [message] = await s.inbox("mona");
    expect(message).toBeDefined();
    expect(lines.length).toBeGreaterThan(0);
    const said = JSON.stringify([s.missed, message, lines]);
    expect(said).not.toContain("mona");
    expect(said).not.toContain(mona);
  });
});

describe("who hears of a missed schedule", () => {
  async function raised(options: SiteOptions = {}) {
    const s = await site({ notify: false, ...options });
    const edda = await s.addUser("edda", ["editor"]);
    const planned = await emptyPlanned(s);
    pass(2 * MINUTE);
    await s.cron();
    const [event] = s.missed;
    if (event === undefined) throw new Error("no event was raised");
    return { s, edda, event, ...planned };
  }

  it("is the successor when the planner's account was deleted with one", async () => {
    const { s, edda, event } = await raised();
    const finn = await s.addUser("finn", ["editor"]);
    expect((await s.run("deleteUser", "owner", { params: { id: edda }, body: { reassignTo: finn } })).status).toBe(200);
    expect(await s.notify(event)).toMatchObject({ status: 200, result: { delivered: "stored" } });
    expect(await s.inbox("finn")).toHaveLength(1);
  });

  it("is nobody when the planner's account was deleted without one", async () => {
    const { s, edda, event } = await raised();
    expect((await s.run("deleteUser", "owner", { params: { id: edda }, body: {} })).status).toBe(200);
    expect(await s.notify(event)).toMatchObject({ status: 200, result: { skipped: "no-planner" } });
  });

  it("is nobody while the planner is deactivated or may not open the entry", async () => {
    const deactivated = await raised();
    expect((await deactivated.s.run("deactivateUser", "owner", { params: { id: deactivated.edda } })).status).toBe(200);
    expect(await deactivated.s.notify(deactivated.event)).toMatchObject({
      status: 200,
      result: { skipped: "no-account" },
    });
    const refused = await raised();
    expect(
      (await refused.s.run("updateUser", "owner", { params: { id: refused.edda }, body: { roles: ["publisher"] } }))
        .status,
    ).toBe(200);
    expect(await refused.s.notify(refused.event)).toMatchObject({ status: 200, result: { skipped: "no-permission" } });
    expect(await refused.s.inbox("edda")).toEqual([]);
  });

  it("is nobody when the plan was removed, made anew or deleted with its page before the event arrives", async () => {
    const removed = await raised();
    expect((await removed.s.run("unplanPagePublish", "edda", { params: { id: removed.page } })).result).toEqual({
      removed: true,
    });
    expect(await removed.s.notify(removed.event)).toMatchObject({ status: 200, result: { skipped: "gone" } });

    const anew = await raised();
    await anew.s.plan("edda", anew.page, Date.now() + MINUTE);
    expect(await anew.s.notify(anew.event)).toMatchObject({ status: 200, result: { skipped: "gone" } });

    const deleted = await raised();
    expect((await deleted.s.run("deletePage", "edda", { params: { id: deleted.page } })).status).toBe(200);
    expect(await deleted.s.notify(deleted.event)).toMatchObject({ status: 200, result: { skipped: "gone" } });
    for (const { s } of [removed, anew, deleted]) expect(await s.inbox("edda")).toEqual([]);
  });

  it("is nobody through the pipeline of another collection", async () => {
    const { s, event } = await raised();
    expect(await s.notify({ ...event, collection: "news" })).toMatchObject({
      status: 200,
      result: { skipped: "collection" },
    });
    expect(await s.notify({ collection: "pages" })).toMatchObject({ status: 400, code: "VALIDATION" });
  });

  it("is the planner twice, with two times, when the plan is made anew and missed again", async () => {
    const s = await site();
    await s.addUser("edda", ["editor"]);
    const { page, at } = await emptyPlanned(s);
    pass(2 * MINUTE);
    await s.cron();
    const again = Date.now() + MINUTE;
    await s.plan("edda", page, again);
    pass(2 * MINUTE);
    await s.cron();
    expect((await s.inbox("edda")).map(({ params }) => params.plannedAt).sort()).toEqual([at, again]);
  });
});

describe("a missed schedule while something is down", () => {
  const OUTAGES: Array<[what: string, tampering: (down: () => boolean) => NonNullable<SiteOptions["tampering"]>]> = [
    [
      "the accounts cannot be read",
      (down) => ({
        persistence: (db) => {
          const findOne = db.findOne.bind(db);
          db.findOne = async (collection, filter) =>
            down() && collection === "authn_users"
              ? err(failure("TRANSIENT", "database is locked"))
              : findOne(collection, filter);
        },
      }),
    ],
    [
      "the permission check cannot answer",
      (down) => ({
        authz: (authz) => {
          const can = authz.can.bind(authz);
          authz.can = async (identity, permission) =>
            down() && permission === "pages.manage"
              ? err(failure("TRANSIENT", "the directory is unreachable"))
              : can(identity, permission);
        },
      }),
    ],
    [
      "the plans cannot be read",
      (down) => ({
        persistence: (db) => {
          const findOne = db.findOne.bind(db);
          db.findOne = async (collection, filter) =>
            down() && collection === "workflow_schedules"
              ? err(failure("TRANSIENT", "database is locked"))
              : findOne(collection, filter);
        },
      }),
    ],
  ];

  it.each(OUTAGES)("loses no message when %s: the queue repeats the run until it can", async (_what, tampering) => {
    let down = false;
    const s = await site({ delivery: "queue", tampering: tampering(() => down) });
    await s.addUser("edda", ["editor"]);
    await emptyPlanned(s);
    pass(2 * MINUTE);
    down = true;
    await s.cron();
    await vi.waitFor(async () => {
      await s.cron();
      expect(s.missed).toHaveLength(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    down = false;
    await vi.waitFor(async () => expect(await s.inbox("edda")).toHaveLength(1));
    expect((await s.run("eventsDeliveryStatus", "owner")).result).toMatchObject({ dead: 0 });
  });
});

describe("a site that reports missed schedules later", () => {
  it("raises nothing for what it missed until then, and reports what it misses from then on", async () => {
    const file = databaseFile();
    const before = await bootSite(module, { file, report: false, notify: false });
    await before.addUser("edda", ["editor"]);
    const { page, plan } = await emptyPlanned(before);
    pass(2 * MINUTE);
    expect(await before.cron()).toEqual({ emitted: 1, late: 0, failed: [] });
    expect((await before.run("pageWorkflow", "edda", { params: { id: page } })).result).toMatchObject({
      schedules: [{ id: plan, state: "missed", blocked: { code: "incomplete" } }],
    });
    await before.kestrel.stop();

    const s = await site({ file });
    pass(CLAIM + 1);
    expect(await s.cron()).toMatchObject({ missed: { emitted: 0, failed: [] } });
    const { plan: later } = await emptyPlanned(s);
    pass(2 * MINUTE);
    await s.cron();
    expect(s.missed.map(({ eventId }) => eventId)).toEqual([later]);
    expect(await s.inbox("edda")).toHaveLength(1);
  });
});

describe("a site that wires only one half of the report", () => {
  const warned = async (options: SiteOptions) =>
    (await site(options)).kestrel.warnings.flatMap((warning) =>
      warning.code === "module-warning" ? [[warning.module, warning.check, warning.pipeline]] : [],
    );

  it("is warned at boot, a complete one is not", async () => {
    expect(await warned({})).toEqual([]);
    expect(await warned({ notify: false })).toEqual([
      ["workflow/default", "schedule-event-without-trigger", "emitDueTransitions"],
    ]);
    expect(await warned({ report: false })).toEqual([
      ["workflow/default", "missed-schedules-not-reported", "notifyMissedPages"],
    ]);
  });
});

describe("schedules from before the update", () => {
  const BEFORE = {
    collection: "string",
    documentId: "string",
    locale: "string",
    transition: "string",
    at: "number",
    byId: "string",
    byName: "string",
    createdAt: "number",
    state: "string",
    blocked: "json",
    claimedUntil: "number",
  } as const;

  it("stay silent when they were missed by then, and report when they are missed afterwards", async () => {
    const file = databaseFile();
    const first = await bootSite(module, { file });
    const edda = await first.addUser("edda", ["editor"]);
    const [silent, reported] = [await first.addPage("edda"), await first.addPage("edda")];
    await first.kestrel.stop();

    const raw = new DatabaseSync(file);
    raw.exec("DROP TABLE workflow_schedules");
    raw.close();
    const db = createPersistenceSqlite({ file });
    expectOk(await db.ensureCollection("workflow_schedules", BEFORE));
    const row = {
      collection: "pages",
      locale: "de",
      transition: "publish",
      at: START - MINUTE,
      byId: edda,
      byName: "edda",
      createdAt: START - DAY,
      claimedUntil: 0,
    };
    expectOk(
      await db.createOne("workflow_schedules", {
        ...row,
        id: "s-old",
        documentId: silent,
        state: "missed",
        blocked: { code: "incomplete" },
      }),
    );
    expectOk(
      await db.createOne("workflow_schedules", {
        ...row,
        id: "s-planned",
        documentId: reported,
        state: "pending",
        blocked: null,
        at: START - 2 * DAY,
      }),
    );
    db.close();

    const s = await site({ file });
    await s.cron();
    pass(CLAIM + 1);
    await s.cron();
    expect(s.missed.map(({ eventId }) => eventId)).toEqual(["s-planned"]);
    expect(await s.inbox("edda")).toHaveLength(1);
  });
});
