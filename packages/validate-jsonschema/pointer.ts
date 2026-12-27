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
  return ref
    .slice(2)
    .split("/")
    .map(unescapePointer)
    .reduce<unknown>((node, key) => (isNode(node) ? node[key] : undefined), root);
}

/** Throws unless `node`, which carries `keyword` and stands at `place`, allows values of `type` by its own `type`, alone or in a list. */
export function assertNodeOfType(type: "string" | "number", keyword: string, node: Node, place: string): void {
  if (node.$ref !== undefined)
    throw new Error(`${keyword} at ${place} stands beside $ref; put it on the referenced node`);
  if (![node.type].flat().includes(type))
    throw new Error(
      `${keyword} at ${place} is on a node whose type is not "${type}"; put it on a node with "type": "${type}"`,
    );
}
