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
  path: () => ValuePath;
  kind: "id" | "link";
}

interface Place {
  key: string | number;
  parent: Place | null;
}

function pathOf(place: Place | null): ValuePath {
  const path: (string | number)[] = [];
  for (let at = place; at !== null; at = at.parent) path.push(at.key);
  return path.reverse();
}

function linkPositions(whole: unknown, out: Position[]): void {
  const containers: (unknown[] | Record<string, unknown>)[] = [];
  const keys: (string[] | null)[] = [];
  const next: number[] = [];
  const places: (Place | null | undefined)[] = [];
  const memberKey = (level: number): string | number => {
    const index = (next[level] ?? 1) - 1;
    return keys[level]?.[index] ?? index;
  };
  const here = (): Place | null => {
    for (let level = 0; level < containers.length; level++) {
      if (places[level] === undefined)
        places[level] = level === 0 ? null : { key: memberKey(level - 1), parent: places[level - 1] ?? null };
    }
    const top = containers.length - 1;
    return top < 0 ? null : { key: memberKey(top), parent: places[top] ?? null };
  };
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (!value.includes("kestrel:")) return;
      let place: Place | null | undefined;
      for (const m of value.matchAll(INTERNAL_REF)) {
        const found = (place = place === undefined ? here() : place);
        out.push({ target: m[1] ?? "", id: m[2] ?? "", path: () => pathOf(found), kind: "link" });
      }
      return;
    }
    if (!Array.isArray(value) && !isRecord(value)) return;
    if (
      isRecord(value) &&
      value.type === "internal" &&
      typeof value.collection === "string" &&
      typeof value.id === "string"
    ) {
      const found = here();
      out.push({ target: value.collection, id: value.id, path: () => [...pathOf(found), "id"], kind: "id" });
    }
    containers.push(value);
    keys.push(Array.isArray(value) ? null : Object.keys(value));
    next.push(0);
    places.push(undefined);
  };
  visit(whole);
  while (containers.length > 0) {
    const top = containers.length - 1;
    const container = containers[top] ?? [];
    const names = keys[top];
    const index = next[top] ?? 0;
    if (index >= (names?.length ?? (Array.isArray(container) ? container.length : 0))) {
      containers.pop();
      keys.pop();
      next.pop();
      places.pop();
      continue;
    }
    next[top] = index + 1;
    visit(Array.isArray(container) ? container[index] : container[names?.[index] ?? ""]);
  }
}

function positions(def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined): Position[] {
  const out: Position[] = [];
  if (def.type === "ref") {
    if (typeof value === "string" && value !== "")
      out.push({ target: def.to ?? "", id: value, path: () => [], kind: "id" });
  } else if (def.type === "json" || def.type === "richtext") {
    linkPositions(value, out);
    if (schema !== undefined)
      for (const { target, id, path } of schemaRefPositions(schema, value))
        out.push({ target, id, path: () => path, kind: "id" });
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

function deduped(found: readonly Position[]): FieldRef[] {
  const seen = new Set<string>();
  const out: FieldRef[] = [];
  for (const { target, id } of found) {
    const key = `${target}\u0000${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ target, id });
  }
  return out;
}

function rewritten(value: unknown, found: readonly Position[], lookup: Lookup): unknown {
  const changes = new Map<string, { path: ValuePath; next: unknown }>();
  for (const position of found) {
    const path = position.path();
    const key = JSON.stringify(path);
    if (position.kind === "id") {
      const next = lookup(position.target, position.id);
      if (next !== undefined && changes.get(key)?.next === undefined) changes.set(key, { path, next });
      continue;
    }
    const original = at(value, path);
    if (changes.has(key) || typeof original !== "string") continue;
    const next = original.replace(INTERNAL_REF, (link, type: string, id: string) => {
      const replaced = lookup(type, id);
      return replaced === undefined ? link : `kestrel:${type}:${replaced}`;
    });
    changes.set(key, { path, next: next === original ? undefined : next });
  }
  const rewrites = [...changes.values()].filter(({ next }) => next !== undefined);
  if (rewrites.length === 0) return value;
  let out: unknown = structuredClone(value);
  for (const { path, next } of rewrites) out = setAt(out, path, next);
  return out;
}

/**
 * The one walk over the reference positions of a field value, shared by indexing and rewriting: a `ref` field's
 * value, every `kestrel:<type>:<id>` link in a `richtext` field, and inside a `json` field every such string, every `{ type: "internal", collection, id }`
 * object and, with a schema, every id at a position marked `x-kestrel-ref`.
 */
export const fieldWalk = {
  /** The references of one field value in walk order, deduped by target and id: links and link objects first, then marked positions. */
  refs(def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined): FieldRef[] {
    return deduped(positions(def, value, schema));
  },

  /** The field value with every reference at a position of `refs` that `lookup` names a new id for rewritten, each read from the input, which is never changed; `value` itself where nothing is rewritten. */
  rewrite(def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined, lookup: Lookup): unknown {
    return rewritten(value, positions(def, value, schema), lookup);
  },

  /** What {@link fieldWalk.refs} and {@link fieldWalk.rewrite} answer, from one walk over the value. */
  remap(
    def: FieldDefinition,
    value: unknown,
    schema: Record<string, unknown> | undefined,
    lookup: Lookup,
  ): { refs: FieldRef[]; value: unknown } {
    const found = positions(def, value, schema);
    return { refs: deduped(found), value: rewritten(value, found, lookup) };
  },
};
