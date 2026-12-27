import { describe, expect, it } from "vitest";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { planData } from "./dataplan.ts";
import { configSchema } from "./module.ts";
import { planSearch } from "./searchplan.ts";

const STATUS: FieldDefinition = { type: "enum", options: ["draft", "published"] };

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    team: {
      kind: "multi",
      fields: {
        name: "text",
        role: "text",
        bio: "richtext",
        phone: "text",
        since: "date",
        level: { type: "enum", options: ["a", "b"] },
        hours: "json",
        photo: { type: "ref", to: "media" },
        department: { type: "ref", to: "departments" },
        profile: { type: "ref", to: "pages" },
        status: STATUS,
      },
    },
    departments: { kind: "multi", fields: { name: "text", about: "richtext", floor: "number" } },
    settings: { kind: "single", fields: { title: "text", address: "text" } },
    pages: { kind: "multi", fields: { slug: "slug", status: STATUS, title: "text" } },
    notes: { kind: "multi", fields: { text: "text" } },
  },
};

const data = {
  team: {
    liveWhen: { status: "published" },
    fields: [
      "name",
      "role",
      "bio",
      "since",
      "level",
      "hours[].day",
      "photo",
      "department.name",
      "department.about",
      "department.floor",
      "profile",
    ],
  },
  departments: { liveWhen: {}, fields: ["name", "about", "floor"] },
  settings: { liveWhen: {}, fields: ["title", "address"] },
};
const label = { de: "Team", en: "Team" };
const team = { label, title: "name", text: ["role"], page: "/team" };

const plan = (
  collections: Record<string, unknown>,
  more: Record<string, unknown> = {},
  content: ContentModel = model,
) => {
  const config = configSchema.parse({
    types: { pages: {} },
    data: { collections: data },
    search: { enabled: true, collections, ...more },
  });
  return planSearch(config, content, planData(config, content));
};

const REFUSED: Array<[string, Record<string, unknown>, string]> = [
  [
    "a collection the model does not have",
    { staff: team },
    'search.collections.staff: the content model has no type "staff" (fix: name a type of the content model, or remove the entry)',
  ],
  [
    "a name every object inherits",
    { constructor: team },
    'search.collections.constructor: the content model has no type "constructor" (fix: name a type of the content model, or remove the entry)',
  ],
  [
    "a collection without pages that has no data file",
    { notes: { label, title: "text", page: "/team" } },
    "search.collections.notes: notes has neither pages nor an entry in data.collections, so there is nothing to search (fix: list notes in data.collections with the fields to publish, or remove the entry)",
  ],
  [
    "a language without a name",
    { team: { ...team, label: { de: "Team" } } },
    'search.collections.team.label: there is no name for "en", and visitors would see none (fix: add "en" to the label)',
  ],
  ["a language that every object seems to have", { team: { ...team, label: {} } }, 'there is no name for "de"'],
  [
    "more than a label for a collection with pages",
    { pages: { label, title: "title", page: "/team" } },
    "search.collections.pages: the pages of pages are its hits, so title, page have no meaning here (fix: remove title, page)",
  ],
  [
    "entries without a title",
    { team: { ...team, title: undefined } },
    "search.collections.team: no title is named, so its hits would have none (fix: name a text or richtext field in title)",
  ],
  [
    "a single without anything to search",
    { settings: { label, page: "/kontakt" } },
    "search.collections.settings: neither title nor text is named, so there is nothing to search (fix: name a text or richtext field in title or text)",
  ],
  [
    "a title that is not in the data file",
    { team: { ...team, title: "phone" } },
    'search.collections.team.title: "phone" is not among the fields of data.collections.team (fix: name a field the data file has, or add "phone" to data.collections.team.fields, which makes it public)',
  ],
  [
    "a text that is not in the data file",
    { team: { ...team, text: ["phone"] } },
    'search.collections.team.text: "phone" is not among the fields of data.collections.team (fix: name a field the data file has, or add "phone" to data.collections.team.fields, which makes it public)',
  ],
  ["the id", { team: { ...team, text: ["id"] } }, '"id" is not among the fields of data.collections.team'],
  [
    "a field of a referenced entry that is not in the data file",
    { team: { ...team, text: ["department.phone"] } },
    '"department.phone" is not among the fields of data.collections.team',
  ],
  [
    "a path through a plain field",
    { team: { ...team, text: ["role.name"] } },
    '"role.name" is not among the fields of data.collections.team',
  ],
  [
    "a text named twice",
    { team: { ...team, text: ["role", "role"] } },
    'search.collections.team.text: "role" is named twice (fix: name it once)',
  ],
  [
    "the title among the texts",
    { team: { ...team, text: ["name"] } },
    'search.collections.team.text: "name" is named twice',
  ],
  [
    "a date",
    { team: { ...team, text: ["since"] } },
    '"since" has the type date, and only text and richtext fields are searched (fix: name a text or richtext field)',
  ],
  [
    "an option, whose stored name visitors never see",
    { team: { ...team, text: ["level"] } },
    '"level" has the type enum, and only text and richtext fields are searched',
  ],
  [
    "a member of a json field",
    { team: { ...team, text: ["hours[].day"] } },
    '"hours[].day" is part of a json field, and only text and richtext fields are searched',
  ],
  [
    "a file of the media library",
    { team: { ...team, text: ["photo"] } },
    '"photo" has the type ref, and only text and richtext fields are searched',
  ],
  [
    "a reference",
    { team: { ...team, text: ["department"] } },
    '"department" has the type ref, and only text and richtext fields are searched',
  ],
  [
    "a number of a referenced entry",
    { team: { ...team, text: ["department.floor"] } },
    '"department.floor" has the type number, and only text and richtext fields are searched',
  ],
  [
    "entries that lead nowhere",
    { team: { label, title: "name" } },
    "search.collections.team: neither page nor pageField is named, so its hits would lead nowhere (fix: name in page the page that shows the entries, or in pageField the field that refers to a page of their own)",
  ],
  [
    "a page that is no path",
    { team: { ...team, page: "team" } },
    'search.collections.team.page: "team" is not the path of a page as it is delivered (fix: write it with a slash in front and none at the end, without a query or an anchor, such as /team)',
  ],
  [
    "a page with a slash at its end",
    { team: { ...team, page: "/team/" } },
    '"/team/" is not the path of a page as it is delivered',
  ],
  [
    "a page with an anchor",
    { team: { ...team, page: "/team#liste" } },
    '"/team#liste" is not the path of a page as it is delivered',
  ],
  [
    "a page field that is not in the data file",
    { team: { ...team, pageField: "phone" } },
    'search.collections.team.pageField: "phone" is not among the fields of data.collections.team (fix: name a field the data file has, or add "phone" to data.collections.team.fields, which makes it public)',
  ],
  [
    "a page field that is no reference",
    { team: { ...team, pageField: "role" } },
    'search.collections.team.pageField: "role" refers to no collection with pages (fix: name a field that refers to one of types)',
  ],
  [
    "a page field that refers to entries without pages",
    { team: { ...team, pageField: "department" } },
    '"department" refers to no collection with pages',
  ],
  [
    "an anchor without a page to look for it",
    { team: { ...team, page: undefined, pageField: "profile", anchor: "team-{id}" } },
    "search.collections.team.anchor: no page is named that could hold it (fix: name the page in page, or remove anchor)",
  ],
  [
    "an anchor without the id",
    { team: { ...team, anchor: "liste" } },
    'search.collections.team.anchor: "liste" does not hold {id} once (fix: write {id} once, in the place of the id of the entry, such as team-{id})',
  ],
  ["an anchor with the id twice", { team: { ...team, anchor: "{id}-{id}" } }, '"{id}-{id}" does not hold {id} once'],
  [
    "an anchor no element can have as its id",
    { team: { ...team, anchor: "team {id}" } },
    '"team {id}" holds white space, which the id of an element cannot (fix: write the id as the page has it, without white space)',
  ],
];

describe("what the site search refuses at the start", () => {
  it.each(REFUSED)("%s", (_what, collections, message) => {
    expect(() => plan(collections)).toThrow(message);
  });

  it("collections while no search index is written, together with every other problem", () => {
    const off =
      "delivery/static: search.collections: search.enabled is false, so no search index is written that could name team (fix: set search.enabled to true, or leave search.collections out)";
    expect(() => plan({ team }, { enabled: false })).toThrow(new Error(off));
    expect(() => plan({ team: { ...team, text: ["role", "role"] } }, { enabled: false })).toThrow(
      new Error(`${off}; search.collections.team.text: "role" is named twice (fix: name it once)`),
    );
  });

  it("names every problem of every collection at once, each with its fix", () => {
    expect(() => plan({ team: { ...team, title: "phone", anchor: "x" }, staff: team })).toThrow(
      /^delivery\/static: search\.collections\.team\.title: [^;]* \(fix: [^)]*\); search\.collections\.team\.anchor: [^;]* \(fix: [^)]*\); search\.collections\.staff: [^;]* \(fix: [^)]*\)$/,
    );
  });

  it("an empty name and a member it does not know", () => {
    expect(
      configSchema.safeParse({ types: {}, search: { enabled: true, collections: { team: { label: { de: " " } } } } })
        .success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        types: {},
        search: { enabled: true, collections: { team: { label, fields: ["name"] } } },
      }).success,
    ).toBe(false);
  });
});

describe("what the site search takes", () => {
  it("nothing by default, also while it is off", () => {
    expect(planSearch(configSchema.parse({ types: { pages: {} } }), model, new Map())).toEqual([]);
  });

  it("a label for a collection with pages, and with its data file listed", () => {
    expect(plan({ pages: { label: { de: "Seiten", en: "Pages", fr: "Pages" } } })).toEqual([
      { name: "pages", labels: { de: "Seiten", en: "Pages" }, source: null },
    ]);
  });

  it("text and rich text of the data file, also of a referenced entry, with where the hits lead", () => {
    expect(
      plan({
        team: {
          label,
          title: "name",
          text: ["role", "bio", "department.name", "department.about"],
          page: "/",
          pageField: "profile",
          anchor: "team-{id}",
        },
      }),
    ).toEqual([
      {
        name: "team",
        labels: label,
        source: {
          title: { path: "name", kind: "text" },
          text: [
            { path: "role", kind: "text" },
            { path: "bio", kind: "richtext" },
            { path: "department.name", kind: "text" },
            { path: "department.about", kind: "richtext" },
          ],
          page: "/",
          pageField: "profile",
          anchor: "team-{id}",
        },
      },
    ]);
  });

  it("a single without a title, which goes by its label", () => {
    expect(plan({ settings: { label, text: ["address"], page: "/kontakt" } })).toEqual([
      {
        name: "settings",
        labels: label,
        source: {
          title: null,
          text: [{ path: "address", kind: "text" }],
          page: "/kontakt",
          pageField: null,
          anchor: null,
        },
      },
    ]);
  });

  it("the label of und on a site without locales", () => {
    const single: ContentModel = { types: model.types };
    expect(plan({ pages: { label: { und: "Seiten" } } }, {}, single)).toEqual([
      { name: "pages", labels: { "": "Seiten" }, source: null },
    ]);
    expect(() => plan({ pages: { label: { de: "Seiten" } } }, {}, single)).toThrow('there is no name for "und"');
  });
});
