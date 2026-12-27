import { describe, expect, it } from "vitest";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import module, { configSchema } from "./module.ts";
import { extractionHash, INDEX, type IndexEntry, type References } from "./impl.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: { kind: "multi", fields: { title: "text", text: { type: "richtext", localized: true }, lead: "richtext" } },
  },
};

const PAGE = "11111111-1111-4111-8111-111111111111";
const LINKER = "22222222-2222-4222-8222-222222222222";
const NEW_PAGE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function fakeContent(): Content & { docs: Map<string, Record<string, Record<string, unknown>>> } {
  const docs = new Map<string, Record<string, Record<string, unknown>>>();
  const notNeeded = () => Promise.reject(new Error("not needed"));
  const docOf = (id: string, locale: string): ContentDocument | null => {
    const doc = docs.get(id)?.[locale];
    return doc === undefined ? null : boundaryCast<ContentDocument>({ id, createdAt: 1, updatedAt: 1, ...doc }, "host");
  };
  return {
    docs,
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    get: async (_type, id, options) => ok(id === undefined ? null : docOf(id, options?.locale ?? "de")),
    list: async (_type, _filter, options = {}) => {
      const all = [...docs.keys()].flatMap((id) => docOf(id, "de") ?? []);
      const offset = options.offset ?? 0;
      return ok({
        items: all.slice(offset, options.limit === undefined ? undefined : offset + options.limit),
        total: all.length,
      });
    },
    create: notNeeded,
    set: notNeeded,
    update: notNeeded,
    remove: notNeeded,
    removeTranslation: notNeeded,
  };
}

const targets = { pages: { content: "pages" } };

function depsFor(content: Content, db: ReturnType<typeof createFakePersistence>): Deps {
  const providers = new Map<string, unknown>([
    [CONTENT.name, content],
    [PERSISTENCE.name, db],
  ]);
  return {
    get: <T>(contract: Contract<T>): T => boundaryCast<T>(providers.get(contract.name), "host"),
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
}

async function boot(
  content: Content,
  db: ReturnType<typeof createFakePersistence>,
  extra: Record<string, unknown> = {},
): Promise<References> {
  return boundaryCast<References>(
    await module.setup(configSchema.parse({ targets, ...extra }), depsFor(content, db)),
    "host",
  );
}

function linkingSite() {
  const content = fakeContent();
  content.docs.set(PAGE, { de: { title: "Ziel" }, en: { title: "Target" } });
  content.docs.set(LINKER, {
    de: { text: `<p><a href="kestrel:pages:${PAGE}">Ziel</a></p>`, lead: `kestrel:pages:${PAGE}` },
    en: { text: `<a href="kestrel:pages:${PAGE}">x</a> kestrel:pages:p-en`, lead: `kestrel:pages:${PAGE}` },
  });
  return { content, db: createFakePersistence() };
}

describe("references/default richtextLinks", () => {
  it("is off by default: links in richtext fields are neither indexed, guarded, reported nor rewritten", async () => {
    const { content, db } = linkingSite();
    const refs = await boot(content, db);
    expectOk(await refs.index("pages", LINKER));
    expect(expectOk(await refs.referrers("pages", PAGE))).toEqual([]);
    expect(expectOk(await refs.report())).toEqual([]);
    const ctx = createContext({ trigger: { kind: "event", name: "t" }, body: { text: `kestrel:pages:${PAGE}` } });
    const remapped = expectOk(
      await module.steps!(refs).remap("pages")({ ...ctx, remap: { ids: { [`pages:${PAGE}`]: NEW_PAGE } } }),
    );
    expect(remapped.body.text).toBe(`kestrel:pages:${PAGE}`);
    expect(remapped.foundRefs).toEqual([]);
  });

  it("when on, indexes the links of every richtext field and locale, and the guard, report and remap see them", async () => {
    const { content, db } = linkingSite();
    const refs = await boot(content, db, { richtextLinks: true });
    expectOk(await refs.index("pages", LINKER));
    expect(expectOk(await refs.referrers("pages", PAGE))).toEqual([
      { type: "pages", fields: ["lead", "text"], id: LINKER, via: "body", locales: [] },
    ]);
    expect(
      expectOk(await db.findMany<IndexEntry>(INDEX, { fromId: LINKER, toId: PAGE }))
        .items.map((row) => `${row.field}/${row.locale}`)
        .sort(),
    ).toEqual(["lead/", "text/de", "text/en"]);
    const steps = module.steps!(refs);
    const guarded = expectErr(
      await steps.guard("pages")(createContext({ trigger: { kind: "http", name: "t" }, params: { id: PAGE } })),
      "CONFLICT",
    );
    expect(guarded.details).toMatchObject({ referrers: [{ type: "pages", id: LINKER }] });
    expectOk(await refs.scan());
    expect(expectOk(await refs.report()).map((row) => [row.field, row.locale, row.toId, row.broken])).toEqual([
      ["text", "en", "p-en", true],
    ]);

    const ctx = createContext({
      trigger: { kind: "event", name: "t" },
      body: { title: `kestrel:pages:${PAGE}`, text: `<a href="kestrel:pages:${PAGE}">a</a>` },
    });
    const remapped = expectOk(await steps.remap("pages")({ ...ctx, remap: { ids: { [`pages:${PAGE}`]: NEW_PAGE } } }));
    expect(remapped.body).toEqual({
      title: `kestrel:pages:${PAGE}`,
      text: `<a href="kestrel:pages:${NEW_PAGE}">a</a>`,
    });
    expect(remapped.foundRefs).toEqual([{ target: "pages", id: PAGE, field: "text", via: "body", required: false }]);
  });

  it("refuses a schema for a richtext field, with or without the switch", async () => {
    const { content, db } = linkingSite();
    for (const richtextLinks of [false, true])
      await expect(boot(content, db, { richtextLinks, schemas: { "pages.text": { type: "string" } } })).rejects.toThrow(
        'schema "pages.text" must name a json field',
      );
  });

  it("rebuilds the index on the first boot after switching it on or off, and leaves the hash of a config without it as it was", async () => {
    expect(extractionHash({ targets, richtextLinks: false }, model)).toBe(extractionHash({ targets }, model));
    expect(extractionHash({ targets, richtextLinks: true }, model)).not.toBe(extractionHash({ targets }, model));

    const { content, db } = linkingSite();
    const indexed = async () => expectOk(await db.count(INDEX, { fromId: LINKER }));
    await boot(content, db);
    expect(await indexed()).toBe(0);
    await boot(content, db, { richtextLinks: false });
    expect(await indexed()).toBe(0);
    await boot(content, db, { richtextLinks: true });
    expect(await indexed()).toBe(4);
    await boot(content, db);
    expect(await indexed()).toBe(0);
  });
});
