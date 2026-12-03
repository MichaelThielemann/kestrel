import { describe, it, expect, beforeEach } from "vitest";
import type { Content, ContentModel } from "./content.ts";
import type { Result } from "./errors.ts";
import type { HistoryEntry, Workflow, WorkflowActor, WorkflowDefinition, WorkflowError, WorkflowTarget } from "./workflow.ts";
import { expectErr, expectOk } from "./testing/result.ts";

/** The content model every provider under test is set up with: `notes` keeps its state per document, `articles` per locale. */
export const WORKFLOW_TEST_MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    notes: {
      kind: "multi",
      fields: {
        title: { type: "text", required: true },
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
    articles: {
      kind: "multi",
      fields: {
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "review", "published"], localized: true },
      },
    },
  },
};

/** The definitions the provider under test runs, without conditions: the suite pins meaning, not condition kinds. */
export const WORKFLOW_TEST_DEFINITIONS: Readonly<Record<string, WorkflowDefinition>> = {
  notes: {
    field: "status",
    initial: "draft",
    states: { draft: { live: false, locked: false }, published: { live: true, locked: false } },
    transitions: {
      publish: { from: ["draft"], to: "published", permission: "notes.publish", schedulable: true, comment: "none" },
      unpublish: { from: ["published"], to: "draft", permission: "notes.publish", schedulable: true, comment: "none" },
    },
  },
  articles: {
    field: "status",
    initial: "draft",
    states: { draft: { live: false, locked: false }, review: { live: false, locked: true }, published: { live: true, locked: false } },
    transitions: {
      submit: { from: ["draft"], to: "review", permission: "articles.submit", schedulable: false, comment: "optional" },
      approve: { from: ["review"], to: "published", permission: "articles.approve", schedulable: true, comment: "none" },
      reject: { from: ["review"], to: "draft", permission: "articles.approve", schedulable: false, comment: "required" },
      unpublish: { from: ["published"], to: "draft", permission: "articles.approve", schedulable: true, comment: "none" },
    },
  },
};

/** What `make` receives: the model and definitions to set up, and the clock every call of the provider must use. */
export interface WorkflowHarnessOptions {
  model: ContentModel;
  definitions: Readonly<Record<string, WorkflowDefinition>>;
  now: () => number;
}

/**
 * A provider under test plus the means to drive its steps. `transition` runs one transition the way the provider's
 * `workflow.apply` step does, permission already granted; a state the transition does not start from is `CONFLICT`.
 * `runDue` runs every due schedule the way the provider's `workflow.emitDue` and `workflow.applyScheduled` do.
 */
export interface WorkflowHarness {
  workflow: Workflow;
  content: Content;
  transition(target: WorkflowTarget, transition: string, actor: WorkflowActor, comment?: string): Promise<Result<HistoryEntry, WorkflowError>>;
  runDue(): Promise<void>;
}

const ALICE: WorkflowActor = { id: "u-alice", name: "Alice" };
const BOB: WorkflowActor = { id: "u-bob", name: "Bob" };
const MINUTE = 60_000;

export function workflowContractTests(make: (options: WorkflowHarnessOptions) => Promise<WorkflowHarness>) {
  describe("workflow@1", () => {
    let harness: WorkflowHarness;
    let clock: number;

    const note = async (status = "draft"): Promise<WorkflowTarget> => {
      const doc = expectOk(await harness.content.create("notes", { title: "Opening hours", status }));
      return { collection: "notes", documentId: doc.id, locale: "de" };
    };
    const article = async (): Promise<string> => {
      const doc = expectOk(await harness.content.create("articles", { title: "Spring", status: "draft" }, { locale: "de" }));
      expectOk(await harness.content.update("articles", doc.id, { title: "Spring", status: "draft" }, { locale: "en" }));
      return doc.id;
    };
    const stateOf = async (target: WorkflowTarget): Promise<string | null | undefined> => expectOk(await harness.workflow.status(target, ALICE))?.state;

    beforeEach(async () => {
      clock = 1_800_000_000_000;
      harness = await make({ model: WORKFLOW_TEST_MODEL, definitions: WORKFLOW_TEST_DEFINITIONS, now: () => clock });
    });

    describe("definitions", () => {
      it("returns the expanded definitions it was set up with", () => {
        expect(harness.workflow.definitions()).toEqual(WORKFLOW_TEST_DEFINITIONS);
      });

      it("has exactly one live state per definition, and every state is an option of the field", () => {
        for (const [collection, definition] of Object.entries(harness.workflow.definitions())) {
          expect(Object.values(definition.states).filter((state) => state.live)).toHaveLength(1);
          const field = WORKFLOW_TEST_MODEL.types[collection]?.fields[definition.field];
          const options = typeof field === "object" ? field.options : undefined;
          expect([...Object.keys(definition.states)].sort()).toEqual([...(options ?? [])].sort());
        }
      });
    });

    describe("status", () => {
      it("reads the state from the document's field, with the transitions that start from it in definition order", async () => {
        const target = await note();
        const status = expectOk(await harness.workflow.status(target, ALICE));
        expect(status).toMatchObject({ ...target, state: "draft", options: [{ transition: "publish", to: "published", blocked: null }], schedules: [] });
      });

      it("follows a field changed directly through content@1, without any history entry", async () => {
        const target = await note();
        expectOk(await harness.content.update("notes", target.documentId, { status: "published" }));
        expect(await stateOf(target)).toBe("published");
        expect(expectOk(await harness.workflow.history(target)).items).toEqual([]);
      });

      it("reads a document created in a non-initial state, with no history behind it", async () => {
        const target = await note("published");
        expect(await stateOf(target)).toBe("published");
        expect(expectOk(await harness.workflow.status(target, ALICE))?.options.map((o) => o.transition)).toEqual(["unpublish"]);
      });

      it("answers Ok(null) for a document that does not exist, a locale outside the content model and a collection without a definition", async () => {
        const target = await note();
        expect(expectOk(await harness.workflow.status({ ...target, documentId: "missing" }, ALICE))).toBeNull();
        expect(expectOk(await harness.workflow.status({ ...target, locale: "fr" }, ALICE))).toBeNull();
        expect(expectOk(await harness.workflow.status({ ...target, collection: "unknown" }, ALICE))).toBeNull();
      });

      it("answers a model locale without a translation with state null and no options", async () => {
        const doc = expectOk(await harness.content.create("articles", { title: "Spring", status: "draft" }, { locale: "de" }));
        const status = expectOk(await harness.workflow.status({ collection: "articles", documentId: doc.id, locale: "en" }, ALICE));
        expect(status).toMatchObject({ locale: "en", state: null, options: [] });
      });

      it("answers a non-default locale on a non-localized field with the one state, under the default locale", async () => {
        const target = await note();
        expectOk(await harness.transition({ ...target, locale: "en" }, "publish", ALICE));
        expect(expectOk(await harness.workflow.status({ ...target, locale: "en" }, ALICE))).toMatchObject({ locale: "de", state: "published" });
        expect(expectOk(await harness.workflow.history(target)).items[0]).toMatchObject({ locale: "de", transition: "publish" });
      });

      it("keeps the state of a localized field per locale", async () => {
        const id = await article();
        const de = { collection: "articles", documentId: id, locale: "de" };
        const en = { ...de, locale: "en" };
        expectOk(await harness.transition(en, "submit", ALICE));
        expect(await stateOf(en)).toBe("review");
        expect(await stateOf(de)).toBe("draft");
      });
    });

    describe("transitions and history", () => {
      it("moves the field to the transition's target and records who did it, newest first", async () => {
        const target = await note();
        const first = expectOk(await harness.transition(target, "publish", ALICE));
        expect(first).toMatchObject({ ...target, transition: "publish", from: "draft", to: "published", actor: ALICE, scheduledBy: null, comment: null });
        clock += MINUTE;
        const second = expectOk(await harness.transition(target, "unpublish", BOB));
        expect(await stateOf(target)).toBe("draft");
        const history = expectOk(await harness.workflow.history(target));
        expect(history.total).toBe(2);
        expect(history.items.map((entry) => entry.id)).toEqual([second.id, first.id]);
        expect(history.items[0]).toMatchObject({ actor: BOB, from: "published", to: "draft" });
      });

      it("lists the later of two transitions recorded at the same time first", async () => {
        const target = await note();
        const first = expectOk(await harness.transition(target, "publish", ALICE));
        const second = expectOk(await harness.transition(target, "unpublish", ALICE));
        expect(expectOk(await harness.workflow.history(target)).items.map((entry) => entry.id)).toEqual([second.id, first.id]);
      });

      it("keeps the comment given with a transition", async () => {
        const id = await article();
        const target = { collection: "articles", documentId: id, locale: "de" };
        expectOk(await harness.transition(target, "submit", ALICE));
        clock += MINUTE;
        const entry = expectOk(await harness.transition(target, "reject", BOB, "The date in the intro is wrong"));
        expect(entry.comment).toBe("The date in the intro is wrong");
        expect(expectOk(await harness.workflow.history(target)).items[0]?.comment).toBe("The date in the intro is wrong");
      });

      it("refuses a transition that does not start from the current state and writes nothing", async () => {
        const target = await note();
        expectErr(await harness.transition(target, "unpublish", ALICE), "CONFLICT");
        expect(await stateOf(target)).toBe("draft");
        expect(expectOk(await harness.workflow.history(target)).items).toEqual([]);
      });

      it("pages the history with limit and offset", async () => {
        const target = await note();
        for (const name of ["publish", "unpublish", "publish"]) {
          clock += MINUTE;
          expectOk(await harness.transition(target, name, ALICE));
        }
        const page = expectOk(await harness.workflow.history(target, { limit: 1, offset: 1 }));
        expect(page.total).toBe(3);
        expect(page.items).toHaveLength(1);
        expect(page.items[0]?.transition).toBe("unpublish");
      });

      it("answers an empty page for a document that does not exist", async () => {
        expect(expectOk(await harness.workflow.history({ collection: "notes", documentId: "missing", locale: "de" }))).toMatchObject({ items: [], total: 0 });
      });
    });

    describe("schedules", () => {
      it("plans a schedulable transition and lists it with the status", async () => {
        const target = await note();
        const planned = expectOk(await harness.workflow.schedule(target, "publish", clock + 10 * MINUTE, ALICE));
        expect(planned).toMatchObject({ ...target, transition: "publish", at: clock + 10 * MINUTE, by: ALICE, state: "pending", blocked: null });
        expect(expectOk(await harness.workflow.status(target, ALICE))?.schedules).toEqual([planned]);
      });

      it("refuses a time that is not in the future, and a transition that is not schedulable", async () => {
        const target = await note();
        expectErr(await harness.workflow.schedule(target, "publish", clock, ALICE), "VALIDATION");
        expectErr(await harness.workflow.schedule(target, "publish", clock - MINUTE, ALICE), "VALIDATION");
        const id = await article();
        expectErr(await harness.workflow.schedule({ collection: "articles", documentId: id, locale: "de" }, "submit", clock + MINUTE, ALICE), "VALIDATION");
      });

      it("answers NOT_FOUND for a document that does not exist", async () => {
        expectErr(await harness.workflow.schedule({ collection: "notes", documentId: "missing", locale: "de" }, "publish", clock + MINUTE, ALICE), "NOT_FOUND");
      });

      it("refuses a transition that neither the state nor an earlier pending schedule leads to", async () => {
        const target = await note();
        const error = expectErr(await harness.workflow.schedule(target, "unpublish", clock + MINUTE, ALICE), "CONFLICT");
        expect(error.details?.reason).toBe("state");
      });

      it("accepts an embargo window: a publish, then an unpublish after it", async () => {
        const target = await note();
        expectOk(await harness.workflow.schedule(target, "publish", clock + 10 * MINUTE, ALICE));
        expectOk(await harness.workflow.schedule(target, "unpublish", clock + 20 * MINUTE, ALICE));
        expect(expectOk(await harness.workflow.status(target, ALICE))?.schedules.map((s) => s.transition)).toEqual(["publish", "unpublish"]);
      });

      it("replaces an earlier schedule of the same transition and target", async () => {
        const target = await note();
        expectOk(await harness.workflow.schedule(target, "publish", clock + 10 * MINUTE, ALICE));
        const later = expectOk(await harness.workflow.schedule(target, "publish", clock + 30 * MINUTE, BOB));
        expect(expectOk(await harness.workflow.status(target, ALICE))?.schedules).toEqual([later]);
      });

      it("does not run a schedule before it is due", async () => {
        const target = await note();
        expectOk(await harness.workflow.schedule(target, "publish", clock + 10 * MINUTE, ALICE));
        clock += 5 * MINUTE;
        await harness.runDue();
        expect(await stateOf(target)).toBe("draft");
      });

      it("runs a due schedule once, also when the runner is called twice, with the planner recorded", async () => {
        const target = await note();
        expectOk(await harness.workflow.schedule(target, "publish", clock + 10 * MINUTE, ALICE));
        clock += 11 * MINUTE;
        await harness.runDue();
        await harness.runDue();
        expect(await stateOf(target)).toBe("published");
        const history = expectOk(await harness.workflow.history(target)).items;
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({ transition: "publish", from: "draft", to: "published", scheduledBy: ALICE });
        expect(history[0]?.actor.id).toBeNull();
        expect(expectOk(await harness.workflow.status(target, ALICE))?.schedules).toEqual([]);
      });

      it("marks a schedule missed with a reason when the state no longer allows it, and never runs it", async () => {
        const target = await note();
        expectOk(await harness.workflow.schedule(target, "publish", clock + 10 * MINUTE, ALICE));
        expectOk(await harness.transition(target, "publish", BOB));
        clock += 11 * MINUTE;
        await harness.runDue();
        const [schedule] = expectOk(await harness.workflow.status(target, ALICE))?.schedules ?? [];
        expect(schedule).toMatchObject({ transition: "publish", state: "missed" });
        expect(schedule?.blocked).not.toBeNull();
        expect(expectOk(await harness.workflow.history(target)).items).toHaveLength(1);
        clock += MINUTE;
        expectOk(await harness.transition(target, "unpublish", BOB));
        await harness.runDue();
        expect(await stateOf(target)).toBe("draft");
      });

      it("never runs a schedule whose document was deleted outside the workflow", async () => {
        const target = await note();
        expectOk(await harness.workflow.schedule(target, "publish", clock + 10 * MINUTE, ALICE));
        expectOk(await harness.content.remove("notes", target.documentId));
        clock += 11 * MINUTE;
        await harness.runDue();
        expect(expectOk(await harness.workflow.status(target, ALICE))).toBeNull();
        expect(expectOk(await harness.workflow.history(target)).items).toEqual([]);
      });

      it("removes a pending or a missed schedule, and answers false when there is none", async () => {
        const target = await note();
        expectOk(await harness.workflow.schedule(target, "publish", clock + 10 * MINUTE, ALICE));
        expect(expectOk(await harness.workflow.unschedule(target, "publish"))).toBe(true);
        expect(expectOk(await harness.workflow.unschedule(target, "publish"))).toBe(false);

        expectOk(await harness.workflow.schedule(target, "publish", clock + 10 * MINUTE, ALICE));
        expectOk(await harness.transition(target, "publish", BOB));
        clock += 11 * MINUTE;
        await harness.runDue();
        expect(expectOk(await harness.workflow.status(target, ALICE))?.schedules[0]?.state).toBe("missed");
        expect(expectOk(await harness.workflow.unschedule(target, "publish"))).toBe(true);
        expect(expectOk(await harness.workflow.status(target, ALICE))?.schedules).toEqual([]);
      });
    });
  });
}
