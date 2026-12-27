import { describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { WORKFLOW_TEST_MODEL } from "@michaelthielemann/kestrel-contracts/workflow.contract.test";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { configSchema, expandWorkflows } from "./definitions.ts";
import { createWorkflowDefault, SCHEDULES, type ScheduleRow } from "./impl.ts";
import { createMissedSchedules } from "./missed.ts";

const ALICE = { id: "u-alice", name: "Alice" };
const CONFIG = configSchema.parse({
  collections: { articles: { transitions: { publish: { from: "draft", to: "published", schedulable: true } } } },
  claimSeconds: 60,
  latenessSeconds: 600,
});
const NOTHING_HAPPENS = async () => {};

async function harness() {
  let clock = 1000;
  const now = () => clock;
  const db = createFakePersistence();
  const content = await createContentDefault(WORKFLOW_TEST_MODEL, db, now);
  const lines: unknown[] = [];
  const keep = (message: string, data?: Record<string, unknown>) => void lines.push([message, data]);
  const logger: Logger = { step: () => {}, info: keep, warn: keep, error: keep };
  const process = async (
    inWrite: {
      store?: (patch: Record<string, unknown>) => Promise<void>;
      content?: Content["update"];
      read?: Content["get"];
      config?: typeof CONFIG;
    } = {},
  ) => {
    const store: Persistence = {
      ...db,
      updateMany: async (collection, filter, patch) => {
        if (collection === SCHEDULES) await (inWrite.store ?? NOTHING_HAPPENS)(patch);
        return db.updateMany(collection, filter, patch);
      },
    };
    const own: Content = {
      ...content,
      ...(inWrite.content === undefined ? {} : { update: inWrite.content }),
      ...(inWrite.read === undefined ? {} : { get: inWrite.read }),
    };
    const config = inWrite.config ?? CONFIG;
    const workflow = await createWorkflowDefault(config, expandWorkflows(config, WORKFLOW_TEST_MODEL), {
      db: store,
      content: own,
      now,
      logger,
    });
    workflow.reportsMissed = true;
    return { workflow, missed: createMissedSchedules(config, { db: store, now }) };
  };
  const first = await process();
  const article = expectOk(await content.create("articles", { title: "Spring", status: "draft" }, { locale: "de" }));
  const target = { collection: "articles", documentId: article.id, locale: "de" };
  const plan = expectOk(await first.workflow.schedule(target, "publish", 2000, ALICE));
  const stored = async () => expectOk(await db.findOne<ScheduleRow>(SCHEDULES, { id: plan.id }));
  return { process, plan, target, stored, lines, at: (time: number) => void (clock = time) };
}

const LATE = 2000 + 600_001;

describe("a schedule two processes work on", () => {
  it("is marked missed as late by one of them, which alone counts it", async () => {
    const { process, stored, at } = await harness();
    const second = await process();
    const first = await process({ store: async () => void expectOk(await second.workflow.claimDue()) });
    at(LATE);
    const passes = await Promise.all([second, first].map(({ workflow }) => workflow.claimDue()));
    expect(passes.map((pass) => expectOk(pass).late).sort()).toEqual([0, 1]);
    expect(await stored()).toMatchObject({ state: "missed", blocked: { code: "late" }, announced: false });
  });

  it("stays reported when a process that found it due before marks it late afterwards", async () => {
    const { process, stored, at } = await harness();
    const second = await process();
    const report = async () => {
      expectOk(await second.workflow.claimDue());
      for (const row of expectOk(await second.missed.claim())) expectOk(await second.missed.recordAnnounced(row));
    };
    const first = await process({ store: report });
    at(LATE);
    expect(expectOk(await first.workflow.claimDue())).toEqual({ won: [], late: 0 });
    expect(await stored()).toMatchObject({ state: "missed", announced: true });
    expect(expectOk(await second.missed.claim())).toEqual([]);
  });

  it("stays reported when its event reaches a process too late that read it as planned", async () => {
    const { process, plan, stored, at } = await harness();
    const second = await process();
    const first = await process({
      store: async (patch) => {
        if (patch.state !== "missed") return;
        expectOk(await second.workflow.claimDue());
        for (const row of expectOk(await second.missed.claim())) expectOk(await second.missed.recordAnnounced(row));
      },
    });
    at(LATE);
    expect(expectOk(await first.workflow.applyScheduled(plan.id))).toEqual({ skipped: "gone" });
    expect(await stored()).toMatchObject({ state: "missed", announced: true });
  });

  async function overtaken(outcome: "refused" | "down") {
    const h = await harness();
    const second = await h.process({ content: async () => err(failure("VALIDATION", "the title is too long")) });
    const first = await h.process({
      content: async () => {
        h.at(2000 + 60_002);
        const [won] = expectOk(await second.workflow.claimDue()).won;
        expect(expectOk(await second.workflow.applyScheduled(won?.id ?? ""))).toMatchObject({
          missed: { code: "invalid" },
        });
        for (const row of expectOk(await second.missed.claim())) expectOk(await second.missed.recordAnnounced(row));
        return err(
          outcome === "down" ? failure("TRANSIENT", "database is locked") : failure("NOT_FOUND", "no such article"),
        );
      },
    });
    h.at(2001);
    const [won] = expectOk(await first.workflow.claimDue()).won;
    return { ...h, ended: await first.workflow.applyScheduled(won?.id ?? "") };
  }

  it("stays missed and reported when the run of the process that lost it fails", async () => {
    const { ended, stored } = await overtaken("down");
    expectErr(ended, "TRANSIENT");
    expect(await stored()).toMatchObject({ state: "missed", blocked: { code: "invalid" }, announced: true });
  });

  it("keeps its reason and stays reported when the run of the process that lost it is refused", async () => {
    const { ended, stored } = await overtaken("refused");
    expect(expectOk(ended)).toEqual({ skipped: "gone" });
    expect(await stored()).toMatchObject({ state: "missed", blocked: { code: "invalid" }, announced: true });
  });

  it("is claimed for its report by one of them, and by the other once that claim expired", async () => {
    const { process, plan, at } = await harness();
    const [first, second] = [await process(), await process()];
    at(LATE);
    expectOk(await first.workflow.claimDue());
    const claims = await Promise.all([first.missed.claim(), second.missed.claim()]);
    expect(claims.flatMap((claim) => expectOk(claim).map(({ id }) => id))).toEqual([plan.id]);
    at(LATE + 60_000);
    expect(expectOk(await second.missed.claim())).toEqual([]);
    at(LATE + 60_001);
    expect(expectOk(await second.missed.claim())).toHaveLength(1);
  });

  it("is recorded as reported only while it is missed and waits for its report", async () => {
    const { process, stored, at } = await harness();
    const { workflow, missed } = await process();
    const planned = await stored();
    if (planned === null) throw new Error("no schedule is stored");
    expectOk(await missed.recordAnnounced(planned));
    expect(await stored()).toEqual(planned);
    workflow.reportsMissed = false;
    at(LATE);
    expect(expectOk(await workflow.claimDue())).toEqual({ won: [], late: 1 });
    expectOk(await missed.recordAnnounced(planned));
    expect(await stored()).toMatchObject({ state: "missed", announced: null });
  });
});

describe("a schedule that is refused as invalid", () => {
  const REFUSED = "workflow/default: a planned transition was refused and did not run; the schedule is marked missed";

  it("leaves one warning with the stored text and no person", async () => {
    const { process, plan, target, lines, at } = await harness();
    const { workflow } = await process({ content: async () => err(failure("VALIDATION", "the title is too long")) });
    at(2001);
    expect(expectOk(await workflow.applyScheduled(plan.id))).toEqual({
      missed: { code: "invalid", details: { message: "the title is too long" } },
    });
    expect(lines).toEqual([
      [
        REFUSED,
        {
          scheduleId: plan.id,
          ...target,
          transition: "publish",
          error: "the title is too long",
          hint: "correct the document and plan the transition again",
        },
      ],
    ]);
  });

  it("names the workflow and not the document when the transition is no longer in it", async () => {
    const { process, plan, target, lines, at } = await harness();
    const renamed = configSchema.parse({
      collections: { articles: { transitions: { release: { from: "draft", to: "published", schedulable: true } } } },
      claimSeconds: 60,
      latenessSeconds: 600,
    });
    const { workflow } = await process({ config: renamed });
    at(2001);
    const error = 'workflow/default: "articles" has no transition "publish"';
    expect(expectOk(await workflow.applyScheduled(plan.id))).toEqual({
      missed: { code: "invalid", details: { message: error } },
    });
    expect(lines).toEqual([
      [
        REFUSED,
        {
          scheduleId: plan.id,
          ...target,
          transition: "publish",
          error,
          hint: 'name the transition "publish" in the workflow of "articles" again, or plan one it has',
        },
      ],
    ]);
  });

  it("leaves a warning without a fix when the document could not be judged", async () => {
    const { process, plan, target, lines, at } = await harness();
    const { workflow } = await process({
      read: async () => err(failure("VALIDATION", "the id is not one of this store")),
    });
    at(2001);
    expect(expectOk(await workflow.applyScheduled(plan.id))).toMatchObject({ missed: { code: "invalid" } });
    expect(lines).toEqual([
      [REFUSED, { scheduleId: plan.id, ...target, transition: "publish", error: "the id is not one of this store" }],
    ]);
  });

  it("is the only reason that leaves one", async () => {
    const { process, plan, lines, at } = await harness();
    const { workflow } = await process();
    at(LATE);
    expect(expectOk(await workflow.applyScheduled(plan.id))).toMatchObject({ missed: { code: "late" } });
    expect(lines).toEqual([]);
  });
});
