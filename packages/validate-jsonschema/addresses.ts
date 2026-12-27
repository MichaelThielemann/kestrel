import { isDeepStrictEqual } from "node:util";
import {
  correctLinkAddress,
  LINK_ADDRESS_PARTS,
  type CorrectedValue,
  type LinkAddressPart,
} from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { pointerTo, type CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { ADDRESS_MARK } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { schemaWalk, type Judge, type ValuePath } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { matchesPattern } from "./patterns.ts";
import { undeclaredPaths } from "./undeclared.ts";

const isPart = (value: unknown): value is LinkAddressPart => LINK_ADDRESS_PARTS.some((part) => part === value);

const markedIn = (schema: SchemaNode) =>
  schemaWalk(schema, matchesPattern)
    .nodes()
    .filter(({ node }) => ADDRESS_MARK.marks(node));

export const marksAddresses = (schema: SchemaNode): boolean => markedIn(schema).length > 0;

export function checkAddressParts(schema: SchemaNode): void {
  const wrong = markedIn(schema).find(({ node }) => !isPart(node[ADDRESS_MARK.name]));
  if (wrong !== undefined) {
    const [last, ...rest] = [...LINK_ADDRESS_PARTS].reverse().map((part) => `"${part}"`);
    throw new Error(
      `${ADDRESS_MARK.name} at ${wrong.place} is ${JSON.stringify(wrong.node[ADDRESS_MARK.name])}, which names no part of an address, so nothing there would be corrected; give it ${rest.reverse().join(", ")} or ${last}`,
    );
  }
}

function partOf(judges: readonly Judge[]): LinkAddressPart | undefined {
  return judges.flatMap((judge) => judge.map((node) => node[ADDRESS_MARK.name])).find(isPart);
}

interface Emptied {
  members: Set<string>;
  below: Map<string | number, Emptied>;
}

const nothingEmptied = (): Emptied => ({ members: new Set(), below: new Map() });

function noteEmptied(root: Emptied, path: ValuePath, member: string): void {
  let at = root;
  for (const key of path) {
    const next = at.below.get(key) ?? nothingEmptied();
    at.below.set(key, next);
    at = next;
  }
  at.members.add(member);
}

function rebuilt(value: unknown, { members, below }: Emptied): unknown {
  const inside = (key: string | number, member: unknown): unknown => {
    const next = below.get(key);
    return next === undefined ? member : rebuilt(member, next);
  };
  if (Array.isArray(value)) return value.map((entry: unknown, i) => inside(i, entry));
  const entries = Object.entries(boundaryCast<Record<string, unknown>>(value, "json"));
  const isLink = entries.some(([name]) => name === "type");
  const kept = entries.filter(([name]) => !isLink || !members.has(name));
  if (isLink && members.size > 0 && kept.every(([name]) => name === "type")) return null;
  return Object.fromEntries(kept.map(([name, member]) => [name, inside(name, member)]));
}

/**
 * `value`, the payload field `field`, with every address the schema marks corrected, and what was changed. An address
 * that is empty is left out of its link, an object with a `type`; a link of which nothing but `type` then stays is `null`.
 * With `isRestored` every part the schema does not declare stays as it is.
 */
export function correctAddresses(
  schema: SchemaNode,
  field: string,
  value: unknown,
  isRestored = false,
): { value: unknown; corrected: CorrectedAt[] } {
  const corrected = new Map<string, CorrectedAt>();
  const emptied = nothingEmptied();
  let hasEmptied = false;
  const isUndeclared = undeclaredPaths(schema, value);
  const mapped = schemaWalk(schema, matchesPattern).mapStrings(value, (text, judges, path) => {
    const part = partOf(judges);
    if (part === undefined || (isRestored && isUndeclared(path))) return text;
    const found: CorrectedValue = correctLinkAddress(text, part);
    const at = pointerTo(field, ...path);
    if (found.changes.length > 0) corrected.set(at, { path: at, ...found });
    const name = path.at(-1);
    if (found.value === "" && typeof name === "string") {
      noteEmptied(emptied, path.slice(0, -1), name);
      hasEmptied = true;
    }
    return found.value;
  });
  if (!hasEmptied) return { value: corrected.size === 0 ? value : mapped, corrected: [...corrected.values()] };
  const left = rebuilt(mapped, emptied);
  return { value: isDeepStrictEqual(left, value) ? value : left, corrected: [...corrected.values()] };
}
