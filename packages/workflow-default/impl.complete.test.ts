import { describe, expect, it, vi } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { ContentModel, FieldDefinition, FieldType } from "@michaelthielemann/kestrel-contracts/content";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { configSchema, expandWorkflows, type WorkflowConfigInput } from "./definitions.ts";
import { createWorkflowDefault } from "./impl.ts";

const FIELDS: Record<string, FieldType | FieldDefinition> = {
  title: { type: "text", required: true, localized: true },
  category: { type: "text", required: true },
  body: { type: "json", localized: true },
};
const MODEL: ContentModel = {
  locales: ["de", "en", "fr"],
  defaultLocale: "de",
  types: {
    articles: {
      kind: "multi",
      fields: { ...FIELDS, status: { type: "enum", options: ["draft", "review", "published"], localized: true } },
    },
    notes: { kind: "multi", fields: { ...FIELDS, status: { type: "enum", options: ["draft", "published"] } } },
  },
};
const FULL = { title: "Spring", category: "news", body: [{ text: "a" }] };
const ALICE = { id: "u-alice", name: "Alice" };
const BOB = { id: "u-bob", name: "Bob" };
const DEPTH = createFakeCompleteness({
  "articles.body": { entries: { required: ["text"] } },
  "notes.body": { entries: { required: ["text"] } },
});

interface HarnessOptions {
  model?: ContentModel;
  completeness?: Completeness;
  now?: () => number;
}

async function harness(
  collections: WorkflowConfigInput["collections"],
  { model = MODEL, completeness, now = Date.now }: HarnessOptions = {},
) {
  const db = createFakePersistence();
  const content = await createContentDefault(model, db, now);
  const config = configSchema.parse({ collections });
  const workflow = await createWorkflowDefault(config, expandWorkflows(config, model), {
    db,
    content,
    now,
    ...(completeness === undefined ? {} : { completeness }),
  });
  const blockOf = async (
    target: { collection: string; documentId: string; locale: string },
    transition: string,
    actor = BOB,
  ) =>
    expectOk(await workflow.status(target, actor))?.options.find((option) => option.transition === transition)?.blocked;
  const stateOf = async (target: { collection: string; documentId: string; locale: string }) =>
    expectOk(await workflow.status(target, BOB))?.state;
  return { content, workflow, blockOf, stateOf };
}

async function article(
  content: Awaited<ReturnType<typeof harness>>["content"],
  fields: Record<string, unknown>,
  locale = "de",
) {
  const doc = expectOk(await content.create("articles", { ...FULL, ...fields }, { locale }));
  return { collection: "articles", documentId: doc.id, locale };
}

describe("workflow/default: a transition into the live state", () => {
  it("is refused while a required field is empty, also when only the way to it asked for the fields", async () => {
    const { content, workflow, stateOf } = await harness({ articles: "review" });
    const target = await article(content, { status: "draft" });
    expectOk(await workflow.run({ target, transition: "submit", actor: ALICE }));
    expectOk(await content.update("articles", target.documentId, { title: null }, { locale: "de" }));
    const refused = expectErr(await workflow.run({ target, transition: "approve", actor: BOB }), "CONFLICT");
    expect(refused.details).toEqual({
      reason: "blocked",
      code: "incomplete",
      details: { locale: "de", gaps: [{ locale: "de", paths: ["/title"], total: 1 }], total: 1 },
    });
    expect(await stateOf(target)).toBe("review");
  });

  it("counts an empty text as empty", async () => {
    const { content, workflow } = await harness({ articles: { template: "default" } });
    const target = await article(content, { status: "draft", title: "" });
    expect(
      expectErr(await workflow.run({ target, transition: "publish", actor: ALICE }), "CONFLICT").details,
    ).toMatchObject({ code: "incomplete" });
    expectOk(await content.update("articles", target.documentId, { title: "Spring" }, { locale: "de" }));
    expectOk(await workflow.run({ target, transition: "publish", actor: ALICE }));
  });

  it("is judged without a condition in the definition", async () => {
    const { content, workflow, blockOf } = await harness({
      articles: { transitions: { release: { from: ["draft", "review"], to: "published" } } },
    });
    const target = await article(content, { status: "draft", title: "" });
    expect(await blockOf(target, "release")).toMatchObject({ code: "incomplete" });
    expectErr(await workflow.run({ target, transition: "release", actor: ALICE }), "CONFLICT");
  });

  it("looks inside the fields a completeness@1 provider knows, and at the fields alone without one", async () => {
    const fields = { status: "draft", body: [{ text: "a" }, { text: "" }] };
    const deep = await harness({ articles: "default" }, { completeness: DEPTH });
    expect(await deep.blockOf(await article(deep.content, fields), "publish")).toEqual({
      code: "incomplete",
      details: { locale: "de", gaps: [{ locale: "de", paths: ["/body/1/text"], total: 1 }], total: 1 },
    });
    const flat = await harness({ articles: "default" });
    expect(await flat.blockOf(await article(flat.content, fields), "publish")).toBeNull();
  });

  it("names a stored text that a rule cannot read, in the status as in the refusal", async () => {
    const completeness: Completeness = {
      ...DEPTH,
      gaps: () => {
        throw new MarkupRefused("markup-too-deep", "/1/text");
      },
    };
    const { content, workflow, blockOf } = await harness({ articles: "default" }, { completeness });
    const target = await article(content, { status: "draft" });
    const block = {
      code: "markup-too-deep",
      details: { field: "body", path: "/body/1/text", locale: "de", depth: 513, limit: 512 },
    };
    expect(await blockOf(target, "publish")).toEqual(block);
    const refused = expectErr(await workflow.run({ target, transition: "publish", actor: ALICE }), "CONFLICT");
    expect(refused).toMatchObject({
      message:
        "workflow/default: transition blocked: the HTML at /body/1/text (de) has more than 512 elements inside each other",
      details: { reason: "blocked", ...block },
      hint: "paste the text without its formatting, or take out elements that only wrap others",
    });
  });

  it("answers another condition first, since the empty fields are the last thing left to do", async () => {
    const { content, workflow, blockOf } = await harness({ articles: "review" });
    const target = await article(content, { status: "draft" });
    expectOk(await workflow.run({ target, transition: "submit", actor: ALICE }));
    expectOk(await content.update("articles", target.documentId, { title: "" }, { locale: "de" }));
    expect(await blockOf(target, "approve", ALICE)).toMatchObject({ code: "sameActor" });
    expect(await blockOf(target, "approve", BOB)).toMatchObject({ code: "incomplete" });
  });

  it("previews the refusal it gives, and says in words what is missing and what to do", async () => {
    const { content, workflow, blockOf } = await harness({ articles: "default" }, { completeness: DEPTH });
    const target = await article(content, { status: "draft", title: "", body: [{}, {}] });
    const refused = expectErr(await workflow.run({ target, transition: "publish", actor: BOB }), "CONFLICT");
    expect(refused.details).toEqual({ reason: "blocked", ...(await blockOf(target, "publish")) });
    expect(refused.message).toBe("workflow/default: transition blocked: required fields are empty in de (3)");
    expect(refused.hint).toBe("fill the fields named under gaps, remove the row or hide the block");
  });

  it("names no language where the content model has none", async () => {
    const model: ContentModel = {
      types: {
        notes: {
          kind: "multi",
          fields: {
            title: { type: "text", required: true },
            status: { type: "enum", options: ["draft", "published"] },
          },
        },
      },
    };
    const { content, workflow } = await harness({ notes: "default" }, { model });
    const doc = expectOk(await content.create("notes", { title: "", status: "draft" }));
    const refused = expectErr(
      await workflow.run({
        target: { collection: "notes", documentId: doc.id, locale: "*" },
        transition: "publish",
        actor: BOB,
      }),
      "CONFLICT",
    );
    expect(refused.details).toEqual({
      reason: "blocked",
      code: "incomplete",
      details: { gaps: [{ paths: ["/title"], total: 1 }], total: 1 },
    });
    expect(refused.message).toBe("workflow/default: transition blocked: required fields are empty (1)");
  });
});

describe("workflow/default: a transition that does not lead into the live state", () => {
  it("takes a live document with an empty required field offline", async () => {
    const { content, workflow, blockOf, stateOf } = await harness({ articles: "default" });
    const target = await article(content, { status: "published", title: "" });
    expect(await blockOf(target, "unpublish")).toBeNull();
    expectOk(await workflow.run({ target, transition: "unpublish", actor: BOB }));
    expect(await stateOf(target)).toBe("draft");
  });

  it("asks for the fields where it names complete, but never on the way out of the live state", async () => {
    const { content, workflow, stateOf } = await harness({
      articles: { transitions: { check: { from: ["draft", "published"], to: "review", when: ["complete"] } } },
    });
    const draft = await article(content, { status: "draft", title: "" });
    expect(
      expectErr(await workflow.run({ target: draft, transition: "check", actor: BOB }), "CONFLICT").details,
    ).toMatchObject({ code: "incomplete" });
    const live = await article(content, { status: "published", title: "" });
    expectOk(await workflow.run({ target: live, transition: "check", actor: BOB }));
    expect(await stateOf(live)).toBe("review");
  });

  it("moves an incomplete draft on where nothing asks for the fields", async () => {
    const { content, workflow } = await harness({
      articles: {
        transitions: { hand: { from: "draft", to: "review" }, release: { from: "review", to: "published" } },
      },
    });
    expectOk(
      await workflow.run({
        target: await article(content, { status: "draft", title: "" }),
        transition: "hand",
        actor: BOB,
      }),
    );
  });
});

describe("workflow/default: a state all languages share", () => {
  it("is judged in the default language and in every language with a translation, and names each with gaps", async () => {
    const { content, workflow } = await harness({ notes: "default" }, { completeness: DEPTH });
    const doc = expectOk(await content.create("notes", { ...FULL, status: "draft" }, { locale: "de" }));
    expectOk(await content.update("notes", doc.id, { title: "" }, { locale: "en" }));
    const target = { collection: "notes", documentId: doc.id, locale: "de" };
    expect(
      expectErr(await workflow.run({ target, transition: "publish", actor: BOB }), "CONFLICT").details,
    ).toMatchObject({ details: { locale: "en", gaps: [{ locale: "en", paths: ["/title"], total: 1 }], total: 1 } });
    expectOk(await content.update("notes", doc.id, { body: [{ text: "" }, {}] }, { locale: "de" }));
    const both = expectErr(
      await workflow.run({ target: { ...target, locale: "en" }, transition: "publish", actor: BOB }),
      "CONFLICT",
    );
    expect(both.details).toEqual({
      reason: "blocked",
      code: "incomplete",
      details: {
        locale: "de",
        gaps: [
          { locale: "de", paths: ["/body/0/text", "/body/1/text"], total: 2 },
          { locale: "en", paths: ["/title"], total: 1 },
        ],
        total: 3,
      },
    });
    expect(both.message).toBe("workflow/default: transition blocked: required fields are empty in de (2) and en (1)");
  });

  it("names the removal of a translation as a way out, for another language than the default one only", async () => {
    const { content, workflow } = await harness({ notes: "default" });
    const publish = async (german: string, english: string) => {
      const doc = expectOk(
        await content.create("notes", { ...FULL, title: german, status: "draft" }, { locale: "de" }),
      );
      expectOk(await content.update("notes", doc.id, { title: english }, { locale: "en" }));
      return expectErr(
        await workflow.run({
          target: { collection: "notes", documentId: doc.id, locale: "de" },
          transition: "publish",
          actor: BOB,
        }),
        "CONFLICT",
      ).hint;
    };
    expect(await publish("Spring", "")).toMatch(
      /removing a translation deletes its stored texts, and closes the gaps in en as well$/,
    );
    expect(await publish("", "Spring")).not.toMatch(/translation/);
  });

  it("reads each translation once for the options of a document, however many there are", async () => {
    const model: ContentModel = {
      ...MODEL,
      types: {
        notes: {
          kind: "multi",
          fields: { ...FIELDS, status: { type: "enum", options: ["draft", "review", "published"] } },
        },
      },
    };
    const transitions = Object.fromEntries(
      ["publish", "release", "announce"].map((name) => [name, { from: ["draft"], to: "published" }]),
    );
    const { content, workflow } = await harness({ notes: { transitions } }, { model });
    const doc = expectOk(await content.create("notes", { ...FULL, status: "draft" }, { locale: "de" }));
    for (const locale of ["en", "fr"]) expectOk(await content.update("notes", doc.id, { title: "" }, { locale }));
    const get = vi.spyOn(content, "get");
    const options =
      expectOk(await workflow.status({ collection: "notes", documentId: doc.id, locale: "de" }, BOB))?.options ?? [];
    expect(options.filter((option) => option.blocked?.code === "incomplete")).toHaveLength(3);
    expect(get.mock.calls.map(([, , read]) => read?.locale)).toEqual(["de", "en", "fr"]);
  });

  it("goes live with a language that has no translation", async () => {
    const { content, workflow } = await harness({ notes: "default" });
    const doc = expectOk(await content.create("notes", { ...FULL, status: "draft" }, { locale: "de" }));
    expectOk(
      await workflow.run({
        target: { collection: "notes", documentId: doc.id, locale: "de" },
        transition: "publish",
        actor: BOB,
      }),
    );
  });

  it("does not go live with a language that was begun without its required text", async () => {
    const { content, workflow } = await harness({ notes: "default" });
    const doc = expectOk(await content.create("notes", { ...FULL, status: "draft" }, { locale: "de" }));
    expectOk(await content.update("notes", doc.id, { body: [{ text: "x" }] }, { locale: "en" }));
    const refused = expectErr(
      await workflow.run({
        target: { collection: "notes", documentId: doc.id, locale: "de" },
        transition: "publish",
        actor: BOB,
      }),
      "CONFLICT",
    );
    expect(refused.details).toMatchObject({
      code: "incomplete",
      details: { gaps: [{ locale: "en", paths: ["/title"], total: 1 }] },
    });
  });
});

describe("workflow/default: a planned transition into the live state", () => {
  it("plans a publish that could not run yet", async () => {
    const clock = { now: 1_000 };
    const { content, workflow, stateOf } = await harness({ articles: "default" }, { now: () => clock.now });
    const target = await article(content, { status: "draft", title: "" });
    expectOk(await workflow.schedule(target, "publish", 5_000, ALICE));
    expectOk(await content.update("articles", target.documentId, { title: "Spring" }, { locale: "de" }));
    clock.now = 6_000;
    expect(expectOk(await workflow.runDue())).toBe(1);
    expect(await stateOf(target)).toBe("published");
  });

  it("is missed with the reason the preview shows, and leaves the state alone", async () => {
    const clock = { now: 1_000 };
    const { content, workflow, blockOf, stateOf } = await harness(
      { articles: "default" },
      { now: () => clock.now, completeness: DEPTH },
    );
    const target = await article(content, { status: "draft", body: [{ text: "" }] });
    expectOk(await workflow.schedule(target, "publish", 5_000, ALICE));
    clock.now = 6_000;
    expect(expectOk(await workflow.runDue())).toBe(0);
    const status = expectOk(await workflow.status(target, BOB));
    expect(status?.schedules).toMatchObject([{ state: "missed" }]);
    expect(status?.schedules[0]?.blocked).toEqual(await blockOf(target, "publish"));
    expect(status?.schedules[0]?.blocked?.details).toMatchObject({ locale: "de", total: 1 });
    expect(await stateOf(target)).toBe("draft");
  });

  it("keeps the details of every other condition where the preview has them", async () => {
    const clock = { now: 1_000 };
    const { content, workflow } = await harness({ articles: "review" }, { now: () => clock.now });
    const target = await article(content, { status: "review" });
    expectOk(await workflow.schedule(target, "approve", 5_000, ALICE));
    clock.now = 6_000;
    expectOk(await workflow.runDue());
    expect(expectOk(await workflow.status(target, BOB))?.schedules[0]?.blocked).toEqual({
      code: "unknownActor",
      details: { transitions: ["submit"] },
    });
  });
});
