import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Validator } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const NAMES = Array.from({ length: 100 }, (_, i) => `member${i}`);
const TYPES = Array.from({ length: 15 }, (_, i) => ({
  type: "object",
  required: ["type"],
  properties: { type: { const: `type${i}` }, text: { type: "string" } },
  additionalProperties: false,
}));
const DEEP = {
  anyOf: [
    { type: "string" },
    { type: "object", required: NAMES.slice(0, 20), properties: { a: { $ref: "#/$defs/deep" } } },
    { type: "object", required: NAMES.slice(20, 40), properties: { a: { $ref: "#/$defs/deep" } } },
  ],
};

const KINDS: Record<string, { item: unknown; items: object }> = {
  anyOf: { item: {}, items: { anyOf: TYPES } },
  required: { item: {}, items: { type: "object", required: NAMES } },
  dependent: { item: { a: 1 }, items: { type: "object", dependentRequired: { a: NAMES } } },
  additional: { item: { a: 1, b: 1 }, items: { anyOf: TYPES } },
  nested: { item: { a: { a: {} } }, items: { $ref: "#/$defs/deep" } },
  rules: {
    item: { a: "x" },
    items: { type: "object", properties: { a: { allOf: Array.from({ length: 100 }, () => ({ type: "integer" })) } } },
  },
  choice: {
    item: { tone: "gone" },
    items: {
      type: "object",
      properties: { tone: { enum: ["calm", "loud"], "x-kestrel-choice": true } },
      required: ["tone"],
    },
  },
  filled: {
    item: {},
    items: {
      type: "object",
      "x-kestrel-filled": NAMES,
      properties: Object.fromEntries(NAMES.map((name) => [name, { type: "string" }])),
    },
  },
};

const silent = { info() {}, warn() {}, error() {}, step() {} };
const [kind = "", places = "", maxNodes = "", ...works] = process.argv.slice(2);
const { item, items } = KINDS[kind] ?? { item: null, items: {} };
const schemas = { "pages.list": { type: "array", items, $defs: { deep: DEEP } } };
const instance = boundaryCast<Validator>(
  await module.setup(configSchema.parse({ schemas, maxNodes: Number(maxNodes) }), {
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
const value: unknown = JSON.parse(`[${Array.from({ length: Number(places) }, () => JSON.stringify(item)).join(",")}]`);

const WORK: Record<string, () => unknown> = {
  save: async () =>
    (
      await runPipeline(
        definePipeline({ name: "test", steps: ["validate.check:pages.list"] }),
        { body: { list: value } },
        { modules: [{ module, instance }] },
      )
    ).status,
  restore: () => {
    const { ok, unoffered } = instance.restoredInspector("pages.list", "trash")(value);
    return ok ? (unoffered?.length ?? 0) : "refused";
  },
  check: () => instance.check("pages.list", value).ok,
  omissions: () => instance.omissions("pages.list", value),
  gaps: () => instance.gaps("pages.list", value, 2),
};

for (const work of works) {
  globalThis.gc?.();
  const start = process.cpuUsage();
  const found = await WORK[work]?.();
  const { user, system } = process.cpuUsage(start);
  process.stdout.write(`${JSON.stringify({ work, found, ms: Math.round((user + system) / 1000) })}\n`);
}
