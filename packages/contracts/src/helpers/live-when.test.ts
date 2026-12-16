import { describe, expect, it } from "vitest";
import { isStatable, requirement, stated } from "./live-when.ts";

describe("liveWhen conditions", () => {
  it("knows which conditions one argument can state", () => {
    expect([true, 1, "published", { eq: "a" }, { ne: 2 }, { in: ["a", false] }].every(isStatable)).toBe(true);
    expect([null, { gt: 1 }, { eq: ["a"] }, { in: [{}] }, { eq: "a", ne: "b" }, ["a"]].some(isStatable)).toBe(false);
  });

  it("tells whether an argument value meets a condition", () => {
    expect(stated("published", "published")).toBe(true);
    expect(stated(true, "true")).toBe(true);
    expect(stated({ eq: "published" }, "draft")).toBe(false);
    expect(stated({ ne: "draft" }, "review")).toBe(true);
    expect(stated({ ne: "draft" }, "draft")).toBe(false);
    expect(stated({ in: ["review", "published"] }, "review")).toBe(true);
    expect(stated({ gt: 1 }, "2")).toBe(false);
  });

  it("writes a scalar condition as an argument and any other as JSON", () => {
    expect(requirement("status", "published")).toBe("status=published");
    expect(requirement("status", { ne: "draft" })).toBe('status matching {"ne":"draft"}');
  });
});
