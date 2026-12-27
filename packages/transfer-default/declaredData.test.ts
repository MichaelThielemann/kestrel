import { describe, expect, it } from "vitest";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { declaredData } from "./declaredData.ts";

const text = { known: ["type", "id", "text", "slots"], members: {} };
const blocks = { entries: { kinds: { text: { ...text, members: { slots: { entries: { kinds: { text } } } } } } } };
const completeness = createFakeCompleteness(
  { "pages.body": blocks, "pages.card": { kinds: { text } } },
  { maxNodes: 40 },
);

describe("declaredData", () => {
  it("leaves out every part the site does not declare, inside out and from the back, and names them from the entry", () => {
    const kept = {
      type: "text",
      id: "b",
      slots: [{ type: "text", id: "c", old: 1 }, { type: "gone" }, { type: "text", id: "d" }],
    };
    const data = { title: "x", body: [{ type: "gone" }, kept, { type: "gone", id: "e" }, { type: "text", "a/b": 1 }] };
    const before = structuredClone(data);
    expect(declaredData(completeness, "pages", data)).toEqual({
      held: {},
      data: {
        title: "x",
        body: [
          {
            type: "text",
            id: "b",
            slots: [
              { type: "text", id: "c" },
              { type: "text", id: "d" },
            ],
          },
          { type: "text" },
        ],
      },
      inFile: {
        places: [
          { path: "/body/0", kind: "type", name: "gone" },
          { path: "/body/1/slots/0/old", kind: "member", name: "old" },
          { path: "/body/1/slots/1", kind: "type", name: "gone" },
          { path: "/body/2", kind: "type", name: "gone" },
          { path: "/body/3/a~1b", kind: "member", name: "a/b" },
        ],
        total: 5,
        unhidden: 0,
      },
    });
    expect(data).toEqual(before);
  });

  it("keeps a hidden block whose mark is not declared, and counts that it becomes visible", () => {
    const { data, inFile } = declaredData(completeness, "pages", { body: [{ type: "text", id: "a", hidden: true }] });
    expect(data).toEqual({ body: [{ type: "text", id: "a" }] });
    expect(inFile).toMatchObject({ total: 1, unhidden: 1 });
  });

  it("does not name a field of which nothing is left, so that a stored document keeps its own", () => {
    const parts = { card: { type: "gone" }, body: [{ type: "gone" }, { type: "gone", id: "a" }] };
    const { data, inFile } = declaredData(completeness, "pages", { title: "x", ...parts });
    expect(data).toEqual({ title: "x" });
    expect(inFile).toMatchObject({
      places: [{ path: "/card", kind: "type", name: "gone" }, { path: "/body/0" }, { path: "/body/1" }],
      total: 3,
    });
    expect(declaredData(completeness, "pages", { card: { type: "text", old: 1 } }).data).toEqual({
      card: { type: "text" },
    });
  });

  it("does not name a field the stored document holds with the same parts, and finds nothing to leave out in it", () => {
    const body = [{ type: "gone" }, { type: "text", hidden: true }];
    const given = { title: "x", body, card: { type: "gone" } };
    expect(
      declaredData(completeness, "pages", given, { title: "y", body: structuredClone(body), card: { type: "gone" } }),
    ).toEqual({ data: { title: "x" }, held: { body, card: { type: "gone" } } });
    const other = declaredData(completeness, "pages", given, { body: [{ type: "text" }], card: { type: "gone" } });
    expect(other).toMatchObject({
      data: { title: "x", body: [{ type: "text" }] },
      held: { card: { type: "gone" } },
      inFile: { total: 2, unhidden: 1 },
    });
    expect(declaredData(completeness, "pages", given, null)).toMatchObject({ held: {}, inFile: { total: 3 } });
  });

  it("gives back the same object where there is nothing to leave out or to ask, and leaves a value alone that is too large", () => {
    for (const [of, collection, data] of [
      [completeness, "pages", { title: "x", body: [{ type: "text" }], card: null }],
      [completeness, "news", { body: [{ type: "gone" }] }],
      [completeness, null, { body: [{ type: "gone" }] }],
      [undefined, "pages", { body: [{ type: "gone" }] }],
      [completeness, "pages", { body: Array.from({ length: 50 }, () => ({ type: "gone" })) }],
    ] as const) {
      const found = declaredData(of, collection, data);
      expect(found.data).toBe(data);
      expect(found.held).toEqual({});
      expect(found).not.toHaveProperty("inFile");
    }
  });
});
