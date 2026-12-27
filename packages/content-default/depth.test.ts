import { beforeEach, describe, expect, it } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { isErr, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { createContentDefault, type ContentDefault } from "./impl.ts";

const MODEL: ContentModel = {
  types: {
    notes: { kind: "multi", fields: { title: { type: "text" }, body: { type: "json" }, more: { type: "json" } } },
    footer: { kind: "single", fields: { body: { type: "json" } } },
  },
};
const ID = "0a0a0a0a-0000-4000-8000-00000000000a";

function lists(levels: number): unknown {
  return JSON.parse(`${"[".repeat(levels)}${"]".repeat(levels)}`);
}

describe("content/default: a json field with too many lists and objects inside each other", () => {
  let content: ContentDefault;
  let stored: string;

  beforeEach(async () => {
    content = await createContentDefault(MODEL, createFakePersistence());
    const created = await content.create("notes", { title: "Flat", body: lists(512) });
    if (isErr(created)) throw new Error(created.error.message);
    stored = created.value.id;
  });

  const WRITES: Record<
    string,
    (data: Record<string, unknown>) => Promise<Result<unknown, { code: string; message: string; details?: unknown }>>
  > = {
    create: (data) => content.create("notes", data),
    update: (data) => content.update("notes", stored, data),
    "a guarded update": (data) => content.guarded.update("notes", stored, data, { expectedUpdatedAt: 1 }),
    set: (data) => content.set("footer", { body: data.body }),
    "a guarded set": (data) => content.guarded.set("footer", { body: data.body }, { expectedUpdatedAt: 0 }),
    "an import": (data) => content.imports.createWithId("notes", ID, data, { draft: true }),
    "the check of an import": (data) => content.imports.planImport("notes", ID, data, { creates: true }),
  };

  it.each(Object.entries(WRITES))(
    "is refused by %s from 513 on, with the field, the cause and the fix",
    async (name, write) => {
      for (const levels of [513, 1_000_000]) {
        const refused = await write({ body: lists(levels) });
        const type = name.endsWith("set") ? "footer" : "notes";
        expect(refused).toMatchObject({
          error: {
            code: "VALIDATION",
            details: { reason: "value-too-deep", field: "body", limit: 512 },
            message: expect.stringMatching(
              new RegExp(`the value of ${type}\\.body was not stored: more than 512 .*; take out`),
            ) as unknown,
          },
        });
      }
      expect(await content.get("notes", stored)).toMatchObject({ value: { title: "Flat", body: lists(512) } });
      expect(await content.get("footer")).toMatchObject({ value: null });
    },
  );

  it("keeps an entry in the trash, for which no step can change the value", async () => {
    const refused = await content.restoreEntry(
      { type: "notes", documentId: ID, kind: "document", locale: null },
      { body: lists(513) },
    );
    expect(refused).toMatchObject({
      error: {
        code: "VALIDATION",
        details: { reason: "value-too-deep", field: "body" },
        message:
          "content/default: the value of notes.body keeps the entry in the trash: more than 512 lists and objects stand inside each other in it",
      },
    });
  });

  it("names no field that the caller does not see", async () => {
    const refused = await content.restoreEntry(
      { type: "notes", documentId: ID, kind: "document", locale: null },
      { body: lists(513) },
      { keptFields: { except: ["title"] } },
    );
    expect(refused).toMatchObject({
      error: {
        code: "VALIDATION",
        details: { reason: "kept-invalid" },
        message:
          "content/default: the entry stays in the trash, because a stored value is refused in a field this account must not change",
      },
    });
    expect(JSON.stringify(refused)).not.toContain("body");
  });

  it("is named by a check without a write next to the other fields that are wrong", () => {
    expect(content.validate("notes", { title: 1, body: lists(600), more: lists(512) }, "create")).toEqual({
      ok: false,
      errors: [
        { field: "title", message: "expected a string" },
        {
          field: "body",
          message: expect.stringContaining("was not stored: more than 512 lists and objects") as unknown,
        },
      ],
    });
  });

  it("lets a stored entry be saved in its other fields", async () => {
    const db = createFakePersistence();
    const old = await createContentDefault(MODEL, db);
    const created = await old.create("notes", { title: "Old" });
    if (isErr(created)) throw new Error(created.error.message);
    await db.updateOne("notes", created.value.id, { body: lists(1_000) });
    expect(await old.update("notes", created.value.id, { title: "New" })).toMatchObject({
      value: { title: "New", body: lists(1_000) },
    });
    expect(await old.update("notes", created.value.id, { body: [] })).toMatchObject({ value: { body: [] } });
  });
});
