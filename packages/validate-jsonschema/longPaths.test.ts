import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createValidator, type Validator } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const SCHEMAS = {
  "pages.open": { type: ["object", "array", "null"] },
  "pages.html": { type: "object", additionalProperties: { type: "array", items: { type: "string", format: "html" } } },
  "pages.filled": {
    type: "object",
    additionalProperties: {
      type: "array",
      items: { type: "object", "x-kestrel-filled": ["a"], properties: { a: { type: "string" } } },
    },
  },
  "pages.unless": {
    type: "object",
    additionalProperties: {
      type: "array",
      items: {
        type: "object",
        "x-kestrel-filled": ["a"],
        "x-kestrel-filled-unless": { properties: { off: { const: true } }, required: ["off"] },
        properties: { a: { type: "string" } },
      },
    },
  },
};
const silent = { info() {}, warn() {}, error() {}, step() {} };
const validator = (): Promise<Validator> =>
  createValidator({ schemas: SCHEMAS, maxDepth: 32, maxNodes: 20_000, watch: false }, "/", silent);

describe("a value whose paths are too long to be read", () => {
  it.each([
    ["pages.filled", 900_000, 9000, {}],
    ["pages.unless", 17_000, 4000, { off: true }],
  ])(
    "is refused at once, before its empty required places are looked for (%s, name of %i characters, %i places)",
    { timeout: 300_000 },
    async (target, length, places, entry) => {
      const v = await validator();
      const value = { ["k".repeat(length)]: Array.from({ length: places }, () => ({ ...entry })) };
      const start = performance.now();
      const gaps = v.gaps(target, value, 2);
      const inspected = v.inspect(target, value);
      expect(performance.now() - start).toBeLessThan(1000);
      expect(gaps).toEqual({ paths: [""], total: 1 });
      expect(inspected.problems).toHaveLength(1);
      expect(inspected.problems[0]?.message).toContain("characters long together");
    },
  );
});

describe("the paths of a value, counted before it is read", () => {
  const name = "k".repeat(17_000);

  it("leave room for ordinary content of maxNodes values", async () => {
    const v = await validator();
    const blocks = Array.from({ length: 800 }, () => ({
      type: "card",
      props: { headline: "a", description: "b", image: { alternativeText: "c", source: "d" } },
      slots: { main: Array.from({ length: 2 }, () => ({ type: "text", props: { text: "e" } })) },
    }));
    expect(v.inspect("pages.open", blocks).ok).toBe(true);
    expect(v.inspect("pages.open", { ["n".repeat(200)]: Array.from({ length: 19_000 }, () => 1) }).ok).toBe(true);
  });

  it("refuse a value that goes over their sum, saying why and what to do", async () => {
    const v = await validator();
    expect(v.inspect("pages.open", { [name]: Array.from({ length: 400 }, () => 1) }).ok).toBe(true);
    const refused = v.inspect("pages.open", { [name]: Array.from({ length: 500 }, () => 1) });
    expect(refused.problems).toHaveLength(1);
    expect(refused.problems[0]?.message).toMatch(
      /^the paths to its values are \d+ characters long together and at most 8000000 are read; shorten /,
    );
  });

  it("refuse it at validate.sanitize as well, which stores nothing", async () => {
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
      definePipeline({ name: "test", steps: ["validate.sanitize:pages.html"] }),
      { body: { html: { [name]: Array.from({ length: 4000 }, () => "<p onclick=x>a</p>") } } },
      { modules: [{ module, instance }] },
    );
    expect(performance.now() - start).toBeLessThan(2000);
    expect(answer.status).toBe(400);
    expect(answer.error).toContain("characters long together");
    expect(answer.result).toBeUndefined();
  });
});
