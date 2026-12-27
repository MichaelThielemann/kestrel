import { typeTag } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import type { ErrorObject } from "ajv/dist/2020.js";
import { isNode, targetOf, type Node } from "./pointer.ts";

export const CHOICE_KEYWORD = "x-kestrel-choice";

const NEGATING = ["not", "contains", "propertyNames"];

/** The options of a choice: an `enum` of single values. */
export function isChoice(values: unknown): values is unknown[] {
  return (
    Array.isArray(values) &&
    values.every((value) => value === null || ["string", "number", "boolean"].includes(typeof value))
  );
}

/** The JSON types of the options of a choice. */
export function typesOfChoice(values: readonly unknown[]): string[] {
  return [...new Set(values.map((value) => (value === null ? "null" : typeof value)))];
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const typesOf = (node: Node): string[] | undefined => {
  if (typeof node.type === "string") return [node.type];
  if (Array.isArray(node.type)) return node.type.map(String);
  return isChoice(node.enum) ? typesOfChoice(node.enum) : undefined;
};

function together(root: Node, node: unknown, seen = new Set<unknown>()): Node[] {
  if (!isNode(node) || Array.isArray(node) || seen.has(node)) return [];
  seen.add(node);
  const ref = typeof node.$ref === "string" ? targetOf(root, node.$ref) : undefined;
  return [node, ...together(root, ref, seen), ...list(node.allOf).flatMap((part) => together(root, part, seen))];
}

const NOTES = ["title", "description", "default", "examples", "$comment", "$schema", "$id", "$defs", "definitions"];
const onlyHas = (node: Node, keys: readonly string[]): boolean =>
  Object.keys(node).every((key) => keys.includes(key) || NOTES.includes(key));
const isOptions = (node: unknown): node is Node =>
  isNode(node) && isChoice(node.enum) && onlyHas(node, ["type", "enum", CHOICE_KEYWORD]);

/**
 * The options of a field that is a choice as a whole, a list of choices included, alone or beside `null`: nothing else
 * can be told apart there, so it needs no mark.
 */
export function unmarkedChoices(root: Node): Node[] {
  const whole = (node: unknown): Node[] => {
    if (isOptions(node)) return [node];
    if (!isNode(node) || !onlyHas(node, ["type", "items", "minItems", "maxItems", "uniqueItems"])) return [];
    return isOptions(node.items) ? [node.items] : [];
  };
  const union = root.anyOf ?? root.oneOf;
  if (union === undefined) return whole(root);
  const filled = list(union).filter((branch) => !(isNode(branch) && branch.type === "null"));
  return onlyHas(root, ["anyOf", "oneOf"]) &&
    !(root.anyOf !== undefined && root.oneOf !== undefined) &&
    filled.length === 1
    ? whole(filled[0])
    : [];
}

const LIST_KEYWORDS = ["allOf", "anyOf", "oneOf", "prefixItems"];
const NAME_KEYWORDS = ["properties", "patternProperties", "dependentSchemas", "dependencies", "$defs", "definitions"];
const ONE_SCHEMA = [
  "items",
  "additionalProperties",
  "unevaluatedItems",
  "unevaluatedProperties",
  "if",
  "then",
  "else",
  "not",
  "contains",
  "propertyNames",
  "contentSchema",
  "x-kestrel-filled-unless",
];

const referred = (root: Node, node: Node): unknown =>
  typeof node.$ref !== "string" ? undefined : node.$ref === "#" ? root : targetOf(root, node.$ref);

function schemasIn(root: Node, node: Node, place: string): Array<[string, unknown, string]> {
  const found: Array<[string, unknown, string]> = [];
  for (const [key, part] of Object.entries(node)) {
    if (LIST_KEYWORDS.includes(key))
      list(part).forEach((schema, index) => found.push([key, schema, `${place}/${key}/${index}`]));
    else if (NAME_KEYWORDS.includes(key) && isNode(part))
      for (const [name, schema] of Object.entries(part)) found.push([key, schema, `${place}/${key}/${name}`]);
    else if (ONE_SCHEMA.includes(key)) found.push([key, part, `${place}/${key}`]);
  }
  const target = referred(root, node);
  if (target !== undefined) found.push(["$ref", target, String(node.$ref)]);
  return found;
}

function holdsAnywhere(
  root: Node,
  schema: unknown,
  holds: (node: Node) => boolean,
  seen = new Set<unknown>(),
): boolean {
  if (!isNode(schema) || seen.has(schema)) return false;
  seen.add(schema);
  return holds(schema) || schemasIn(root, schema, "").some(([, inner]) => holdsAnywhere(root, inner, holds, seen));
}

function mixedBranches(root: Node, node: Node, union: "anyOf" | "oneOf", holds: (node: Node) => boolean): Node[] {
  if (
    union === "anyOf" &&
    list(node[union]).some((branch) => branch === true || (isNode(branch) && Object.keys(branch).length === 0))
  )
    return [];
  const filled = list(node[union]).filter((branch): branch is Node => isNode(branch) && branch.type !== "null");
  if (filled.length < 2) return [];
  const tags = filled.map((branch) =>
    together(root, branch)
      .map(typeTag)
      .find((tag) => tag !== undefined),
  );
  if (union === "oneOf" && !tags.includes(undefined) && new Set(tags).size === tags.length) return [];
  const isApart = filled.every((one) => filled.every((other) => one === other || areApart(root, one, other)));
  return isApart || !filled.some((branch) => holdsAnywhere(root, branch, holds)) ? [] : filled;
}

/** The unions of `root`, outside of conditions, whose branches nothing else tells apart and one of which `holds`. */
export function mixedUnions(root: Node, holds: (node: Node) => boolean): Array<{ place: string; branches: Node[] }> {
  const found: Array<{ place: string; branches: Node[] }> = [];
  const visited = new Set<unknown>();
  const visit = (node: unknown, place: string): void => {
    if (!isNode(node) || visited.has(node)) return;
    visited.add(node);
    for (const union of ["anyOf", "oneOf"] as const) {
      const branches = mixedBranches(root, node, union, holds);
      if (branches.length > 0) found.push({ place: `${place}/${union}`, branches });
    }
    for (const [key, schema, at] of schemasIn(root, node, place))
      if (key !== "if" && !NEGATING.includes(key)) visit(schema, at);
  };
  visit(root, "#");
  return found;
}

function fixedMembers(root: Node, branch: Node): Map<string, unknown[]> {
  const fixed = new Map<string, unknown[]>();
  const parts = together(root, branch);
  const required = new Set(parts.flatMap((part) => list(part.required)));
  for (const { properties } of parts) {
    if (!isNode(properties)) continue;
    for (const [name, member] of Object.entries(properties)) {
      if (!required.has(name)) continue;
      for (const part of together(root, member)) {
        if (part[CHOICE_KEYWORD] !== undefined) continue;
        if (part.const !== undefined) fixed.set(name, [part.const]);
        else if (isChoice(part.enum)) fixed.set(name, part.enum);
      }
    }
  }
  return fixed;
}

interface Traits {
  kinds: string[] | undefined;
  fixed: Map<string, unknown[]>;
}

const known = new WeakMap<Node, Traits>();

function traitsOf(root: Node, branch: Node): Traits {
  const found = known.get(branch) ?? {
    kinds: together(root, branch)
      .map(typesOf)
      .find((types) => types !== undefined),
    fixed: fixedMembers(root, branch),
  };
  known.set(branch, found);
  return found;
}

function areApart(root: Node, one: Node, other: Node): boolean {
  const [first, second] = [traitsOf(root, one), traitsOf(root, other)];
  if (
    first.kinds !== undefined &&
    second.kinds !== undefined &&
    !first.kinds.some((type) => second.kinds?.includes(type))
  )
    return true;
  return [...first.fixed].some(
    ([name, values]) => second.fixed.has(name) && !values.some((value) => second.fixed.get(name)?.includes(value)),
  );
}

function markInside(root: Node, node: unknown, place: string, seen = new Set<unknown>()): string | undefined {
  if (!isNode(node) || seen.has(node)) return undefined;
  seen.add(node);
  if (node[CHOICE_KEYWORD] !== undefined) return place;
  for (const [, schema, at] of schemasIn(root, node, place)) {
    const found = markInside(root, schema, at, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Throws for a `x-kestrel-choice` that is not `true` beside an `enum` of single values, or that stands where the value
 * also decides which part of the schema applies: under `if`, `not`, `contains` or `propertyNames`, or in one of two
 * branches of a union a value can match both of.
 */
export function checkChoiceMarks(root: Node): void {
  const visited = new Set<string>();
  const visit = (node: unknown, place: string, decides: boolean): void => {
    if (!isNode(node) || visited.has(`${decides}${place}`)) return;
    visited.add(`${decides}${place}`);
    const mark = node[CHOICE_KEYWORD];
    if (mark !== undefined) {
      if (mark !== true || !isChoice(node.enum))
        throw new Error(
          `${CHOICE_KEYWORD} at ${place} must be true and stand beside an enum of single values; write it that way or remove it`,
        );
      if (decides)
        throw new Error(
          `${CHOICE_KEYWORD} at ${place} stands where its value decides which rule applies; remove the mark`,
        );
    }
    for (const union of ["anyOf", "oneOf"]) {
      const branches = list(node[union]);
      for (const [index, branch] of branches.entries()) {
        const at = markInside(root, branch, `${place}/${union}/${index}`);
        if (at === undefined || !isNode(branch)) continue;
        if (
          branches.some(
            (other) => other !== branch && isNode(other) && other.type !== "null" && !areApart(root, branch, other),
          )
        ) {
          throw new Error(
            `${CHOICE_KEYWORD} at ${at} tells the alternatives of ${place}/${union} apart, or stands in one a value can match beside another; remove the mark, or tell them apart by a const under a member they require`,
          );
        }
      }
    }
    for (const [key, schema, at] of schemasIn(root, node, place))
      visit(schema, at, decides || key === "if" || NEGATING.includes(key));
  };
  visit(root, "#", false);
}

const BESIDE = ["$ref", "allOf", "anyOf", "oneOf", "if", "then", "else", "not", "dependentSchemas", "dependencies"];
const MAY_NAME_TYPE = ["patternProperties", "additionalProperties", "unevaluatedProperties"];

function mayOfferTypes(root: Node): boolean {
  const seen = { type: new Set<unknown>(), other: new Set<unknown>() };
  const visit = (node: unknown, isType: boolean): boolean => {
    const visited = isType ? seen.type : seen.other;
    if (!isNode(node) || visited.has(node)) return false;
    visited.add(node);
    if (isType && node[CHOICE_KEYWORD] !== undefined) return true;
    const members = isNode(node.properties) ? Object.entries(node.properties) : [];
    return (
      members.some(([name, schema]) => visit(schema, name === "type")) ||
      schemasIn(root, node, "").some(
        ([key, schema]) =>
          key !== "properties" && visit(schema, BESIDE.includes(key) ? isType : MAY_NAME_TYPE.includes(key)),
      )
    );
  };
  return visit(root, false);
}

function readsTypeAlone(condition: unknown): boolean {
  if (!isNode(condition) || !onlyHas(condition, ["properties", "required"]) || !isNode(condition.properties))
    return false;
  const { type, ...others } = condition.properties;
  return (
    isNode(type) &&
    typeof type.const === "string" &&
    onlyHas(type, ["const"]) &&
    Object.keys(others).length === 0 &&
    list(condition.required).every((name) => name === "type")
  );
}

/**
 * The place of the first part of `root` that is not proven to leave the choices free: an `if` whose `then` or `else`, or a
 * `dependentSchemas` or `dependencies` whose schema, asks more than `asksNothing` allows, a `not` outside an `if`, a
 * union a `pattern` helps to tell apart, and a `$ref` that cannot be followed. An `if` that asks for the `const` of `type`
 * alone leaves them free where no `type` is a choice itself. `undefined` where there is none, or `root` marks no choice.
 */
export function conditionOnChoices(root: Node, asksNothing: (schema: unknown) => boolean): string | undefined {
  let isMarked = false;
  let found: string | undefined;
  const isTypeOffered = mayOfferTypes(root);
  const visited = new Set<unknown>();
  const visit = (node: unknown, place: string): void => {
    if (!isNode(node) || visited.has(node)) return;
    visited.add(node);
    isMarked ||= node[CHOICE_KEYWORD] !== undefined;
    const dependent = ["dependentSchemas", "dependencies"].filter((key) => {
      const named = node[key];
      return isNode(named) && !Object.values(named).every((schema) => Array.isArray(schema) || asksNothing(schema));
    });
    const [unproven] = [
      ...(node.if !== undefined &&
      !(asksNothing(node.then) && asksNothing(node.else)) &&
      (isTypeOffered || !readsTypeAlone(node.if))
        ? ["if"]
        : []),
      ...(node.not !== undefined ? ["not"] : []),
      ...dependent,
      ...(["anyOf", "oneOf"] as const).filter(
        (union) => mixedBranches(root, node, union, (part) => part.pattern !== undefined).length > 0,
      ),
      ...[
        node.$ref !== undefined && referred(root, node) === undefined ? "$ref" : "",
        node.$dynamicRef !== undefined ? "$dynamicRef" : "",
      ].filter((key) => key !== ""),
    ];
    if (unproven !== undefined) found ??= `${place}/${unproven}`;
    for (const [key, schema, at] of schemasIn(root, node, place))
      if (key !== "if" && key !== "x-kestrel-filled-unless") visit(schema, at);
  };
  visit(root, "#");
  return isMarked ? found : undefined;
}

/** The nodes of `root` whose `enum` is the options of an input, which a stored value is not held to. */
export function choiceNodes(root: Node, honoursMarks: boolean): ReadonlySet<unknown> {
  const found = new Set<unknown>(unmarkedChoices(root));
  const seen = new Set<unknown>();
  const visit = (node: unknown): void => {
    if (!isNode(node) || seen.has(node)) return;
    seen.add(node);
    if (node[CHOICE_KEYWORD] === true) found.add(node);
    for (const [, schema] of schemasIn(root, node, "")) visit(schema);
  };
  if (honoursMarks) visit(root);
  return found;
}

/** Whether `error` says that a value is none of the options of its choice, which a restore lets pass. `isWhole` says that the field itself is one, see {@link unmarkedChoices}. */
export function isUnoffered(error: ErrorObject, isWhole: boolean): boolean {
  if (
    error.keyword !== "enum" ||
    error.propertyName !== undefined ||
    !(isWhole || (isNode(error.parentSchema) && error.parentSchema[CHOICE_KEYWORD] === true))
  )
    return false;
  const allowed = (error.params as { allowedValues?: unknown }).allowedValues;
  return isChoice(allowed) && typesOfChoice(allowed).includes(error.data === null ? "null" : typeof error.data);
}

/** Where a value holds what its choice does not offer, taken from the `errors` of its validation, as JSON Pointers into it. */
export function unofferedOf(errors: readonly ErrorObject[], isWhole: boolean): string[] {
  return [...new Set(errors.filter((error) => isUnoffered(error, isWhole)).map(({ instancePath }) => instancePath))];
}
