import { isNode, targetOf, type Node } from "./pointer.ts";

export const CHOICE_KEYWORD = "x-kestrel-choice";

const FILLED = /^x-kestrel-filled(-unless)?$/;
const NEGATING = ["not", "contains", "propertyNames"];
const SAME_VALUE = /\/(allOf|anyOf|oneOf)\/\d+$|\/(then|else)$/;

/** The options of a choice: an `enum` of single values. */
export function isChoice(values: unknown): values is unknown[] {
  return Array.isArray(values) && values.every((value) => value === null || ["string", "number", "boolean"].includes(typeof value));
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
const onlyHas = (node: Node, keys: readonly string[]): boolean => Object.keys(node).every((key) => keys.includes(key) || NOTES.includes(key));
const isOptions = (node: unknown): node is Node => isNode(node) && isChoice(node.enum) && onlyHas(node, ["type", "enum", CHOICE_KEYWORD]);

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
  return onlyHas(root, ["anyOf", "oneOf"]) && !(root.anyOf !== undefined && root.oneOf !== undefined) && filled.length === 1 ? whole(filled[0]) : [];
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

function areApart(root: Node, one: Node, other: Node): boolean {
  const kinds = (branch: Node) => together(root, branch).map(typesOf).find((types) => types !== undefined);
  const [first, second] = [kinds(one), kinds(other)];
  if (first !== undefined && second !== undefined && !first.some((type) => second.includes(type))) return true;
  const fixed = fixedMembers(root, other);
  return [...fixedMembers(root, one)].some(([name, values]) => fixed.has(name) && !values.some((value) => fixed.get(name)?.includes(value)));
}

function markInside(root: Node, node: unknown, place: string, seen = new Set<unknown>()): string | undefined {
  if (!isNode(node) || seen.has(node)) return undefined;
  seen.add(node);
  if (!Array.isArray(node) && node[CHOICE_KEYWORD] !== undefined) return place;
  if (typeof node.$ref === "string") {
    const found = markInside(root, targetOf(root, node.$ref), node.$ref, seen);
    if (found !== undefined) return found;
  }
  for (const [key, part] of Object.entries(node)) {
    const found = markInside(root, part, `${place}/${key}`, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

function onlyAsksFilled(schema: unknown): boolean {
  if (schema === undefined) return true;
  if (!isNode(schema)) return false;
  return Object.entries(schema).every(([key, part]) => FILLED.test(key) || (key === "properties" && isNode(part) && Object.values(part).every(onlyAsksFilled)));
}

function markRead(root: Node, condition: unknown, nodes: readonly Node[], place: string, seen = new Set<unknown>()): string | undefined {
  if (!isNode(condition) || seen.has(condition)) return undefined;
  seen.add(condition);
  const reading = ["const", "enum", "pattern", "format", "type", "patternProperties", "additionalProperties", "contains"];
  if (reading.some((key) => condition[key] !== undefined)) {
    const own = nodes.find((node) => node[CHOICE_KEYWORD] !== undefined);
    if (own !== undefined) return place;
  }
  for (const part of [...list(condition.allOf), ...list(condition.anyOf), ...list(condition.oneOf), condition.not]) {
    const found = markRead(root, part, nodes, place, seen);
    if (found !== undefined) return found;
  }
  const named = isNode(condition.properties) ? Object.entries(condition.properties) : [];
  const members: Array<[unknown, unknown[], string]> = named.map(([name, asked]) => [asked, nodes.map((node) => (isNode(node.properties) ? node.properties[name] : undefined)), `${place}/properties/${name}`]);
  if (condition.items !== undefined) members.push([condition.items, nodes.map((node) => node.items), `${place}/items`]);
  for (const [asked, held, at] of members) {
    for (const member of held) {
      const found = markInside(root, member, at) ?? markRead(root, asked, together(root, member), at, seen);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Throws for a `x-kestrel-choice` that is not `true` beside an `enum` of single values, or that stands where the value
 * also decides which part of the schema applies: under `if`, `not`, `contains` or `propertyNames`, on a member an `if`
 * reads, or in one of two branches of a union a value can match both of.
 */
export function checkChoiceMarks(root: Node): void {
  const visited = new Set<string>();
  const visit = (node: unknown, place: string, decides: boolean, around: readonly Node[] = []): void => {
    if (!isNode(node) || visited.has(`${decides}${place}`)) return;
    visited.add(`${decides}${place}`);
    if (Array.isArray(node)) {
      node.forEach((part, index) => visit(part, `${place}/${index}`, decides, around));
      return;
    }
    const same = [...(SAME_VALUE.test(place) ? around : []), ...together(root, node)];
    const mark = node[CHOICE_KEYWORD];
    if (mark !== undefined) {
      if (mark !== true || !isChoice(node.enum)) throw new Error(`${CHOICE_KEYWORD} at ${place} must be true and stand beside an enum of single values; write it that way or remove it`);
      if (decides) throw new Error(`${CHOICE_KEYWORD} at ${place} stands where its value decides which rule applies; remove the mark`);
    }
    if (node.if !== undefined && !(onlyAsksFilled(node.then) && onlyAsksFilled(node.else))) {
      const read = markRead(root, node.if, same, place);
      if (read !== undefined) throw new Error(`${CHOICE_KEYWORD} at ${read} marks a value read by the if at ${place}/if; remove the mark, so that a restore judges the value`);
    }
    for (const union of ["anyOf", "oneOf"]) {
      const branches = list(node[union]);
      for (const [index, branch] of branches.entries()) {
        const at = markInside(root, branch, `${place}/${union}/${index}`);
        if (at === undefined || !isNode(branch)) continue;
        if (branches.some((other) => other !== branch && isNode(other) && other.type !== "null" && !areApart(root, branch, other))) {
          throw new Error(`${CHOICE_KEYWORD} at ${at} tells the alternatives of ${place}/${union} apart, or stands in one a value can match beside another; remove the mark, or tell them apart by a const under a member they require`);
        }
      }
    }
    for (const [key, part] of Object.entries(node)) {
      if (key === "const" || key === "enum" || key === "default" || key === "examples") continue;
      visit(part, `${place}/${key}`, decides || key === "if" || NEGATING.includes(key), same);
    }
    if (typeof node.$ref === "string" && decides) visit(targetOf(root, node.$ref), node.$ref, decides);
  };
  visit(root, "#", false);
}

/** The nodes of `root` whose `enum` is the options of an input, which a stored value is not held to. */
export function choiceNodes(root: Node): ReadonlySet<unknown> {
  const found = new Set<unknown>(unmarkedChoices(root));
  const seen = new Set<unknown>();
  const visit = (node: unknown): void => {
    if (!isNode(node) || seen.has(node)) return;
    seen.add(node);
    if (node[CHOICE_KEYWORD] === true) found.add(node);
    Object.values(node).forEach(visit);
  };
  visit(root);
  return found;
}
