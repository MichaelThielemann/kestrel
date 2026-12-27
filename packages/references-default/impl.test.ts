import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import type {
  Content,
  ContentDocument,
  ContentError,
  ContentModel,
} from "@michaelthielemann/kestrel-contracts/content";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence, matchesFilter } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { ok, type Result } from "@michaelthielemann/kestrel/result";
import module from "./module.ts";
import { createReferencesDefault, INDEX, referrersLive, type IndexEntry } from "./impl.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: "text",
        hero: { type: "ref", to: "media" },
        parent: { type: "ref", to: "pages", localized: true },
        body: { type: "json", localized: true },
      },
    },
    notes: { kind: "multi", fields: { text: "text" } },
    settings: { kind: "single", fields: { logo: { type: "ref", to: "media" } } },
  },
};

const LOCALIZED = ["parent", "body"];

function fakeContent(): Content & { docs: Map<string, Record<string, unknown>> } {
  const docs = new Map<string, Record<string, unknown>>();
  const resolve = (row: Record<string, unknown>, locale: string): ContentDocument => {
    const doc: Record<string, unknown> = { ...row };
    for (const field of LOCALIZED) doc[field] = row[`${field}__${locale}`] ?? null;
    return boundaryCast<ContentDocument>(doc, "host");
  };
  const notImplemented = () => Promise.reject(new Error("not needed"));
  return {
    docs,
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    async get(type, id, options) {
      const row =
        model.types[type]?.kind === "single"
          ? [...docs.values()].find((r) => r.type === type)
          : id === undefined
            ? undefined
            : docs.get(id);
      return ok(row && row.type === type ? resolve(row, options?.locale ?? "de") : null);
    },
    async list(type, filter = {}, options = {}) {
      const locale = options.locale ?? "de";
      const all = [...docs.values()]
        .filter((r) => r.type === type)
        .map((r) => resolve(r, locale))
        .filter((d) => matchesFilter(d, filter));
      if (options.sort?.id !== undefined) all.sort((a, b) => (a.id < b.id ? -1 : 1));
      const offset = options.offset ?? 0;
      return ok({
        items: all.slice(offset, options.limit === undefined ? undefined : offset + options.limit),
        total: all.length,
      });
    },
    async create(type, data, options) {
      const id = typeof data.id === "string" ? data.id : randomUUID();
      const locale = options?.locale ?? "de";
      const row: Record<string, unknown> = { id, type, createdAt: 1, updatedAt: 1 };
      for (const [field, value] of Object.entries(data))
        row[LOCALIZED.includes(field) ? `${field}__${locale}` : field] = value;
      docs.set(id, row);
      return ok(resolve(row, locale));
    },
    set: notImplemented,
    update: notImplemented,
    remove: notImplemented,
    removeTranslation: notImplemented,
  };
}

async function setup() {
  const db = createFakePersistence();
  await db.ensureCollection("asset_rows", { filename: "string" });
  await db.createOne("asset_rows", { id: "m1", filename: "a.png" });
  const content = fakeContent();
  const refs = createReferencesDefault(
    { targets: { media: { collection: "asset_rows" }, pages: { content: "pages" } } },
    content,
    db,
    () => 42,
  );
  return { db, content, refs };
}

async function createDoc(
  content: Content,
  type: string,
  data: Record<string, unknown>,
  options?: { locale?: string },
): Promise<ContentDocument> {
  return expectOk(await content.create(type, data, options));
}

describe("references/default", () => {
  it("rejects ref fields pointing to unconfigured targets", () => {
    expect(() =>
      createReferencesDefault({ targets: { pages: { content: "pages" } } }, fakeContent(), createFakePersistence()),
    ).toThrow(/not a configured target/);
  });

  it("reports missing targets on write", async () => {
    const { refs } = await setup();
    expect(expectOk(await refs.missing("pages", { title: "x", hero: "m1" }))).toEqual([]);
    expect(expectOk(await refs.missing("pages", { title: "x", hero: "nope" }))).toEqual([
      { field: "hero", to: "media", id: "nope" },
    ]);
    await expect(refs.missing("nope", {})).rejects.toThrow(/unknown type/);
  });

  it("indexes one entry per ref field and locale, replacing on re-index", async () => {
    const { refs, content, db } = await setup();
    const parent = await createDoc(content, "pages", { title: "root" });
    const child = await createDoc(
      content,
      "pages",
      { title: "child", hero: "m1", parent: parent.id },
      { locale: "en" },
    );
    expect(expectOk(await refs.index("pages", child.id))).toBe(2);
    const rows = expectOk(
      await db.findMany<IndexEntry>(INDEX, { fromId: child.id }, { sort: { field: "asc", locale: "asc" } }),
    ).items;
    expect(rows.map((r) => `${r.field}:${r.locale}->${r.toTarget}/${r.toId}`)).toEqual([
      `hero:->media/m1`,
      `parent:en->pages/${parent.id}`,
    ]);
    expect(expectOk(await refs.index("pages", child.id))).toBe(2);
    expect(expectOk(await db.count(INDEX, { fromId: child.id }))).toBe(2);
    expect(expectOk(await refs.unindex("pages", child.id))).toBe(2);
    expect(expectOk(await refs.index("notes", "whatever"))).toBe(0);
  });

  it("ignores a document referencing itself", async () => {
    const { refs, content } = await setup();
    const page = await createDoc(content, "pages", { id: "loop", title: "loop", parent: "loop" });
    const other = await createDoc(content, "pages", { title: "other", parent: page.id });
    for (const id of [page.id, other.id]) expectOk(await refs.index("pages", id));
    expect(expectOk(await refs.referrers("pages", page.id)).map((r) => r.id)).toEqual([other.id]);
  });

  it("guard via index matches the live scan", async () => {
    const { refs, content } = await setup();
    const parent = await createDoc(content, "pages", { title: "root" });
    const a = await createDoc(content, "pages", { title: "a", hero: "m1", parent: parent.id }, { locale: "en" });
    const b = await createDoc(content, "pages", { title: "b", hero: "m1" });
    for (const id of [parent.id, a.id, b.id]) expectOk(await refs.index("pages", id));
    const cases: Array<[string, string]> = [
      ["media", "m1"],
      ["pages", parent.id],
      ["media", "unused"],
    ];
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    for (const [target, id] of cases) {
      expect(expectOk(await refs.referrers(target, id)).sort(byId)).toEqual(
        expectOk(await referrersLive(content, target, id)).sort(byId),
      );
    }
    expect(
      expectOk(await refs.referrers("media", "m1"))
        .map((r) => r.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
    await expect(refs.referrers("nope", "x")).rejects.toThrow(/unknown target/);
  });

  it("names the locales a document references the target under, once per document, in the index and in the live scan", async () => {
    const { refs, content } = await setup();
    const root = await createDoc(content, "pages", { title: "root" });
    const both = await createDoc(content, "pages", { title: "both", hero: "m1", parent: root.id });
    const row = content.docs.get(both.id);
    if (row === undefined) throw new Error("document missing");
    row.parent__en = root.id;
    const onlyEnglish = await createDoc(content, "pages", { title: "en", parent: root.id }, { locale: "en" });
    for (const id of [root.id, both.id, onlyEnglish.id]) expectOk(await refs.index("pages", id));
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    const expected = [
      { type: "pages", fields: ["parent"], id: both.id, via: "field", locales: ["de", "en"] },
      { type: "pages", fields: ["parent"], id: onlyEnglish.id, via: "field", locales: ["en"] },
    ].sort(byId);
    expect(expectOk(await refs.referrers("pages", root.id)).sort(byId)).toEqual(expected);
    expect(expectOk(await referrersLive(content, "pages", root.id)).sort(byId)).toEqual(expected);
    expect(expectOk(await refs.referrers("media", "m1"))).toEqual([
      { type: "pages", fields: ["hero"], id: both.id, via: "field", locales: [] },
    ]);
    expect(expectOk(await referrersLive(content, "media", "m1"))).toEqual([
      { type: "pages", fields: ["hero"], id: both.id, via: "field", locales: [] },
    ]);

    const steps = module.steps!(refs);
    const ctx = (params: Record<string, string>, payload: Record<string, unknown>) => ({
      ...ctxWithParams(params),
      payload,
    });
    const many = boundaryCast<{ referrers: Record<string, Array<{ id: string }>> }>(
      expectOk(await steps.referrersMany("pages")(ctx({}, { ids: root.id }))).result,
      "host",
    ).referrers;
    expect(many[root.id]?.sort(byId)).toEqual(expected);
    const refused = expectErr(await steps.guard("pages")(ctxWithParams({ id: root.id })), "CONFLICT");
    expect(boundaryCast<{ referrers: Array<{ id: string }> }>(refused.details, "host").referrers.sort(byId)).toEqual(
      expected,
    );
  });

  it("scan marks broken references and report lists them", async () => {
    const { refs, content, db } = await setup();
    const page = await createDoc(content, "pages", { title: "a", hero: "m1" });
    expectOk(await refs.index("pages", page.id));
    expect(expectOk(await refs.scan())).toEqual({ checked: 1, broken: 0 });
    await db.deleteOne("asset_rows", "m1");
    expect(expectOk(await refs.scan())).toEqual({ checked: 1, broken: 1 });
    const report = expectOk(await refs.report());
    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({
      fromType: "pages",
      fromId: page.id,
      field: "hero",
      toTarget: "media",
      toId: "m1",
      broken: true,
      checkedAt: 42,
    });
    expect(expectOk(await refs.report("pages"))).toEqual([]);
  });

  it("rebuild reindexes every document of types with ref fields", async () => {
    const { refs, content, db } = await setup();
    for (let i = 0; i < 120; i++) await createDoc(content, "pages", { title: `p${i}`, hero: "m1" });
    await createDoc(content, "notes", { text: "no refs" });
    await db.createOne(INDEX, {
      fromType: "pages",
      fromId: "stale",
      field: "hero",
      locale: "",
      toTarget: "media",
      toId: "m1",
      broken: false,
      checkedAt: null,
    });
    expect(expectOk(await refs.rebuild())).toEqual({ documents: 120, entries: 120 });
    expect(expectOk(await db.count(INDEX, { fromId: "stale" }))).toBe(0);
    expect(expectOk(await refs.referrers("media", "m1")).length).toBe(120);
  });

  describe("rebuild in place", () => {
    type Refs = ReturnType<typeof createReferencesDefault>;

    async function withListHook(
      hook: (call: number, refs: Refs, content: Content) => Promise<Result<void, ContentError>>,
      onGet?: (refs: Refs) => Promise<void>,
    ) {
      const db = createFakePersistence();
      await db.ensureCollection("asset_rows", { filename: "string" });
      await db.createOne("asset_rows", { id: "m1", filename: "a.png" });
      const content = fakeContent();
      let calls = 0;
      const hooked: Content = {
        ...content,
        async get(type, id, options) {
          if (onGet !== undefined) await onGet(refs);
          return content.get(type, id, options);
        },
        async list(type, filter, options) {
          const page = await content.list(type, filter, options);
          calls += 1;
          const outcome = await hook(calls, refs, content);
          return outcome.ok ? page : outcome;
        },
      };
      const refs = createReferencesDefault(
        { targets: { media: { collection: "asset_rows" }, pages: { content: "pages" } } },
        hooked,
        db,
        () => 42,
      );
      return { db, content, refs };
    }

    it("keeps every stored entry while the run goes on, and refuses to read them", async () => {
      const seen: number[] = [];
      const { db, content, refs } = await withListHook(async (_call, live) => {
        expect(expectErr(await live.referrers("media", "m1"), "TRANSIENT").details).toMatchObject({
          reason: "reference-index-building",
        });
        seen.push(expectOk(await db.count(INDEX, { toId: "m1" })));
        return ok(undefined);
      });
      for (let i = 0; i < 120; i++) {
        const page = await createDoc(content, "pages", { title: `p${i}`, hero: "m1" });
        expectOk(await refs.index("pages", page.id));
      }
      expect(expectOk(await refs.rebuild())).toEqual({ documents: 120, entries: 120 });
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.filter((count) => count !== 120)).toEqual([]);
      expect(expectOk(await refs.referrers("media", "m1"))).toHaveLength(120);
    });

    it("keeps the entries of a document visible while index() reads it", async () => {
      const seen: number[] = [];
      let sampling = false;
      const { content, refs } = await withListHook(
        async () => ok(undefined),
        async (live) => {
          if (!sampling) return;
          sampling = false;
          seen.push(expectOk(await live.referrers("media", "m1")).length);
          sampling = true;
        },
      );
      const page = await createDoc(content, "pages", { title: "a", hero: "m1" });
      expectOk(await refs.index("pages", page.id));
      sampling = true;
      expectOk(await refs.index("pages", page.id));
      sampling = false;
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((count) => count === 1)).toBe(true);
    });

    it("removes the entries of a single type document that was replaced by another id", async () => {
      const { db, content, refs } = await withListHook(async () => ok(undefined));
      const first = await createDoc(content, "settings", { logo: "m1" });
      expectOk(await refs.index("settings", first.id));
      content.docs.delete(first.id);
      const second = await createDoc(content, "settings", { logo: "m1" });
      expect(expectOk(await refs.rebuild())).toEqual({ documents: 1, entries: 1 });
      const rows = expectOk(await db.findMany<IndexEntry>(INDEX, { fromType: "settings" })).items;
      expect(rows.map((r) => r.fromId)).toEqual([second.id]);
    });

    it("removes entries of missing documents and of types without ref or json fields, keeps a document saved during the run", async () => {
      let late = "";
      const { db, content, refs } = await withListHook(
        async () => ok(undefined),
        async (live) => {
          if (late !== "") return;
          late = (await createDoc(content, "pages", { title: "late", hero: "m1" })).id;
          expectOk(await live.index("pages", late));
        },
      );
      const kept = await createDoc(content, "pages", { title: "kept", hero: "m1" });
      const stale = { field: "hero", locale: "", toTarget: "media", toId: "m1", broken: false, checkedAt: null };
      await db.createOne(INDEX, { fromType: "pages", fromId: "deleted", ...stale });
      await db.createOne(INDEX, { fromType: "notes", fromId: "n1", ...stale });
      await db.createOne(INDEX, { fromType: "retired", fromId: "r1", ...stale });
      expect(expectOk(await refs.rebuild())).toEqual({ documents: 1, entries: 1 });
      const rows = expectOk(await db.findMany<IndexEntry>(INDEX, {})).items;
      expect(rows.map((r) => r.fromId).sort()).toEqual([kept.id, late].sort());
    });

    it("leaves the old entries in place when the run fails", async () => {
      const { db, content, refs } = await withListHook(async () => err(failure("TRANSIENT", "list failed")));
      const page = await createDoc(content, "pages", { title: "a", hero: "m1" });
      expectOk(await refs.index("pages", page.id));
      await db.createOne(INDEX, {
        fromType: "pages",
        fromId: "deleted",
        field: "hero",
        locale: "",
        toTarget: "media",
        toId: "m1",
        broken: false,
        checkedAt: null,
      });
      expectErr(await refs.rebuild(), "TRANSIENT");
      expect(
        expectOk(await db.findMany<IndexEntry>(INDEX, {}))
          .items.map((row) => row.fromId)
          .sort(),
      ).toEqual(["deleted", page.id].sort());
      expect(expectErr(await refs.referrers("media", "m1"), "TRANSIENT").details).toMatchObject({
        reason: "reference-index-building",
        failed: true,
      });
    });
  });

  it("referrersMany maps each id to its referrers in the given order, dedupes and rejects bad input", async () => {
    const { refs, content } = await setup();
    const parent = await createDoc(content, "pages", { title: "root" });
    const a = await createDoc(content, "pages", { title: "a", hero: "m1", parent: parent.id }, { locale: "en" });
    const b = await createDoc(content, "pages", { title: "b", hero: "m1" });
    for (const id of [parent.id, a.id, b.id]) expectOk(await refs.index("pages", id));
    const referrersMany = module.steps!(refs).referrersMany;
    const okResult = expectOk(await referrersMany("media")(ctx({}, { ids: ` m1 , unused ,m1` })));
    const result = boundaryCast<{ referrers: Record<string, Array<{ id: string }>> }>(
      okResult.result,
      "host",
    ).referrers;
    expect(Object.keys(result)).toEqual(["m1", "unused"]);
    expect(result.m1?.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    expect(result.unused).toEqual([]);
    expect(expectErr(await referrersMany("media")(ctx({}, {})), "VALIDATION").message).toBe("references: missing ids");
    expect(expectErr(await referrersMany("media")(ctx({}, { ids: "" })), "VALIDATION").message).toBe(
      "references: missing ids",
    );
    const manyIds = Array.from({ length: 201 }, (_, i) => `id${i}`).join(",");
    expect(expectErr(await referrersMany("media")(ctx({}, { ids: manyIds })), "VALIDATION").message).toBe(
      "references: at most 200 ids",
    );
  });

  it("guardAll passes when result.ids are unreferenced, fails CONFLICT naming the referenced ones", async () => {
    const { refs, content } = await setup();
    const page = await createDoc(content, "pages", { title: "a", hero: "m1" });
    expectOk(await refs.index("pages", page.id));
    const guardAll = module.steps!(refs).guardAll;
    const okResult = expectOk(await guardAll("media")(ctxWithResult({ ids: ["unused"] })));
    expect(okResult.result).toEqual({ ids: ["unused"] });
    const error = expectErr(await guardAll("media")(ctxWithResult({ ids: ["m1", "unused"] })), "CONFLICT");
    expect(error.message).toBe("none of 2 media item(s) was deleted, because 1 document refers to them");
    expect(error).toMatchObject({
      status: 409,
      details: { referenced: ["m1"], referrers: [{ type: "pages", id: page.id, fields: ["hero"] }] },
    });
  });

  it("index and guardAll throw when the required id is missing at runtime (bug path)", async () => {
    const { refs } = await setup();
    const index = module.steps!(refs).index;
    await expect(index("pages")(ctxWithResult(undefined))).rejects.toThrow(/no document id in result/);
    const guardAll = module.steps!(refs).guardAll;
    await expect(guardAll("media")(ctxWithResult(undefined))).rejects.toThrow(/no ids in result/);
  });

  it("indexes internal links inside json fields as via: body and ignores unconfigured targets", async () => {
    const { refs, content, db } = await setup();
    const other = await createDoc(content, "pages", { title: "other" });
    const page = await createDoc(content, "pages", {
      title: "with blocks",
      body: {
        blocks: [
          { image: "kestrel:media:m1" },
          { link: { type: "internal", collection: "pages", id: other.id } },
          { note: "kestrel:unknown:x" },
          { again: "kestrel:media:m1" },
        ],
      },
    });
    expect(expectOk(await refs.index("pages", page.id))).toBe(2);
    const rows = expectOk(
      await db.findMany<IndexEntry>(INDEX, { fromId: page.id }, { sort: { toTarget: "asc" } }),
    ).items;
    expect(rows.map((r) => `${r.field}:${r.locale}->${r.toTarget}/${r.toId} (${r.via})`)).toEqual([
      `body:de->media/m1 (body)`,
      `body:de->pages/${other.id} (body)`,
    ]);

    const guard = module.steps!(refs).guard;
    const guardError = expectErr(await guard("media")(ctxWithParams({ id: "m1" })), "CONFLICT");
    expect(guardError.details).toMatchObject({ referrers: [{ type: "pages", id: page.id, fields: ["body"] }] });
    expect(expectOk(await refs.referrers("pages", other.id))).toEqual([
      { type: "pages", fields: ["body"], id: page.id, via: "body", locales: ["de"] },
    ]);

    expect(expectOk(await refs.unindex("pages", page.id))).toBe(2);
    expect(expectOk(await refs.referrers("media", "m1"))).toEqual([]);
    expect(expectOk(await refs.rebuild())).toEqual({ documents: 2, entries: 2 });
    expect(expectOk(await refs.referrers("media", "m1"))).toEqual([
      { type: "pages", fields: ["body"], id: page.id, via: "body", locales: ["de"] },
    ]);

    await db.deleteOne("asset_rows", "m1");
    expect(expectOk(await refs.scan())).toEqual({ checked: 2, broken: 1 });
    expect(expectOk(await refs.report("media"))).toMatchObject([
      { fromId: page.id, field: "body", toTarget: "media", toId: "m1", via: "body", broken: true },
    ]);
  });

  it("keeps ref-field rows on via: field and reads rows written before via existed as field", async () => {
    const { refs, content, db } = await setup();
    const page = await createDoc(content, "pages", { title: "a", hero: "m1" });
    expectOk(await refs.index("pages", page.id));
    expect(expectOk(await db.findMany<IndexEntry>(INDEX, { fromId: page.id })).items[0]?.via).toBe("field");
    await db.createOne(INDEX, {
      fromType: "pages",
      fromId: "legacy",
      field: "hero",
      locale: "",
      toTarget: "media",
      toId: "m1",
      broken: true,
      checkedAt: 1,
    });
    expect(expectOk(await refs.referrers("media", "m1"))).toEqual([
      { type: "pages", fields: ["hero"], id: page.id, via: "field", locales: [] },
      { type: "pages", fields: ["hero"], id: "legacy", via: "field", locales: [] },
    ]);
    expect(expectOk(await refs.report()).map((r) => r.via)).toEqual(["field"]);
  });

  it("keeps every field a document holds a reference in, with the locales of all of them", async () => {
    const { refs, db } = await setup();
    const row = {
      fromType: "pages",
      fromId: "p1",
      toTarget: "media",
      toId: "m1",
      via: "body",
      broken: false,
      checkedAt: null,
    };
    for (const [field, locale] of [
      ["menu", "en"],
      ["mounts", "de"],
      ["menu", "de"],
    ])
      expectOk(await db.createOne(INDEX, { ...row, field, locale }));
    expect(expectOk(await refs.referrers("media", "m1"))).toEqual([
      { type: "pages", fields: ["menu", "mounts"], id: "p1", via: "body", locales: ["de", "en"] },
    ]);
  });

  describe("a media target", () => {
    async function withMedia() {
      const db = createFakePersistence();
      const media = createFakeMedia();
      media.add({ id: "m1", contentType: "image/png", data: new Uint8Array([1]) });
      media.add({ id: "m2", contentType: "application/pdf", data: new Uint8Array([2]) });
      const content = fakeContent();
      const refs = createReferencesDefault(
        { targets: { media: { media: true }, pages: { content: "pages" } } },
        content,
        db,
        () => 42,
        media,
      );
      return { refs, content, media };
    }

    it("counts a file media@1 reports as ready as existing, and one not ready or unknown as dangling", async () => {
      const { refs, media } = await withMedia();
      media.remove("m2");
      expect(expectOk(await refs.missing("pages", { title: "x", hero: "m1" }))).toEqual([]);
      expect(expectOk(await refs.missing("pages", { title: "x", hero: "m2" }))).toEqual([
        { field: "hero", to: "media", id: "m2" },
      ]);
      expect(expectOk(await refs.missing("pages", { title: "x", hero: "nope" }))).toEqual([
        { field: "hero", to: "media", id: "nope" },
      ]);
      expect(media.calls.map((call) => call.method)).toEqual(["files", "files", "files"]);
    });

    it("scan marks a reference broken once its file stops being ready", async () => {
      const { refs, content, media } = await withMedia();
      const page = await createDoc(content, "pages", { title: "a", hero: "m1" });
      expectOk(await refs.index("pages", page.id));
      expect(expectOk(await refs.scan())).toEqual({ checked: 1, broken: 0 });
      media.remove("m1");
      expect(expectOk(await refs.scan())).toEqual({ checked: 1, broken: 1 });
    });

    it("is a wiring error without a media@1 provider, naming the target", () => {
      expect(() =>
        createReferencesDefault(
          { targets: { media: { media: true }, pages: { content: "pages" } } },
          fakeContent(),
          createFakePersistence(),
        ),
      ).toThrow('references/default: target "media" reads media@1, but no module provides it');
    });
  });

  it("every contract-backed step answers a retryable 503", async () => {
    const { refs, content, db } = await setup();
    const page = await createDoc(content, "pages", { title: "a", hero: "m1" });
    expectOk(await refs.index("pages", page.id));
    const steps = module.steps!(Object.assign(refs, { upkeep: { retry: () => {}, end: async () => {} } }));
    const calls: Array<() => Promise<Result<Context, KestrelError>>> = [
      () => steps.check("pages")(ctx({}, { title: "a", hero: "m1" })),
      () => steps.index("pages")(ctxWithResult({ id: page.id })),
      () => steps.unindex("pages")(ctx({ id: page.id }, {})),
      () => steps.guard("media")(ctx({ id: "m1" }, {})),
      () => steps.referrers("media")(ctx({ id: "m1" }, {})),
      () => steps.referrersMany("media")(ctx({}, { ids: "m1" })),
      () => steps.guardAll("media")(ctxWithResult({ ids: ["m1"] })),
      () => steps.scan(ctx({}, {})),
      () => steps.report(ctx({}, {})),
      () => steps.rebuild(ctx({}, {})),
    ];
    for (const call of calls) {
      db.failNext("TRANSIENT");
      const error = expectErr(await call(), "TRANSIENT");
      expect(error.status).toBe(503);
      expect(error.retryable).toBe(true);
    }
  });
});

function ctx(params: Record<string, string>, payload: Record<string, unknown>): Context {
  return createContext({ trigger: { kind: "http", name: "t" }, params, payload });
}

function ctxWithParams(params: Record<string, string>): Context {
  return createContext({ trigger: { kind: "http", name: "t" }, params });
}

function ctxWithResult(result: unknown): Context {
  return { ...createContext({ trigger: { kind: "http", name: "t" } }), result };
}
