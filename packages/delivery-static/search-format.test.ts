import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { DataItem } from "./data-format.ts";
import { searchTargetsOf, searchValueOf, type SearchField, type SearchSource } from "./search-format.ts";

const own: SearchSource = {
  data: "/_data/team/de.json",
  title: { path: "name", kind: "text" },
  text: [],
  pageField: "profile",
};
const source: SearchSource = { ...own, page: "/team", anchor: "team-{id}", anchored: ["a", "ä b"] };
const listed = [{ url: "/team" }, { url: "/anna" }];

describe("where a hit of a data file leads", () => {
  const targetOf = searchTargetsOf(source, listed);

  it("is the entry's own page before the page that shows all of them", () => {
    expect(targetOf({ id: "a", profile: { id: "p", _path: "/anna" } })).toBe("/anna");
  });

  it("is the page of all entries when it has none of its own, or none that is delivered", () => {
    expect(targetOf({ id: "b", profile: null })).toBe("/team");
    expect(targetOf({ id: "b" })).toBe("/team");
  });

  it("is the place of the entry on that page, encoded, only when the page has it", () => {
    expect(targetOf({ id: "a", profile: null })).toBe("/team#team-a");
    expect(targetOf({ id: "ä b", profile: null })).toBe("/team#team-%C3%A4%20b");
    expect(targetOf({ id: "$&", profile: null })).toBe("/team");
    expect(searchTargetsOf({ ...source, anchored: ["$&"] }, listed)({ id: "$&" })).toBe("/team#team-%24%26");
  });

  it("is nowhere when its own page is not in the search index, as with noindex, also when there is a page of all entries", () => {
    expect(targetOf({ id: "a", profile: { id: "p", _path: "/versteckt" } })).toBeNull();
  });

  it("is nowhere when the page of all entries is not in the search index or not named", () => {
    expect(searchTargetsOf(source, [{ url: "/anna" }])({ id: "a", profile: null })).toBeNull();
    expect(searchTargetsOf(own, listed)({ id: "a", profile: null })).toBeNull();
    expect(searchTargetsOf(own, listed)({ id: "a", profile: { id: "p", _path: "/anna" } })).toBe("/anna");
  });
});

describe("a searched field of an entry", () => {
  const read = (item: DataItem, path: string, kind = "text"): string | null =>
    searchValueOf(item, boundaryCast<SearchField>({ path, kind }, "json"));

  it("is read by its path, also from a referenced entry, and null when there is none", () => {
    const item = { id: "a", name: "Anna", role: "", department: { id: "d", name: "Bauamt" }, since: 5 };
    expect(read(item, "name")).toBe("Anna");
    expect(read(item, "department.name", "richtext")).toBe("Bauamt");
    for (const path of [
      "role",
      "since",
      "department",
      "department.about",
      "office.name",
      "constructor",
      "constructor.name",
      "name.length",
    ])
      expect(read(item, path), path).toBeNull();
    expect(read({ id: "a", department: null }, "department.name")).toBeNull();
  });

  it("is skipped when the file says it is of a kind this version does not know", () => {
    expect(read({ id: "a", name: "Anna" }, "name", "markdown")).toBeNull();
  });
});
