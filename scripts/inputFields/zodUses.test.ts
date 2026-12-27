import { describe, expect, it } from "vitest";
import { placesOf, zodUses, type ZodPlace } from "./zodUses.ts";

const usesOf = (source: string, more: Record<string, string> = {}): string[] =>
  zodUses(new Map(Object.entries({ "packages/a/a.ts": source, ...more }))).map(({ id }) => id);
const ZOD = 'import { z } from "zod";\n';

describe("zodUses", () => {
  it("finds a schema nobody checks yet: one in a constant, one a function returns, one a method builds", () => {
    expect(usesOf(`${ZOD}const own = z.object({ a: z.string() }).strict();`)).toEqual(["packages/a/a.ts#own"]);
    expect(
      usesOf(`${ZOD}export function entrySchema(max: number) { return z.object({ a: z.string().max(max) }); }`),
    ).toEqual(["packages/a/a.ts#entrySchema"]);
    expect(usesOf(`${ZOD}class Reader { read(value: unknown) { const line = z.string(); return line; } }`)).toEqual([
      "packages/a/a.ts#Reader.read.line",
    ]);
  });

  it("finds every way to check a value, with the schema it is checked by", () => {
    expect(usesOf(`${ZOD}export const f = (v: unknown) => z.object({ a: z.string() }).safeParse(v);`)).toEqual([
      "packages/a/a.ts: z.object({ a: z.string() }).safeParse",
    ]);
    expect(
      usesOf(
        'import { s } from "./b.ts"; s.parse(1); s.safeParse(1); s.parseAsync(1); s.safeParseAsync(1); s.spa(1); s["parse"](1); s.decode(1); s.safeDecode(1);',
      ),
    ).toEqual(
      ["decode", "parse", "parseAsync", "safeDecode", "safeParse", "safeParseAsync", "spa"].map(
        (name) => `packages/a/a.ts: s.${name}`,
      ),
    );
    expect(
      usesOf(
        'import { s } from "./b.ts"; [1].map(s.parse); const { safeParse } = s; const { parse: check } = s; void s["~standard"].validate(1);',
      ),
    ).toEqual(["packages/a/a.ts: s.parse", "packages/a/a.ts: s.safeParse", "packages/a/a.ts: s.~standard"]);
    expect(usesOf(`${ZOD}z.parse(own, 1);`)).toEqual(["packages/a/a.ts: z.parse"]);
  });

  it("follows zod under another name", () => {
    expect(usesOf('import * as zod from "zod/v4"; const own = zod.string();')).toEqual(["packages/a/a.ts#own"]);
    expect(usesOf('import { object as shape } from "zod"; const own = shape({});')).toEqual(["packages/a/a.ts#own"]);
    expect(usesOf('import type { z } from "zod"; const own = (schema: z.ZodType) => schema;')).toEqual([]);
  });

  it("leaves out what reads JSON, a date or bytes", () => {
    expect(
      usesOf(
        'const decoder = new TextDecoder("utf-8"); JSON.parse("1"); Date.parse("1"); decoder.decode(b); new TextEncoder().encode("a");',
      ),
    ).toEqual([]);
  });

  it("counts a schema that is part of another one with that one, across files as well, and what a configuration is made of with it", () => {
    const parts = { "packages/a/parts.ts": `${ZOD}export const name = z.string();\nexport const lone = z.string();` };
    expect(usesOf(`${ZOD}import { name } from "./parts.ts";\nexport const entry = z.object({ name });`, parts)).toEqual(
      ["packages/a/a.ts#entry", "packages/a/parts.ts#lone"],
    );
    expect(
      usesOf(
        `${ZOD}const route = z.string();\nexport const configSchema = z.object({ route });\nexport const read = (v: unknown) => configSchema.parse(v);`,
      ),
    ).toEqual([]);
    expect(usesOf(`${ZOD}export default defineModule({ name: "a", configSchema: z.object({}) });`)).toEqual([]);
  });

  it("does not take a member, a parameter or a type of the same name for the schema", () => {
    expect(
      usesOf(
        `${ZOD}const note = z.string();\nexport const entry = z.object({ note: z.number() }).refine((v) => v.note > 0);`,
      ),
    ).toEqual(["packages/a/a.ts#entry", "packages/a/a.ts#note"]);
    expect(
      usesOf(`${ZOD}const note = z.string();\nexport const entry = z.string().refine((note) => note !== "");`),
    ).toEqual(["packages/a/a.ts#entry", "packages/a/a.ts#note"]);
    expect(usesOf(`${ZOD}const note = z.string();\nexport const entry = z.custom<z.output<typeof note>>();`)).toEqual([
      "packages/a/a.ts#entry",
      "packages/a/a.ts#note",
    ]);
    expect(usesOf(`${ZOD}const note = z.string();\nexport const entry = z.object({ note });`)).toEqual([
      "packages/a/a.ts#entry",
    ]);
  });

  it("counts a schema a function builds for the one it returns with that one, and finds one it leaves aside", () => {
    expect(
      usesOf(`${ZOD}export function entrySchema() { const line = z.string(); return z.object({ line }); }`),
    ).toEqual(["packages/a/a.ts#entrySchema"]);
    expect(usesOf(`${ZOD}export function entrySchema() { const line = z.string(); return z.object({}); }`)).toEqual([
      "packages/a/a.ts#entrySchema",
      "packages/a/a.ts#entrySchema.line",
    ]);
  });

  it("takes a call on a schema for a new one, wherever that schema comes from", () => {
    const format = {
      "packages/a/format.ts": `${ZOD}export const entry = z.object({ a: z.string() });\nexport function entryOf(max: number) { return z.string().max(max); }`,
    };
    const found = (source: string): string[] => usesOf(source, format).filter((id) => id.startsWith("packages/a/a.ts"));
    expect(found('import { entry } from "./format.ts"; export const trimmed = entry.transform((v) => v);')).toEqual([
      "packages/a/a.ts#trimmed",
    ]);
    expect(
      found(
        'import { entryOf } from "./format.ts"; class Reader { read(v: unknown) { let schema; schema = entryOf(3).trim(); return schema.safeParse(v); } }',
      ),
    ).toEqual(["packages/a/a.ts#Reader.read", "packages/a/a.ts: schema.safeParse"]);
    expect(found('import * as format from "./format.ts"; export const short = format.entryOf(3).min(1);')).toEqual([
      "packages/a/a.ts#short",
    ]);
    expect(
      found(
        'import { entry as e } from "./format.ts"; const own = e; const SCHEMAS = { own }; export const two = [own.describe("a"), SCHEMAS.own.describe("b")];',
      ),
    ).toEqual(["packages/a/a.ts#two"]);
    expect(
      found(
        'import { entry } from "./format.ts"; const first = entry.strict(); export const second = first.describe("a");',
      ),
    ).toEqual(["packages/a/a.ts#first", "packages/a/a.ts#second"]);
    expect(found('export const f = (known: Map<string, unknown>) => known.get("a")!.transform((v) => v);')).toEqual([
      "packages/a/a.ts#f",
    ]);
  });

  it("does not take a schema handed on, one checked, or a value of the same name for a new one", () => {
    const format = {
      "packages/a/format.ts": `${ZOD}export const entry = z.object({ a: z.string() });\nexport function entryOf(max: number) { return z.string().max(max); }`,
    };
    const found = (source: string): string[] => usesOf(source, format);
    const own = ["packages/a/format.ts#entry", "packages/a/format.ts#entryOf"];
    expect(
      found(
        'import { entry, entryOf } from "./format.ts"; const same = entry; const made = entryOf(3); export const both = [same, made];',
      ),
    ).toEqual(own);
    expect(
      found('import { entry } from "./format.ts"; export const f = (v: unknown) => entry.parse(v).a.trim();'),
    ).toEqual(["packages/a/a.ts: entry.parse", ...own]);
    expect(
      found('import { entry } from "./format.ts"; export function f(entry: string) { return entry.trim(); }'),
    ).toEqual(own);
    expect(found('import { entry } from "./format.ts"; export const trimmed = entry.transform((v) => v);')).toEqual([
      "packages/a/a.ts#trimmed",
      ...own,
    ]);
  });

  it("counts a derived schema with the one it is part of, and leaves one out that a configuration is made of", () => {
    expect(usesOf(`${ZOD}const name = z.string();\nexport const entry = z.object({ name: name.optional() });`)).toEqual(
      ["packages/a/a.ts#entry"],
    );
    expect(usesOf(`${ZOD}export function entrySchema() { const line = z.string(); return line.max(3); }`)).toEqual([
      "packages/a/a.ts#entrySchema",
    ]);
    expect(usesOf(`${ZOD}const base = z.object({});\nexport const configSchema = base.strict();`)).toEqual([]);
  });

  it("still finds schemas that only contain each other", () => {
    expect(usesOf(`${ZOD}const a = z.lazy(() => b);\nconst b = z.array(a);`)).toEqual([
      "packages/a/a.ts#a",
      "packages/a/a.ts#b",
    ]);
  });
});

describe("placesOf", () => {
  const uses = zodUses(new Map([["packages/a/a.ts", `${ZOD}export const entry = z.string();\nentry.safeParse(1);`]]));
  const both: Record<string, ZodPlace> = {
    "packages/a/a.ts#entry": { read: ["a entry"] },
    "packages/a/a.ts: entry.safeParse": { apart: "answers of a server" },
  };

  it("wants a place for each, and none for what is gone", () => {
    expect(placesOf(uses, both, new Set(["a entry"]))).toMatchObject({ unlisted: [], unused: [], notRead: [] });
    expect(placesOf(uses, {}, new Set()).unlisted).toEqual([
      "packages/a/a.ts#entry",
      "packages/a/a.ts: entry.safeParse",
    ]);
    expect(placesOf(uses, { ...both, "packages/a/gone.ts#x": { apart: "gone" } }, new Set(["a entry"])).unused).toEqual(
      ["packages/a/gone.ts#x"],
    );
  });

  it("does not believe that the register reads a schema it does not hold", () => {
    expect(placesOf(uses, both, new Set(["another"])).notRead).toEqual(["packages/a/a.ts#entry: a entry"]);
  });

  it("wants an input or a reason with each place", () => {
    const blank: Record<string, ZodPlace> = {
      "packages/a/a.ts#entry": { read: [] },
      "packages/a/a.ts: entry.safeParse": { apart: " " },
    };
    expect(placesOf(uses, blank, new Set(["a entry"])).empty).toEqual([
      "packages/a/a.ts#entry",
      "packages/a/a.ts: entry.safeParse",
    ]);
    expect(placesOf(uses, both, new Set(["a entry"])).empty).toEqual([]);
  });

  it("names those apart by their reason", () => {
    expect(placesOf(uses, both, new Set(["a entry"])).gaps).toEqual([
      {
        reason: "Zod schemas no field here comes from: answers of a server",
        items: ["packages/a/a.ts: entry.safeParse"],
      },
    ]);
  });
});
