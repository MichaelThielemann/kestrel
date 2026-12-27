import { describe, expect, it } from "vitest";
import { agreesToOmit, omissionName, withoutOmissions, type RestoreOmission } from "./trash-restore.ts";

const TEASER: RestoreOmission = { field: "teaser", reason: "value-mismatch" };
const TEXT: RestoreOmission = { field: "body", path: "/body/1/props/a,b", reason: "markup-too-deep" };

describe("agreeing to bring an entry back without some of its parts", () => {
  it("takes the names of exactly these parts, in any order", () => {
    expect([TEASER, TEXT].map(omissionName)).toEqual(["teaser", "/body/1/props/a,b"]);
    for (const named of ["teaser,/body/1/props/a,b", "/body/1/props/a,b,teaser"])
      expect(agreesToOmit([TEASER, TEXT], named)).toBe(true);
    for (const named of [undefined, "", "teaser", "true", "teaser,/body/1/props/a,b,note", "teaser,body"])
      expect(agreesToOmit([TEASER, TEXT], named), String(named)).toBe(false);
    expect(agreesToOmit([], undefined)).toBe(true);
  });

  it("empties a text inside a field and leaves a field out as a whole, without changing what it was given", () => {
    const values = {
      title: "x",
      teaser: "t",
      body: [{ type: "a" }, { type: "b", props: { "a,b": "deep", c: ["deep"] } }],
      constructor: "own",
    };
    const before = structuredClone(values);
    const list: RestoreOmission = { field: "body", path: "/body/1/props/c/0", reason: "frames-too-complex" };
    expect(withoutOmissions(values, [TEASER, TEXT, list])).toEqual({
      title: "x",
      body: [{ type: "a" }, { type: "b", props: { "a,b": "", c: [""] } }],
      constructor: "own",
    });
    expect(values).toEqual(before);
    for (const reason of ["no-field", "value-taken"] as const)
      expect(withoutOmissions(values, [{ field: "teaser", reason }]), reason).toEqual(before);
    for (const path of ["/body/7/props", "/body/1/props/constructor", "/body/1/props", "/gone/0"])
      expect(withoutOmissions(values, [{ field: path.slice(1, 5), path, reason: "markup-too-deep" }]), path).toEqual(
        before,
      );
  });

  it("takes parts out of a field that its schema refuses, each where it stood, beside texts that become empty", () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ n: i, tags: ["a", "b", "c"], html: "<b>" }));
    const parts = [
      "/body/10",
      "/body/2",
      "/body/3/tags/2",
      "/body/3/tags/0",
      "/body/11/n",
      "/body/9/gone",
      "/body/constructor",
    ].map((path): RestoreOmission => ({ field: "body", path, reason: "value-mismatch" }));
    const left = withoutOmissions({ body: items }, [
      ...parts,
      { field: "body", path: "/body/11/html", reason: "markup-too-deep" },
    ]);
    expect(left).toEqual({
      body: [
        items[0],
        items[1],
        { ...items[3], tags: ["b"] },
        ...items.slice(4, 10),
        { tags: ["a", "b", "c"], html: "" },
      ],
    });
  });
});
