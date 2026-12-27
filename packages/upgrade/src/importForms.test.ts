import { describe, expect, it } from "vitest";
import { importSpans } from "./ast.ts";
import { unsplittableMovedImportSpans } from "./edits.ts";

describe("a dynamic import", () => {
  const source = 'export const load = () => import("@michaelthielemann/kestrel-contracts/cast");\n';

  it("counts as an import of the package", () => {
    const at = source.indexOf('"@');
    expect(importSpans(source, "@michaelthielemann/kestrel-contracts/cast")).toEqual([
      { start: at, end: source.indexOf(")", at) },
    ]);
  });

  it("is reported as a form that cannot be split by name", () => {
    expect(unsplittableMovedImportSpans(source, { from: "cast", to: "helpers/cast" })).toEqual([
      { start: source.indexOf("import("), end: source.indexOf(";") },
    ]);
  });
});
