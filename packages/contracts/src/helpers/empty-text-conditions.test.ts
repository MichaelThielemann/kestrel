import { describe, expect, it } from "vitest";
import { REDACTED } from "@michaelthielemann/kestrel";
import type { ContentModel } from "../content.ts";
import { matchesFilter } from "../testing/fakePersistence.ts";
import {
  alikeForEmptyAndNull,
  emptyTextConditions,
  tellsEmptyTextFromNull,
  type ConditionSources,
} from "./empty-text-conditions.ts";

const text = { type: "text" } as const;
const MODEL: ContentModel = {
  types: {
    pages: { kind: "multi", fields: { section: text, note: "richtext", status: "enum", body: "json" } },
    news: { kind: "multi", fields: { section: text, teaser: text } },
    events: { kind: "multi", fields: { place: text } },
  },
};

const found = (configs: Record<string, unknown>, steps: Record<string, string> = {}): Record<string, string[]> =>
  Object.fromEntries(
    [
      ...emptyTextConditions(MODEL, {
        configs: Object.entries(configs).map(([module, config]) => ({ module, config })),
        steps: Object.entries(steps).map(([pipeline, spec]) => ({ pipeline, spec })),
      }),
    ].map(([type, fields]) => [type, [...fields.keys()].sort()]),
  );

describe("tellsEmptyTextFromNull", () => {
  const CONDITIONS: unknown[] = [
    "",
    "a",
    null,
    5,
    true,
    ...["", "a", null].flatMap((value) => [{ eq: value }, { ne: value }]),
    ...["", "a"].flatMap((value) => [{ gt: value }, { gte: value }, { lt: value }, { lte: value }]),
    { in: [] },
    { in: ["a"] },
    { in: ["", "a"] },
    { in: ["a", null] },
    { like: "" },
    { like: "%" },
    { like: "%a%" },
    { like: "_" },
  ];

  it.each(CONDITIONS.map((condition) => [JSON.stringify(condition), condition] as const))(
    "answers what a store does for %s",
    (_name, condition) => {
      const matches = (value: string | null): boolean =>
        matchesFilter({ id: "1", section: value }, { section: condition }, { section: "string" });
      expect(tellsEmptyTextFromNull(condition)).toBe(matches("") !== matches(null));
    },
  );

  it.each(
    CONDITIONS.filter(tellsEmptyTextFromNull).map((condition) => [JSON.stringify(condition), condition] as const),
  )("is said together with what to state instead of %s, which gives both the same answer", (_name, condition) => {
    const fix = alikeForEmptyAndNull(condition);
    expect(fix).toMatch(/fixed values|take "" out of the list/);
    for (const [example] of fix.matchAll(/\{.*\}/g)) {
      const stated: unknown = JSON.parse(example);
      expect(tellsEmptyTextFromNull(stated)).toBe(false);
      expect(matchesFilter({ id: "1", section: "a" }, { section: stated }, { section: "string" })).toBe(true);
    }
  });

  it("asks for a shorter option where a condition is not shown whole", () => {
    expect(
      [REDACTED, { ne: REDACTED }, { in: ["a", "…[+3 items]"] }, { in: "[array]" }]
        .map(alikeForEmptyAndNull)
        .every((fix) => fix.startsWith("keep the option short enough")),
    ).toBe(true);
  });

  it("takes a condition that is not shown whole for one that does", () => {
    expect(
      [REDACTED, { ne: REDACTED }, { in: ["a", "…[+3 items]"] }, { in: "[array]" }].every(tellsEmptyTextFromNull),
    ).toBe(true);
  });
});

describe("emptyTextConditions", () => {
  const ne = { ne: "intern" };

  it("finds a liveWhen of any module for the type its place names, above or below it", () => {
    expect(found({ content: { liveWhen: { pages: { section: ne } } } })).toEqual({ pages: ["section"] });
    expect(
      found({ site: { routes: { pages: { liveWhen: { note: "" } }, news: { liveWhen: { section: "a" } } } } }),
    ).toEqual({ pages: ["note"] });
    expect(
      found({ delivery: { data: { collections: { news: { liveWhen: { teaser: { in: ["", "a"] } } } } } } }),
    ).toEqual({ news: ["teaser"] });
    expect(found({ delivery: { types: { pages: { statusField: "section", publishedValue: "" } } } })).toEqual({
      pages: ["section"],
    });
  });

  it("finds a liveWhen that names no type for every type with the field", () => {
    expect(found({ feed: { feeds: [{ of: "news", liveWhen: { section: ne } }] } })).toEqual({
      pages: ["section"],
      news: ["section"],
    });
  });

  it("finds an empty value in a step argument", () => {
    expect(
      found(
        {},
        {
          list: "content.list:pages?section=&status=published",
          read: "content.get:news?teaser=a",
          plain: "authn.requireUser",
          other: "authz.fields:media?section=",
        },
      ),
    ).toEqual({ pages: ["section"] });
  });

  it("names the place of a condition", () => {
    const conditions = emptyTextConditions(MODEL, {
      configs: [{ module: "site/default", config: { routes: { pages: { liveWhen: { section: ne } } } } }],
      steps: [{ pipeline: "listNews", spec: "content.list:news?teaser=" }],
    });
    expect(conditions.get("pages")?.get("section")).toEqual([
      {
        place: 'routes.pages.liveWhen.section of site/default: {"ne":"intern"}',
        fix: expect.stringContaining("name the values that count") as unknown,
      },
    ]);
    expect(conditions.get("news")?.get("teaser")).toEqual([
      {
        place: 'content.list:news?teaser= in the pipeline "listNews"',
        fix: "let it compare a field with fixed values, such as a choice or a yes/no field",
      },
    ]);
  });

  it("names every condition on one field, each once", () => {
    const liveWhen = { pages: { section: ne } };
    const conditions = emptyTextConditions(MODEL, {
      configs: [
        { module: "site/default", config: { liveWhen } },
        { module: "feed/own", config: { liveWhen } },
      ],
      steps: [
        { pipeline: "a", spec: "content.list:pages?section=" },
        { pipeline: "a", spec: "content.list:pages?section=" },
      ],
    });
    expect(
      conditions
        .get("pages")
        ?.get("section")
        ?.map(({ place }) => place),
    ).toEqual([
      'liveWhen.pages.section of site/default: {"ne":"intern"}',
      'liveWhen.pages.section of feed/own: {"ne":"intern"}',
      'content.list:pages?section= in the pipeline "a"',
    ]);
  });

  it("leaves a field out that is no text or that the type does not have", () => {
    expect(found({ site: { routes: { pages: { liveWhen: { status: ne, body: ne, ghost: ne } } } } })).toEqual({});
  });

  describe("where a manifest cuts a config off", () => {
    const ALL = { pages: ["note", "section"], news: ["section", "teaser"], events: ["place"] };
    const rest = { "…": "[+2 keys]" };

    it("answers every text field of the types it leaves out", () => {
      expect(found({ site: { routes: { pages: { liveWhen: { status: "published" } }, ...rest } } })).toEqual({
        news: ["section", "teaser"],
        events: ["place"],
      });
      expect(found({ content: { liveWhen: { events: {}, ...rest } } })).toEqual({
        pages: ["note", "section"],
        news: ["section", "teaser"],
      });
      expect(
        found({ site: { routes: { pages: { liveWhen: {} }, news: { liveWhen: {} }, events: REDACTED } } }),
      ).toEqual({ events: ["place"] });
    });

    it("answers every text field of the type whose conditions it leaves out", () => {
      expect(found({ site: { routes: { pages: { liveWhen: { status: "published", ...rest } } } } })).toEqual({
        pages: ["note", "section"],
      });
      expect(found({ site: { routes: { pages: { liveWhen: "[object]" } } } })).toEqual({ pages: ["note", "section"] });
      expect(found({ site: { routes: { pages: { views: [{ liveWhen: {} }, "…[+3 items]"] } } } })).toEqual({
        pages: ["note", "section"],
      });
      expect(found({ site: { routes: { pages: { liveWhen: { section: "[object]" } } } } })).toEqual({
        pages: ["section"],
      });
    });

    it("answers every text field where no type is named", () => {
      expect(found({ feed: { feeds: [{ liveWhen: { status: "published" } }, "…[+3 items]"] } })).toEqual(ALL);
      expect(found({ feed: { feeds: { rss: { liveWhen: {} }, ...rest } } })).toEqual(ALL);
    });

    it("goes by the schema when nothing it shows is a condition", () => {
      const configs = (name: string): ConditionSources => ({
        configs: [
          {
            module: "feed/own",
            config: { feeds: { rss: "[object]" } },
            schema: {
              type: "object",
              properties: {
                feeds: { additionalProperties: { type: "object", properties: { [name]: { type: "object" } } } },
              },
            },
          },
        ],
        steps: [],
      });
      expect([...emptyTextConditions(MODEL, configs("liveWhen")).keys()]).toEqual(["pages", "news", "events"]);
      expect(emptyTextConditions(MODEL, configs("labels")).get("pages")).toBeUndefined();
      expect(found({ other: { labels: { pages: "a", ...rest } } })).toEqual({});
    });
  });
});
