import { afterEach, describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { WORKFLOW_TEST_MODEL } from "@michaelthielemann/kestrel-contracts/workflow.contract.test";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { configSchema, expandWorkflows } from "./definitions.ts";
import { createWorkflowDefault, HISTORY, SCHEDULES } from "./impl.ts";
import { createMissedSchedules } from "./missed.ts";

const HISTORY_INDEX = declaredIndexName(HISTORY, ["collection", "documentId", "locale", "at"]);
const SCHEDULES_INDEX = declaredIndexName(SCHEDULES, ["state", "at"]);
const ALICE = { id: "u-alice", name: "Alice" };
const AT = 1_000_000;

let probe: PlanProbe;
afterEach(() => probe.stop());

async function harness() {
  probe = probePlans();
  const content = await createContentDefault(WORKFLOW_TEST_MODEL, probe.db, () => AT);
  const parsed = configSchema.parse({ collections: { notes: "default", articles: "review" } });
  const workflow = await createWorkflowDefault(parsed, expandWorkflows(parsed, WORKFLOW_TEST_MODEL), {
    db: probe.db,
    content,
    now: () => AT,
  });
  const doc = expectOk(await content.create("articles", { title: "Spring", status: "review" }, { locale: "de" }));
  const target = { collection: "articles", documentId: doc.id, locale: "de" };
  return { workflow, target };
}

describe("workflow/default indexes", () => {
  it("lists the history of a target newest first through the target and time index", async () => {
    const { workflow, target } = await harness();
    expectOk(await workflow.run({ target, transition: "reject", actor: ALICE, comment: "again" }));
    probe.reset();
    expectOk(await workflow.history(target, { limit: 5, offset: 0 }));
    for (const statement of probe.serving(
      HISTORY,
      '"collection" = ?',
      '"documentId" = ?',
      '"locale" = ?',
      'ORDER BY "at" DESC',
    ))
      expect(statement.indexes).toContain(HISTORY_INDEX);
  });

  it("finds the latest entry of given transitions through the same index", async () => {
    const { workflow, target } = await harness();
    expectOk(await workflow.run({ target, transition: "reject", actor: ALICE, comment: "again" }));
    expectOk(await workflow.run({ target, transition: "submit", actor: ALICE }));
    probe.reset();
    await workflow.status(target, ALICE);
    await workflow.run({ target, transition: "approve", actor: { id: "u-bob", name: "Bob" } });
    for (const statement of probe.serving(HISTORY, '"transition" IN', 'ORDER BY "at" DESC'))
      expect(statement.indexes).toContain(HISTORY_INDEX);
  });

  it("selects due schedules through the state and time index", async () => {
    const { workflow } = await harness();
    probe.reset();
    expectOk(await workflow.runDue());
    for (const statement of probe.serving(SCHEDULES, '"state" IN', '"at" <=', 'ORDER BY "at" ASC'))
      expect(statement.indexes).toContain(SCHEDULES_INDEX);
  });

  it("selects the missed schedules to report through the state and time index", async () => {
    await harness();
    const missed = createMissedSchedules(configSchema.parse({ collections: { notes: "default" } }), {
      db: probe.db,
      now: () => AT,
    });
    probe.reset();
    expectOk(await missed.claim());
    for (const statement of probe.serving(SCHEDULES, '"announced" = ?', 'ORDER BY "at" ASC'))
      expect(statement.indexes).toContain(SCHEDULES_INDEX);
  });
});
