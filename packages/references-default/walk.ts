import type { FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { INTERNAL_REF } from "@michaelthielemann/kestrel-contracts/links";
import { schemaRefPositions, type ValuePath } from "./schema-refs.ts";

/** A reference found in one field of a document. */
export interface FieldRef {
  target: string;
  id: string;
}

/** The new id of `<target>:<id>`, or `undefined` to keep it. */
export type Lookup = (target: string, id: string) => string | undefined;

function pathKey(path: ValuePath): string {
  return JSON.stringify(path);
}

function linkRefs(value: unknown, out: FieldRef[]): void {
  if (typeof value === "string") {
    for (const m of value.matchAll(INTERNAL_REF)) out.push({ target: m[1] ?? "", id: m[2] ?? "" });
  } else if (Array.isArray(value)) {
    for (const v of value) linkRefs(v, out);
  } else if (isRecord(value)) {
    if (value.type === "internal" && typeof value.collection === "string" && typeof value.id === "string") out.push({ target: value.collection, id: value.id });
    for (const v of Object.values(value)) linkRefs(v, out);
  }
}

function rewriteValue(value: unknown, path: ValuePath, marked: ReadonlyMap<string, string>, lookup: Lookup): unknown {
  if (typeof value === "string") {
    const target = marked.get(pathKey(path));
    const replaced = target === undefined ? undefined : lookup(target, value);
    if (replaced !== undefined) return replaced;
    return value.replace(INTERNAL_REF, (link, type: string, id: string) => {
      const next = lookup(type, id);
      return next === undefined ? link : `kestrel:${type}:${next}`;
    });
  }
  if (Array.isArray(value)) return value.map((item, index) => rewriteValue(item, [...path, index], marked, lookup));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) out[key] = rewriteValue(child, [...path, key], marked, lookup);
  if (value.type === "internal" && typeof value.collection === "string" && typeof value.id === "string") {
    const next = lookup(value.collection, value.id);
    if (next !== undefined) out.id = next;
  }
  return out;
}

/**
 * The one walk over the reference positions of a field value, shared by indexing and rewriting: a `ref` field's
 * value, and inside a `json` field every `kestrel:<type>:<id>` string, every `{ type: "internal", collection, id }`
 * object and, with a schema, every id at a position marked `x-kestrel-ref`.
 */
export const fieldWalk = {
  /** The references of one field value in walk order, deduped by target and id: links and link objects first, then marked positions. */
  refs(def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined): FieldRef[] {
    const found: FieldRef[] = [];
    if (def.type === "ref") {
      if (typeof value === "string" && value !== "") found.push({ target: def.to ?? "", id: value });
    } else if (def.type === "json") {
      linkRefs(value, found);
      if (schema !== undefined) for (const { target, id } of schemaRefPositions(schema, value)) found.push({ target, id });
    }
    const seen = new Set<string>();
    return found.filter((ref) => {
      const key = `${ref.target}\u0000${ref.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  },

  /** The field value with every reference `lookup` names a new id for rewritten; the input is never changed. */
  rewrite(def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined, lookup: Lookup): unknown {
    if (def.type === "ref") return typeof value === "string" && value !== "" ? (lookup(def.to ?? "", value) ?? value) : value;
    if (def.type !== "json") return value;
    const marked = new Map<string, string>();
    if (schema !== undefined) for (const { target, path } of schemaRefPositions(schema, value)) marked.set(pathKey(path), target);
    return rewriteValue(value, [], marked, lookup);
  },
};
