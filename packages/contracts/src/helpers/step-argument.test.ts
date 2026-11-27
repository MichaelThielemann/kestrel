import { describe, expect, it } from "vitest";
import { parseStepArgument } from "./step-argument.ts";

describe("parseStepArgument", () => {
  it("splits the target from its fixed keys and converts booleans and numbers", () => {
    expect(parseStepArgument("pages?status=published&fallback=true&rank=2&draft=false")).toEqual({
      target: "pages",
      fixed: { status: "published", fallback: true, rank: 2, draft: false },
      raw: { status: "published", fallback: "true", rank: "2", draft: "false" },
    });
  });

  it("answers a target without keys with empty fixed and raw values", () => {
    expect(parseStepArgument("pages")).toEqual({ target: "pages", fixed: {}, raw: {} });
    expect(parseStepArgument("")).toEqual({ target: "", fixed: {}, raw: {} });
  });

  it("keeps the written string in raw where fixed holds a number", () => {
    const { fixed, raw } = parseStepArgument("pages?home=2024&version=1.0&code=007&empty=");
    expect(fixed).toEqual({ home: 2024, version: 1, code: 7, empty: "" });
    expect(raw).toEqual({ home: "2024", version: "1.0", code: "007", empty: "" });
  });

  it("keeps the last entry of a key given twice, in fixed and raw alike", () => {
    const { fixed, raw } = parseStepArgument("pages?status=published&status=draft");
    expect(fixed).toEqual({ status: "draft" });
    expect(raw).toEqual({ status: "draft" });
  });

  it("decodes the values like a URL query", () => {
    expect(parseStepArgument("pages?title=a%20b&tag=c+d").raw).toEqual({ title: "a b", tag: "c d" });
  });
});
