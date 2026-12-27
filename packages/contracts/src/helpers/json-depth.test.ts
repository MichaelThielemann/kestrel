import { Session } from "node:inspector/promises";
import { describe, expect, it } from "vitest";
import { omitHiddenBlocks } from "./blocks.ts";
import { storableTexts } from "./corrections.texts.ts";
import { deepEqual } from "./guards.ts";
import { collectInternalRefs } from "./links.ts";
import { schemaWalk } from "./schema-walk.ts";
import {
  depthRefusal,
  JSON_DEPTH_LIMIT,
  nestsTooDeep,
  tooDeepField,
  unreadableDepth,
  visitValues,
} from "./json-depth.ts";

function lists(levels: number, inner: unknown = "x"): unknown {
  let value = inner;
  for (let level = 0; level < levels; level += 1) value = [value];
  return value;
}

function objects(levels: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < levels; level += 1) value = { a: 1, inner: value };
  return value;
}

const overflow = (): unknown => {
  const again = (): number => again() + 1;
  try {
    return again();
  } catch (thrown) {
    return thrown;
  }
};

async function allocatedBytes(work: () => unknown): Promise<number> {
  const session = new Session();
  session.connect();
  try {
    await session.post("HeapProfiler.enable");
    const sampling = {
      samplingInterval: 16384,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    };
    await session.post("HeapProfiler.startSampling", sampling);
    work();
    const { profile } = await session.post("HeapProfiler.stopSampling");
    const open = [profile.head];
    let bytes = 0;
    for (let node = open.pop(); node !== undefined; node = open.pop()) {
      bytes += node.selfSize;
      open.push(...node.children);
    }
    return bytes;
  } finally {
    session.disconnect();
  }
}

describe("nestsTooDeep", () => {
  it("allocates next to nothing per value of a long list", async () => {
    const values = 200_000;
    const value = Array.from({ length: values }, () => []);
    expect((await allocatedBytes(() => nestsTooDeep(value))) / values).toBeLessThan(16);
  });

  it("counts lists and objects alike and takes the limit itself", () => {
    expect(JSON_DEPTH_LIMIT).toBe(512);
    for (const nested of [lists, objects]) expect([nested(512), nested(513)].map(nestsTooDeep)).toEqual([false, true]);
    expect(nestsTooDeep([lists(511), { a: lists(510) }])).toBe(false);
    expect(nestsTooDeep([1, { a: lists(511) }, 2])).toBe(true);
    for (const plain of ["x", 1, null, undefined, [], {}]) expect(nestsTooDeep(plain)).toBe(false);
  });

  it("answers for a million levels and for a million entries in little time", () => {
    const before = performance.now();
    expect(nestsTooDeep(JSON.parse(`${"[".repeat(1_000_000)}${"]".repeat(1_000_000)}`))).toBe(true);
    expect(nestsTooDeep(Array.from({ length: 1_000_000 }, () => ({})))).toBe(false);
    expect(performance.now() - before).toBeLessThan(5_000);
  });
});

describe("visitValues", () => {
  it("hands over everything in the order of the value, at any depth, until it is told to stop", () => {
    const seen: unknown[] = [];
    visitValues({ a: ["x", { b: "y" }], c: "z" }, (value) => {
      if (typeof value !== "object") seen.push(value);
      return value !== "y";
    });
    expect(seen).toEqual(["x", "y"]);
    let count = 0;
    visitValues(lists(1_000_000), () => {
      count += 1;
      return true;
    });
    expect(count).toBe(1_000_001);
  });
});

describe("what reads a stored value", () => {
  const LINK = { type: "internal", collection: "pages", id: "p1" };
  const node = { oneOf: [{ $ref: "#/$defs/columns" }, { $ref: "#/$defs/text" }] };
  const walk = schemaWalk(
    {
      type: "array",
      items: node,
      $defs: {
        columns: {
          type: "object",
          additionalProperties: false,
          properties: {
            type: { const: "columns" },
            slots: { type: "object", properties: { main: { type: "array", items: node } } },
          },
        },
        text: {
          type: "object",
          additionalProperties: false,
          properties: { type: { const: "text" }, link: { type: "object" }, text: { type: "string", format: "html" } },
        },
      },
    },
    () => false,
  );
  const blocks = (levels: number): unknown[] => {
    let inner: Record<string, unknown> = { type: "text", text: "a", link: LINK, gone: 1 };
    for (let level = 2; level + 3 < levels; level += 3) inner = { type: "columns", slots: { main: [inner] } };
    return [inner];
  };

  it("takes half as much again without running out of call stack, so that a value at the limit has room inside a request", () => {
    const value = blocks(1.5 * JSON_DEPTH_LIMIT);
    expect(nestsTooDeep(value)).toBe(true);
    expect(nestsTooDeep(blocks(JSON_DEPTH_LIMIT))).toBe(false);
    expect(collectInternalRefs(value)).toEqual([{ type: "pages", id: "p1" }]);
    expect(deepEqual(value, structuredClone(value))).toBe(true);
    expect(omitHiddenBlocks(value)).toEqual(value);
    expect(storableTexts(blocks(JSON_DEPTH_LIMIT))).toEqual(blocks(JSON_DEPTH_LIMIT));
    expect(JSON.stringify(walk.mapStrings(value, (text) => (text === "a" ? "ab" : text)))).toContain('"text":"ab"');
    expect(walk.undeclared(value)).toHaveLength(1);
    expect(JSON.stringify(walk.withoutUndeclared(value))).not.toContain("gone");
  });
});

describe("the failures for a value over the limit", () => {
  const cause = "more than 512 lists and objects stand inside each other in it";

  it("name the field, the cause and the fix in a refused write, and no fix for an entry of the trash", () => {
    expect(depthRefusal("content/default", "notes", { title: "x", body: lists(512) })).toBeUndefined();
    const refused = depthRefusal("content/default", "notes", { title: "x", body: lists(513) });
    expect(refused).toMatchObject({
      code: "VALIDATION",
      message: `content/default: the value of notes.body was not stored: ${cause}; take out the lists and objects that only wrap others, or spread the content over several entries`,
      details: { reason: "value-too-deep", field: "body", limit: 512 },
    });
    const kept = depthRefusal("content/default", "notes", { body: lists(513) }, true);
    expect(kept?.message).toBe(`content/default: the value of notes.body keeps the entry in the trash: ${cause}`);
  });

  it("name the entry a read broke off at, alone and in a list, and throw every other error again", () => {
    const deep = { id: "n2", body: lists(513) };
    const expected = {
      code: "INTERNAL",
      message: `site/default: notes/n2 cannot be read because of its field "body": ${cause}; save the entry with another value in this field`,
      details: { reason: "value-too-deep", type: "notes", id: "n2", field: "body", limit: 512 },
    };
    expect(unreadableDepth("site/default", "notes", deep, overflow())).toMatchObject(expected);
    expect(
      unreadableDepth("site/default", "notes", { items: [{ id: "n1", body: [] }, deep], total: 2 }, overflow()),
    ).toMatchObject(expected);
    expect(unreadableDepth("site/default", "footer", { body: lists(513) }, overflow()).message).toContain(
      "footer cannot be read",
    );
    const other = new TypeError("x");
    expect(() => unreadableDepth("site/default", "notes", deep, other)).toThrow(other);
    expect(() => unreadableDepth("site/default", "notes", { id: "n1", body: [] }, overflow())).toThrow(RangeError);
    expect(tooDeepField({ a: 1 })).toBeUndefined();
  });
});
