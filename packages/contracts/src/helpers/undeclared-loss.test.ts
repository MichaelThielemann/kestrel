import { describe, expect, it } from "vitest";
import { createFakeCompleteness } from "../testing/fakeCompleteness.ts";
import { undeclaredLoss } from "./undeclared-loss.ts";

const BLOCKS = { entries: { kinds: { text: { known: ["type", "text"] } } } };
const completeness = createFakeCompleteness({ "pages.body": BLOCKS, "pages.aside": BLOCKS }, { maxNodes: 200 });
const loss = (stored: Record<string, unknown> | null, written: Record<string, unknown>) =>
  undeclaredLoss(completeness, "pages", stored, written);

const text = (more: Record<string, unknown> = {}) => ({ type: "text", text: "a", ...more });
const teaser = { type: "teaser", text: "b" };

describe("undeclaredLoss", () => {
  it("names the parts of every field that is written, with the field in front of their place", () => {
    expect(loss({ body: [text({ old: 1 })], aside: [teaser] }, { body: [text()], aside: null })).toEqual({
      places: [
        { path: "/body/0/old", kind: "member", name: "old" },
        { path: "/aside/0", kind: "type", name: "teaser" },
      ],
      total: 2,
      unhidden: 0,
    });
  });

  it("finds nothing where no part goes: nothing stored, no such field written, the same value, or the part in another place", () => {
    const stored = { body: [text(), teaser], title: "T" };
    for (const [before, written] of [
      [null, { body: [] }],
      [stored, { title: "New" }],
      [stored, { body: [text(), teaser] }],
      [stored, { body: [teaser, text({ text: "new" })] }],
    ] as const)
      expect(loss(before, written)).toBeNull();
    expect(undeclaredLoss(undefined, "pages", stored, { body: [] })).toBeNull();
  });

  it("counts as unhidden the blocks that stay without their mark", () => {
    const stored = { body: [text({ hidden: true }), text({ hidden: true })] };
    expect(loss(stored, { body: [text(), text()] })).toMatchObject({ total: 2, unhidden: 2 });
    expect(loss(stored, { body: [text({ hidden: true }), text()] })).toMatchObject({ total: 1, unhidden: 1 });
    expect(loss(stored, { body: [] })).toMatchObject({ total: 2, unhidden: 0 });
  });

  it("tells the blocks apart by their id, so that one that is taken out whole does not count", () => {
    const named = createFakeCompleteness({
      "pages.body": { entries: { kinds: { text: { known: ["id", "type", "text"] } } } },
    });
    const stored = { body: [text({ id: "a", hidden: true }), text({ id: "b", hidden: true }), text({ id: "c" })] };
    const unhidden = (body: unknown) => undeclaredLoss(named, "pages", stored, { body });
    expect(unhidden([text({ id: "c" })])).toMatchObject({ total: 2, unhidden: 0 });
    expect(unhidden([text({ id: "b" }), text({ id: "c" })])).toMatchObject({ total: 2, unhidden: 1 });
  });

  it("counts a hidden block that stands in the written value as another one: out of its container, under a new type, without its id, or in another field", () => {
    const FIELDS = {
      entries: { kinds: { text: { known: ["id", "type", "text"] }, box: { known: ["id", "type", "items"] } } },
    };
    const named = createFakeCompleteness({ "pages.body": FIELDS, "pages.aside": FIELDS });
    const hidden = text({ id: "a", hidden: true });
    const shown = text({ id: "a" });
    const unhidden = (stored: Record<string, unknown>, written: Record<string, unknown>) =>
      undeclaredLoss(named, "pages", stored, written)?.unhidden;
    expect(
      unhidden(
        { body: [{ id: "b", type: "old", items: [hidden] }] },
        { body: [{ id: "b", type: "box", items: [shown] }] },
      ),
    ).toBe(1);
    expect(unhidden({ body: [{ id: "a", type: "gone", hidden: true }] }, { body: [shown] })).toBe(1);
    expect(unhidden({ body: [hidden] }, { body: [text()] })).toBe(1);
    expect(
      unhidden(
        { body: [hidden, text({ id: "c", old: 1 })], aside: [text({ id: "d" })] },
        { body: [text({ id: "c" })], aside: [text({ id: "d" }), shown] },
      ),
    ).toBe(1);
    expect(unhidden({ body: [hidden, text({ id: "c", old: 1 })] }, { body: [text({ id: "c" })] })).toBe(0);
  });

  it("counts what a hidden container held and the written value shows, once for each block on top", () => {
    const FIELDS = {
      entries: { kinds: { text: { known: ["id", "type", "text"] }, box: { known: ["id", "type", "items"] } } },
    };
    const named = createFakeCompleteness({ "pages.body": FIELDS });
    const unhidden = (stored: unknown, written: unknown) =>
      undeclaredLoss(named, "pages", { body: stored }, { body: written })?.unhidden;
    const inner = { id: "i", type: "box", items: [text({ id: "a" }), text({ id: "b" })] };
    const box = { id: "c", type: "box", hidden: true, items: [inner] };
    expect(unhidden([box], [text({ id: "a" })])).toBe(1);
    expect(unhidden([box], [text({ id: "a" }), text({ id: "b" })])).toBe(2);
    expect(unhidden([box], [inner])).toBe(1);
    expect(unhidden([box], [{ ...box, hidden: undefined }])).toBe(1);
    expect(unhidden([box], [])).toBe(0);
    expect(unhidden([{ ...box, type: "gone" }], [{ id: "n", type: "box", items: [text({ id: "a" })] }])).toBe(1);
    expect(unhidden([{ ...box, items: [text({ id: "a", hidden: true })] }], [text({ id: "a" })])).toBe(1);
  });

  it("takes only an object with a type for a block, and asks when the mark moves to another one", () => {
    const named = createFakeCompleteness({
      "pages.body": { entries: { kinds: { text: { known: ["id", "type", "text"] } } } },
    });
    const lost = (stored: unknown, written: unknown) =>
      undeclaredLoss(named, "pages", { body: stored }, { body: written });
    expect(lost([text({ id: "a", rows: [{ label: "x", hidden: true }] })], [text({ id: "a" })])).toMatchObject({
      total: 1,
      unhidden: 0,
    });
    const listed = createFakeCompleteness({
      "pages.body": {
        entries: { kinds: { text: { known: ["id", "type", "text"] }, list: { known: ["id", "type", "rows"] } } },
      },
    });
    expect(
      undeclaredLoss(
        listed,
        "pages",
        { body: [text({ id: "a", hidden: true })] },
        { body: [{ id: "l", type: "list", rows: [{ hidden: true, items: [text({ id: "a" })] }] }] },
      ),
    ).toMatchObject({ total: 1, unhidden: 1 });
    expect(
      lost([text({ id: "a", hidden: true }), text({ id: "b" })], [text({ id: "a" }), text({ id: "b", hidden: true })]),
    ).toMatchObject({ total: 1, unhidden: 1 });
  });

  it("names twenty parts and counts them all, and takes a value it cannot look into for one", () => {
    const many = loss({ body: Array.from({ length: 30 }, () => teaser) }, { body: [] });
    expect(many?.places).toHaveLength(20);
    expect(many?.total).toBe(30);
    expect(loss({ body: Array.from({ length: 100 }, () => text()) }, { body: [] })).toEqual({
      places: [{ path: "/body", kind: "value", name: "body", cause: "holds more than 200 values" }],
      total: 1,
      unhidden: 0,
    });
    expect(loss({ body: Array.from({ length: 100 }, () => text({ hidden: true })) }, { body: [text()] })).toMatchObject(
      { total: 1, unhidden: 1 },
    );
  });
});
