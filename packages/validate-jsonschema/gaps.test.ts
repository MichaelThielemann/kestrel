import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import {
  completenessContractTests,
  type RequiredPlaces,
} from "@michaelthielemann/kestrel-contracts/completeness.contract.test";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { VALIDATE } from "@michaelthielemann/kestrel-contracts/validate";
import { boot, defineModule } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { z } from "zod";
import { createValidator, SchemaLoadError, type Validator } from "./impl.ts";
import module from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const dir = tempDir("kestrel-gaps-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Schema = Record<string, unknown>;

const make = (
  schemas: Record<string, Schema | string>,
  limits: { maxDepth?: number; maxNodes?: number; watch?: boolean } = {},
): Promise<Validator> => createValidator({ schemas, maxDepth: 32, maxNodes: 20_000, ...limits }, dir, silentLogger);

const ofKind = (type: string, kind: Schema): Schema => ({
  ...kind,
  type: "object",
  properties: { ...boundaryCast<Schema>(kind.properties, "host"), type: { const: type } },
});

function schemaOf(places: RequiredPlaces): Schema {
  const properties = Object.fromEntries<Schema>([
    ...(places.texts ?? []).map((name): [string, Schema] => [name, { type: ["string", "null"] }]),
    ...Object.entries(places.members ?? {}).map(([name, member]): [string, Schema] => [name, schemaOf(member)]),
  ]);
  return {
    ...(places.required === undefined ? {} : { "x-kestrel-filled": places.required }),
    ...(places.members === undefined && places.known === undefined && places.texts === undefined
      ? {}
      : { properties: { ...Object.fromEntries((places.known ?? []).map((name) => [name, {}])), ...properties } }),
    ...(places.known === undefined ? {} : { additionalProperties: false }),
    ...(places.kinds === undefined
      ? {}
      : { oneOf: Object.entries(places.kinds).map(([type, kind]) => ofKind(type, schemaOf(kind))) }),
    ...(places.entries === undefined ? {} : { items: schemaOf(places.entries) }),
  };
}

completenessContractTests(async (fields) => ({
  completeness: await make(
    Object.fromEntries(Object.entries(fields).map(([target, places]) => [target, schemaOf(places)])),
    { maxNodes: 200 },
  ),
  oversized: Array.from({ length: 201 }, () => ({})),
}));

const paths = (validator: Validator, value: unknown, target = "notes.body") => validator.gaps(target, value, 100).paths;

const CARD: Schema = {
  type: "object",
  properties: {
    type: { const: "card" },
    props: {
      type: "object",
      properties: {
        title: { type: "string" },
        kind: { anyOf: [{ type: "string" }, { type: "null" }] },
        caption: { anyOf: [{ type: "string" }, { type: "null" }] },
        rows: {
          anyOf: [
            {
              type: "array",
              items: {
                type: "object",
                properties: { label: { type: "string" } },
                required: ["label"],
                "x-kestrel-filled": ["label"],
              },
            },
            { type: "null" },
          ],
        },
      },
      required: ["title"],
      "x-kestrel-filled": ["title"],
      allOf: [
        {
          if: { properties: { kind: { const: "photo" } }, required: ["kind"] },
          then: { "x-kestrel-filled": ["caption"] },
        },
      ],
      additionalProperties: false,
    },
    off: { const: true },
    children: { type: "array", items: { $ref: "#/$defs/node" } },
  },
  required: ["type", "props"],
  "x-kestrel-filled": ["props"],
  additionalProperties: false,
};
const BOX: Schema = {
  type: "object",
  properties: {
    type: { const: "box" },
    off: { const: true },
    children: { type: "array", items: { $ref: "#/$defs/node" } },
  },
  required: ["type"],
  additionalProperties: false,
};
const TREE: Schema = {
  type: "array",
  items: { $ref: "#/$defs/node" },
  $defs: {
    node: {
      oneOf: [CARD, BOX],
      "x-kestrel-filled-unless": { properties: { off: { const: true } }, required: ["off"] },
    },
  },
};

const card = (props: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({
  type: "card",
  props: { title: "a", ...props },
  ...rest,
});

describe("x-kestrel-filled", () => {
  it("is not looked at by the check of a write, which answers as without it", async () => {
    const validator = await make({ "notes.body": TREE });
    expect(validator.check("notes.body", [card({ title: "" })])).toEqual({ ok: true, problems: [] });
    expect(validator.check("notes.body", [card({ title: null })]).ok).toBe(false);
    expect(validator.check("notes.body", [{ type: "card", props: {} }]).ok).toBe(false);
  });

  it("finds empty places through $ref, a union by type, an optional list and a condition", async () => {
    const validator = await make({ "notes.body": TREE });
    const value = [
      { type: "box", children: [card({ title: "", kind: "photo", rows: [{ label: "x" }, { label: "" }] })] },
      card({ kind: "text" }),
      { type: "card" },
    ];
    expect(paths(validator, value)).toEqual([
      "/0/children/0/props/title",
      "/0/children/0/props/rows/1/label",
      "/0/children/0/props/caption",
      "/2/props",
    ]);
  });

  it("names a place once when two parts of the schema ask for it", async () => {
    const validator = await make({
      "notes.body": { "x-kestrel-filled": ["a"], allOf: [{ "x-kestrel-filled": ["a", "b"] }] },
    });
    expect(validator.gaps("notes.body", { a: "" }, 10)).toEqual({ paths: ["/a", "/b"], total: 2 });
  });

  it("finds nothing in a value that fills one alternative of a union", async () => {
    const either: Schema = {
      anyOf: [
        { type: "object", "x-kestrel-filled": ["url"] },
        { type: "object", "x-kestrel-filled": ["page"] },
      ],
    };
    const validator = await make({ "notes.body": either });
    expect(paths(validator, { url: "", page: "p" })).toEqual([]);
    expect(paths(validator, { url: "" })).toEqual(["/url", "/page"]);
  });

  it("does not take a wrong type or an unknown entry for an empty place", async () => {
    const validator = await make({ "notes.body": TREE });
    expect(paths(validator, [card({ title: 5, extra: 1 }), { type: "gone", props: {} }, "text"])).toEqual([]);
  });

  it("follows a schema file that changes, and keeps the last good one", async () => {
    const file = join(dir, "period.json");
    writeFileSync(file, JSON.stringify({ "x-kestrel-filled": ["from"] }));
    const validator = await make({ "notes.period": "period.json" }, { watch: true });
    try {
      expect(paths(validator, {}, "notes.period")).toEqual(["/from"]);
      writeFileSync(file, JSON.stringify({ "x-kestrel-filled": ["from", "to"] }));
      await vi.waitFor(() => expect(paths(validator, {}, "notes.period")).toEqual(["/from", "/to"]), {
        timeout: 10_000,
      });
      writeFileSync(file, JSON.stringify({ "x-kestrel-filled": "to" }));
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(paths(validator, {}, "notes.period")).toEqual(["/from", "/to"]);
    } finally {
      validator.close();
    }
  });

  it("fails the start for a keyword of the wrong form", async () => {
    for (const names of ["title", [], [1], ["a", "a"]])
      await expect(make({ "notes.body": { "x-kestrel-filled": names } })).rejects.toThrow(SchemaLoadError);
    await expect(
      make({ "notes.body": { "x-kestrel-filled": ["a"], "x-kestrel-filled-unless": "off" } }),
    ).rejects.toThrow(SchemaLoadError);
    await expect(make({ "notes.body": { "x-kestrel-filled-unless": "off" } })).rejects.toThrow(SchemaLoadError);
    await expect(
      make({ "notes.body": { "x-kestrel-filled": ["a"], "x-kestrel-filled-unless": { type: "nothing" } } }),
    ).rejects.toThrow(SchemaLoadError);
    await expect(
      make({ "notes.body": { "x-kestrel-filled": ["a"], "x-kestrel-filled-unless": { $ref: "#/$defs/gone" } } }),
    ).rejects.toThrow(SchemaLoadError);
  });
});

describe("x-kestrel-filled-unless", () => {
  it("asks for nothing in an object the condition matches, at any depth below it", async () => {
    const validator = await make({ "notes.body": TREE });
    const empty = card({ title: "" }, { children: [card({ title: "" })] });
    expect(
      paths(validator, [
        { ...empty, off: true },
        { type: "card", off: true },
        { type: "box", off: true, children: [empty] },
      ]),
    ).toEqual([]);
    expect(paths(validator, [{ ...empty, off: true }, empty])).toEqual(["/1/props/title", "/1/children/0/props/title"]);
  });

  it("covers only what lies below the object, not a neighbour whose path starts alike", async () => {
    const validator = await make({ "notes.body": TREE });
    const many = Array.from({ length: 12 }, (_, index) => ({
      ...card({ title: "" }),
      ...(index === 1 ? { off: true } : {}),
    }));
    expect(paths(validator, many)).toEqual(many.flatMap((_, index) => (index === 1 ? [] : [`/${index}/props/title`])));
  });

  it("leaves an alternative that holds an exempt object as good as it is", async () => {
    const off: Schema = { properties: { off: { const: true } }, required: ["off"] };
    const items: Schema = {
      type: "array",
      items: { type: "object", "x-kestrel-filled": ["label"], "x-kestrel-filled-unless": off },
    };
    const link: Schema = { type: "object", properties: { items }, "x-kestrel-filled": ["url"] };
    const page: Schema = { type: "object", properties: { items }, "x-kestrel-filled": ["page"] };
    for (const [first, second] of [
      [link, page],
      [page, link],
    ]) {
      const validator = await make({ "notes.body": { anyOf: [first, second] } });
      expect(paths(validator, { url: "u", items: [{ off: true }] })).toEqual([]);
      expect(paths(validator, { items: [{ off: true }] })).toEqual(["/page", "/url"]);
      expect(paths(validator, { url: "u", items: [{ off: true }, {}] })).toEqual(["/items/1/label", "/page"]);
    }
  });

  it("does not turn a condition of the schema round that looks at an exempt object", async () => {
    const entry: Schema = {
      type: "object",
      required: ["kind"],
      "x-kestrel-filled-unless": { properties: { off: { const: true } }, required: ["off"] },
    };
    const validator = await make({
      "notes.body": { if: { properties: { entry }, required: ["entry"] }, then: { "x-kestrel-filled": ["title"] } },
    });
    expect(paths(validator, { entry: { kind: "a" } })).toEqual(["/title"]);
    expect(paths(validator, { entry: { kind: "a", off: true } })).toEqual(["/title"]);
    expect(paths(validator, { entry: { off: true } })).toEqual([]);
  });

  it("does not turn a condition round that asks an exempt object for a filled place itself", async () => {
    const off: Schema = { properties: { off: { const: true } }, required: ["off"] };
    const entries: Schema[] = [
      { type: "object", "x-kestrel-filled": ["label"], "x-kestrel-filled-unless": off },
      {
        type: "object",
        properties: { inner: { type: "object", "x-kestrel-filled": ["label"] } },
        "x-kestrel-filled-unless": off,
      },
      { allOf: [{ "x-kestrel-filled": ["label"] }, { "x-kestrel-filled-unless": off }] },
    ];
    for (const entry of entries) {
      const validator = await make({
        "notes.body": {
          if: { properties: { entry } },
          then: { "x-kestrel-filled": ["x"] },
          else: { "x-kestrel-filled": ["y"] },
        },
      });
      expect(paths(validator, { entry: { off: true, inner: {} } }), JSON.stringify(entry)).toEqual(["/x"]);
    }
  });

  it("speaks of objects only, so a list or a text is never exempt", async () => {
    const validator = await make({
      "notes.body": {
        "x-kestrel-filled": ["a"],
        "x-kestrel-filled-unless": { required: ["off"] },
        items: { "x-kestrel-filled": ["label"] },
      },
    });
    expect(paths(validator, [{}])).toEqual(["/0/label"]);
    expect(paths(validator, "text")).toEqual([]);
  });

  it("holds for an object whatever part of the schema names the exemption", async () => {
    const validator = await make({
      "notes.body": {
        "x-kestrel-filled": ["a"],
        allOf: [{ "x-kestrel-filled": ["b"] }, { "x-kestrel-filled-unless": { required: ["off"] } }],
      },
    });
    expect(paths(validator, { off: 1 })).toEqual([]);
    expect(paths(validator, {})).toEqual(["/a", "/b"]);
  });

  it("adds nothing to what the check of a write accepts", async () => {
    const schema: Schema = { type: "object", properties: { a: { type: "string" } }, unevaluatedProperties: false };
    const keyed = await make({
      "notes.body": {
        ...schema,
        "x-kestrel-filled": ["a", "off"],
        "x-kestrel-filled-unless": { properties: { off: { const: true } }, required: ["off"] },
      },
    });
    const plain = await make({ "notes.body": schema });
    for (const value of [{ a: "" }, { a: "x", off: true }, { off: 1 }, {}, "text"]) {
      expect(keyed.check("notes.body", value)).toEqual(plain.check("notes.body", value));
      keyed.gaps("notes.body", value, 10);
      expect(keyed.check("notes.body", value)).toEqual(plain.check("notes.body", value));
    }
  });

  it("leaves the problems of a write in the order they have without the keywords", async () => {
    const keywords: Schema = { "x-kestrel-filled": ["a"], "x-kestrel-filled-unless": { required: ["off"] } };
    const schemas: Schema[] = [
      { type: "object", enum: [{ a: 1 }] },
      { type: "object", const: { a: 1 }, not: {} },
      { type: ["object", "null"], enum: [{ a: 1 }], required: ["b"], properties: { a: { type: "number" } } },
      { type: "object", allOf: [{ required: ["b"] }], additionalProperties: false },
    ];
    for (const schema of schemas) {
      const plain = await make({ "notes.body": schema });
      const keyed = await make({ "notes.body": { ...schema, ...keywords } });
      for (const value of ["text", [1], 5, {}, { a: "x", c: 1 }])
        expect(keyed.check("notes.body", value), JSON.stringify([schema, value])).toEqual(
          plain.check("notes.body", value),
        );
    }
  });

  it("alone asks for no place, so a value of any size has no gap", async () => {
    const validator = await make({ "notes.body": { items: { "x-kestrel-filled-unless": true } } }, { maxNodes: 3 });
    expect(validator.gaps("notes.body", [1, 2, 3, 4], 10)).toEqual({ paths: [], total: 0 });
  });

  it("reads a condition that points into the schema", async () => {
    const validator = await make({
      "notes.body": {
        "x-kestrel-filled": ["a"],
        "x-kestrel-filled-unless": { $ref: "#/$defs/off" },
        $defs: { off: { required: ["off"] } },
      },
    });
    expect(paths(validator, { off: 1 })).toEqual([]);
    expect(paths(validator, {})).toEqual(["/a"]);
  });

  it("is not looked at by the check of a write", async () => {
    const validator = await make({ "notes.body": TREE });
    expect(validator.check("notes.body", [card({}, { off: true })]).ok).toBe(true);
    expect(validator.check("notes.body", [{ type: "card", off: true, props: {} }]).ok).toBe(false);
  });
});

describe("two providers of completeness@1", () => {
  it("answer the same places in the same order for the same values", async () => {
    const row: RequiredPlaces = {
      required: ["label", "count"],
      members: { rows: { entries: { required: ["label"] } } },
    };
    const places: RequiredPlaces = {
      entries: { ...row, members: { ...row.members, range: { required: ["from", "to"] } } },
    };
    const validator = await make({ "notes.body": schemaOf(places) });
    const fake = createFakeCompleteness({ "notes.body": places });
    let seed = 7;
    const next = (count: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * count);
    };
    const VALUES: readonly unknown[] = [undefined, null, "", [], 0, false, "a", " "];
    const entry = (depth: number): Record<string, unknown> => {
      const members: [string, unknown][] = [
        ["label", VALUES[next(VALUES.length)]],
        ["count", VALUES[next(VALUES.length)]],
        ["range", next(2) === 0 ? { to: VALUES[next(VALUES.length)] } : null],
        ["rows", depth === 0 ? [] : Array.from({ length: next(4) }, () => entry(depth - 1))],
      ];
      const start = next(members.length);
      return Object.fromEntries(
        [...members.slice(start), ...members.slice(0, start)].filter(([, value]) => value !== undefined),
      );
    };
    let total = 0;
    for (let run = 0; run < 300; run += 1) {
      const value = Array.from({ length: next(12) }, () => entry(1));
      const found = validator.gaps("notes.body", value, 1_000);
      expect(found).toEqual(fake.gaps("notes.body", value, 1_000));
      total += found.total;
    }
    expect(total).toBeGreaterThan(1_000);
  });
});

describe("validate/jsonschema as a provider of completeness@1", () => {
  it("provides it beside validate@1 to a module listed before it", async () => {
    const seen: unknown[] = [];
    const reader = defineModule({
      name: "test/reader",
      provides: [],
      requires: [VALIDATE],
      optional: [COMPLETENESS],
      configSchema: z.object({}).strict(),
      async setup(_config, deps) {
        seen.push(deps.find(COMPLETENESS)?.gaps("notes.body", [{ type: "card" }], 5), deps.get(VALIDATE).targets());
        return {};
      },
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "./reader", config: {} },
          { use: "./validate", config: { schemas: { "notes.body": TREE } } },
        ],
        triggers: [],
        http: null,
      },
      modules: { "./reader": reader, "./validate": module },
      pipelines: [],
      logger: silentLogger,
    });
    await kestrel.stop();
    expect(seen).toEqual([{ paths: ["/0/props"], total: 1 }, ["notes.body"]]);
  });
});
