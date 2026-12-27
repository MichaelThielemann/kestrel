import type { ContentModel } from "../content.ts";

/**
 * The key on a block node that marks the block as hidden: it stays in the stored tree, in revisions and in
 * transfer files, and is left out wherever the tree is delivered. A visible block has no such key.
 */
export const HIDDEN_BLOCK_KEY = "hidden";

/**
 * The JSON Schema of {@link HIDDEN_BLOCK_KEY} in a block node's schema: `true` is its only stored form, so a block
 * that is shown again loses the key instead of storing `false`.
 */
export const HIDDEN_BLOCK_SCHEMA: { readonly const: true } = { const: true };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a block node is hidden: an object whose own {@link HIDDEN_BLOCK_KEY} is exactly `true`. `false`, `"true"` and `1` are not. */
export function isHiddenBlock(node: unknown): boolean {
  return isObject(node) && Object.hasOwn(node, HIDDEN_BLOCK_KEY) && node[HIDDEN_BLOCK_KEY] === true;
}

function visibleParents(nodes: readonly unknown[]): Record<string, unknown>[] {
  const parents: Record<string, unknown>[] = [];
  const open: (readonly unknown[])[] = [nodes];
  for (let list = open.pop(); list !== undefined; list = open.pop()) {
    for (const node of list) {
      if (isHiddenBlock(node) || !isObject(node) || !isObject(node.slots)) continue;
      parents.push(node);
      for (const children of Object.values(node.slots)) if (Array.isArray(children)) open.push(children);
    }
  }
  return parents;
}

/**
 * A block tree (`{ id?, type, props?, slots? }` nodes, where `slots` maps a slot name to an array of nodes) without
 * its hidden nodes: every node {@link isHiddenBlock} answers `true` for is removed together with its whole subtree,
 * at any depth of `slots`. Everything else is kept as it is: a slot whose children are all hidden stays as an empty
 * array, and a value that is not a node, a `slots` that is not an object and a slot that is not an array pass through.
 * The input is never changed; a node whose subtree changed is a copy, every other node is the same object. It needs no
 * call stack of the depth of the tree.
 */
export function omitHiddenBlocks<T>(nodes: readonly T[]): T[] {
  const changedSlots = new Map<unknown, Record<string, unknown>>();
  const visible = <N>(children: readonly N[]): N[] =>
    children
      .filter((node) => !isHiddenBlock(node))
      .map((node) => {
        const slots = changedSlots.get(node);
        return slots === undefined || !isObject(node) ? node : { ...node, slots };
      });
  for (const parent of visibleParents(nodes).reverse()) {
    if (!isObject(parent.slots)) continue;
    const slots: Record<string, unknown> = {};
    let changed = false;
    for (const [name, children] of Object.entries(parent.slots)) {
      const kept = Array.isArray(children) ? visible<unknown>(children) : children;
      if (
        Array.isArray(children) &&
        Array.isArray(kept) &&
        (kept.length !== children.length || kept.some((child, index) => child !== children[index]))
      )
        changed = true;
      slots[name] = kept;
    }
    if (changed) changedSlots.set(parent, slots);
  }
  return visible(nodes);
}

/**
 * A document with {@link omitHiddenBlocks} applied to each named field that holds an array; a field that is missing
 * or holds anything else is kept as it is. The document is never changed: the answer is a copy when a field
 * changed, the same object otherwise.
 */
export function omitHiddenBlocksIn<D extends Record<string, unknown>>(document: D, fields: readonly string[]): D {
  let next = document;
  for (const field of fields) {
    const value = document[field];
    if (!Array.isArray(value)) continue;
    const kept = omitHiddenBlocks(value);
    if (kept.length === value.length && kept.every((node, index) => node === value[index])) continue;
    next = { ...next, [field]: kept };
  }
  return next;
}

/**
 * Why `field` of `type` cannot hold a block tree in `model`: the model has no such type, the type has no such field, or
 * the field is not of type `json`. `null` when it is a `json` field.
 */
export function blockFieldProblem(model: ContentModel, type: string, field: string): string | null {
  const fields = Object.hasOwn(model.types, type) ? model.types[type]?.fields : undefined;
  if (fields === undefined) return `the content model has no type "${type}"`;
  const definition = Object.hasOwn(fields, field) ? fields[field] : undefined;
  if (definition === undefined) return `"${type}" has no field "${field}"`;
  return (typeof definition === "string" ? definition : definition.type) === "json"
    ? null
    : `"${type}.${field}" is not a json field`;
}

/**
 * How many hidden blocks a block tree holds: every node {@link isHiddenBlock} answers `true` for that has no hidden
 * ancestor, at any depth of `slots`. These are the nodes {@link omitHiddenBlocks} removes; the nodes inside a removed
 * subtree are not counted again.
 */
export function countHiddenBlocks(nodes: readonly unknown[]): number {
  let count = 0;
  for (const node of nodes) {
    if (isHiddenBlock(node)) count++;
    else if (isObject(node) && isObject(node.slots))
      for (const children of Object.values(node.slots))
        if (Array.isArray(children)) count += countHiddenBlocks(children);
  }
  return count;
}

/** The named fields of a document that hold hidden blocks, in the order named, each with its {@link countHiddenBlocks}; a field without any, or that holds no array, is left out. */
export function hiddenBlockCounts(
  document: Record<string, unknown>,
  fields: readonly string[],
): Array<{ field: string; count: number }> {
  const counts: Array<{ field: string; count: number }> = [];
  for (const field of new Set(fields)) {
    const value = Object.hasOwn(document, field) ? document[field] : undefined;
    const count = Array.isArray(value) ? countHiddenBlocks(value) : 0;
    if (count > 0) counts.push({ field, count });
  }
  return counts;
}

/** The name of the step that leaves hidden blocks out of a read; its argument is `<type>?field=<name>[,<name>…]`. */
export const OMIT_HIDDEN_BLOCKS_STEP = "site.omitHiddenBlocks";

/**
 * Reads the argument of {@link OMIT_HIDDEN_BLOCKS_STEP}, `<type>?field=<name>[,<name>…]`: the type and the named fields,
 * each once, in order. Answers why instead when a key other than `field` is given, `field` is given more than once, or
 * a name is empty. Whether the fields exist and are `json` is {@link blockFieldProblem}'s question.
 */
export function hiddenBlockArgument(
  arg: string,
): { ok: true; type: string; fields: string[] } | { ok: false; problem: string } {
  const query = arg.indexOf("?");
  const type = query < 0 ? arg : arg.slice(0, query);
  const params = new URLSearchParams(query < 0 ? "" : arg.slice(query + 1));
  const unknown = [...new Set([...params.keys()].filter((key) => key !== "field"))];
  if (unknown.length > 0)
    return {
      ok: false,
      problem: `unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}; the step takes only field`,
    };
  const given = params.getAll("field");
  if (given.length > 1)
    return { ok: false, problem: "field is given more than once; name every field in one, separated by commas" };
  const named = (given[0] ?? "").split(",").map((name) => name.trim());
  if (named.some((name) => name === ""))
    return { ok: false, problem: `field must name one or more json fields of "${type}", separated by commas` };
  return { ok: true, type, fields: [...new Set(named)] };
}
