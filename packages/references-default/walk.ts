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

interface Position extends FieldRef {
  path: ValuePath;
  kind: "id" | "link";
}

function linkPositions(value: unknown, path: ValuePath, out: Position[]): void {
  if (typeof value === "string") {
    for (const m of value.matchAll(INTERNAL_REF)) out.push({ target: m[1] ?? "", id: m[2] ?? "", path, kind: "link" });
  } else if (Array.isArray(value)) {
    for (const [index, v] of value.entries()) linkPositions(v, [...path, index], out);
  } else if (isRecord(value)) {
    if (value.type === "internal" && typeof value.collection === "string" && typeof value.id === "string") out.push({ target: value.collection, id: value.id, path: [...path, "id"], kind: "id" });
    for (const [key, v] of Object.entries(value)) linkPositions(v, [...path, key], out);
  }
}

function positions(def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined): Position[] {
  const out: Position[] = [];
  if (def.type === "ref") {
    if (typeof value === "string" && value !== "") out.push({ target: def.to ?? "", id: value, path: [], kind: "id" });
  } else if (def.type === "json" || def.type === "richtext") {
    linkPositions(value, [], out);
    if (schema !== undefined) for (const { target, id, path } of schemaRefPositions(schema, value)) out.push({ target, id, path, kind: "id" });
  }
  return out;
}

function at(root: unknown, path: ValuePath): unknown {
  let node = root;
  for (const key of path) node = isRecord(node) || Array.isArray(node) ? Reflect.get(node, key) : undefined;
  return node;
}

function setAt(root: unknown, path: ValuePath, value: unknown): unknown {
  if (path.length === 0) return value;
  const parent = at(root, path.slice(0, -1));
  const key = path[path.length - 1];
  if ((isRecord(parent) || Array.isArray(parent)) && key !== undefined) Reflect.set(parent, key, value);
  return root;
}

/**
 * The one walk over the reference positions of a field value, shared by indexing and rewriting: a `ref` field's
 * value, every `kestrel:<type>:<id>` link in a `richtext` field, and inside a `json` field every such string, every `{ type: "internal", collection, id }`
 * object and, with a schema, every id at a position marked `x-kestrel-ref`.
 */
export const fieldWalk = {
  /** The references of one field value in walk order, deduped by target and id: links and link objects first, then marked positions. */
  refs(def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined): FieldRef[] {
    const seen = new Set<string>();
    const out: FieldRef[] = [];
    for (const { target, id } of positions(def, value, schema)) {
      const key = `${target}\u0000${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ target, id });
    }
    return out;
  },

  /** The field value with every reference at a position of `refs` that `lookup` names a new id for rewritten, each read from the input, which is never changed. */
  rewrite(def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined, lookup: Lookup): unknown {
    const changes = new Map<string, { path: ValuePath; next: unknown }>();
    for (const position of positions(def, value, schema)) {
      const key = JSON.stringify(position.path);
      if (position.kind === "id") {
        const next = lookup(position.target, position.id);
        if (next !== undefined && changes.get(key)?.next === undefined) changes.set(key, { path: position.path, next });
        continue;
      }
      const original = at(value, position.path);
      if (changes.has(key) || typeof original !== "string") continue;
      const next = original.replace(INTERNAL_REF, (link, type: string, id: string) => {
        const replaced = lookup(type, id);
        return replaced === undefined ? link : `kestrel:${type}:${replaced}`;
      });
      changes.set(key, { path: position.path, next: next === original ? undefined : next });
    }
    let out: unknown = structuredClone(value);
    for (const { path, next } of changes.values()) if (next !== undefined) out = setAt(out, path, next);
    return out;
  },
};
