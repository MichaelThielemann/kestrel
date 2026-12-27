import { HIDDEN_BLOCK_KEY, isHiddenBlock } from "../helpers/blocks.ts";
import { isSchemaNode } from "../helpers/json-schema.ts";
import type { SchemaWalk, ValuePath } from "../helpers/schema-walk.ts";

/** A part of a value its schema does not declare. */
export interface UndeclaredPlace {
  path: ValuePath;
  /** `type`: an object whose `type` none of the schemas for its place has. `member`: a member the object around it does not know. */
  kind: "type" | "member";
  /** The value of that `type`, or the name of the member. */
  name: string;
  /** The member is what hides the block around it. */
  hides?: true;
}

/** A stored value apart from what its schema does not declare. */
export interface DeclaredRest {
  /**
   * The value without its undeclared parts, the value itself when it has none, and `null` for one that is such a part. A
   * hidden block that has to go without its mark stays, since everything else in it is declared.
   */
  rest: unknown;
  /** The parts that were left out. */
  places: UndeclaredPlace[];
  /** Where a place of `rest`, given as the keys that lead to it, stands in the value: the entries of a list move up where one is left out. */
  placeOf: (path: ValuePath) => ValuePath;
}

/** What of a value its schema does not declare: the value as a whole, or the parts of its members and entries by their keys; empty where everything is declared. */
export type Beyond = UndeclaredPlace["kind"] | ReadonlyMap<string | number, Beyond>;

/** The {@link Beyond} of a value that is declared through and through. */
export const DECLARED: Beyond = new Map();
/** Whether the value as a whole is undeclared, and by what. */
export const isWhole = (beyond: Beyond): beyond is UndeclaredPlace["kind"] => typeof beyond === "string";

/** What two schemas that both judge a value leave undeclared together: each part one of them does not declare. */
export function beyondEvery(a: Beyond, b: Beyond): Beyond {
  if (isWhole(a) || isWhole(b)) return isWhole(a) ? a : b;
  if (a.size === 0 || b.size === 0) return a.size === 0 ? b : a;
  return new Map([
    ...a,
    ...[...b].map(([key, inner]): [string | number, Beyond] => [key, beyondEvery(a.get(key) ?? DECLARED, inner)]),
  ]);
}

/** What two branches of a union leave undeclared together: each part neither of them declares. */
export function beyondAny(a: Beyond, b: Beyond): Beyond {
  if (isWhole(a) || isWhole(b)) return isWhole(a) ? b : a;
  return new Map(
    [...a]
      .map(([key, inner]): [string | number, Beyond] => [key, beyondAny(inner, b.get(key) ?? DECLARED)])
      .filter(([, beyond]) => isWhole(beyond) || beyond.size > 0),
  );
}

const LEFT_OUT = Symbol("a part that is left out as a whole");

function losesItsHiddenMark(value: unknown, beyond: ReadonlyMap<string | number, Beyond>): boolean {
  return (
    isWhole(beyond.get(HIDDEN_BLOCK_KEY) ?? DECLARED) &&
    isHiddenBlock(value) &&
    isSchemaNode(value) &&
    typeof value.type === "string"
  );
}

function without(value: unknown, beyond: Beyond, isGivenOut: boolean): unknown {
  if (isWhole(beyond) || (isGivenOut && losesItsHiddenMark(value, beyond))) return LEFT_OUT;
  if (beyond.size === 0 || typeof value !== "object" || value === null) return value;
  const kept = Object.entries(value)
    .map(([name, part]: [string, unknown]): [string, unknown] => [
      name,
      without(part, beyond.get(Array.isArray(value) ? Number(name) : name) ?? DECLARED, isGivenOut),
    ])
    .filter(([, part]) => part !== LEFT_OUT);
  return Array.isArray(value) ? kept.map(([, part]) => part) : Object.fromEntries(kept);
}

function placesOf(value: unknown, beyond: Beyond, path: ValuePath): UndeclaredPlace[] {
  if (isWhole(beyond))
    return [
      { path, kind: beyond, name: beyond === "type" && isSchemaNode(value) ? String(value.type) : String(path.at(-1)) },
    ];
  if (beyond.size === 0 || typeof value !== "object" || value === null) return [];
  const isUnhidden = losesItsHiddenMark(value, beyond);
  return Object.entries(value).flatMap(([name, part]: [string, unknown]) => {
    const key = Array.isArray(value) ? Number(name) : name;
    return placesOf(part, beyond.get(key) ?? DECLARED, [...path, key]).map((place) =>
      isUnhidden && key === HIDDEN_BLOCK_KEY ? { ...place, hides: true } : place,
    );
  });
}

function placeBefore(value: unknown, all: Beyond, path: ValuePath): ValuePath {
  let [within, beyond]: [unknown, Beyond] = [value, all];
  return path.map((key) => {
    const inside = isWhole(beyond) ? new Map<string | number, Beyond>() : beyond;
    const isEntry = Array.isArray(within);
    const gone = isEntry
      ? [...inside].flatMap(([index, part]) => (isWhole(part) ? [Number(index)] : [])).sort((a, b) => a - b)
      : [];
    const at = isEntry ? gone.reduce((index, left) => (left <= index ? index + 1 : index), Number(key)) : key;
    within = typeof within === "object" && within !== null ? Reflect.get(within, at) : undefined;
    beyond = inside.get(at) ?? DECLARED;
    return at;
  });
}

/** The answers of a walk about what its schema does not declare; `beyondOf` finds that for a value. */
export function declaredReader(
  beyondOf: (value: unknown) => Beyond,
): Pick<SchemaWalk, "undeclared" | "withoutUndeclared" | "declaredRest"> {
  return {
    undeclared: (value) => placesOf(value, beyondOf(value), []),
    withoutUndeclared(value) {
      const kept = without(value, beyondOf(value), true);
      return kept === LEFT_OUT ? null : kept;
    },
    declaredRest(value) {
      const beyond = beyondOf(value);
      const rest = without(value, beyond, false);
      return {
        rest: rest === LEFT_OUT ? null : rest,
        places: placesOf(value, beyond, []),
        placeOf: (path) => placeBefore(value, beyond, path),
      };
    },
  };
}
