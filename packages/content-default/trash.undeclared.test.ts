import { describe, expect, it } from "vitest";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Step } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { RestoreOmission } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { ContentDefault } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { TRASH_COLLECTION } from "./trash.ts";

type Values = Record<string, unknown>;

const title = { type: "text", localized: true };
const REMOVED = {
  teaser: { type: "text", localized: true },
  note: "text",
  count: "number",
  flag: "boolean",
  meta: { type: "json", localized: true },
};
const WITH = { title, ...REMOVED };
const WITHOUT = { title };
const GERMAN = { title: "Eins", teaser: "Anriss", note: "intern", count: 3, flag: false, meta: { a: [1, "x"] } };
const ENGLISH = { title: "One", teaser: "Teaser", meta: ["b"] };

async function boot(db: Persistence, fields: Values, extra: Values = {}): Promise<ContentDefault> {
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== PERSISTENCE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(db, "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      contract.name === PERSISTENCE.name ? boundaryCast<T>(db, "host") : undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  const config = configSchema.parse({
    locales: ["de", "en"],
    defaultLocale: "de",
    trashRetentionDays: 30,
    types: { notes: { kind: "multi", fields } },
    ...extra,
  });
  return boundaryCast<ContentDefault>(await module.setup(config, deps), "host");
}

const omitting =
  (omissions: readonly RestoreOmission[]): Step =>
  (ctx) =>
    Promise.resolve(ok({ ...ctx, restoreOmissions: [...(ctx.restoreOmissions ?? []), ...omissions] }));
const keeping =
  (...except: string[]): Step =>
  (ctx) =>
    Promise.resolve(ok({ ...ctx, keptFields: { except } }));

const run = (content: ContentDefault, steps: string[], input: Values, more: Record<string, Step> = {}) =>
  runPipeline(definePipeline({ name: "test", steps }), input, {
    modules: [{ module, instance: content }],
    steps: more,
    writes: Object.fromEntries(Object.keys(more).map((step) => [step, ["keptFields?", "restoreOmissions?"]])),
  });

const TRASH = ["content.trash:notes", "content.remove:notes"];
const TRASH_TRANSLATION = ["content.trashTranslation:notes", "content.removeTranslation:notes"];

async function removed(content: ContentDefault, id: string, locale?: string): Promise<void> {
  const done = await run(content, locale === undefined ? TRASH : TRASH_TRANSLATION, {
    params: { id, ...(locale === undefined ? {} : { locale }) },
  });
  expect(done.status, done.error).toBe(200);
}

const entries = async (content: ContentDefault) => expectOk(await content.trash!.selectAll("notes")).entries;

async function restore(
  content: ContentDefault,
  kind: "document" | "translation",
  query: Record<string, string> = {},
  {
    before = [],
    between = [],
    after = [],
    more = {},
  }: { before?: string[]; between?: string[]; after?: string[]; more?: Record<string, Step> } = {},
) {
  const entry = (await entries(content)).find((ref) => ref.kind === kind)?.id ?? "";
  const write = kind === "document" ? "content.createWithId:notes?origin=trash" : "content.update:notes?origin=trash";
  return run(
    content,
    [
      ...before,
      `content.loadTrash:notes?kind=${kind}`,
      ...between,
      "content.planImport:notes",
      "content.requireRestorable:notes",
      write,
      "content.dropTrash:notes",
      ...after,
    ],
    { params: { entry }, query },
    more,
  );
}

async function whole(db: Persistence, id: string): Promise<Values | null> {
  const row = expectOk(await db.findOne("notes", { id }));
  if (row === null) return null;
  const held = { ...row, ...expectOk(await db.readUndeclared("notes", id)) };
  return Object.fromEntries(
    Object.entries(held).filter(([name, value]) => value !== null && name !== "createdAt" && name !== "updatedAt"),
  );
}

async function stored(fields: Values = WITH, extra: Values = {}) {
  const db = createFakePersistence();
  const content = await boot(db, fields, extra);
  const { id } = expectOk(
    await content.create("notes", fields === WITH ? GERMAN : { title: "Eins" }, { locale: "de" }),
  );
  if (fields === WITH) expectOk(await content.update("notes", id, ENGLISH, { locale: "en" }));
  return { db, content, id };
}

describe("a value of a field the site no longer declares, in the trash", () => {
  it.each([
    ["before", [WITHOUT, WITHOUT]],
    ["after", [WITH, WITHOUT]],
    ["before the delete, and declared again after", [WITHOUT, WITH]],
  ] as const)(
    "comes back where it stood when the field was removed %s the delete",
    async (_, [deleting, restoring]) => {
      const { db, id } = await stored();
      const undeclared = await boot(db, WITHOUT).then(() => whole(db, id));
      const earlier = await boot(db, deleting);
      await removed(earlier, id);
      expect(await whole(db, id)).toBeNull();
      const content = await boot(db, restoring);
      const answers = [
        await run(content, ["content.listTrash:notes"], {}),
        await restore(content, "document"),
        await restore(content, "translation"),
      ];
      expect(answers.map(({ status, error }) => [status, error])).toEqual([
        [200, undefined],
        [200, undefined],
        [200, undefined],
      ]);
      if (restoring === WITHOUT)
        for (const { result } of answers) expect(JSON.stringify(result)).not.toMatch(/teaser|Anriss|Teaser|intern/);
      expect(await entries(content)).toEqual([]);
      await boot(db, WITHOUT);
      expect(await whole(db, id)).toEqual(undeclared);
      const again = await boot(db, WITH);
      expect(expectOk(await again.get("notes", id, { locale: "de" }))).toMatchObject(GERMAN);
      expect(expectOk(await again.get("notes", id, { locale: "en" }))).toMatchObject({ ...ENGLISH, note: "intern" });
    },
  );

  it("goes with the entry of its language, and with the document when the language has none or is removed", async () => {
    const { db, id } = await stored();
    const content = await boot(db, WITHOUT, { locales: ["de"] });
    const before = await whole(db, id);
    await removed(content, id);
    expect(await entries(content)).toHaveLength(1);
    expect(await restore(content, "document")).toMatchObject({ status: 200 });
    expect(await whole(db, id)).toEqual(before);
  });

  it("comes back as an entry of its own for a language the site has again", async () => {
    const { db, id } = await stored();
    await removed(await boot(db, WITHOUT, { locales: ["de"] }), id);
    const content = await boot(db, WITH);
    const left: unknown[] = [];
    const noting: Step = (ctx) => {
      left.push(...(ctx.detachedTranslations ?? []));
      return Promise.resolve(ok(ctx));
    };
    const back = await restore(content, "document", {}, { after: ["test.note"], more: { "test.note": noting } });
    expect([back.status, back.error]).toEqual([200, undefined]);
    expect(left).toEqual([
      { id: expect.any(String) as unknown, locale: "en", expiresAt: expect.any(Number) as unknown },
    ]);
    expect(expectOk(await content.get("notes", id, { locale: "en" }))).toMatchObject({ title: null });
    expect(await restore(content, "translation")).toMatchObject({ status: 200 });
    expect(expectOk(await content.get("notes", id, { locale: "en" }))).toMatchObject(ENGLISH);
  });
});

describe("removing a language of an entry", () => {
  it("takes the texts of removed fields along, with the trash into it and back", async () => {
    const { db, id } = await stored();
    const content = await boot(db, WITHOUT);
    const before = await whole(db, id);
    await removed(content, id, "en");
    const { title__en, teaser__en, meta__en, _changed__en, _basedOn__en, ...left } = before ?? {};
    expect([title__en, teaser__en, meta__en]).toEqual(["One", "Teaser", '["b"]']);
    expect(await whole(db, id)).toEqual(left);
    expect(await restore(content, "translation")).toMatchObject({ status: 200 });
    expect(await whole(db, id)).toEqual({ ...left, title__en, teaser__en, meta__en, _changed__en, _basedOn__en });
  });

  it("deletes them where the site has no trash", async () => {
    const { db, id } = await stored();
    const content = await boot(db, WITHOUT, { trashRetentionDays: undefined });
    expectOk(await content.removeTranslation("notes", id, "en"));
    expect(Object.keys((await whole(db, id)) ?? {}).filter((name) => name.endsWith("__en"))).toEqual([]);
    expect(await whole(db, id)).toMatchObject({ teaser__de: "Anriss", note: "intern" });
  });
});

describe("a value that has no place any more", () => {
  const GONE = {
    reason: "no-field",
    omit: [
      { field: "note", reason: "no-field" },
      { field: "teaser", reason: "no-field" },
    ],
  };

  async function withoutColumns(from: Persistence, id: string) {
    const db = createFakePersistence();
    const content = await boot(db, WITHOUT);
    for (const row of expectOk(await from.findMany(TRASH_COLLECTION, {})).items)
      expectOk(await db.createOne(TRASH_COLLECTION, row));
    return { db, id, content };
  }

  async function trashed() {
    const { db, content: earlier, id } = await stored({ title, teaser: REMOVED.teaser, note: "text" });
    expectOk(await earlier.update("notes", id, { teaser: "Anriss", note: "intern" }, { locale: "de" }));
    await removed(earlier, id);
    return withoutColumns(db, id);
  }

  it("is asked about with its field, and is left out once the request names exactly these", async () => {
    const { db, id, content } = await trashed();
    for (const query of [{}, { confirmed: "true" }, { omitFields: "teaser" }, { omitFields: "teaser,note,title" }]) {
      const refused = await restore(content, "document", query);
      expect(refused).toMatchObject({ status: 409, code: "CONFLICT", details: GONE });
      expect(refused.error).toMatch(
        /cannot come back as it is: the site has no place any more for what it holds in "note" and "teaser"/,
      );
      expect(await whole(db, id)).toBeNull();
    }
    const back = await restore(content, "document", { omitFields: "note,teaser" });
    expect([back.status, back.error]).toEqual([200, undefined]);
    expect(await whole(db, id)).toMatchObject({ title__de: "Eins" });
    expect(Object.keys((await whole(db, id)) ?? {})).not.toContain("note");
    expect(await entries(content)).toEqual([]);
  });

  it("is refused without its name for somebody who may not see the field", async () => {
    const { content } = await trashed();
    const refused = await restore(
      content,
      "document",
      { omitFields: "note,teaser" },
      { before: ["test.keep"], more: { "test.keep": keeping("title", "teaser") } },
    );
    expect(refused).toMatchObject({ status: 400, details: { reason: "kept-undeclared" } });
    expect(JSON.stringify([refused.error, refused.details])).not.toMatch(/\bnote\b|teaser/);
  });

  it("is asked about in one question with a text a step before found", async () => {
    const { db, id, content } = await trashed();
    const deep: RestoreOmission = { field: "title", reason: "markup-too-deep" };
    const options = { between: ["test.find"], more: { "test.find": omitting([deep]) } };
    const refused = await restore(content, "document", {}, options);
    expect(refused.details).toEqual({ reason: "no-field", omit: [...GONE.omit, deep] });
    expect(refused.error).toMatch(/; the HTML at \/title has more than 512 elements inside each other/);
    expect(await restore(content, "document", { omitFields: "title,note,teaser" }, options)).toMatchObject({
      status: 200,
    });
    expect(await whole(db, id)).not.toHaveProperty("title__de");
  });

  it("is asked about when its field takes another kind of value", async () => {
    const { db, content: earlier, id } = await stored({ title, count: "text" });
    expectOk(await earlier.update("notes", id, { count: "three" }, { locale: "de" }));
    await removed(earlier, id);
    const content = await boot(db, { title, count: "number" });
    const refused = await restore(content, "document");
    expect(refused).toMatchObject({
      status: 409,
      details: { reason: "value-mismatch", omit: [{ field: "count", reason: "value-mismatch" }] },
    });
    expect(await restore(content, "document", { omitFields: "count" })).toMatchObject({
      status: 200,
      result: { title: "Eins", count: null },
    });
  });
});

describe("a field that was made localized, or shared again, while it held values", () => {
  const LOCALIZED = { title, teaser: { type: "text", localized: true } };
  const SHARED = { title, teaser: "text" };

  async function changed(from: Values, to: Values, before: Values, after: Values) {
    const db = createFakePersistence();
    const first = await boot(db, from);
    const { id } = expectOk(await first.create("notes", { title: "Eins", ...before }, { locale: "de" }));
    const second = await boot(db, to);
    expectOk(await second.update("notes", id, after, { locale: "de" }));
    return { db, id, content: second };
  }

  it.each([
    ["shared", LOCALIZED, SHARED, { teaser__de: "old", teaser: "new" }],
    ["localized", SHARED, LOCALIZED, { teaser: "old", teaser__de: "new" }],
  ] as const)(
    "gives both values back when the field is removed after the delete, having been made %s",
    async (_, from, to, held) => {
      const { db, id, content } = await changed(from, to, { teaser: "old" }, { teaser: "new" });
      const before = await whole(db, id);
      expect(before).toMatchObject(held);
      await removed(content, id);
      expect(await restore(await boot(db, WITHOUT), "document")).toMatchObject({ status: 200 });
      expect(await whole(db, id)).toEqual(before);
    },
  );

  it.each([
    ["shared", SHARED, LOCALIZED],
    ["localized", LOCALIZED, SHARED],
  ] as const)("gives both back when the field is %s again at the restore", async (_, from, to) => {
    const { db, id, content } = await changed(from, to, { teaser: "old" }, { teaser: "new" });
    const before = await whole(db, id);
    await removed(content, id);
    expect(await restore(await boot(db, from), "document")).toMatchObject({ status: 200, result: { teaser: "old" } });
    expect(await whole(db, id)).toMatchObject({ teaser: before?.teaser, teaser__de: before?.teaser__de });
  });

  it("brings the text of the document back into the shared field, and keeps that of another language beside it", async () => {
    const { db, id } = await stored(WITH);
    await removed(await boot(db, { title, teaser: REMOVED.teaser }), id);
    const content = await boot(db, SHARED);
    expect(await restore(content, "document")).toMatchObject({ status: 200, result: { teaser: "Anriss" } });
    expect(await restore(content, "translation")).toMatchObject({
      status: 200,
      result: { title: "One", teaser: "Anriss" },
    });
    expect(await whole(db, id)).toMatchObject({ teaser: "Anriss", teaser__en: "Teaser" });
  });
});

describe("a value of a removed field that was unique", () => {
  const SKU = { title, sku: { type: "text", unique: true } };

  async function taken() {
    const db = createFakePersistence();
    const first = await boot(db, SKU);
    const { id } = expectOk(await first.create("notes", { title: "Eins", sku: "X-1" }, { locale: "de" }));
    await removed(first, id);
    expectOk(await first.create("notes", { title: "Zwei", sku: "X-1" }, { locale: "de" }));
    return { db, id, content: await boot(db, WITHOUT) };
  }

  it("is asked about when another entry holds it by now", async () => {
    const { db, id, content } = await taken();
    const refused = await restore(content, "document");
    expect(refused).toMatchObject({
      status: 409,
      details: { reason: "value-taken", omit: [{ field: "sku", reason: "value-taken" }] },
    });
    expect(refused.error).toMatch(/another entry holds what it had in "sku", which was unique/);
    expect(JSON.stringify([refused.error, refused.details])).not.toContain("X-1");
    expect(await whole(db, id)).toBeNull();
    expect(await restore(content, "document", { omitFields: "sku" })).toMatchObject({ status: 200 });
    expect(await whole(db, id)).not.toHaveProperty("sku");
  });

  it("is refused without its name for somebody who may not see the field", async () => {
    const { content } = await taken();
    const refused = await restore(
      content,
      "document",
      { omitFields: "sku" },
      { before: ["test.keep"], more: { "test.keep": keeping("title") } },
    );
    expect(refused).toMatchObject({ status: 400, details: { reason: "kept-undeclared" } });
    expect(JSON.stringify([refused.error, refused.details])).not.toContain("sku");
  });

  it("comes back when nobody else holds it", async () => {
    const db = createFakePersistence();
    const first = await boot(db, SKU);
    const { id } = expectOk(await first.create("notes", { title: "Eins", sku: "X-1" }, { locale: "de" }));
    const before = await whole(db, id);
    await removed(first, id);
    expect(await restore(await boot(db, WITHOUT), "document")).toMatchObject({ status: 200 });
    expect(await whole(db, id)).toEqual(before);
  });
});

describe("an entry in a language the site no longer has", () => {
  const GERMAN_BESIDE = {
    teaser__de: "Anriss",
    meta__de: '{"a":[1,"x"]}',
    _changed__de: expect.any(Number) as unknown,
  };

  it("comes back with its texts beside the schema, and its other languages follow", async () => {
    const { db, id, content: first } = await stored();
    await removed(first, id);
    const content = await boot(db, WITH, { locales: ["en"], defaultLocale: "en" });
    const back = await restore(content, "document");
    expect([back.status, back.error]).toEqual([200, undefined]);
    expect(back.result).toMatchObject({ title: null, note: "intern", count: 3 });
    expect(await restore(content, "translation")).toMatchObject({ status: 200, result: ENGLISH });
    expect(await whole(db, id)).toMatchObject({ title__de: "Eins", ...GERMAN_BESIDE });
    expect(expectOk(await (await boot(db, WITH)).get("notes", id, { locale: "de" }))).toMatchObject(GERMAN);
  });

  it("comes back in the shared fields of a site without languages", async () => {
    const { db, id, content: first } = await stored();
    await removed(first, id);
    const content = await boot(db, { title: "text" }, { locales: undefined, defaultLocale: undefined });
    expect(await restore(content, "document")).toMatchObject({ status: 200, result: { title: "Eins" } });
    expect(await whole(db, id)).toMatchObject({ note: "intern", count: 3, ...GERMAN_BESIDE });
  });

  it("is named with the way out when it is a translation", async () => {
    const { db, id } = await stored();
    await removed(await boot(db, WITH), id, "en");
    const content = await boot(db, WITH, { locales: ["de"] });
    const refused = await restore(content, "translation");
    expect(refused).toMatchObject({ status: 409, details: { reason: "language-removed", locale: "en" } });
    expect(refused.error).toMatch(/is a translation into "en", a language the site no longer has/);
    expect(await entries(content)).toHaveLength(1);
  });
});

describe("a value its field does not take", () => {
  it("is asked about where the field became a slug", async () => {
    const { db, content: earlier, id } = await stored({ title, address: "text" });
    expectOk(await earlier.update("notes", id, { address: "Hello World" }, { locale: "de" }));
    await removed(earlier, id);
    const content = await boot(db, { title, address: "slug" });
    expect(await restore(content, "document")).toMatchObject({
      status: 409,
      details: { omit: [{ field: "address", reason: "value-mismatch" }] },
    });
    expect(await restore(content, "document", { omitFields: "address" })).toMatchObject({
      status: 200,
      result: { address: null },
    });
  });
});

describe("a number whose field became a yes or no", () => {
  it("is asked about unless it is one of the two", async () => {
    for (const [price, answer] of [
      [1200, { status: 409, details: { omit: [{ field: "price", reason: "value-mismatch" }] } }],
      [1, { status: 200, result: { price: true } }],
    ] as const) {
      const { db, content: first, id } = await stored({ title, price: "number" });
      expectOk(await first.update("notes", id, { price }, { locale: "de" }));
      await removed(await boot(db, { title }), id);
      expect(await restore(await boot(db, { title, price: "boolean" }), "document")).toMatchObject(answer);
    }
  });
});

describe("an entry that does not say what its fields were", () => {
  it("comes back as the fields are now or were last, and asks about one nobody knows", async () => {
    const { db, content, id } = await stored();
    await removed(content, id, "en");
    await removed(content, id);
    expectOk(await db.updateMany(TRASH_COLLECTION, {}, { forms: null }));
    expect(await restore(content, "document")).toMatchObject({ status: 200, result: GERMAN });
    expect(await restore(content, "translation")).toMatchObject({ status: 200, result: ENGLISH });
    await boot(db, WITHOUT);
    const before = await whole(db, id);
    const again = await boot(db, WITH);
    await removed(again, id, "en");
    await removed(again, id);
    expectOk(await db.updateMany(TRASH_COLLECTION, {}, { forms: null }));
    expectOk(await db.updateMany(TRASH_COLLECTION, { kind: "document" }, { fields: { ...GERMAN, ghost: 1 } }));
    const later = await boot(db, WITHOUT);
    expect(await restore(later, "document")).toMatchObject({
      status: 409,
      details: { omit: [{ field: "ghost", reason: "no-field" }] },
    });
    expect(await restore(later, "document", { omitFields: "ghost" })).toMatchObject({ status: 200 });
    expect(await restore(later, "translation")).toMatchObject({ status: 200 });
    expect(await whole(db, id)).toEqual(before);
  });

  it("puts a translation of a field that became shared beside the schema", async () => {
    const { db, content, id } = await stored();
    await removed(content, id);
    expectOk(await db.updateMany(TRASH_COLLECTION, {}, { forms: null }));
    const later = await boot(db, { ...WITH, teaser: "text" }, { dropped: { notes: ["teaser"] } });
    expect(await restore(later, "document")).toMatchObject({ status: 200, result: { teaser: "Anriss" } });
    expect(await restore(later, "translation")).toMatchObject({ status: 200, result: { teaser: "Anriss" } });
    expect(await whole(db, id)).toMatchObject({ teaser: "Anriss", teaser__en: "Teaser" });
  });
});

describe("a removal of a language that stopped halfway", () => {
  it("is finished by the next one, and what it still finds goes to the trash", async () => {
    const { db, id } = await stored();
    const content = await boot(db, WITHOUT);
    expectOk(await db.updateOne("notes", id, { title__en: null, _changed__en: null, _basedOn__en: null }));
    await removed(content, id, "en");
    expect(Object.keys((await whole(db, id)) ?? {}).filter((name) => name.endsWith("__en"))).toEqual([]);
    expect(await entries(content)).toHaveLength(1);
    const again = await run(content, TRASH_TRANSLATION, { params: { id, locale: "en" } });
    expect(again.status).toBe(404);
    expect(await entries(content)).toHaveLength(1);
    expect(await restore(content, "translation")).toMatchObject({ status: 200 });
    expect(await whole(db, id)).toMatchObject({ teaser__en: "Teaser", meta__en: '["b"]' });
  });
});

describe("removing a language that holds a part of its texts", () => {
  it("answers 404 and leaves all of them, whatever stands beside the schema", async () => {
    const intro = { type: "text", localized: true };
    const fields = { title: { ...title, required: true }, intro, teaser: REMOVED.teaser };
    const db = createFakePersistence();
    const first = await boot(db, fields);
    const { id } = expectOk(await first.create("notes", { title: "Eins" }, { locale: "de" }));
    expectOk(await db.updateOne("notes", id, { intro__en: "Intro", teaser__en: "Teaser" }));
    const content = await boot(db, { title: fields.title, intro });
    const before = await whole(db, id);
    expect(await content.removeTranslation("notes", id, "en")).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await whole(db, id)).toEqual(before);
  });
});

describe("a field the site changed twice", () => {
  it("brings back the value of today and the one before it, each to its own place", async () => {
    const db = createFakePersistence();
    const first = await boot(db, { title, price: "number" });
    const { id } = expectOk(await first.create("notes", { title: "Eins", price: 5 }, { locale: "de" }));
    const content = await boot(
      db,
      { title, price: { type: "text", localized: true } },
      { dropped: { notes: ["price"] } },
    );
    expectOk(await content.update("notes", id, { price: "ab 5 Euro" }, { locale: "de" }));
    const before = await whole(db, id);
    await removed(content, id);
    expect(await restore(content, "document")).toMatchObject({ status: 200, result: { price: "ab 5 Euro" } });
    expect(await whole(db, id)).toEqual(before);
    expect(before).toMatchObject({ price: 5, price__de: "ab 5 Euro" });
  });

  const FORMS = {
    none: undefined,
    text: "text",
    "text per language": { type: "text", localized: true },
    json: "json",
    "json per language": { type: "json", localized: true },
    number: "number",
  } as const;
  type Form = keyof typeof FORMS;
  const forms = Object.keys(FORMS).map((form) => boundaryCast<Form>(form, "host"));
  const modelOf = (form: Form): Values => (form === "none" ? { title } : { title, part: FORMS[form] });
  const valueOf = (form: Form, n: number): Values =>
    form === "none" ? {} : { part: form === "number" ? n : form.startsWith("json") ? { n } : `n ${n}` };
  const SITES: readonly (readonly [string, Values])[] = [
    ["both languages", {}],
    ["en", { locales: ["en"], defaultLocale: "en" }],
    ["de", { locales: ["de"] }],
  ];
  const perLanguage = (form: Form): boolean => form.endsWith("language");
  const kindOf = (form: Form): string => form.split(" ")[0] ?? "";
  const isRefusedAtBoot = (first: Form, second: Form): boolean =>
    first !== "none" &&
    second !== "none" &&
    perLanguage(first) === perLanguage(second) &&
    kindOf(first) !== kindOf(second);
  const sequences = forms.flatMap((first) =>
    forms
      .filter((second) => !isRefusedAtBoot(first, second))
      .flatMap((second) => forms.map((last) => [first, second, last] as const)),
  );
  const given = { dropped: { notes: ["part"] } };

  const heldIn = (row: Values | null): string[] =>
    Object.entries(row ?? {}).flatMap(([name, value]) =>
      name.startsWith("part") ? [JSON.stringify(value).replace(/\D/g, "")] : [],
    );

  async function lostUnasked(
    [first, second, last]: (typeof sequences)[number],
    languages: Values,
  ): Promise<string | undefined> {
    const db = createFakePersistence();
    const start = await boot(db, modelOf(first));
    const { id } = expectOk(await start.create("notes", { title: "Eins", ...valueOf(first, 11) }, { locale: "de" }));
    expectOk(
      await start.update(
        "notes",
        id,
        { title: "One", ...(perLanguage(first) ? valueOf(first, 12) : {}) },
        { locale: "en" },
      ),
    );
    const middle = await boot(db, modelOf(second), second === "none" || first === "none" ? {} : given);
    expectOk(await middle.update("notes", id, valueOf(second, 21), { locale: "de" }));
    if (perLanguage(second)) expectOk(await middle.update("notes", id, valueOf(second, 22), { locale: "en" }));
    const before = heldIn(await whole(db, id));
    await removed(middle, id);
    const content = await boot(db, modelOf(last), { ...(last === "none" ? {} : given), ...languages });
    const named: string[] = [];
    for (const kind of ["document", "translation"] as const) {
      const asked = await restore(content, kind);
      if (asked.status === 200 || asked.details?.reason === "language-removed") continue;
      const { omit = [] } = boundaryCast<{ omit?: RestoreOmission[] }>(asked.details ?? {}, "host");
      named.push(...omit.map(({ field }) => field));
      const back = await restore(content, kind, { omitFields: omit.map(({ field }) => field).join(",") });
      if (back.status !== 200) return `${kind} is stuck: ${String(back.error)}`;
    }
    const left = heldIn(await whole(db, id));
    for (const entry of await entries(content)) {
      const kept = expectOk(await content.trash!.read(entry.id));
      left.push(...heldIn({ ...kept?.fields, ...kept?.stored }));
    }
    const lost = before.filter((value) => !left.includes(value));
    return lost.length === named.length
      ? undefined
      : `lost ${lost.join(", ") || "nothing"}, asked about ${named.join(", ") || "nothing"}`;
  }

  it.each(SITES)("loses no value the question did not name, on a site with %s", async (_, languages) => {
    const wrong: string[] = [];
    for (const sequence of sequences) {
      const found = await lostUnasked(sequence, languages);
      if (found !== undefined) wrong.push(`${sequence.join(" > ")}: ${found}`);
    }
    expect(wrong).toEqual([]);
  });
});
