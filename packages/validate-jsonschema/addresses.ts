import { correctLinkAddress, LINK_ADDRESS_PARTS, type CorrectedValue, type LinkAddressPart } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { pointerTo, type CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { ADDRESS_MARK } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { schemaWalk, type Judge, type ValuePath } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { matchesPattern } from "./patterns.ts";
import { isNode } from "./pointer.ts";

const isPart = (value: unknown): value is LinkAddressPart => LINK_ADDRESS_PARTS.some((part) => part === value);

const markedIn = (schema: SchemaNode) => schemaWalk(schema, matchesPattern).nodes().filter(({ node }) => ADDRESS_MARK.marks(node));

export const marksAddresses = (schema: SchemaNode): boolean => markedIn(schema).length > 0;

export function checkAddressParts(schema: SchemaNode): void {
  const wrong = markedIn(schema).find(({ node }) => !isPart(node[ADDRESS_MARK.name]));
  if (wrong !== undefined) {
    const [last, ...rest] = [...LINK_ADDRESS_PARTS].reverse().map((part) => `"${part}"`);
    throw new Error(`${ADDRESS_MARK.name} at ${wrong.place} is ${JSON.stringify(wrong.node[ADDRESS_MARK.name])}, which names no part of an address, so nothing there would be corrected; give it ${rest.reverse().join(", ")} or ${last}`);
  }
}

function partOf(judges: readonly Judge[]): LinkAddressPart | undefined {
  return judges.flatMap((judge) => judge.map((node) => node[ADDRESS_MARK.name])).find(isPart);
}

function valueAt(value: unknown, path: ValuePath): unknown {
  return path.reduce((inside: unknown, key) => boundaryCast<Record<string | number, unknown>>(inside, "json")[key], value);
}

function replaced(value: unknown, path: ValuePath, by: (old: unknown) => unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return by(value);
  if (Array.isArray(value)) return value.map((entry: unknown, i) => (i === key ? replaced(entry, rest, by) : entry));
  return Object.fromEntries(Object.entries(boundaryCast<Record<string, unknown>>(value, "json")).map(([name, member]) => [name, name === key ? replaced(member, rest, by) : member]));
}

function without(object: unknown, members: ReadonlySet<string>): unknown {
  const kept = Object.entries(boundaryCast<Record<string, unknown>>(object, "json")).filter(([name]) => !members.has(name));
  return kept.every(([name]) => name === "type") ? null : Object.fromEntries(kept);
}

/**
 * `value`, the payload field `field`, with every address the schema marks corrected, and what was changed. A member of an
 * object whose address is empty is left out; an object of which nothing but `type` then stays is `null`.
 */
export function correctAddresses(schema: SchemaNode, field: string, value: unknown): { value: unknown; corrected: CorrectedAt[] } {
  const corrected = new Map<string, CorrectedAt>();
  const emptied = new Map<string, { parent: ValuePath; members: Set<string> }>();
  let current = schemaWalk(schema, matchesPattern).mapStrings(value, (text, judges, path) => {
    const part = partOf(judges);
    if (part === undefined) return text;
    const found: CorrectedValue = correctLinkAddress(text, part);
    const at = pointerTo(field, ...path);
    if (found.changes.length > 0) corrected.set(at, { path: at, ...found });
    const name = path.at(-1);
    if (found.value === "" && typeof name === "string") {
      const parent = path.slice(0, -1);
      const key = pointerTo(...parent);
      const entry = emptied.get(key) ?? { parent, members: new Set<string>() };
      emptied.set(key, { parent, members: entry.members.add(name) });
    }
    return found.value;
  });
  if (corrected.size === 0 && emptied.size === 0) return { value, corrected: [] };
  for (const { parent, members } of [...emptied.values()].sort((a, b) => b.parent.length - a.parent.length)) {
    if (!isNode(valueAt(current, parent))) continue;
    current = replaced(current, parent, (object) => without(object, members));
  }
  return { value: current, corrected: [...corrected.values()] };
}
