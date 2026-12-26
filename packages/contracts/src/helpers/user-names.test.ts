import { describe, expect, it } from "vitest";
import { canonicalName, foldedNameClashes, foldName, storedNames } from "./user-names.ts";

describe("user names", () => {
  it("trims and composes a name, and folds it to lower case", () => {
    expect(canonicalName(" Rene\u0301 ")).toBe("Ren\u00e9");
    expect(foldName(" Rene\u0301 ")).toBe("ren\u00e9");
    expect(foldName("MAX")).toBe(foldName("max"));
  });

  it("names the forms the account of a name can be stored under, each once", () => {
    expect(storedNames(" Rene\u0301 ")).toEqual(["Ren\u00e9"]);
    expect(storedNames(" ow\u0007ner")).toEqual(["ow\u0007ner", "owner"]);
  });

  it("groups the accounts whose names fold alike and leaves the others out", () => {
    const accounts = [
      { id: "1", username: "max" },
      { id: "2", username: "eve" },
      { id: "3", username: " Max" },
      { id: "4", username: "Ren\u00e9" },
      { id: "5", username: "rene\u0301" },
    ];
    expect(foldedNameClashes(accounts).map((group) => group.map((account) => account.id))).toEqual([
      ["1", "3"],
      ["4", "5"],
    ]);
    expect(foldedNameClashes([{ username: "max" }, { username: "maxi" }])).toEqual([]);
  });
});
