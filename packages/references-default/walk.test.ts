import { Session } from "node:inspector/promises";
import { describe, expect, it } from "vitest";
import { fieldWalk } from "./walk.ts";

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

const VALUES = 200_000;

describe("fieldWalk over a large json value without references", () => {
  const value = Array.from({ length: VALUES }, (_, index) => (index % 2 === 0 ? [] : "text"));

  it("allocates next to nothing per value", async () => {
    expect((await allocatedBytes(() => fieldWalk.refs({ type: "json" }, value, undefined))) / VALUES).toBeLessThan(16);
  });

  it("returns the value itself where rewriting changes nothing", () => {
    expect(fieldWalk.rewrite({ type: "json" }, value, undefined, () => undefined)).toBe(value);
  });
});

describe("fieldWalk over a large json value with a reference schema", () => {
  const schema = {
    type: "array",
    items: { $ref: "#/$defs/row" },
    $defs: { row: { type: "array", items: { type: "string", "x-kestrel-ref": "pages" } } },
  };
  const value = Array.from({ length: VALUES }, () => []);

  it("allocates little per value that holds nothing marked", async () => {
    expect((await allocatedBytes(() => fieldWalk.refs({ type: "json" }, value, schema))) / VALUES).toBeLessThan(64);
  });
});
