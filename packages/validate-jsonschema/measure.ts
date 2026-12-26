function holdsMembers(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  for (const key in value) if (Object.hasOwn(value, key)) return true;
  return false;
}

export function measure(value: unknown): { depth: number; nodes: number } {
  const open: object[] = [];
  const levels: number[] = [];
  let nodes = 0;
  let depth = 0;
  const count = (node: unknown, level: number): void => {
    nodes += 1;
    if (level > depth) depth = level;
    if (!holdsMembers(node)) return;
    open.push(node);
    levels.push(level);
  };
  count(value, 0);
  for (let node = open.pop(); node !== undefined; node = open.pop()) {
    const level = (levels.pop() ?? 0) + 1;
    if (Array.isArray(node)) for (let index = 0; index < node.length; index++) count(node[index], level);
    else for (const key in node) if (Object.hasOwn(node, key)) count(Reflect.get(node, key), level);
  }
  return { depth, nodes };
}
