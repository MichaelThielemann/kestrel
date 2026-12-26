import { describe, expect, it } from "vitest";
import { agreesToOmit, omissionName, withoutOmissions, type RestoreOmission } from "./trash-restore.ts";

const TEASER: RestoreOmission = { field: "teaser", reason: "no-field" };
const TEXT: RestoreOmission = { field: "body", path: "/body/1/props/a,b", reason: "markup-too-deep" };

describe("agreeing to bring an entry back without some of its parts", () => {
  it("takes the names of exactly these parts, in any order", () => {
    expect([TEASER, TEXT].map(omissionName)).toEqual(["teaser", "/body/1/props/a,b"]);
    for (const named of ["teaser,/body/1/props/a,b", "/body/1/props/a,b,teaser"]) expect(agreesToOmit([TEASER, TEXT], named)).toBe(true);
    for (const named of [undefined, "", "teaser", "true", "teaser,/body/1/props/a,b,note", "teaser,body"]) expect(agreesToOmit([TEASER, TEXT], named), String(named)).toBe(false);
    expect(agreesToOmit([], undefined)).toBe(true);
  });

  it("empties a text inside a field and leaves a field out as a whole, without changing what it was given", () => {
    const values = { title: "x", teaser: "t", body: [{ type: "a" }, { type: "b", props: { "a,b": "deep", c: ["deep"] } }], constructor: "own" };
    const before = structuredClone(values);
    const list: RestoreOmission = { field: "body", path: "/body/1/props/c/0", reason: "frames-too-complex" };
    expect(withoutOmissions(values, [TEASER, TEXT, list])).toEqual({ title: "x", body: [{ type: "a" }, { type: "b", props: { "a,b": "", c: [""] } }], constructor: "own" });
    expect(values).toEqual(before);
    for (const path of ["/body/7/props", "/body/1/props/constructor", "/body/1/props", "/gone/0"]) expect(withoutOmissions(values, [{ field: path.slice(1, 5), path, reason: "markup-too-deep" }]), path).toEqual(before);
  });
});
