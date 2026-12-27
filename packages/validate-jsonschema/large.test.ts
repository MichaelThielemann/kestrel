import { Session } from "node:inspector/promises";
import { describe, expect, it } from "vitest";
import { nullForEmptyTexts } from "./emptyTexts.ts";
import { measure } from "./impl.ts";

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

describe("validate/jsonschema over a large value", () => {
  const value = Array.from({ length: VALUES }, (_, index) => (index % 2 === 0 ? [] : {}));

  it("measures it with next to nothing allocated per value", async () => {
    expect((await allocatedBytes(() => measure(value))) / VALUES).toBeLessThan(16);
    expect(measure(value)).toEqual({ depth: 1, nodes: VALUES + 1, pathCharacters: 1_288_890 });
  });

  it("looks for an empty text with next to nothing allocated per value", async () => {
    const never = (): boolean => false;
    expect((await allocatedBytes(() => nullForEmptyTexts({}, value, never, never, () => null))) / VALUES).toBeLessThan(
      16,
    );
  });
});
