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

type Values = Record<string, unknown>;

const title = { type: "text", localized: true };
const REMOVED = { teaser: { type: "text", localized: true }, note: "text", count: "number", flag: "boolean", meta: { type: "json", localized: true } };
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
    find: <T>(contract: Contract<T>): T | undefined => (contract.name === PERSISTENCE.name ? boundaryCast<T>(db, "host") : undefined),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  const config = configSchema.parse({ locales: ["de", "en"], defaultLocale: "de", trashRetentionDays: 30, types: { notes: { kind: "multi", fields } }, ...extra });
  return boundaryCast<ContentDefault>(await module.setup(config, deps), "host");
}

const omitting = (omissions: readonly RestoreOmission[]): Step => (ctx) => Promise.resolve(ok({ ...ctx, restoreOmissions: [...(ctx.restoreOmissions ?? []), ...omissions] }));
const keeping = (...except: string[]): Step => (ctx) => Promise.resolve(ok({ ...ctx, keptFields: { except } }));

const run = (content: ContentDefault, steps: string[], input: Values, more: Record<string, Step> = {}) => runPipeline(definePipeline({ name: "test", steps }), input, { modules: [{ module, instance: content }], steps: more, writes: Object.fromEntries(Object.keys(more).map((step) => [step, ["keptFields?", "restoreOmissions?"]])) });

const TRASH = ["content.trash:notes", "content.remove:notes"];
const TRASH_TRANSLATION = ["content.trashTranslation:notes", "content.removeTranslation:notes"];

async function removed(content: ContentDefault, id: string, locale?: string): Promise<void> {
  const done = await run(content, locale === undefined ? TRASH : TRASH_TRANSLATION, { params: { id, ...(locale === undefined ? {} : { locale }) } });
  expect(done.status, done.error).toBe(200);
}

const entries = async (content: ContentDefault) => expectOk(await content.trash!.selectAll("notes")).entries;

async function restore(content: ContentDefault, kind: "document" | "translation", query: Record<string, string> = {}, { before = [], between = [], after = [], more = {} }: { before?: string[]; between?: string[]; after?: string[]; more?: Record<string, Step> } = {}) {
  const entry = (await entries(content)).find((ref) => ref.kind === kind)?.id ?? "";
  const write = kind === "document" ? "content.createWithId:notes?origin=trash" : "content.update:notes?origin=trash";
  return run(content, [...before, `content.loadTrash:notes?kind=${kind}`, ...between, "content.planImport:notes", "content.requireRestorable:notes", write, "content.dropTrash:notes", ...after], { params: { entry }, query }, more);
}

async function whole(db: Persistence, id: string): Promise<Values | null> {
  const row = expectOk(await db.findOne("notes", { id }));
  if (row === null) return null;
  const held = { ...row, ...expectOk(await db.readUndeclared("notes", id)) };
  return Object.fromEntries(Object.entries(held).filter(([name, value]) => value !== null && name !== "createdAt" && name !== "updatedAt"));
}

async function stored(fields: Values = WITH, extra: Values = {}) {
  const db = createFakePersistence();
  const content = await boot(db, fields, extra);
  const { id } = expectOk(await content.create("notes", fields === WITH ? GERMAN : { title: "Eins" }, { locale: "de" }));
  if (fields === WITH) expectOk(await content.update("notes", id, ENGLISH, { locale: "en" }));
  return { db, content, id };
}

describe("a value of a field the site no longer declares, in the trash", () => {
  it.each([
    ["before", [WITHOUT, WITHOUT]],
    ["after", [WITH, WITHOUT]],
    ["before the delete, and declared again after", [WITHOUT, WITH]],
  ] as const)("comes back where it stood when the field was removed %s the delete", async (_, [deleting, restoring]) => {
    const { db, id } = await stored();
    const undeclared = await boot(db, WITHOUT).then(() => whole(db, id));
    const earlier = await boot(db, deleting);
    await removed(earlier, id);
    expect(await whole(db, id)).toBeNull();
    const content = await boot(db, restoring);
    const answers = [await run(content, ["content.listTrash:notes"], {}), await restore(content, "document"), await restore(content, "translation")];
    expect(answers.map(({ status, error }) => [status, error])).toEqual([[200, undefined], [200, undefined], [200, undefined]]);
    if (restoring === WITHOUT) for (const { result } of answers) expect(JSON.stringify(result)).not.toMatch(/teaser|Anriss|Teaser|intern/);
    expect(await entries(content)).toEqual([]);
    await boot(db, WITHOUT);
    expect(await whole(db, id)).toEqual(undeclared);
    const again = await boot(db, WITH);
    expect(expectOk(await again.get("notes", id, { locale: "de" }))).toMatchObject(GERMAN);
    expect(expectOk(await again.get("notes", id, { locale: "en" }))).toMatchObject({ ...ENGLISH, note: "intern" });
  });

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
    expect(left).toEqual([{ id: expect.any(String) as unknown, locale: "en" }]);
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
  const GONE = { reason: "no-field", omit: [{ field: "note", reason: "no-field" }, { field: "teaser", reason: "no-field" }] };

  async function trashed() {
    const { db, content: earlier, id } = await stored({ title, teaser: REMOVED.teaser, note: "text" });
    expectOk(await earlier.update("notes", id, { teaser: "Anriss", note: "intern" }, { locale: "de" }));
    await removed(earlier, id);
    return { db, id, content: await boot(db, WITHOUT, { dropped: { notes: ["teaser", "note"] } }) };
  }

  it("is asked about with its field, and is left out once the request names exactly these", async () => {
    const { db, id, content } = await trashed();
    for (const query of [{}, { confirmed: "true" }, { omitFields: "teaser" }, { omitFields: "teaser,note,title" }]) {
      const refused = await restore(content, "document", query);
      expect(refused).toMatchObject({ status: 409, code: "CONFLICT", details: GONE });
      expect(refused.error).toMatch(/cannot come back as it is: the site has no place any more for what it holds in "note" and "teaser"/);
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
    const refused = await restore(content, "document", { omitFields: "note,teaser" }, { before: ["test.keep"], more: { "test.keep": keeping("title", "teaser") } });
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
    expect(await restore(content, "document", { omitFields: "title,note,teaser" }, options)).toMatchObject({ status: 200 });
    expect(await whole(db, id)).not.toHaveProperty("title__de");
  });

  it("is asked about when its field takes another kind of value", async () => {
    const { db, content: earlier, id } = await stored({ title, count: "text" });
    expectOk(await earlier.update("notes", id, { count: "three" }, { locale: "de" }));
    await removed(earlier, id);
    const content = await boot(db, { title, count: "number" });
    const refused = await restore(content, "document");
    expect(refused).toMatchObject({ status: 409, details: { reason: "value-mismatch", omit: [{ field: "count", reason: "value-mismatch" }] } });
    expect(await restore(content, "document", { omitFields: "count" })).toMatchObject({ status: 200, result: { title: "Eins", count: null } });
  });
});
