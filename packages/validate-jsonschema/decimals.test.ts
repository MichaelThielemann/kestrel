import { describe, expect, it } from "vitest";
import { decimalsSentence, textLength } from "@michaelthielemann/kestrel-contracts/helpers/field-bounds";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createValidator } from "./impl.ts";

function validator(schema: Record<string, unknown>) {
  return createValidator({ schemas: { "items.price": schema }, maxDepth: 32, maxNodes: 20_000 }, ".", silentLogger);
}

const twoPlaces = { type: ["number", "null"], "x-kestrel-decimals": 2 };

describe("x-kestrel-decimals", () => {
  it.each([0.07, 19.99, 1.1, 5, 0, -0.29, 1e21, null])("allows %s with two decimal places", async (value) => {
    expect((await validator(twoPlaces)).check("items.price", value)).toEqual({ ok: true, problems: [] });
  });

  it.each([1.239, 1.00000001, -0.001])(
    "refuses %d with two decimal places and says how many are allowed",
    async (value) => {
      expect((await validator(twoPlaces)).check("items.price", value).problems).toEqual([
        { path: "/", message: "must have at most 2 decimal places" },
      ]);
    },
  );

  it("allows whole numbers only with 0", async () => {
    const v = await validator({ type: "number", "x-kestrel-decimals": 0 });
    expect(v.check("items.price", 3).ok).toBe(true);
    expect(v.check("items.price", 3.5).problems).toEqual([{ path: "/", message: decimalsSentence(0) }]);
  });

  it("leaves another type to the type and stands beside the other bounds", async () => {
    const v = await validator({
      type: "array",
      items: { type: "object", properties: { price: { type: "number", maximum: 10, "x-kestrel-decimals": 1 } } },
    });
    expect(v.check("items.price", [{}, { price: "1.239" }]).problems).toEqual([
      { path: "/1/price", message: "must be number" },
    ]);
    expect(v.check("items.price", [{ price: 10.55 }]).problems).toEqual([
      { path: "/0/price", message: decimalsSentence(1) },
      { path: "/0/price", message: "must be <= 10" },
    ]);
  });

  it.each([-1, 1.5, 101, "2", null, { max: 2 }])("stops the boot for %j", async (decimals) => {
    await expect(
      validator({ type: "object", properties: { price: { type: "number", "x-kestrel-decimals": decimals } } }),
    ).rejects.toThrow(
      `items.price: x-kestrel-decimals at #/properties/price must be a whole number from 0 to 100, not ${JSON.stringify(decimals)}`,
    );
  });

  it.each([[{ type: "string" }], [{ type: ["string", "null"] }], [{}], [{ type: "integer" }]])(
    "stops the boot on the node %j",
    async (node) => {
      await expect(validator({ ...node, "x-kestrel-decimals": 2 })).rejects.toThrow(
        'items.price: x-kestrel-decimals at # is on a node whose type is not "number"; put it on a node with "type": "number"',
      );
    },
  );

  it("starts with a wrong value where nothing uses the schema, like the other keywords of the module", async () => {
    const wrong = {
      "x-kestrel-ascending": [1],
      "x-kestrel-decimals": -1,
      "x-kestrel-filled": [],
      "x-kestrel-rules": ["phone"],
    };
    for (const [keyword, value] of Object.entries(wrong)) {
      const $defs = { entry: { type: ["object", "number", "string"], [keyword]: value } };
      await expect(validator({ type: "object", $defs }), keyword).resolves.toBeDefined();
      await expect(
        validator({ type: "object", properties: { price: { $ref: "#/$defs/entry" } }, $defs }),
        keyword,
      ).rejects.toThrow(keyword);
    }
  });

  it("stops the boot beside a $ref", async () => {
    const schema = { $ref: "#/$defs/price", "x-kestrel-decimals": 2, $defs: { price: { type: "number" } } };
    await expect(validator(schema)).rejects.toThrow(
      "items.price: x-kestrel-decimals at # stands beside $ref; put it on the referenced node",
    );
  });
});

describe("a bound that judges no empty value", () => {
  const rows = { type: ["array", "null"], if: { minItems: 1 }, then: { minItems: 3 } };
  const text = { type: ["string", "null"], maxLength: 5, if: { minLength: 1 }, then: { minLength: 3 } };

  it.each<[string, Record<string, unknown>, unknown[]]>([
    ["list", rows, [null, [], [1, 2, 3]]],
    ["text", text, [null, "", "abc"]],
  ])("passes an empty %s and one that reaches it", async (_name, schema, values) => {
    const v = await validator(schema);
    for (const value of values) expect(v.check("items.price", value).problems, JSON.stringify(value)).toEqual([]);
  });

  it("reports the bound alone, not the condition around it", async () => {
    const tooFew = { path: "/", message: "must NOT have fewer than 3 items" };
    expect((await validator(rows)).check("items.price", [1]).problems).toEqual([tooFew]);
    expect((await validator({ anyOf: [rows, { type: "string" }] })).check("items.price", [1]).problems).toEqual([
      tooFew,
      { path: "/", message: "must be string" },
    ]);
    expect(
      (await validator({ type: "object", properties: { rows } })).check("items.price", { rows: [1] }).problems,
    ).toEqual([{ ...tooFew, path: "/rows" }]);
    expect((await validator(text)).check("items.price", "ab").problems).toEqual([
      { path: "/", message: "must NOT have fewer than 3 characters" },
    ]);
  });

  it("reports what a condition asks for in then and in else", async () => {
    const v = await validator({
      type: "object",
      if: { required: ["a"] },
      then: { required: ["b"] },
      else: { required: ["c"] },
    });
    expect(v.check("items.price", { a: 1 }).problems).toEqual([
      { path: "/", message: "must have required property 'b'" },
    ]);
    expect(v.check("items.price", {}).problems).toEqual([{ path: "/", message: "must have required property 'c'" }]);
  });

  it("keeps a problem where the condition allows nothing", async () => {
    const v = await validator({ type: "array", if: { minItems: 1 }, then: false });
    expect(v.check("items.price", [1]).problems).toEqual([{ path: "/", message: "boolean schema is false" }]);
  });

  it.each(["\u{1f600}\u{1f600}", "e\u0301", "a\ud83d", "\ude00\ud83d"])(
    "counts %j as textLength does",
    async (value) => {
      const exact = await validator({ type: "string", minLength: textLength(value), maxLength: textLength(value) });
      expect(exact.check("items.price", value).problems).toEqual([]);
    },
  );
});
