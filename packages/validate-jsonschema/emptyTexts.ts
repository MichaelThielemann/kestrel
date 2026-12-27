import { declaresType, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { schemaWalk, UNKNOWN_READER, type StringVisit } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { matchesPattern } from "./patterns.ts";
import { undeclaredPaths } from "./undeclared.ts";

const isMarked = (node: SchemaNode): boolean =>
  Object.hasOwn(node, "enum") ||
  Object.hasOwn(node, "const") ||
  Object.hasOwn(node, "x-kestrel-ref") ||
  (node.format !== undefined && node.format !== "html");

const holdsEmptyText = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null) return value === "";
  if (Array.isArray(value)) return value.some(holdsEmptyText);
  for (const key in value) if (Object.hasOwn(value, key) && holdsEmptyText(Reflect.get(value, key))) return true;
  return false;
};

/** Checks one value against a part of a schema, `null` for a part that does not compile. */
export type PartCheck = (part: SchemaNode) => ((value: unknown) => boolean) | null;

const telling = new WeakMap<SchemaNode, boolean>();

function tells(reader: SchemaNode, checkOf: PartCheck): boolean {
  const known = telling.get(reader);
  if (known !== undefined) return known;
  const check = reader === UNKNOWN_READER ? null : checkOf(reader);
  const answer = check === null || check("") !== check(null);
  telling.set(reader, answer);
  return answer;
}

function replaced(schema: SchemaNode, value: unknown, checkOf: PartCheck, isStored: boolean): unknown {
  let isChanged = false;
  const isUndeclared = undeclaredPaths(schema, value);
  const visit: StringVisit = (text, judges, path, mayBeNull, readers) => {
    if (text !== "") return text;
    const nodes = judges.flat();
    const isText =
      nodes.some(({ type }) => type !== undefined) &&
      nodes.every((node) => (node.type === undefined || declaresType(node, "")) && !isMarked(node));
    if (!isText || !mayBeNull() || readers().some((reader) => tells(reader, checkOf)) || isUndeclared(path))
      return text;
    isChanged = true;
    return null;
  };
  const after = schemaWalk(schema, matchesPattern).mapStrings(value, visit, isStored);
  return isChanged ? after : value;
}

/**
 * `value` with `null` for each empty text inside it: a string where `schema` declares one that may be `null`, without
 * `enum`, `const`, `x-kestrel-ref` or a `format` other than `html`. The schemas that judge a string are those `mapStrings`
 * of `kestrel-contracts/helpers/schema-walk` finds; where one of them refuses `null`, as when the branches of a union the
 * value can match disagree, the text stays. So does one that a condition of the schema around it, such as an `if` or
 * `x-kestrel-filled-unless`, tells from `null`, or reads in a way `checkOf` cannot say. One that no longer fits the schema
 * is read in every branch it may have been saved for. A text in a part `schema` does not declare stays, since only the schemas
 * of its neighbours could say what it is. A value that passes `isValid`, or `isRestorable` as one the trash
 * brings back, and would not any more is answered as it is. Answers the same value when there is nothing to replace.
 * `schema` must not change any more.
 */
export function nullForEmptyTexts(
  schema: SchemaNode,
  value: unknown,
  isValid: (value: unknown) => boolean,
  isRestorable: (value: unknown) => boolean,
  checkOf: PartCheck,
): unknown {
  if (value === "" || !holdsEmptyText(value)) return value;
  const after = replaced(schema, value, checkOf, false);
  if (after === value || isValid(after)) return after;
  if (isValid(value)) return value;
  const read = replaced(schema, value, checkOf, true);
  return isRestorable(read) || !isRestorable(value) ? read : value;
}
