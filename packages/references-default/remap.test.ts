import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  Content,
  ContentDocument,
  ContentModel,
  FieldDefinition,
} from "@michaelthielemann/kestrel-contracts/content";
import { collectInternalRefs } from "@michaelthielemann/kestrel-contracts/helpers/links";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { FoundRef, Remap } from "@michaelthielemann/kestrel-contracts/transferContext";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import { ok } from "@michaelthielemann/kestrel/result";
import module from "./module.ts";
import { createReferencesDefault, INDEX, type IndexEntry } from "./impl.ts";
import { collectSchemaRefs } from "./schema-refs.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: { type: "text", localized: true },
        parent: { type: "ref", to: "pages" },
        hero: { type: "ref", to: "media", required: true },
        body: { type: "json", localized: true },
        meta: "json",
      },
    },
  },
};

const mediaId = { type: "string", "x-kestrel-ref": "media" };
const bodySchema: Record<string, unknown> = {
  type: "array",
  items: { $ref: "#/$defs/node" },
  $defs: {
    node: { oneOf: [{ $ref: "#/$defs/image" }, { $ref: "#/$defs/gallery" }, { $ref: "#/$defs/text" }] },
    image: {
      type: "object",
      properties: {
        type: { const: "image" },
        props: { type: "object", properties: { media: mediaId, page: { type: "string", "x-kestrel-ref": "pages" } } },
      },
    },
    gallery: {
      type: "object",
      properties: {
        type: { const: "gallery" },
        props: { type: "object", properties: { items: { type: "array", items: mediaId } } },
      },
    },
    text: {
      type: "object",
      properties: { type: { const: "text" }, props: { type: "object", properties: { html: { type: "string" } } } },
    },
  },
};

const TARGETS = { pages: { content: "pages" }, media: { collection: "asset_rows" } };

function fakeContent(): Content & { docs: Map<string, Record<string, Record<string, unknown>>> } {
  const docs = new Map<string, Record<string, Record<string, unknown>>>();
  const notNeeded = () => Promise.reject(new Error("not needed"));
  return {
    docs,
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    async get(_type, id, options) {
      const locales = id === undefined ? undefined : docs.get(id);
      const doc = locales?.[options?.locale ?? "de"];
      return ok(doc === undefined ? null : boundaryCast<ContentDocument>({ id, ...doc }, "host"));
    },
    list: async () => ok({ items: [], total: 0 }),
    create: notNeeded,
    set: notNeeded,
    update: notNeeded,
    remove: notNeeded,
    removeTranslation: notNeeded,
  };
}

function setup() {
  const content = fakeContent();
  const db = createFakePersistence();
  const refs = createReferencesDefault(
    { targets: TARGETS, schemas: { "pages.body": { schema: bodySchema } } },
    content,
    db,
    () => 1,
  );
  return { content, db, refs };
}

const PAGE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const MEDIUM = "33333333-3333-4333-8333-333333333333";
const NEW_PAGE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NEW_OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NEW_MEDIUM = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const IDS = { [`pages:${PAGE}`]: NEW_PAGE, [`pages:${OTHER}`]: NEW_OTHER, [`media:${MEDIUM}`]: NEW_MEDIUM };

function legacyEntries(
  type: string,
  id: string,
  doc: (locale: string | undefined) => Record<string, unknown> | undefined,
): Array<Omit<IndexEntry, "id">> {
  const out: Array<Omit<IndexEntry, "id">> = [];
  const fields = Object.entries(model.types[type]?.fields ?? {}).map(([name, raw]): [string, FieldDefinition] => [
    name,
    typeof raw === "string" ? { type: raw } : raw,
  ]);
  const localesOf = (def: FieldDefinition) => (def.localized ? (model.locales ?? []) : [undefined]);
  for (const [field, def] of fields.filter(([, d]) => d.type === "ref")) {
    for (const locale of localesOf(def)) {
      const value = doc(locale)?.[field];
      if (typeof value !== "string" || value === "") continue;
      out.push({
        fromType: type,
        fromId: id,
        field,
        locale: locale ?? "",
        toTarget: def.to ?? "",
        toId: value,
        via: "field",
        broken: false,
        checkedAt: null,
      });
    }
  }
  for (const [field, def] of fields.filter(([, d]) => d.type === "json")) {
    const schema = field === "body" ? bodySchema : undefined;
    for (const locale of localesOf(def)) {
      const value = doc(locale)?.[field];
      const found = collectInternalRefs(value).map((ref) => ({ target: ref.type, id: ref.id }));
      if (schema !== undefined) found.push(...collectSchemaRefs(schema, value));
      const seen = new Set<string>();
      for (const ref of found) {
        const key = `${ref.target}\u0000${ref.id}`;
        if (!(ref.target in TARGETS) || seen.has(key)) continue;
        seen.add(key);
        out.push({
          fromType: type,
          fromId: id,
          field,
          locale: locale ?? "",
          toTarget: ref.target,
          toId: ref.id,
          via: "body",
          broken: false,
          checkedAt: null,
        });
      }
    }
  }
  return out;
}

const renamed = new Map<string, string>();
function found0(rows: IndexEntry[]): Array<[string, string]> {
  return rows.map((row) => {
    const key = `${row.toTarget}:${row.toId}`;
    if (!renamed.has(key)) renamed.set(key, randomUUID());
    return [key, renamed.get(key) ?? ""];
  });
}

const CORPUS: Array<Record<string, Record<string, unknown>>> = [
  { de: { title: "Leer" } },
  {
    de: {
      parent: PAGE,
      hero: MEDIUM,
      body: [
        { type: "image", props: { media: MEDIUM, page: OTHER } },
        { type: "gallery", props: { items: [MEDIUM, "m-2", "", MEDIUM] } },
        {
          type: "text",
          props: {
            html: `<a href="kestrel:pages:${PAGE}">a</a> <a href="kestrel:pages:${OTHER}">b</a> kestrel:tags:x1 kestrel:media:${MEDIUM}`,
          },
        },
      ],
      meta: {
        nav: [
          { type: "internal", collection: "pages", id: OTHER },
          { type: "internal", collection: "unknown", id: "u1" },
          { label: "kestrel:pages:p-9" },
        ],
      },
    },
    en: {
      parent: PAGE,
      hero: MEDIUM,
      body: [
        { type: "image", props: { media: "m-en" } },
        { type: "text", props: { html: "kestrel:pages:p-en" } },
      ],
      meta: {
        nav: [
          { type: "internal", collection: "pages", id: OTHER },
          { type: "internal", collection: "unknown", id: "u1" },
          { label: "kestrel:pages:p-9" },
        ],
      },
    },
  },
  {
    de: {
      parent: "",
      hero: 7,
      body: "kestrel:pages:p-str",
      meta: [[{ type: "internal", collection: "media", id: MEDIUM }]],
    },
  },
];

describe("references/default: one walk for index and remap", () => {
  it("indexes exactly what the extraction indexed before it shared its walk with remap", async () => {
    const { content, db, refs } = setup();
    let compared = 0;
    for (const [n, doc] of CORPUS.entries()) {
      const id = `doc-${n}`;
      content.docs.set(id, doc);
      expectOk(await refs.index("pages", id));
      const rows = expectOk(await db.findMany<IndexEntry>(INDEX, { fromId: id }, { limit: 1000 })).items.map((row) =>
        Object.fromEntries(Object.entries(row).filter(([key]) => key !== "id")),
      );
      expect(rows, id).toEqual(
        legacyEntries("pages", id, (locale) => doc[locale ?? "de"]).map((row) =>
          row.toTarget === "pages" ? { ...row, broken: true, checkedAt: 1 } : row,
        ),
      );
      compared += rows.length;
    }
    expect(compared).toBeGreaterThan(10);
  });

  it("finds in an entry exactly the references the index holds for it, and rewrites each of them", async () => {
    const { content, db, refs } = setup();
    for (const [n, doc] of CORPUS.entries()) {
      const id = `doc-${n}`;
      content.docs.set(id, doc);
      expectOk(await refs.index("pages", id));
      for (const [locale, entry] of Object.entries(doc)) {
        const indexed = expectOk(await db.findMany<IndexEntry>(INDEX, { fromId: id }, { limit: 1000 })).items.filter(
          (row) => row.locale === locale || row.locale === "",
        );
        const { data, found } = expectOk(await refs.remap("pages", entry, Object.fromEntries(found0(indexed))));
        expect(found.map((ref) => [ref.field, ref.target, ref.id, ref.via])).toEqual(
          indexed.map((row) => [row.field, row.toTarget, row.toId, row.via]),
        );
        const again = expectOk(await refs.remap("pages", data, {}));
        const fresh = new Set(renamed.values());
        expect(again.found.filter((ref) => !fresh.has(ref.id))).toEqual([]);
      }
    }
  });
});

describe("references.remap", () => {
  const remapStep = async (data: Record<string, unknown>, remap?: Remap) => {
    const { refs } = setup();
    const ctx = createContext({ trigger: { kind: "event", name: "t" }, body: data });
    return module.steps!(refs).remap("pages")(remap === undefined ? ctx : { ...ctx, remap });
  };

  it("rewrites a ref field and reports it with whether it is required", async () => {
    const out = expectOk(await remapStep({ parent: PAGE, hero: MEDIUM }, { ids: IDS }));
    expect(out.body).toMatchObject({ parent: NEW_PAGE, hero: NEW_MEDIUM });
    expect(out.payload).toMatchObject({ parent: NEW_PAGE, hero: NEW_MEDIUM });
    expect(out.foundRefs).toEqual<FoundRef[]>([
      { target: "pages", id: PAGE, field: "parent", via: "field", required: false },
      { target: "media", id: MEDIUM, field: "hero", via: "field", required: true },
    ]);
  });

  it("rewrites ids at marked schema positions, kestrel: links and internal link objects inside json fields", async () => {
    const body = [
      { type: "image", props: { media: MEDIUM, page: OTHER } },
      { type: "gallery", props: { items: [MEDIUM, "m-2"] } },
      {
        type: "text",
        props: { html: `<a href="kestrel:pages:${PAGE}">a</a> and kestrel:pages:${PAGE}, kestrel:media:${MEDIUM}` },
      },
    ];
    const meta = {
      nav: [{ type: "internal", collection: "pages", id: OTHER, label: "x" }],
      note: `kestrel:pages:${OTHER}`,
    };
    const out = expectOk(await remapStep({ title: `kestrel:pages:${PAGE}`, body, meta }, { ids: IDS }));
    expect(out.body.body).toEqual([
      { type: "image", props: { media: NEW_MEDIUM, page: NEW_OTHER } },
      { type: "gallery", props: { items: [NEW_MEDIUM, "m-2"] } },
      {
        type: "text",
        props: {
          html: `<a href="kestrel:pages:${NEW_PAGE}">a</a> and kestrel:pages:${NEW_PAGE}, kestrel:media:${NEW_MEDIUM}`,
        },
      },
    ]);
    expect(out.body.meta).toEqual({
      nav: [{ type: "internal", collection: "pages", id: NEW_OTHER, label: "x" }],
      note: `kestrel:pages:${NEW_OTHER}`,
    });
    expect(out.body.title).toBe(`kestrel:pages:${PAGE}`);
    expect(body[0]?.props.media).toBe(MEDIUM);
    expect(out.foundRefs).toEqual<FoundRef[]>([
      { target: "pages", id: PAGE, field: "body", via: "body", required: false },
      { target: "media", id: MEDIUM, field: "body", via: "body", required: false },
      { target: "pages", id: OTHER, field: "body", via: "body", required: false },
      { target: "media", id: "m-2", field: "body", via: "body", required: false },
      { target: "pages", id: OTHER, field: "meta", via: "body", required: false },
    ]);
  });

  it("leaves an id the table does not list, and one of a type that is not a target, as it is", async () => {
    const unknown = randomUUID();
    const data = {
      parent: unknown,
      meta: {
        a: `kestrel:tags:${PAGE}`,
        b: { type: "internal", collection: "tags", id: PAGE },
        c: `kestrel:pages:${unknown}`,
      },
    };
    const out = expectOk(await remapStep(data, { ids: { ...IDS, [`tags:${PAGE}`]: NEW_PAGE } }));
    expect(out.body).toEqual(data);
    expect(out.foundRefs?.map((ref) => `${ref.target}:${ref.id}`)).toEqual([`pages:${unknown}`, `pages:${unknown}`]);
  });

  it("writes each deferred field as null and still reports what it held", async () => {
    const out = expectOk(await remapStep({ parent: PAGE, hero: MEDIUM }, { ids: IDS, defer: ["parent"] }));
    expect(out.body).toEqual({ parent: null, hero: NEW_MEDIUM });
    expect(out.payload).toEqual({ parent: null, hero: NEW_MEDIUM });
    expect(out.foundRefs?.[0]).toEqual({ target: "pages", id: PAGE, field: "parent", via: "field", required: false });
  });

  it("leaves a deferred field the entry does not hold out, so an update keeps the stored value", async () => {
    const out = expectOk(await remapStep({ hero: MEDIUM }, { ids: IDS, defer: ["parent"] }));
    expect(out.body).toEqual({ hero: NEW_MEDIUM });
    expect(Object.hasOwn(out.payload, "parent")).toBe(false);
  });

  it.each([`x" onclick="alert(1)`, "../evil", NEW_PAGE.toUpperCase(), ""])(
    "refuses a new id that is not a lower-case UUID: %j",
    async (bad) => {
      const error = expectErr(
        await remapStep(
          { parent: PAGE, meta: { a: `kestrel:pages:${PAGE}` } },
          { ids: { ...IDS, [`pages:${PAGE}`]: bad } },
        ),
        "VALIDATION",
      );
      expect(error.status).toBe(400);
      expect(error.message).toContain(`pages:${PAGE}`);
    },
  );

  it("reads every id from the entry as given, so a chain in the table is not followed", async () => {
    const out = expectOk(
      await remapStep(
        {
          meta: {
            html: `kestrel:pages:${PAGE} kestrel:pages:${OTHER}`,
            link: { type: "internal", collection: "pages", id: PAGE },
          },
        },
        { ids: { [`pages:${PAGE}`]: OTHER, [`pages:${OTHER}`]: NEW_OTHER } },
      ),
    );
    expect(out.body.meta).toEqual({
      html: `kestrel:pages:${OTHER} kestrel:pages:${NEW_OTHER}`,
      link: { type: "internal", collection: "pages", id: OTHER },
    });
  });

  it("refuses to defer a required ref field or a field that is no ref field", async () => {
    expect(expectErr(await remapStep({ hero: MEDIUM }, { ids: IDS, defer: ["hero"] }), "VALIDATION").status).toBe(400);
    expect(expectErr(await remapStep({ body: [] }, { ids: IDS, defer: ["body"] }), "VALIDATION").status).toBe(400);
  });

  it("without a remap rewrites nothing and still reports every reference", async () => {
    const data = { parent: PAGE, meta: { link: `kestrel:media:${MEDIUM}` } };
    const out = expectOk(await remapStep(data));
    expect(out.body).toEqual(data);
    expect(out.foundRefs).toHaveLength(2);
  });
});
