import { describe, it, expect } from "vitest";
import { areBothEmptyText, deepEqual, isRecord } from "./guards.ts";

describe("isRecord", () => {
  it("accepts plain objects, including an empty one", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
  });

  it("rejects arrays, null and primitives", () => {
    for (const value of [[], [1], null, undefined, "a", 1, true]) expect(isRecord(value)).toBe(false);
  });
});

describe("deepEqual", () => {
  it("compares primitives by identity", () => {
    expect(deepEqual(1, 1)).toBe(true);
    expect(deepEqual("a", "b")).toBe(false);
    expect(deepEqual(null, undefined)).toBe(false);
  });

  it("compares objects by own keys regardless of order", () => {
    expect(deepEqual({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(deepEqual({ a: 1 }, { b: 1 })).toBe(false);
  });

  it("compares arrays by position and length", () => {
    expect(deepEqual([1, [2]], [1, [2]])).toBe(true);
    expect(deepEqual([1, 2], [2, 1])).toBe(false);
    expect(deepEqual([1], [1, 2])).toBe(false);
  });

  it("compares values with any number of lists and objects inside each other", () => {
    const nested = (inner: string): unknown => JSON.parse(`${'[{"a":'.repeat(50_000)}"${inner}"${"}]".repeat(50_000)}`);
    expect(deepEqual(nested("x"), nested("x"))).toBe(true);
    expect(deepEqual(nested("x"), nested("y"))).toBe(false);
  });

  it("never equates an array with an object", () => {
    expect(deepEqual([], {})).toBe(false);
    expect(deepEqual({}, [])).toBe(false);
    expect(deepEqual({ 0: 1 }, [1])).toBe(false);
  });

  it("takes the values isAlike holds for as equal, at any depth", () => {
    const [emptied, stored] = [
      { title: "", rows: [{ label: "", count: 0 }] },
      { title: null, rows: [{ label: null, count: 0 }] },
    ];
    expect(deepEqual(emptied, stored)).toBe(false);
    expect(deepEqual(emptied, stored, areBothEmptyText)).toBe(true);
    expect(deepEqual(emptied, { ...stored, rows: [{ label: null, count: null }] }, areBothEmptyText)).toBe(false);
    for (const value of [" ", 0, false, undefined, []])
      expect(deepEqual({ title: value }, { title: "" }, areBothEmptyText)).toBe(false);
  });
});
