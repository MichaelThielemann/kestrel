import type { Ajv2020, ErrorObject } from "ajv/dist/2020.js";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Gaps } from "@michaelthielemann/kestrel-contracts/completeness";
import { isEmptyMember } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { ErrorList } from "./errorList.ts";
import { pointerTo } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { unescapePointer } from "./pointer.ts";
import type { HtmlReading } from "./sanitize.ts";

export const FILLED_KEYWORD = "x-kestrel-filled";
const FILLED_UNLESS_KEYWORD = "x-kestrel-filled-unless";
const EXEMPT_KEYWORD = "x-kestrel-filled-unless:matched";

/** Lists the first empty required places inside a value as JSON Pointers, in the order `completeness@1` gives them, and counts all of them. Throws `MarkupRefused` for HTML that a rule cannot read. */
export type GapFinder = (value: unknown, limit: number) => Gaps;

/** A schema compiled once for both questions. */
export interface CompiledWithGaps {
  /** The check of a write, to which both keywords say nothing: the errors of `value`, or `undefined` for one that passes. Throws `MarkupRefused` for HTML that a rule cannot read. */
  judge: (value: unknown) => ErrorList | undefined;
  /** The schema `judge` was compiled from, which the paths of its errors lead into. */
  checked: unknown;
  /** Missing for a schema that asks for no filled place. */
  findGaps: GapFinder | undefined;
}

interface KeywordValidate {
  (schema: unknown, data: unknown, parent?: unknown, ctx?: { instancePath: string }): boolean;
  errors?: Partial<ErrorObject>[];
}

interface Round {
  exempt: Set<string>;
  judges: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function names(schema: unknown, keyword: string): boolean {
  return (
    isObject(schema) && (Object.hasOwn(schema, keyword) || Object.values(schema).some((part) => names(part, keyword)))
  );
}

function isExempt(path: string, exempt: ReadonlySet<string>): boolean {
  if (exempt.size === 0) return false;
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1))
    if (exempt.has(path.slice(0, end))) return true;
  return exempt.has("");
}

interface Holder {
  names: readonly string[];
  below: Map<string, Holder>;
}

const holderOf = (): Holder => ({ names: [], below: new Map() });

function keysIn(value: unknown): Map<string, number> {
  return new Map(isObject(value) ? Object.keys(value).map((key, index) => [key, index]) : []);
}

function* inOrder({ names, below }: Holder, value: unknown, keys: readonly string[] = []): Generator<string> {
  const places = keysIn(value);
  const placed = [...new Set([...names, ...below.keys()])].map((name) => ({
    name,
    place: places.get(name) ?? Number.POSITIVE_INFINITY,
  }));
  placed.sort((a, b) => (a.place === b.place ? (a.name < b.name ? -1 : 1) : a.place - b.place));
  const own = new Set(names);
  for (const { name } of placed) {
    if (own.has(name)) yield pointerTo(...keys, name);
    const inside = below.get(name);
    if (inside !== undefined) yield* inOrder(inside, isObject(value) ? value[name] : undefined, [...keys, name]);
  }
}

function gapsOf(value: unknown, found: ReadonlyMap<string, readonly string[]>, limit: number): Gaps {
  const whole = holderOf();
  let total = 0;
  for (const [path, names] of found) {
    total += names.length;
    let holder = whole;
    for (const key of path.split("/").slice(1).map(unescapePointer)) {
      const inside = holder.below.get(key) ?? holderOf();
      holder.below.set(key, inside);
      holder = inside;
    }
    holder.names = names;
  }
  const paths: string[] = [];
  if (limit > 0) {
    for (const path of inOrder(whole, value)) if (paths.push(path) >= limit) break;
  }
  return { paths, total };
}

/**
 * Compiles `schema` on `ajv`, an instance of its own that nothing else compiles on, with the keywords `x-kestrel-filled`
 * and `x-kestrel-filled-unless`. `reading` is the one its rules read HTML through. Throws for an invalid schema, one with a keyword of the wrong form included.
 */
export function compileWithGaps(ajv: Ajv2020, schema: object, reading: HtmlReading): CompiledWithGaps {
  let round: Round | undefined;

  const validateFilled: KeywordValidate = (required, data, _parent, ctx) => {
    if (round?.judges !== true || !isRecord(data) || !Array.isArray(required)) return true;
    const names = boundaryCast<readonly string[]>(required, "json");
    const empty = names.every((name) => isEmptyMember(data, name))
      ? names
      : names.filter((name) => isEmptyMember(data, name));
    const instancePath = ctx?.instancePath ?? "";
    if (empty.length === 0 || isExempt(instancePath, round.exempt)) return true;
    validateFilled.errors = [
      { keyword: FILLED_KEYWORD, instancePath, params: { names: empty }, message: "holds nothing" },
    ];
    return false;
  };
  const validateExempt: KeywordValidate = (_schema, _data, _parent, ctx) => {
    round?.exempt.add(ctx?.instancePath ?? "");
    return false;
  };
  ajv.addKeyword({
    keyword: FILLED_KEYWORD,
    schemaType: "array",
    errors: true,
    validate: validateFilled,
    metaSchema: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string" } },
  });
  ajv.addKeyword({ keyword: EXEMPT_KEYWORD, schemaType: "boolean", errors: false, validate: validateExempt });
  ajv.addKeyword({
    keyword: FILLED_UNLESS_KEYWORD,
    schemaType: ["object", "boolean"],
    macro: (condition: unknown) => ({
      not: { if: { type: "object", allOf: [condition] }, then: { [EXEMPT_KEYWORD]: true }, else: false },
    }),
  });
  const fn = ajv.compile(schema);
  const errorsOf = (value: unknown): ErrorList | undefined => {
    if (fn(value)) return undefined;
    const found = boundaryCast<ErrorList>(fn.errors, "host");
    fn.errors = null;
    return found;
  };
  const judge = (value: unknown): ErrorList | undefined => reading.during(() => errorsOf(value));
  if (!names(schema, FILLED_KEYWORD)) return { checked: fn.schema, judge, findGaps: undefined };

  const exempts = names(schema, FILLED_UNLESS_KEYWORD);

  return {
    checked: fn.schema,
    judge,
    findGaps(value, limit) {
      const exempt = new Set<string>();
      const incomplete = (): ErrorList | undefined => {
        if (exempts) {
          round = { exempt, judges: false };
          errorsOf(value);
        }
        round = { exempt, judges: true };
        let known: number;
        let errors: ErrorList | undefined;
        do {
          known = exempt.size;
          errors = errorsOf(value);
        } while (errors !== undefined && exempt.size > known);
        return errors;
      };
      const found = new Map<string, readonly string[]>();
      try {
        for (const { keyword, instancePath, params } of reading.during(incomplete)?.held() ?? []) {
          if (keyword !== FILLED_KEYWORD) continue;
          const { names } = boundaryCast<{ names: readonly string[] }>(params, "host");
          const known = found.get(instancePath);
          found.set(instancePath, known === undefined ? names : [...new Set([...known, ...names])]);
        }
      } finally {
        round = undefined;
      }
      return gapsOf(value, found, limit);
    },
  };
}
