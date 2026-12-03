import { describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { WORKFLOW_TEST_MODEL, workflowContractTests } from "@michaelthielemann/kestrel-contracts/workflow.contract.test";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { configSchema, expandWorkflows, type WorkflowConfigInput } from "./definitions.ts";
import { createWorkflowDefault } from "./impl.ts";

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
    expect(expectOk(await workflow.status(target, ALICE))?.options.find((o) => o.transition === "approve")?.blocked?.code).toBe("unknownActor");
    expectOk(await workflow.run({ target, transition: "reject", actor: BOB, comment: "again" }));
    expectOk(await workflow.run({ target, transition: "submit", actor: ALICE }));
    const refused = expectErr(await workflow.run({ target, transition: "approve", actor: ALICE }), "CONFLICT");
    expect(refused.details).toMatchObject({ reason: "blocked", code: "sameActor" });
    expectOk(await workflow.run({ target, transition: "approve", actor: BOB }));
  });

  it("blocks publish while a required field of the locale is empty", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, { collections: { articles: { transitions: { publish: { from: "draft", to: "published", when: ["complete"] } } } } }, Date.now);
    const doc = expectOk(await content.create("articles", { title: "Spring", status: "draft" }, { locale: "de" }));
    expectOk(await content.update("articles", doc.id, { status: "draft" }, { locale: "en" }));
    const en = { collection: "articles", documentId: doc.id, locale: "en" };
    expect(expectErr(await workflow.run({ target: en, transition: "publish", actor: ALICE }), "CONFLICT").details).toMatchObject({ code: "incomplete" });
    expectOk(await workflow.run({ target: { ...en, locale: "de" }, transition: "publish", actor: ALICE }));
  });

  it("publishes a translation only after the default locale with defaultLocaleIn", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, { collections: { articles: { transitions: { publish: { from: "draft", to: "published", when: [{ defaultLocaleIn: ["published"] }] } } } } }, Date.now);
    const doc = expectOk(await content.create("articles", { title: "Spring", status: "draft" }, { locale: "de" }));
    expectOk(await content.update("articles", doc.id, { title: "Spring", status: "draft" }, { locale: "en" }));
    const de = { collection: "articles", documentId: doc.id, locale: "de" };
    const en = { ...de, locale: "en" };
    expect(expectErr(await workflow.run({ target: en, transition: "publish", actor: ALICE }), "CONFLICT").details).toMatchObject({ code: "defaultLocale" });
    expectOk(await workflow.run({ target: de, transition: "publish", actor: ALICE }));
    expectOk(await workflow.run({ target: en, transition: "publish", actor: ALICE }));
  });

  it("refuses a transition of a version the caller has not seen, and one without its required comment", async () => {
    const { content, workflow } = await harness(WORKFLOW_TEST_MODEL, SUITE_CONFIG, Date.now);
    const doc = expectOk(await content.create("notes", { title: "Hours", status: "draft" }));
    const target = { collection: "notes", documentId: doc.id, locale: "de" };
    expect(expectErr(await workflow.run({ target, transition: "publish", actor: ALICE, expectedUpdatedAt: doc.updatedAt - 1 }), "CONFLICT").details).toMatchObject({ reason: "stale", updatedAt: doc.updatedAt });
    expectOk(await workflow.run({ target, transition: "publish", actor: ALICE, expectedUpdatedAt: doc.updatedAt }));
    const article = expectOk(await content.create("articles", { title: "Spring", status: "review" }, { locale: "de" }));
    expectErr(await workflow.run({ target: { collection: "articles", documentId: article.id, locale: "de" }, transition: "reject", actor: BOB }), "VALIDATION");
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
