import { describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import {
  WORKFLOW_TEST_MODEL,
  workflowContractTests,
} from "@michaelthielemann/kestrel-contracts/workflow.contract.test";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { configSchema, expandWorkflows, type WorkflowConfigInput } from "./definitions.ts";
import { createWorkflowDefault, SCHEDULES } from "./impl.ts";

const SUITE_CONFIG: WorkflowConfigInput = { collections: { notes: "default", articles: "review" } };

async function harness(model: ContentModel, config: WorkflowConfigInput, now: () => number) {
  const db = createFakePersistence();
  const content = await createContentDefault(model, db, now);
  const parsed = configSchema.parse(config);
  const workflow = await createWorkflowDefault(parsed, expandWorkflows(parsed, model), { db, content, now });
  return { db, content, workflow };
}

workflowContractTests(async ({ model, now }) => {
  const { content, workflow } = await harness(model, SUITE_CONFIG, now);
  return {
    workflow,
    content,
    transition: async (target, transition, actor, comment) => {
      const done = await workflow.run({ target, transition, actor, ...(comment === undefined ? {} : { comment }) });
      return done.ok ? { ok: true, value: done.value.entry } : done;
    },
    runDue: async () => {
      expectOk(await workflow.runDue());
    },
  };
});

const ALICE = { id: "u-alice", name: "Alice" };
const BOB = { id: "u-bob", name: "Bob" };

describe("workflow/default conditions", () => {
  it("blocks approve by the person who submitted, and with no submit on record", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    const doc = expectOk(await content.create("articles", { title: "Spring", status: "review" }, { locale: "de" }));
    const target = { collection: "articles", documentId: doc.id, locale: "de" };
    expect(
      expectOk(await workflow.status(target, ALICE))?.options.find((o) => o.transition === "approve")?.blocked?.code,
    ).toBe("unknownActor");
    expectOk(await workflow.run({ target, transition: "reject", actor: BOB, comment: "again" }));
    expectOk(await workflow.run({ target, transition: "submit", actor: ALICE }));
    const refused = expectErr(await workflow.run({ target, transition: "approve", actor: ALICE }), "CONFLICT");
    expect(refused.details).toMatchObject({ reason: "blocked", code: "sameActor" });
    expectOk(await workflow.run({ target, transition: "approve", actor: BOB }));
  });

  it("blocks publish while a required field of the locale is empty", async () => {
    const { content, workflow } = await harness(
      WORKFLOW_TEST_MODEL,
      {
        collections: { articles: { transitions: { publish: { from: "draft", to: "published", when: ["complete"] } } } },
      },
      Date.now,
    );
    const doc = expectOk(await content.create("articles", { title: "Spring", status: "draft" }, { locale: "de" }));
    expectOk(await content.update("articles", doc.id, { status: "draft" }, { locale: "en" }));
    const en = { collection: "articles", documentId: doc.id, locale: "en" };
    expect(
      expectErr(await workflow.run({ target: en, transition: "publish", actor: ALICE }), "CONFLICT").details,
    ).toMatchObject({ code: "incomplete" });
    expectOk(await workflow.run({ target: { ...en, locale: "de" }, transition: "publish", actor: ALICE }));
  });

  it("publishes a translation only after the default locale with defaultLocaleIn", async () => {
    const { content, workflow } = await harness(
      WORKFLOW_TEST_MODEL,
      {
        collections: {
          articles: {
            transitions: { publish: { from: "draft", to: "published", when: [{ defaultLocaleIn: ["published"] }] } },
          },
        },
      },
      Date.now,
    );
    const doc = expectOk(await content.create("articles", { title: "Spring", status: "draft" }, { locale: "de" }));
    expectOk(await content.update("articles", doc.id, { title: "Spring", status: "draft" }, { locale: "en" }));
    const de = { collection: "articles", documentId: doc.id, locale: "de" };
    const en = { ...de, locale: "en" };
    expect(
      expectErr(await workflow.run({ target: en, transition: "publish", actor: ALICE }), "CONFLICT").details,
    ).toMatchObject({ code: "defaultLocale" });
    expectOk(await workflow.run({ target: de, transition: "publish", actor: ALICE }));
    expectOk(await workflow.run({ target: en, transition: "publish", actor: ALICE }));
  });

  it("refuses a transition of a version the caller has not seen, and one without its required comment", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    const doc = expectOk(await content.create("notes", { title: "Hours", status: "draft" }));
    const target = { collection: "notes", documentId: doc.id, locale: "de" };
    expect(
      expectErr(
        await workflow.run({ target, transition: "publish", actor: ALICE, expectedUpdatedAt: doc.updatedAt - 1 }),
        "CONFLICT",
      ).details,
    ).toMatchObject({ reason: "stale", updatedAt: doc.updatedAt });
    expectOk(await workflow.run({ target, transition: "publish", actor: ALICE, expectedUpdatedAt: doc.updatedAt }));
    const article = expectOk(await content.create("articles", { title: "Spring", status: "review" }, { locale: "de" }));
    expectErr(
      await workflow.run({
        target: { collection: "articles", documentId: article.id, locale: "de" },
        transition: "reject",
        actor: BOB,
      }),
      "VALIDATION",
    );
  });

  it("keeps a comment as it was typed, and takes one of white space alone for none where a comment is required", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    const commented = async (comment: string) => {
      const article = expectOk(
        await content.create("articles", { title: "Spring", status: "review" }, { locale: "de" }),
      );
      return workflow.run({
        target: { collection: "articles", documentId: article.id, locale: "de" },
        transition: "reject",
        actor: BOB,
        comment,
      });
    };
    expect(expectOk(await commented("  Two lines\n\tand a bell \u0007 \n")).entry.comment).toBe(
      "  Two lines\n\tand a bell \u0007 \n",
    );
    expect(expectOk(await commented("Fix\u0000 it \ud800")).entry.comment).toBe("Fix it ");
    for (const blank of ["", " \n\t", "\u00a0", "\u0000"])
      expect(expectErr(await commented(blank), "VALIDATION").details).toMatchObject({ reason: "comment" });
  });

  it("refuses a comment the transition does not take, naming the way out, and changes nothing", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    const doc = expectOk(await content.create("notes", { title: "Hours", status: "draft" }));
    const target = { collection: "notes", documentId: doc.id, locale: "de" };
    for (const comment of ["New hours", " ", "\n", "Fix\u0000 it"]) {
      const refused = expectErr(
        await workflow.run({ target, transition: "publish", actor: ALICE, comment }),
        "VALIDATION",
      );
      expect(refused, JSON.stringify(comment)).toMatchObject({
        message: 'workflow/default: "publish" of "notes" takes no comment, and one was sent',
        details: { reason: "comment-not-taken", transition: "publish" },
        hint: 'leave the comment out, or set comment to "optional" for "publish" in the workflow of "notes"',
      });
    }
    expect(expectOk(await workflow.status(target, ALICE))?.state).toBe("draft");
    expect(expectOk(await workflow.history(target)).total).toBe(0);
  });

  it("runs a transition without comments for an empty comment, null and none at all", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    for (const comment of ["", null, undefined, "\u0000"]) {
      const doc = expectOk(await content.create("notes", { title: "Hours", status: "draft" }));
      const target = { collection: "notes", documentId: doc.id, locale: "de" };
      expect(
        expectOk(
          await workflow.run({
            target,
            transition: "publish",
            actor: ALICE,
            ...(comment === undefined ? {} : { comment }),
          }),
        ).entry.comment,
        JSON.stringify(comment),
      ).toBeNull();
    }
  });

  it("anonymises a deleted account in history and schedules", async () => {
    let clock = 1_000;
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, () => clock);
    const doc = expectOk(await content.create("notes", { title: "Hours", status: "draft" }));
    const target = { collection: "notes", documentId: doc.id, locale: "de" };
    expectOk(await workflow.run({ target, transition: "publish", actor: ALICE }));
    expectOk(await workflow.schedule(target, "unpublish", 5_000, ALICE));
    expect(expectOk(await workflow.reassignActor("u-alice", null))).toBe(2);
    expect(expectOk(await workflow.history(target)).items[0]?.actor).toEqual({ id: null, name: null });
    expect(expectOk(await workflow.status(target, BOB))?.schedules[0]?.by).toEqual({ id: null, name: null });
    clock = 6_000;
    expectOk(await workflow.runDue());
    expect(expectOk(await workflow.status(target, BOB))?.state).toBe("draft");
  });
});

describe("workflow/default schedules", () => {
  it("keeps the earlier plan when the new one cannot be stored, also outside an atomic group", async () => {
    const { db, content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, () => 1_000);
    const doc = expectOk(await content.create("articles", { title: "Offer", status: "published" }, { locale: "de" }));
    const target = { collection: "articles", documentId: doc.id, locale: "de" };
    expectOk(await workflow.schedule(target, "unpublish", 2_000, ALICE));
    const createOne = db.createOne.bind(db);
    db.createOne = async () => err(failure("TRANSIENT", "disk I/O error"));
    expectErr(await workflow.schedule(target, "unpublish", 3_000, ALICE), "TRANSIENT");
    db.createOne = createOne;
    expect(expectOk(await workflow.status(target, ALICE))?.schedules.map(({ at }) => at)).toEqual([2_000]);
  });

  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;

  async function planned(transition: "publish" | "unpublish", at: number, clock: { now: number }) {
    const made = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, () => clock.now);
    const doc = expectOk(await made.content.create("notes", { title: "Hours", status: "draft" }));
    const target = { collection: "notes", documentId: doc.id, locale: "de" };
    if (transition === "unpublish") expectOk(await made.workflow.run({ target, transition: "publish", actor: BOB }));
    const schedule = expectOk(await made.workflow.schedule(target, transition, at, ALICE));
    return { ...made, target, schedule };
  }

  it("runs a schedule exactly once when two passes claim and run it in parallel", async () => {
    const clock = { now: 1_000 };
    const { workflow, target } = await planned("publish", 1_000 + MINUTE, clock);
    clock.now += 2 * MINUTE;
    const [first, second] = await Promise.all([workflow.claimDue(), workflow.claimDue()]);
    expect([...expectOk(first).won, ...expectOk(second).won]).toHaveLength(1);
    const ran = await Promise.all(
      [...expectOk(first).won, ...expectOk(second).won].flatMap((s) => [
        workflow.applyScheduled(s.id),
        workflow.applyScheduled(s.id),
      ]),
    );
    expect(ran.map((outcome) => Object.keys(expectOk(outcome))[0]).sort()).toEqual(["ran", "skipped"]);
    expect(expectOk(await workflow.history(target)).items).toHaveLength(1);
  });

  it("runs two parallel passes of the whole runner once", async () => {
    const clock = { now: 1_000 };
    const { workflow, target } = await planned("publish", 1_000 + MINUTE, clock);
    clock.now += 2 * MINUTE;
    const counts = await Promise.all([workflow.runDue(), workflow.runDue()]);
    expect(counts.map((count) => expectOk(count)).reduce((a, b) => a + b)).toBe(1);
    expect(expectOk(await workflow.history(target)).items).toHaveLength(1);
  });

  it("leaves a claimed schedule to its holder until the claim expires", async () => {
    const clock = { now: 1_000 };
    const { workflow } = await planned("publish", 1_000 + MINUTE, clock);
    clock.now += 2 * MINUTE;
    expect(expectOk(await workflow.claimDue()).won).toHaveLength(1);
    clock.now += 5 * MINUTE;
    expect(expectOk(await workflow.claimDue()).won).toEqual([]);
    clock.now += 6 * MINUTE;
    expect(expectOk(await workflow.claimDue()).won).toHaveLength(1);
  });

  it("marks a publish more than a day overdue missed as late, and runs an unpublish however late", async () => {
    const clock = { now: 1_000 };
    const late = await planned("publish", 1_000 + MINUTE, clock);
    clock.now += MINUTE + DAY + 1;
    expect(expectOk(await late.workflow.claimDue())).toEqual({ won: [], late: 1 });
    const [missed] = expectOk(await late.workflow.status(late.target, ALICE))?.schedules ?? [];
    expect(missed).toMatchObject({ state: "missed", blocked: { code: "late" } });
    expect(expectOk(await late.workflow.status(late.target, ALICE))?.state).toBe("draft");

    clock.now = 1_000;
    const offline = await planned("unpublish", 1_000 + MINUTE, clock);
    clock.now += MINUTE + 30 * DAY;
    expect(expectOk(await offline.workflow.runDue())).toBe(1);
    expect(expectOk(await offline.workflow.status(offline.target, ALICE))?.state).toBe("draft");
  });

  it("marks a publish missed as late when its delivery arrives after the lateness window", async () => {
    const clock = { now: 1_000 };
    const { workflow, target } = await planned("publish", 1_000 + MINUTE, clock);
    clock.now += 2 * MINUTE;
    const [won] = expectOk(await workflow.claimDue()).won;
    clock.now += DAY;
    expect(expectOk(await workflow.applyScheduled(won?.id ?? ""))).toMatchObject({ missed: { code: "late" } });
    expect(expectOk(await workflow.status(target, ALICE))?.state).toBe("draft");
  });

  it("takes a schedule again whose run stopped half-way once its claim expired", async () => {
    const clock = { now: 1_000 };
    const { workflow, db, target, schedule } = await planned("publish", 1_000 + MINUTE, clock);
    clock.now += 2 * MINUTE;
    expect(expectOk(await workflow.claimDue()).won).toHaveLength(1);
    expectOk(await db.updateOne(SCHEDULES, schedule.id, { state: "running" }));
    clock.now += 5 * MINUTE;
    expect(expectOk(await workflow.runDue())).toBe(0);
    clock.now += 6 * MINUTE;
    expect(expectOk(await workflow.runDue())).toBe(1);
    expect(expectOk(await workflow.status(target, ALICE))?.state).toBe("published");
  });

  it("skips a schedule that is gone, and marks one whose document is gone missed", async () => {
    const clock = { now: 1_000 };
    const { workflow, content, target, schedule } = await planned("publish", 1_000 + MINUTE, clock);
    expect(expectOk(await workflow.applyScheduled("no-such-schedule"))).toEqual({ skipped: "gone" });
    expectOk(await content.remove("notes", target.documentId));
    clock.now += 2 * MINUTE;
    expect(expectOk(await workflow.applyScheduled(schedule.id))).toEqual({ missed: { code: "gone" } });
  });
});

describe("workflow/default refusals", () => {
  it("tells a collection without a workflow from a locale the content model does not declare", async () => {
    const { workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    const unconfigured = expectErr(
      await workflow.run({
        target: { collection: "pages", documentId: "a", locale: "de" },
        transition: "publish",
        actor: ALICE,
      }),
      "NOT_FOUND",
    );
    expect([unconfigured.message, unconfigured.details]).toEqual([
      `workflow/default: "pages" has no workflow`,
      { reason: "no-workflow" },
    ]);
    const foreign = expectErr(
      await workflow.schedule(
        { collection: "notes", documentId: "a", locale: "xx" },
        "publish",
        Date.now() + 1000,
        ALICE,
      ),
      "NOT_FOUND",
    );
    expect([foreign.message, foreign.details]).toEqual([
      `workflow/default: locale "xx" is not configured`,
      { reason: "unknown-locale" },
    ]);
  });

  it("names the states a schedule starts from and the states the document will be in", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    const doc = expectOk(await content.create("notes", { title: "Hours", status: "draft" }));
    const error = expectErr(
      await workflow.schedule(
        { collection: "notes", documentId: doc.id, locale: "de" },
        "unpublish",
        Date.now() + 60_000,
        ALICE,
      ),
      "CONFLICT",
    );
    expect([error.message, error.details]).toEqual([
      `workflow/default: "unpublish" starts from published; the document will be in draft`,
      { reason: "state" },
    ]);
  });

  it("says in words what blocks a transition, without naming a person", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    const doc = expectOk(await content.create("articles", { title: "Spring", status: "review" }, { locale: "de" }));
    const target = { collection: "articles", documentId: doc.id, locale: "de" };
    const approve = async () =>
      expectErr(await workflow.run({ target, transition: "approve", actor: ALICE }), "CONFLICT").message;
    expect(await approve()).toBe("workflow/default: transition blocked: who ran submit is not recorded");
    expectOk(await workflow.run({ target, transition: "reject", actor: BOB, comment: "again" }));
    expectOk(await workflow.run({ target, transition: "submit", actor: ALICE }));
    expect(await approve()).toBe(
      "workflow/default: transition blocked: the person who ran submit cannot run this one as well",
    );
  });

  it("keeps the text of a storage error out of the answer and in the cause", async () => {
    const { db, content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    const doc = expectOk(await content.create("notes", { title: "Hours", status: "draft" }));
    db.findMany = async () =>
      err(failure("TRANSIENT", "SQLITE_IOERR: /srv/data/site.db", { details: { reason: "storage-damaged" } }));
    const error = expectErr(
      await workflow.history({ collection: "notes", documentId: doc.id, locale: "de" }),
      "TRANSIENT",
    );
    expect(error.message).toBe("workflow/default: could not read or write the workflow state");
    expect(error.details).toEqual({ reason: "storage-damaged" });
    expect(error.cause).toMatchObject({ message: "SQLITE_IOERR: /srv/data/site.db" });
  });
});

describe("workflow/default: the order of new history entries", () => {
  it.each([
    ["the store names none", undefined, "start again once the store answers"],
    ["the store names one", "check the disk", "check the disk"],
  ])("does not start where the newest entry cannot be read, and says what helps when %s", async (_case, hint, fix) => {
    const db = createFakePersistence();
    const content = await createContentDefault(WORKFLOW_TEST_MODEL, db, Date.now);
    const parsed = configSchema.parse(SUITE_CONFIG);
    const unreadable: Persistence = {
      ...db,
      findMany: boundaryCast<Persistence["findMany"]>(
        async () => err({ ...failure("TRANSIENT", "the store is busy"), ...(hint === undefined ? {} : { hint }) }),
        "host",
      ),
    };
    await expect(
      createWorkflowDefault(parsed, expandWorkflows(parsed, WORKFLOW_TEST_MODEL), {
        db: unreadable,
        content,
        now: Date.now,
      }),
    ).rejects.toThrow(
      `workflow/default: cannot read the newest entry of "workflow_history": the store is busy; ${fix}`,
    );
  });
});
