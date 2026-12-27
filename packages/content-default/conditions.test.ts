import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, checkBoot, defineModule, silentLogger, type BootInput } from "@michaelthielemann/kestrel";
import { CONTENT, type Content, type ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import {
  conditionsOfManifest,
  emptyTextConditions,
} from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import contentDefault from "./module.ts";

const MODEL: ContentModel = {
  types: {
    pages: { kind: "multi", fields: { section: "text", note: "richtext", status: "enum" } },
    news: { kind: "multi", fields: { section: "text", teaser: "text" } },
    events: { kind: "multi", fields: { place: "text" } },
  },
};
const ne = { ne: "intern" };

describe("the conditions a manifest shows", () => {
  it("reads the manifest of a booted instance, where the core cuts long and deep options off", async () => {
    const liveWhen = z.record(z.string(), z.unknown()).default({});
    const feed = defineModule({
      name: "feed/own",
      provides: [],
      requires: [],
      configSchema: z.object({
        labels: z.array(z.string()).default([]),
        feeds: z.array(z.object({ pages: z.object({ liveWhen }) })).default([]),
        nested: z.record(z.string(), z.unknown()).default({}),
      }),
      setup: () => Promise.resolve({}),
    });
    const conditionsOf = async (config: Record<string, unknown>): Promise<string[]> => {
      const kestrel = await boot({
        config: { modules: [{ use: "feed", config }], triggers: [] },
        modules: { feed },
        pipelines: [],
        logger: silentLogger,
      });
      const fields = emptyTextConditions(MODEL, conditionsOfManifest(kestrel.describe()));
      await kestrel.stop();
      return [...fields].flatMap(([type, names]) => [...names.keys()].map((name) => `${type}.${name}`)).sort();
    };
    const plain = { pages: { liveWhen: { status: "published" } } };
    const everyText = ["events.place", "news.section", "news.teaser", "pages.note", "pages.section"];
    expect(await conditionsOf({ feeds: [plain, { pages: { liveWhen: { section: ne } } }] })).toEqual(["pages.section"]);
    expect(await conditionsOf({ feeds: Array.from({ length: 20 }, () => plain) })).toEqual([]);
    expect(await conditionsOf({ feeds: Array.from({ length: 21 }, () => plain) })).toEqual(everyText);
    expect(
      await conditionsOf({ nested: { a: { b: { c: { pages: { liveWhen: { section: "a", note: ne } } } } } } }),
    ).toEqual(["pages.note"]);
    expect(
      await conditionsOf({ nested: { a: { b: { c: { d: { pages: { liveWhen: { section: "a" } } } } } } } }),
    ).toEqual(["pages.note", "pages.section"]);
    expect(await conditionsOf({ labels: Array.from({ length: 30 }, () => "a") })).toEqual([]);
  });
});

describe("a condition that keeps an empty text", () => {
  const SITE = {
    locales: ["de", "en"],
    defaultLocale: "de",
    types: {
      pages: {
        kind: "multi",
        fields: {
          title: { type: "text", required: true, localized: true },
          teaser: { type: "text", localized: true },
          section: "text",
          note: "richtext",
        },
      },
    },
  } as const;
  const file = (): string => `${tempDir("kestrel-content-conditions-")}/kestrel.db`;

  const site = (database: string, liveWhen: Record<string, unknown>): { input: BootInput; content: () => Content } => {
    let content: Content | undefined;
    const reader = defineModule({
      name: "feed/own",
      provides: [],
      requires: [CONTENT],
      configSchema: z.object({ liveWhen: z.record(z.string(), z.record(z.string(), z.unknown())) }),
      setup: (_config, deps) => Promise.resolve(void (content = deps.get(CONTENT))),
    });
    const modules = [
      { use: "persistence", config: { file: database } },
      { use: "content", config: SITE },
      { use: "feed", config: { liveWhen: { pages: liveWhen } } },
    ];
    return {
      input: {
        config: { modules, triggers: [] },
        modules: { persistence, content: contentDefault, feed: reader },
        pipelines: [],
        logger: silentLogger,
      },
      content: () => {
        if (content === undefined) throw new Error("the instance has not started");
        return content;
      },
    };
  };
  const findings = async (liveWhen: Record<string, unknown>) => {
    const { warnings, errors } = await checkBoot(site(file(), liveWhen).input, { setup: "all" });
    expect(errors).toEqual([]);
    return warnings.flatMap((warning) =>
      "check" in warning && warning.check === "empty-text-condition" ? [warning] : [],
    );
  };

  it("is a finding of the check that names the field, the condition, the cause and the fix", async () => {
    expect(await findings({ section: ne, note: { eq: "a" } })).toEqual([
      expect.objectContaining({
        module: "content/default",
        message:
          'content/default: an empty text in "pages.section" stays "" where another field stores null, because a condition answers "" differently from null, or may: liveWhen.pages.section of feed/own: {"ne":"intern"}',
        hint: 'let it compare a field with fixed values, such as a choice or a yes/no field, or name the values that count, as in { "in": ["a", "b"] }, which an entry without a text does not meet; the next start then stores as null the empty texts that only the condition kept in the field',
      }),
    ]);
  });

  it("is one finding for all fields of a condition that is not shown whole, and one for a text the default language needs", async () => {
    const cut = Object.fromEntries(Array.from({ length: 21 }, (_, n) => [`field${n}`, "a"]));
    expect((await findings(cut)).map(({ message }) => message)).toEqual([
      expect.stringContaining(
        'an empty text in "pages.title" in the language "de", "pages.teaser" in the language "de", "pages.section", "pages.note" stays ""',
      ),
    ]);
    expect((await findings({ title: ne })).map(({ message }) => message)).toEqual([
      expect.stringContaining('an empty text in "pages.title" in the language "de" stays ""'),
    ]);
  });

  it("gives the text free once it is stated so that both get the same answer: the next start stores null", async () => {
    const database = file();
    const start = async <T>(liveWhen: Record<string, unknown>, use: (content: Content) => Promise<T>): Promise<T> => {
      const { input, content } = site(database, liveWhen);
      const kestrel = await boot({ ...input, localStart: true });
      const used = await use(content());
      await kestrel.stop();
      return used;
    };
    const id = await start({ section: ne }, async (content) => {
      const page = expectOk(await content.create("pages", { title: "a", section: "", note: "" }));
      expect(page).toMatchObject({ section: "", note: null });
      expect(expectOk(await content.list("pages", { section: ne })).total).toBe(1);
      return page.id;
    });
    const stated = { in: ["a", "b"] };
    await start({ section: stated }, async (content) => {
      expect(expectOk(await content.get("pages", id))).toMatchObject({ section: null, note: null });
      expect(expectOk(await content.list("pages", { section: null })).total).toBe(1);
      expect(expectOk(await content.list("pages", { section: stated })).total).toBe(0);
    });
  });
});
