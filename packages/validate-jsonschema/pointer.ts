export type Node = Record<string, unknown>;

export function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null;
}

export function unescapePointer(segment: string): string {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

/** What the local reference `ref` (`#/…`) points at in `root`, the node itself and no copy; `undefined` for any other reference and for one that points at nothing. */
export function targetOf(root: Node, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  return ref.slice(2).split("/").map(unescapePointer).reduce<unknown>((node, key) => (isNode(node) ? node[key] : undefined), root);
}
