import { describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { declaredContent, unreadOf } from "./declared.ts";
import { createDeliveryStatic } from "./impl.ts";
import { configSchema } from "./module.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true },
        title: { type: "text", required: true },
        status: { type: "enum", options: ["draft", "published"] },
        body: "json",
        seo: "json",
      },
    },
    team: {
      kind: "multi",
      fields: { name: "text", facts: { type: "json", localized: true }, note: { type: "text", localized: true } },
    },
  },
};
const facts = { known: ["age"] };
const completeness = createFakeCompleteness(
  {
    "pages.body": { entries: { kinds: { text: { known: ["type", "text"] } } } },
    "pages.seo": { known: ["title"] },
    "team.facts": facts,
  },
  { maxNodes: 40 },
);
const text = (value: string) => ({ type: "text", text: value });
const TOO_LARGE = Array.from({ length: 41 }, () => text("x"));

const TEAM = { liveWhen: {}, fields: ["name", { whole: "facts" }, "note"], sort: ["name"], fallback: true };

async function site(sharedStore = false, given: Record<string, unknown> = {}) {
  const content = await createContentDefault(model, createFakePersistence());
  const blobs = createFakeBlobstore();
  const errors: string[] = [];
  const delivery = await createDeliveryStatic(
    configSchema.parse({ siteUrl: "https://example.org", types: { pages: {} }, precompress: false, ...given }),
    {
      content,
      completeness,
      site: createSiteDefault(content),
      renderer: {
        formats: () => ["html"],
        render: async ({ document }) =>
          Promise.resolve(
            ok({
              kind: "rendered" as const,
              data: `<pre>${JSON.stringify(document)}</pre>`,
              contentType: "text/html",
              extension: "html",
            }),
          ),
      },
      blobs,
      db: createFakePersistence(),
      logger: { ...silentLogger, error: (message) => void errors.push(message) },
      sharedStore,
    },
  );
  const htmlOf = async (path: string): Promise<string | null> => {
    const read = expectOk(await blobs.get(path));
    return read === null ? null : new TextDecoder().decode(read);
  };
  const create = async (slug: string, body: unknown): Promise<string> =>
    expectOk(await content.create("pages", { slug, title: slug, status: "published", body })).id;
  return { content, delivery, errors, htmlOf, create };
}

describe("delivery/static: content the site no longer declares", () => {
  it("gives the renderer the document without it, before its links are resolved", async () => {
    const { delivery, htmlOf, create } = await site();
    const target = await create("target", []);
    const id = await create("start", [text("shown"), { type: "gone", href: `kestrel:pages:${target}` }]);
    expectOk(await delivery.publish("pages", id));
    const html = await htmlOf("start/index.html");
    expect(html).toContain('"body":[{"type":"text","text":"shown"}]');
    expect(html).not.toContain(target);
    expect(html).not.toContain("_links");
  });

  it.each([false, true])(
    "takes a page offline whose value is too large to look for it, and says why (store shared by processes: %s)",
    async (isShared) => {
      const { content, delivery, errors, htmlOf, create } = await site(isShared);
      const id = await create("start", [text("shown")]);
      expectOk(await delivery.publish("pages", id));
      expect(await htmlOf("start/index.html")).toContain("shown");
      expectOk(await content.update("pages", id, { body: TOO_LARGE }));
      expectOk(await delivery.publish("pages", id));

      const sentence = `pages/${id} is not given out because of its field "body": holds more than 40 values; shorten it, then publish it again`;
      expect(expectOk(await delivery.status("pages", id))).toMatchObject(
        ["de", "en"].map((locale) => ({
          locale,
          state: "error",
          path: null,
          error: sentence,
          reason: "value-too-large",
        })),
      );
      expect(await htmlOf("start/index.html")).toBeNull();
      expect(errors).toEqual(["de", "en"].map(() => `delivery/static: ${sentence}`));
      expect(expectOk(await delivery.readStaleStatus())).toMatchObject({ failures: { total: 2, retrying: 0 } });

      expectOk(await content.update("pages", id, { body: [text("back")] }));
      expectOk(await delivery.publish("pages", id));
      expect(await htmlOf("start/index.html")).toContain("back");
    },
  );

  it.each([
    ["", {}],
    [" with types.pages.omitHiddenBlocks", { omitHiddenBlocks: ["body"] }],
  ])("keeps a block hidden whose mark is not declared%s", async (_name, pages) => {
    const { delivery, htmlOf, create } = await site(false, { types: { pages } });
    const id = await create("start", [text("shown"), { ...text("HIDDEN"), hidden: true }]);
    expectOk(await delivery.publish("pages", id));
    expect(await htmlOf("start/index.html")).toContain('"body":[{"type":"text","text":"shown"}]');
  });

  it("keeps a page out of the index files whose noindex is not declared", async () => {
    const { content, delivery, htmlOf, create } = await site(false, { search: { enabled: true } });
    const ids = [await create("open", [text("a")]), await create("closed", [text("b")])];
    expectOk(await content.update("pages", ids[1] ?? "", { seo: { title: "Closed", noindex: true } }));
    for (const id of ids) expectOk(await delivery.publish("pages", id));
    expectOk(await delivery.exportIndexes());
    expectOk(await delivery.exportSearchIndex());
    expect(await htmlOf("closed/index.html")).toContain('"seo":{"title":"Closed"}');
    for (const file of ["sitemap.xml", "llms.txt", "_search/de.json"]) {
      expect(await htmlOf(file)).toContain("/open");
      expect(await htmlOf(file)).not.toContain("/closed");
    }
  });

  it("says nothing about a draft with such a value, which stands in no output anyway", async () => {
    const { content, delivery, errors } = await site();
    const { id } = expectOk(
      await content.create("pages", { slug: "draft", title: "Draft", status: "draft", body: TOO_LARGE }),
    );
    expectOk(await delivery.publishAll("pages"));
    expect(expectOk(await delivery.status("pages", id))).toMatchObject([{ state: "draft" }, { state: "draft" }]);
    expect(errors).toEqual([]);
  });

  it("leaves an entry out of a data file that would inherit such a value from the default language, and only there", async () => {
    const { content, delivery, errors, htmlOf } = await site(false, { data: { collections: { team: TEAM } } });
    const large = Object.fromEntries(Array.from({ length: 41 }, (_, index) => [`m${index}`, index]));
    const inherits = expectOk(await content.create("team", { name: "INHERITS", facts: large }, { locale: "de" })).id;
    const own = expectOk(await content.create("team", { name: "OWN", facts: large }, { locale: "de" })).id;
    expectOk(await content.update("team", own, { facts: { age: 3, old: 1 } }, { locale: "en" }));
    expectOk(await delivery.exportData());
    expect(await htmlOf("_data/team/de.json")).not.toMatch(/OWN|INHERITS/);
    const english = await htmlOf("_data/team/en.json");
    expect(english).toContain('"facts":{"age":3}');
    expect(english).not.toContain("INHERITS");
    expect(errors.sort()).toEqual(
      [inherits, own]
        .sort()
        .map(
          (id) =>
            `delivery/static: team/${id} is not given out because of its field "facts": holds more than 40 values; shorten it, then publish it again`,
        ),
    );
  });
});

const OPTIONS = { hiddenIn: () => undefined, seoField: "seo" };

describe("declaredContent", () => {
  it("keeps an entry it cannot read in a list, so that the list can be paged through, and marks it where only this module sees it", async () => {
    const { content, create } = await site();
    const id = await create("large", TOO_LARGE);
    await create("small", [text("a"), { type: "gone" }]);
    const read = declaredContent(content, completeness, OPTIONS);
    const { items, total } = expectOk(await read.list("pages", {}, { sort: { slug: "asc" } }));
    expect(items.map(({ body }) => body)).toEqual([null, [text("a")]]);
    expect(total).toBe(2);
    expect(items.map((item) => unreadOf(item))).toEqual([
      { field: "body", cause: "holds more than 40 values", fix: "shorten it" },
      undefined,
    ]);
    expect(JSON.stringify(expectOk(await read.get("pages", id)))).not.toContain("unread");
    expect(expectOk(await read.get("pages", "missing"))).toBeNull();
  });

  it("passes every read on as it is without a provider", async () => {
    const { content, create } = await site();
    const id = await create("small", [{ type: "gone" }]);
    expect(expectOk(await declaredContent(content, undefined, OPTIONS).get("pages", id))?.body).toEqual([
      { type: "gone" },
    ]);
  });
});
