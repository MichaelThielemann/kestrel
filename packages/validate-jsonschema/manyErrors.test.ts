import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createValidator, type Validator } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const SCHEMAS = {
  "pages.blocks": {
    type: "array",
    items: { $ref: "#/$defs/block" },
    $defs: {
      block: {
        type: "object",
        properties: { image: { type: "string" }, alt: { type: "string" }, below: { $ref: "#/$defs/block" } },
      },
    },
  },
  "pages.texts": { type: "array", items: { anyOf: [{ type: "string" }, { type: "null" }] } },
  "pages.free": { type: "object", additionalProperties: { type: "array", items: { type: "string" } } },
  "pages.filled": {
    type: "object",
    additionalProperties: {
      type: "array",
      items: { type: "object", "x-kestrel-filled": ["a"], properties: { a: { type: "string" } } },
    },
  },
  "pages.late": {
    allOf: [
      { type: "object", properties: { rows: { type: "array", items: { type: "string" } } } },
      { type: "object", required: ["title"] },
    ],
  },
  "pages.row": {
    type: "object",
    required: ["title"],
    properties: { rows: { type: "array", items: { type: "string" } } },
    additionalProperties: false,
  },
};

const silent = { info() {}, warn() {}, error() {}, step() {} };
const validator = (): Promise<Validator> =>
  createValidator({ schemas: SCHEMAS, maxDepth: 32, maxNodes: 1_000_000, watch: false }, "/", silent);

function fastest(work: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    work();
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

describe("a value that breaks its schema in very many places", () => {
  const broken: Array<[string, () => unknown]> = [
    ["pages.blocks", () => ({ image: 1, alt: 2 })],
    ["pages.texts", () => 1],
  ];
  it.each(broken)("is judged in time that grows with its size (%s)", { timeout: 120_000 }, async (target, item) => {
    const v = await validator();
    const small = Array.from({ length: 1000 }, item);
    const large = Array.from({ length: 32_000 }, item);
    const once = fastest(() => v.inspect(target, small));
    expect(fastest(() => v.inspect(target, large))).toBeLessThan(Math.max(once, 10) * 96);
  });

  it("is refused with a bounded number of problems and the number of all of them", async () => {
    const v = await validator();
    const result = v.inspect(
      "pages.blocks",
      Array.from({ length: 1000 }, () => ({ image: 1, alt: 2 })),
    );
    expect(result.ok).toBe(false);
    expect(result.total).toBe(2000);
    expect(result.problems).toHaveLength(100);
    expect(result.problems.slice(0, 2)).toEqual([
      { path: "/0/image", message: "must be string" },
      { path: "/0/alt", message: "must be string" },
    ]);
  });

  it("names the problems of the whole value even when they come last, and does not split those of one place", async () => {
    const v = await validator();
    const value = {
      rows: Array.from({ length: 500 }, () => 1),
      ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`x${i}`, 1])),
    };
    const result = v.inspect("pages.row", value);
    expect(result.problems.filter((p) => p.path === "/").length).toBe(100);
    expect(result.problems).toHaveLength(100);
    expect(result.total).toBe(801);
    expect(result.unknownProperties).toHaveLength(100);
    const two = v.inspect(
      "pages.texts",
      Array.from({ length: 101 }, () => 1),
    );
    expect(two.problems.length % 2).toBe(0);
    expect(two.problems.length).toBeLessThanOrEqual(100);
  });

  it("names the problems of the whole value even when they come behind more than are held", async () => {
    const v = await validator();
    const result = v.inspect("pages.late", { rows: Array.from({ length: 60_000 }, () => 1) });
    expect(result.problems).toHaveLength(100);
    expect(result.problems.at(-1)).toEqual({ path: "/", message: "must have required property 'title'" });
    expect(result.atLeast).toBe(true);
  });

  it("says nothing about a total where every problem is named", async () => {
    const v = await validator();
    expect(v.inspect("pages.texts", [1]).total).toBeUndefined();
  });
});

describe("a value that breaks its schema under a very long name", () => {
  const name = "k".repeat(17_000);

  it(
    "is refused soon, with a small answer that says at least how many problems there are",
    { timeout: 120_000 },
    async () => {
      const instance = boundaryCast<Validator>(
        await module.setup(configSchema.parse({ schemas: SCHEMAS }), {
          get: () => {
            throw new Error("no contract expected");
          },
          find: () => undefined,
          logger: silent,
          root: "/",
          eventTriggers: [],
        }),
        "host",
      );
      const start = performance.now();
      const answer = await runPipeline(
        definePipeline({ name: "test", steps: ["validate.check:pages.free"] }),
        { body: { free: { [name]: Array.from({ length: 400 }, () => 1) } } },
        { modules: [{ module, instance }] },
      );
      expect(performance.now() - start).toBeLessThan(3000);
      expect(answer.status).toBe(400);
      expect(JSON.stringify([answer.error, answer.details]).length).toBeLessThan(60_000);
      const { problems, problemsTotal } = boundaryCast<{ problems: unknown[]; problemsTotal: number }>(
        answer.details,
        "host",
      );
      expect(answer.error).toContain(`at least ${problemsTotal} problems`);
      expect(problemsTotal).toBeGreaterThanOrEqual(problems.length);
      expect(problems.length).toBeGreaterThan(0);
    },
  );

  it("is checked with every problem named where check asks, as a report does", async () => {
    const v = await validator();
    expect(
      v.check(
        "pages.blocks",
        Array.from({ length: 1000 }, () => ({ image: 1, alt: 2 })),
      ).problems,
    ).toHaveLength(2000);
  });

  it("has its empty required places listed soon", { timeout: 120_000 }, async () => {
    const v = await validator();
    const value = { [name]: Array.from({ length: 400 }, () => ({})) };
    const start = performance.now();
    const gaps = v.gaps("pages.filled", value, 2);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(gaps).toEqual({ paths: [`/${name}/0/a`, `/${name}/1/a`], total: 400 });
  });
});
