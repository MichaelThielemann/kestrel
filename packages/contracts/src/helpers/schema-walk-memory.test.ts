import { Session } from "node:inspector/promises";
import { expect, it } from "vitest";
import { schemaWalk } from "./schema-walk.ts";

const CHOICES = ["a", "b", "c", "d", "e"];
const FIELDS = 8;
const ROWS = 100_000;

const row = (index: number): Record<string, string> => ({
  ...Object.fromEntries(
    Array.from({ length: FIELDS }, (_, field) => [`e${field}`, CHOICES[Math.floor(index / 5 ** field) % 5] ?? "a"]),
  ),
  text: "x",
});

async function heapBytes(session: Session): Promise<number> {
  await session.post("HeapProfiler.collectGarbage");
  return process.memoryUsage().heapUsed;
}

it("keeps a bounded amount after walking very many combinations of fixed members", async () => {
  const properties = Object.fromEntries(Array.from({ length: FIELDS }, (_, field) => [`e${field}`, { enum: CHOICES }]));
  const schema = { type: "array", items: { type: "object", properties: { ...properties, text: { type: "string" } } } };
  const session = new Session();
  session.connect();
  try {
    const walk = schemaWalk(schema, () => false);
    const before = await heapBytes(session);
    let visits = 0;
    const visit = (text: string): string => {
      visits += 1;
      return text;
    };
    walk.mapStrings(
      Array.from({ length: ROWS }, (_, index) => row(index)),
      visit,
    );
    expect((await heapBytes(session)) - before).toBeLessThan(16 * 1024 * 1024);
    expect(visits).toBe(ROWS * (FIELDS + 1));
  } finally {
    session.disconnect();
  }
});
