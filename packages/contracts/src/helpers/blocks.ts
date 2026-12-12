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

function withVisibleSlots<T>(node: T): T {
  if (!isObject(node) || !isObject(node.slots)) return node;
  let changed = false;
  const slots: Record<string, unknown> = {};
  for (const [name, children] of Object.entries(node.slots)) {
    if (!Array.isArray(children)) {
      slots[name] = children;
      continue;
    }
    const kept = omitHiddenBlocks(children);
    if (kept.length !== children.length || kept.some((child, index) => child !== children[index])) changed = true;
    slots[name] = kept;
  }
  return changed ? { ...node, slots } : node;
}

/**
 * A block tree (`{ id?, type, props?, slots? }` nodes, where `slots` maps a slot name to an array of nodes) without
 * its hidden nodes: every node {@link isHiddenBlock} answers `true` for is removed together with its whole subtree,
 * at any depth of `slots`. Everything else is kept as it is: a slot whose children are all hidden stays as an empty
 * array, and a value that is not a node, a `slots` that is not an object and a slot that is not an array pass through.
 * The input is never changed; a node whose subtree changed is a copy, every other node is the same object.
 */
export function omitHiddenBlocks<T>(nodes: readonly T[]): T[] {
  return nodes.filter((node) => !isHiddenBlock(node)).map(withVisibleSlots);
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
  return (typeof definition === "string" ? definition : definition.type) === "json" ? null : `"${type}.${field}" is not a json field`;
}
