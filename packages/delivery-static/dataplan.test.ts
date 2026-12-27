import { describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { cutJson, planData, type JsonCut } from "./dataplan.ts";
import { configSchema } from "./module.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    team: {
      kind: "multi",
      fields: {
        name: { type: "text", required: true },
        bio: { type: "richtext", localized: true },
        hours: "json",
        since: "date",
        department: { type: "ref", to: "departments" },
        place: { type: "ref", to: "places" },
        photo: { type: "ref", to: "media" },
        editor: { type: "ref", to: "users" },
        page: { type: "ref", to: "pages" },
        active: "boolean",
        state: { type: "enum", options: ["draft", "published"], localized: true, required: true },
        approval: { type: "enum", options: ["open", "done"], localized: true },
      },
      completeWhen: { field: "approval", equals: "done" },
    },
    departments: {
      kind: "multi",
      fields: {
        name: "text",
        lead: { type: "ref", to: "team" },
        sign: { type: "ref", to: "media" },
        hours: "json",
        visible: "boolean",
      },
    },
    places: { kind: "multi", fields: { name: "text" } },
    pages: {
      kind: "multi",
      fields: {
        slug: "slug",
        status: { type: "enum", options: ["draft", "published", "finished"] },
        title: "text",
        body: "json",
      },
    },
  },
};

const plan = (collections: Record<string, unknown>) =>
  planData(configSchema.parse({ types: { pages: { omitHiddenBlocks: ["body"] } }, data: { collections } }), model);
const team = (fields: unknown[], more: Record<string, unknown> = {}) => ({
  team: { liveWhen: { state: "published" }, fields, ...more },
});
const departments = { liveWhen: {}, fields: ["name", "hours[].day"] };

const REFUSED: Array<[string, Record<string, unknown>, string]> = [
  [
    "a collection the model does not have",
    { staff: { liveWhen: {}, fields: ["name"] } },
    'data.collections.staff: the content model has no type "staff"',
  ],
  [
    "a field the model does not have",
    team(["name", "nickname"]),
    'data.collections.team.fields: "nickname" does not exist: team has no field "nickname"',
  ],
  ["a time the system keeps", team(["createdAt"]), '"createdAt" does not exist'],
  ["a name every object inherits", team(["constructor"]), '"constructor" does not exist'],
  [
    "the id, which is always written",
    team(["id"]),
    'data.collections.team.fields: "id" is always written, so it is not named',
  ],
  ["a wildcard", team(["*"]), '"*" does not exist'],
  ["a path that is none", team(["hours[]day"]), '"hours[]day" is no field path'],
  ["a field named twice", team(["name", "name"]), 'data.collections.team.fields: "name" is named twice'],
  ["a reference named twice", { ...team(["department", "department"]), departments }, '"department" is named twice'],
  [
    "the field liveWhen compares",
    team(["name", "state"]),
    'data.collections.team.fields: "state" decides whether an entry is public, so it is never written',
  ],
  [
    "the field that says when a translation is complete",
    team(["approval"]),
    '"approval" decides whether an entry is public',
  ],
  [
    "the status field of a page",
    { pages: { liveWhen: {}, fields: ["status"] } },
    'data.collections.pages.fields: "status" decides whether an entry is public',
  ],
  ["a member of a plain field", team(["name.first"]), '"name.first" names a member, but "name" is a text field'],
  ["a list of a plain field", team(["name[]"]), '"name[]" is no list; write "name"'],
  [
    "a json field without its members",
    team(["hours"]),
    '"hours" is a json field, which may hold more than you mean: name its members (hours.day, hours[].day in a list), hours[] for a list of plain values, or { whole: "hours" }',
  ],
  ["a json member named twice", team(["hours[].day", "hours[].day"]), 'names "hours[].day" twice'],
  [
    "a json member named as a value and by its members",
    team(["hours[].day", "hours[].day.name"]),
    'names "hours[].day" both as a value and by its members',
  ],
  [
    "a json member named by its members and then as a value",
    team(["hours[].day.name", "hours[].day"]),
    'names "hours[].day" both as a value and by its members',
  ],
  [
    "a json field that is marked as whole and named by its members",
    team([{ whole: "hours" }, "hours.day"]),
    'names "hours" both as a value and by its members',
  ],
  ["a json field named as a list and as none", team(["hours[].day", "hours.day"]), "it is a list or it is not"],
  [
    "a json member named as a list and as none",
    team(["hours.days[].from", "hours.days.from"]),
    "it is a list or it is not",
  ],
  [
    "a plain field marked as whole",
    team([{ whole: "name" }]),
    '"name" is no json field, so there is nothing in it to mark as whole',
  ],
  ["a reference marked as whole", { ...team([{ whole: "department" }]), departments }, '"department" is no json field'],
  [
    "a field that holds blocks",
    { pages: { liveWhen: {}, fields: ["body[].type"] } },
    'data.collections.pages.fields: "body[].type" holds blocks, which a data file does not carry',
  ],
  [
    "a field that holds blocks, marked as whole",
    { pages: { liveWhen: {}, fields: [{ whole: "body" }] } },
    '"body" holds blocks',
  ],
  [
    "a file of the media library named twice",
    team(["photo", "photo"]),
    'data.collections.team.fields: "photo" is named twice',
  ],
  [
    "a member of a file of the media library",
    team(["photo.filename"]),
    '"photo.filename" names a member of a file in the media library, which is written as one object; name "photo"',
  ],
  [
    "a member of a file a referenced entry names",
    { ...team(["department.sign.path"]), departments: { liveWhen: {}, fields: ["name", "sign"] } },
    '"department.sign.path" names a field that data.collections.departments.fields does not name',
  ],
  [
    "a file of a referenced entry its own collection does not name",
    { ...team(["department.sign"]), departments },
    '"department.sign" names a field that data.collections.departments.fields does not name',
  ],
  ["a reference to users", team(["editor"]), '"editor" refers to "users", which is no content'],
  [
    "a reference to a collection that is not listed",
    team(["place.name"]),
    '"place.name" refers to "places", which is not in data.collections',
  ],
  [
    "a field of a reference its own collection does not name",
    { ...team(["department.visible"]), departments },
    '"department.visible" names a field that data.collections.departments.fields does not name',
  ],
  [
    "a json member of a reference its own collection does not name",
    { ...team(["department.hours[].door"]), departments },
    "names a field that data.collections.departments.fields does not name",
  ],
  [
    "a json field of a reference as a whole when its own collection names members only",
    { ...team([{ whole: "department.hours" }]), departments },
    "names a field that data.collections.departments.fields does not name",
  ],
  [
    "a field of a page that is not listed",
    team(["page.title"]),
    '"page.title" names a field of "pages", which is not in data.collections',
  ],
  [
    "a reference of a referenced entry",
    { ...team(["department.lead"]), departments: { liveWhen: {}, fields: ["name", "lead"] } },
    '"department.lead" is a reference of a referenced entry; only one level is written',
  ],
  [
    "a condition on an unknown field",
    team(["name"], { liveWhen: { shown: true } }),
    'data.collections.team.liveWhen: team has no field "shown"',
  ],
  [
    "a condition on a json field",
    team(["name"], { liveWhen: { hours: "x" } }),
    '"hours" is a json field, which has no value to compare with',
  ],
  [
    "a condition with a value of another kind",
    team(["name"], { liveWhen: { active: "true" } }),
    '"active" is a boolean field, so its value is a boolean, not "true"',
  ],
  [
    "a condition with a value the field cannot have",
    team(["name"], { liveWhen: { state: "live" } }),
    '"state" has no option "live", only draft, published',
  ],
  [
    "a condition no delivered page meets",
    { pages: { liveWhen: { status: "finished" }, fields: ["title"] } },
    'a page of pages is delivered when "status" is "published", not "finished"',
  ],
  [
    "an order by an unknown field",
    team(["name"], { sort: ["age"] }),
    'data.collections.team.sort: team has no field "age"',
  ],
  ["an order by rich text", team(["name"], { sort: ["-bio"] }), '"bio" is a richtext field, which has no order'],
  [
    "an order that names a field twice",
    team(["name"], { sort: ["name", "-name"] }),
    "data.collections.team.sort names a field twice",
  ],
];

describe("the collections a data export refuses at the start", () => {
  it.each(REFUSED)("refuses %s, naming collection and field", (_name, collections, message) => {
    expect(() => plan(collections)).toThrow(message);
  });

  it("names every refused field in one error", () => {
    expect(() => plan({ ...team(["nickname", "editor"]), staff: { liveWhen: {}, fields: ["x"] } })).toThrow(
      /nickname.*editor.*staff/,
    );
  });

  it.each([
    ["liveWhen", { team: { fields: ["name"] } }],
    ["fields", { team: { liveWhen: {} } }],
    ["fields", { team: { liveWhen: {}, fields: [] } }],
    ["itemsPerFile", { team: { liveWhen: {}, fields: ["name"], itemsPerFile: 0 } }],
    ["fields", { team: { liveWhen: {}, fields: [{ whole: "hours", more: true }] } }],
    ["liveWhen", { team: { liveWhen: { since: { lte: 1 } }, fields: ["name"] } }],
  ])("refuses a collection without a usable %s", (option, collections) => {
    const parsed = configSchema.safeParse({ types: {}, data: { collections } });
    expect(parsed.error?.issues.some((issue) => issue.path.includes(option))).toBe(true);
  });

  it("writes nothing without the option", () => {
    expect(configSchema.parse({ types: {} }).data).toEqual({ warnBytes: 4_194_304, collections: {} });
    expect(planData(configSchema.parse({ types: { pages: {} } }), model).size).toBe(0);
  });
});

describe("the plan of a data export", () => {
  it("reads a page only while it is published, whatever liveWhen adds", () => {
    expect(plan({ pages: { liveWhen: {}, fields: ["title"] } }).get("pages")?.plan).toMatchObject({
      filter: { status: "published" },
      page: true,
    });
  });

  it("names the types and the pages a file shows, and whether it holds links", () => {
    expect(
      plan({ ...team(["name", "department.name", "department.hours[].day", "page"]), departments }).get("team"),
    ).toMatchObject({ types: ["team", "departments", "pages"], pages: ["pages"], linked: false });
    expect(plan(team(["bio"])).get("team")).toMatchObject({ types: ["team"], pages: [], linked: true });
  });
});

describe("the files of the media library a data export shows", () => {
  it("are known with the type and the field that name them, own ones and those of a referenced entry", () => {
    const sources = plan({
      ...team(["photo", "department.sign"]),
      departments: { liveWhen: {}, fields: ["sign"] },
      places: { liveWhen: {}, fields: ["name"] },
    });
    const named = (collection: string): Array<[string, string]> =>
      (sources.get(collection)?.media ?? []).map(({ plan: of, field }) => [of.type, field]);
    expect(named("team")).toEqual([
      ["team", "photo"],
      ["departments", "sign"],
    ]);
    expect(named("departments")).toEqual([["departments", "sign"]]);
    expect(named("places")).toEqual([]);
  });

  it("are entries of the content model when that has a type of the name media", () => {
    const own = {
      ...model,
      types: { ...model.types, media: { kind: "multi" as const, fields: { name: "text" as const } } },
    };
    const config = (collections: Record<string, unknown>) => configSchema.parse({ types: {}, data: { collections } });
    expect(() => planData(config(team(["photo"])), own)).toThrow(
      '"photo" refers to "media", which is not in data.collections',
    );
    expect(
      planData(config({ ...team(["photo.name"]), media: { liveWhen: {}, fields: ["name"] } }), own).get("team"),
    ).toMatchObject({ types: ["team", "media"], media: [] });
  });
});

describe("cutting a json value", () => {
  const cutOf = (...fields: unknown[]): JsonCut => {
    const field = plan(team(fields)).get("team")?.plan.fields[0];
    if (field?.kind !== "json") throw new Error("no json field");
    return field.cut;
  };
  const cut = (json: JsonCut, value: unknown): { value: unknown; unnamed: string[] } => {
    const unnamed: string[] = [];
    return { value: cutJson(json, value, (path) => unnamed.push(path)), unnamed };
  };

  it("keeps the named members at every depth, null for one that is missing", () => {
    const json = cutOf("hours.days[].from", "hours.days[].to", "hours.note");
    expect(cut(json, { days: [{ from: 8, by: "x" }, { to: 9 }], other: 1 })).toEqual({
      value: {
        days: [
          { from: 8, to: null },
          { from: null, to: 9 },
        ],
        note: null,
      },
      unnamed: [],
    });
    for (const empty of [null, undefined, "text", 1, []]) expect(cut(json, empty).value).toBeNull();
  });

  it("leaves out an object or a list where a plain value is named", () => {
    expect(cut(cutOf("hours.note"), { note: { a: 1 } })).toEqual({ value: { note: null }, unnamed: ["hours.note"] });
    expect(cut(cutOf("hours[]"), ["a", ["b"], { c: 1 }, false])).toEqual({
      value: ["a", false],
      unnamed: ["hours[]", "hours[]"],
    });
    expect(cut(cutOf("hours[].day"), { day: "Mo" })).toEqual({ value: null, unnamed: [] });
  });

  it("takes only members a value has itself", () => {
    expect(cut(cutOf("hours.constructor", "hours.toString"), {}).value).toEqual({ constructor: null, toString: null });
    expect(cut(cutOf("hours.__proto__"), JSON.parse('{"__proto__":"x"}')).value).toEqual(
      JSON.parse('{"__proto__":"x"}'),
    );
  });

  it("copies everything below a member marked as whole", () => {
    expect(
      cut(cutOf({ whole: "hours.days[]" }, "hours.note"), { days: [{ a: [1] }], note: "n", more: 1 }).value,
    ).toEqual({ days: [{ a: [1] }], note: "n" });
  });
});
