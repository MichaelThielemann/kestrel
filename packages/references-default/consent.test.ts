import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AUTHZ, type Authz } from "@michaelthielemann/kestrel-contracts/authz";
import {
  CONTENT,
  type Content,
  type ContentDocument,
  type ContentModel,
} from "@michaelthielemann/kestrel-contracts/content";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { MEDIA_VIEW, type MediaView } from "@michaelthielemann/kestrel-contracts/media-view";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence, matchesFilter } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step, StepFactory } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { IndexEntry } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: "text",
        hero: { type: "ref", to: "media" },
        parent: { type: "ref", to: "pages" },
        next: { type: "ref", to: "pages", localized: true },
      },
    },
    notes: { kind: "multi", fields: { page: { type: "ref", to: "pages" } } },
    settings: { kind: "single", fields: { start: { type: "ref", to: "pages" } } },
  },
};

function memoryContent() {
  const docs = new Map<string, Record<string, unknown>>();
  const at = (row: Record<string, unknown>, locale = "de"): ContentDocument =>
    boundaryCast<ContentDocument>({ ...row, next: row[`next__${locale}`] ?? null }, "host");
  const notNeeded = () => Promise.reject(new Error("not needed"));
  const content: Content = {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    get: async (type, id, options) => {
      const row = id === undefined ? [...docs.values()].find((doc) => doc.type === type) : docs.get(id);
      return ok(row?.type === type ? at(row, options?.locale) : null);
    },
    list: async (type, filter = {}) => {
      const items = [...docs.values()]
        .filter((doc) => doc.type === type)
        .map((row) => at(row))
        .filter((doc) => matchesFilter(doc, filter));
      return ok({ items, total: items.length });
    },
    create: notNeeded,
    set: notNeeded,
    update: notNeeded,
    remove: notNeeded,
    removeTranslation: notNeeded,
  };
  return { content, docs };
}

interface Options {
  trashed?: Set<string>;
  readable?: readonly string[];
}

async function boot({ trashed, readable }: Options = {}) {
  const { content, docs } = memoryContent();
  const media = createFakeMedia();
  for (const id of ["m1", "m2"]) media.add({ id, contentType: "image/png", data: new Uint8Array([1]) });
  const view = boundaryCast<MediaView>(
    {
      viewsOf: async (ids: readonly string[]) =>
        ok(expectOk(await media.files(ids)).filter(({ id }) => trashed?.has(id) !== true)),
    },
    "host",
  );
  const authz = boundaryCast<Authz>(
    {
      can: async (_identity: unknown, permission: string) =>
        ok(readable?.includes(permission.split(".")[0] ?? "") === true),
    },
    "host",
  );
  const providers = new Map<string, unknown>([
    [CONTENT.name, content],
    [PERSISTENCE.name, createFakePersistence()],
    [MEDIA.name, media],
    ...(trashed === undefined ? [] : [[MEDIA_VIEW.name, view] as const]),
    ...(readable === undefined ? [] : [[AUTHZ.name, authz] as const]),
  ]);
  const config = configSchema.parse({
    targets: { media: { media: true }, pages: { content: "pages" } },
    ...(readable === undefined ? {} : { reportVerb: "read" }),
  });
  const instance = await module.setup(config, {
    get: <T>(contract: Contract<T>): T => boundaryCast<T>(providers.get(contract.name), "host"),
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  });
  const seen = {
    "test.identity": async (ctx: Context) => ok({ ...ctx, identity: { id: "u1", claims: {} } }),
  } satisfies Record<string, Step>;
  const run = (step: string, input: Record<string, unknown> = {}, result?: unknown): Promise<RunResult> => {
    const steps: Record<string, Step | StepFactory> = {
      ...seen,
      "test.seed": async (ctx: Context) => ok({ ...ctx, result }),
    };
    return runPipeline(definePipeline({ name: "test", steps: ["test.identity", "test.seed", step] }), input, {
      modules: [{ module, instance }],
      steps,
      writes: { "test.identity": ["identity"] },
    });
  };
  const save = async (type: string, fields: Record<string, unknown>, id: string = randomUUID()): Promise<string> => {
    docs.set(id, { id, type, createdAt: 1, updatedAt: 1, ...fields });
    expect((await run(`references.index:${type}`, {}, { id })).status).toBe(200);
    return id;
  };
  const remove = async (type: string, id: string): Promise<void> => {
    docs.delete(id);
    expect((await run(`references.unindex:${type}`, { params: { id } })).status).toBe(200);
  };
  const broken = async (): Promise<string[]> =>
    boundaryCast<IndexEntry[]>((await run("references.report")).result, "host")
      .map((row) => `${row.fromType}.${row.field} > ${row.toTarget}`)
      .sort();
  return { run, save, remove, broken, docs, media };
}

describe("references.guard: the consent of a delete", () => {
  async function usedTwice(options?: Options) {
    const site = await boot(options);
    const page = await site.save("pages", { title: "used" });
    await site.save("notes", { page });
    await site.save("pages", { parent: page, next__de: page, next__en: page });
    const guard = (breakReferences?: unknown) =>
      site.run("references.guard:pages", {
        params: { id: page },
        query: breakReferences === undefined ? {} : { breakReferences },
      });
    return { ...site, page, guard };
  }

  it("refuses without it and names how many documents refer to the target, each once", async () => {
    const { guard, page } = await usedTwice();
    const refused = await guard();
    expect(refused).toMatchObject({
      status: 409,
      code: "CONFLICT",
      details: { reason: "referenced", consent: "breakReferences", total: 2, hidden: 0 },
    });
    expect(refused.error).toBe(`pages/${page} was not deleted, because 2 documents refer to it`);
  });

  it.each([
    ["2", 200],
    [2, 200],
    ["3", 200],
    ["1", 409],
    ["0", 409],
  ])("with %j answers %i", async (sent, status) => {
    expect((await (await usedTwice()).guard(sent)).status).toBe(status);
  });

  it.each(["", "all", "-1", "1.5", "2x"])(
    "refuses %j as malformed, also where nothing refers to the target",
    async (sent) => {
      const site = await boot();
      const page = await site.save("pages", { title: "unused" });
      expect(
        await site.run("references.guard:pages", { params: { id: page }, query: { breakReferences: sent } }),
      ).toMatchObject({ status: 400, code: "VALIDATION" });
    },
  );

  it("names only the documents the caller may read and counts the others", async () => {
    const { guard, run, page } = await usedTwice({ readable: ["pages"] });
    const refused = await guard("1");
    expect(refused).toMatchObject({ status: 409, details: { total: 2, hidden: 1, referrers: [{ type: "pages" }] } });
    expect(JSON.stringify(refused)).not.toContain("notes");
    const asked = await run("references.referrers:pages", { params: { id: page } });
    expect(asked.result).toMatchObject({ total: 2, hidden: 1, referrers: [{ type: "pages" }] });
    const many = await run("references.referrersMany:pages", { query: { ids: `${page},none` } });
    expect(many.result).toMatchObject({
      total: { [page]: 2, none: 0 },
      hidden: { [page]: 1, none: 0 },
      referrers: { none: [] },
    });
    expect(JSON.stringify([asked.result, many.result])).not.toContain("notes");
  });

  it("takes the consent for a whole selection by the documents that refer to any of it", async () => {
    const site = await boot();
    await site.save("pages", { hero: "m1" });
    await site.save("pages", { hero: "m2" });
    const guard = (query: Record<string, unknown>) =>
      site.run("references.guardAll:media", { query }, { ids: ["m1", "m2", "m3"] });
    expect(await guard({})).toMatchObject({
      status: 409,
      details: { reason: "referenced", referenced: ["m1", "m2"], total: 2, hidden: 0 },
    });
    expect((await guard({ breakReferences: "1" })).status).toBe(409);
    expect((await guard({ breakReferences: "2" })).status).toBe(200);
    expect((await guard({ breakReferences: "x" })).status).toBe(400);
  });
});

describe("references.dropReferenced: the consent per id", () => {
  it("lets each used file pass whose number the body names, and says how many documents use the others", async () => {
    const site = await boot();
    await site.save("pages", { hero: "m1" });
    await site.save("pages", { hero: "m2" });
    const drop = (body: Record<string, unknown>) =>
      site.run("references.dropReferenced:media", { body }, { ids: ["m1", "m2", "m3"] });
    expect((await drop({})).result).toEqual({
      ids: ["m3"],
      skipped: [
        { id: "m1", reason: "referenced", total: 1 },
        { id: "m2", reason: "referenced", total: 1 },
      ],
    });
    expect((await drop({ breakReferences: { m1: 1, m2: 0 } })).result).toEqual({
      ids: ["m1", "m3"],
      skipped: [{ id: "m2", reason: "referenced", total: 1 }],
    });
    expect((await drop({ breakReferences: { m1: "many" } })).status).toBe(400);
    expect((await drop({ breakReferences: 1 })).status).toBe(400);
  });

  it("judges an entry of the content trash by its document, and passes a translation whose document is stored", async () => {
    const site = await boot();
    const [gone, kept] = [await site.save("pages", {}), await site.save("pages", {})];
    await site.save("notes", { page: gone });
    await site.save("notes", { page: kept });
    await site.remove("pages", gone);
    const entries = [
      { id: "e1", documentId: gone },
      { id: "e2", documentId: kept },
      { id: "e3", documentId: randomUUID() },
    ];
    const drop = (body: Record<string, unknown>) =>
      site.run("references.dropReferenced:pages", { body }, { entries, skipped: [] });
    expect((await drop({})).result).toEqual({
      entries: [entries[1], entries[2]],
      skipped: [{ id: "e1", reason: "referenced", total: 1 }],
    });
    expect((await drop({ breakReferences: { e1: 1 } })).result).toEqual({ entries, skipped: [] });
  });
});

describe("the broken mark follows what is deleted and restored", () => {
  it("is set by the delete of a document and taken off by its return, without a save of the documents that refer to it", async () => {
    const site = await boot();
    const page = await site.save("pages", {});
    await site.save("notes", { page });
    await site.save("settings", { start: page });
    expect(await site.broken()).toEqual([]);
    await site.remove("pages", page);
    expect(await site.broken()).toEqual(["notes.page > pages", "settings.start > pages"]);
    await site.save("pages", {}, page);
    expect(await site.broken()).toEqual([]);
  });

  it("is kept by a save of the document that refers and by a rebuild", async () => {
    const site = await boot();
    const page = await site.save("pages", {});
    const note = await site.save("notes", { page });
    await site.remove("pages", page);
    await site.save("notes", { page }, note);
    expect(await site.broken()).toEqual(["notes.page > pages"]);
    expect((await site.run("references.rebuild")).status).toBe(200);
    expect(await site.broken()).toEqual(["notes.page > pages"]);
  });

  it("follows a file into the trash and back once references.recheck ran", async () => {
    const trashed = new Set<string>();
    const site = await boot({ trashed });
    await site.save("pages", { hero: "m1" });
    trashed.add("m1");
    expect((await site.run("references.recheck:media", {}, { ids: ["m1", "m2"], skipped: [] })).status).toBe(200);
    expect(await site.broken()).toEqual(["pages.hero > media"]);
    trashed.delete("m1");
    expect((await site.run("references.recheck:media", {}, { ids: ["m1"] })).status).toBe(200);
    expect(await site.broken()).toEqual([]);
    site.media.remove("m1");
    expect((await site.run("references.recheck:media", { params: { id: "m1" } })).status).toBe(200);
    expect(await site.broken()).toEqual(["pages.hero > media"]);
  });

  it("without media-view@1 stays off a file in the trash and is set once the file is deleted for good", async () => {
    const site = await boot();
    await site.save("pages", { hero: "m1" });
    expect((await site.run("references.recheck:media", {}, { ids: ["m1"] })).status).toBe(200);
    expect(await site.broken()).toEqual([]);
    site.media.remove("m1");
    expect((await site.run("references.recheck:media", {}, { ids: ["m1"] })).status).toBe(200);
    expect(await site.broken()).toEqual(["pages.hero > media"]);
  });
});

describe("references.check: a stored reference to something deleted", () => {
  async function deleted() {
    const site = await boot();
    const page = await site.save("pages", {});
    const holder = await site.save("pages", { parent: page, next__en: page });
    await site.save("settings", { start: page });
    await site.remove("pages", page);
    const check = (arg: string, body: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
      site.run(`references.check:${arg}`, { params: { id: holder }, body, ...rest });
    return { ...site, page, holder, check };
  }

  it("passes in the field that holds it, and is refused in another field, document or language", async () => {
    const { check, page, run } = await deleted();
    expect((await check("pages", { parent: page })).status).toBe(200);
    expect((await check("pages", { next: page }, { query: { locale: "en" } })).status).toBe(200);
    expect(await check("pages", { next: page }, { query: { locale: "de" } })).toMatchObject({
      status: 400,
      code: "DANGLING_REF",
      details: { refs: [{ field: "next", to: "pages", id: page }] },
    });
    expect((await check("pages", { parent: randomUUID() })).code).toBe("DANGLING_REF");
    expect((await run("references.check:pages", { body: { parent: page } })).code).toBe("DANGLING_REF");
  });

  it("passes in a single type that holds it", async () => {
    const { run, page } = await deleted();
    expect((await run("references.check:settings", { body: { start: page } })).status).toBe(200);
    expect((await run("references.check:settings", { body: { start: randomUUID() } })).code).toBe("DANGLING_REF");
  });

  it.each(["trash", "revision"])("passes anywhere in what comes back from origin=%s", async (origin) => {
    const { check, page } = await deleted();
    expect((await check(`pages?origin=${origin}`, { next: page }, { query: { locale: "de" } })).status).toBe(200);
  });

  it("takes no other argument", async () => {
    const { check } = await deleted();
    expect(() => check("pages?origin=draft", {})).toThrow("origin=trash, origin=revision or origin=import");
  });
});

describe("references.nameMissing: what a restored document refers to", () => {
  it("names what is gone and says which files the trash still holds", async () => {
    const trashed = new Set(["m1"]);
    const site = await boot({ trashed });
    const gone = await site.save("pages", {});
    const holder = await site.save("pages", { hero: "m1", parent: gone, next__de: gone, next__en: gone });
    await site.remove("pages", gone);
    const { result } = await site.run("references.nameMissing:pages", {}, { id: holder, title: "kept" });
    expect(result).toEqual({
      id: holder,
      title: "kept",
      _missingReferences: {
        total: 3,
        references: [
          { field: "hero", to: "media", id: "m1", inTrash: true },
          { field: "next", to: "pages", id: gone, inTrash: false },
          { field: "parent", to: "pages", id: gone, inTrash: false },
        ],
      },
    });
    site.media.remove("m1");
    expect((await site.run("references.nameMissing:pages", {}, { id: holder })).result).toMatchObject({
      _missingReferences: { references: [{ field: "hero", inTrash: false }, {}, {}] },
    });
  });

  it("answers nothing when all is there", async () => {
    const site = await boot({ trashed: new Set() });
    const holder = await site.save("pages", { hero: "m1" });
    expect((await site.run("references.nameMissing:pages", {}, { id: holder })).result).toEqual({ id: holder });
  });
});
