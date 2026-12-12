import { describe, expect, it } from "vitest";
import { blockFieldProblem, HIDDEN_BLOCK_KEY, HIDDEN_BLOCK_SCHEMA, isHiddenBlock, omitHiddenBlocks, omitHiddenBlocksIn } from "./blocks.ts";

const text = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: "text", props: { text: id }, ...extra });

function frozenDeep<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) frozenDeep(child);
    Object.freeze(value);
  }
  return value;
}

describe("helpers/blocks", () => {
  it("names the node key and its one stored form", () => {
    expect(HIDDEN_BLOCK_KEY).toBe("hidden");
    expect(HIDDEN_BLOCK_SCHEMA).toEqual({ const: true });
  });

  it("treats only an own hidden: true as hidden", () => {
    expect(isHiddenBlock(text("a", { hidden: true }))).toBe(true);
    for (const value of [false, "true", 1, null, undefined]) expect(isHiddenBlock(text("a", { hidden: value }))).toBe(false);
    expect(isHiddenBlock(text("a"))).toBe(false);
    expect(isHiddenBlock(Object.create({ hidden: true }))).toBe(false);
    for (const value of [null, "hidden", true, [true]]) expect(isHiddenBlock(value)).toBe(false);
  });

  it("removes a hidden node with its whole subtree and keeps its siblings in order", () => {
    const tree = [text("a"), { id: "b", type: "columns", hidden: true, slots: { left: [text("c")] } }, text("d")];
    expect(omitHiddenBlocks(tree)).toEqual([text("a"), text("d")]);
  });

  it("removes hidden nodes at every depth of nested slots", () => {
    const tree = [
      {
        id: "outer",
        type: "columns",
        slots: {
          left: [text("l1"), text("l2", { hidden: true })],
          right: [{ id: "inner", type: "group", slots: { body: [text("deep", { hidden: true }), text("kept")] } }],
        },
      },
    ];
    expect(omitHiddenBlocks(tree)).toEqual([
      {
        id: "outer",
        type: "columns",
        slots: { left: [text("l1")], right: [{ id: "inner", type: "group", slots: { body: [text("kept")] } }] },
      },
    ]);
  });

  it("keeps hidden: false, \"true\" and other values that are not exactly true", () => {
    const tree = [text("a", { hidden: false }), text("b", { hidden: "true" }), text("c", { hidden: 1 }), { id: "d", type: "group", slots: { body: [text("e", { hidden: "true" })] } }];
    expect(omitHiddenBlocks(tree)).toEqual(tree);
  });

  it("leaves a slot whose children are all hidden as an empty slot, and an empty slot as it is", () => {
    const tree = [{ id: "g", type: "group", slots: { body: [text("x", { hidden: true }), text("y", { hidden: true })], aside: [] } }];
    expect(omitHiddenBlocks(tree)).toEqual([{ id: "g", type: "group", slots: { body: [], aside: [] } }]);
  });

  it("passes through values that are not nodes, slots that are not objects and slot values that are not arrays", () => {
    const tree = ["loose", null, 3, { id: "a", type: "group", slots: "none" }, { id: "b", type: "group", slots: { body: "none", list: [text("c", { hidden: true })] } }];
    expect(omitHiddenBlocks(tree)).toEqual(["loose", null, 3, { id: "a", type: "group", slots: "none" }, { id: "b", type: "group", slots: { body: "none", list: [] } }]);
  });

  it("never changes its input and reuses every node whose subtree did not change", () => {
    const untouched = { id: "u", type: "group", slots: { body: [text("v")] } };
    const tree = frozenDeep([untouched, { id: "g", type: "group", slots: { body: [text("h", { hidden: true }), text("k")] } }, text("z", { hidden: true })]);
    const before = JSON.stringify(tree);
    const result = omitHiddenBlocks(tree);
    expect(JSON.stringify(tree)).toBe(before);
    expect(result).not.toBe(tree);
    expect(result[0]).toBe(untouched);
    expect(result[1]).not.toBe(tree[1]);
  });

  it("filters the named array fields of a document and keeps every other field", () => {
    const doc = frozenDeep({ id: "p1", title: "Start", body: [text("a"), text("b", { hidden: true })], aside: [text("c", { hidden: true })], intro: "text", empty: null });
    const result = omitHiddenBlocksIn(doc, ["body", "aside", "intro", "empty", "missing"]);
    expect(result).toEqual({ id: "p1", title: "Start", body: [text("a")], aside: [], intro: "text", empty: null });
    expect(doc.body).toHaveLength(2);
  });

  it("answers the same document when nothing in it is hidden", () => {
    const doc = { id: "p1", body: [text("a"), { id: "g", type: "group", slots: { body: [text("b")] } }] };
    expect(omitHiddenBlocksIn(doc, ["body"])).toBe(doc);
  });

  it("names why a field cannot hold a block tree, and nothing for a json field in either form", () => {
    const model = { types: { pages: { kind: "multi" as const, fields: { title: "text" as const, body: "json" as const, aside: { type: "json" as const, localized: true } } } } };
    expect(blockFieldProblem(model, "pages", "body")).toBeNull();
    expect(blockFieldProblem(model, "pages", "aside")).toBeNull();
    expect(blockFieldProblem(model, "pages", "title")).toBe('"pages.title" is not a json field');
    expect(blockFieldProblem(model, "pages", "footer")).toBe('"pages" has no field "footer"');
    expect(blockFieldProblem(model, "pages", "toString")).toBe('"pages" has no field "toString"');
    expect(blockFieldProblem(model, "posts", "body")).toBe('the content model has no type "posts"');
  });
});
