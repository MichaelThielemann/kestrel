/**
 * How long the paths to all values of one value may be together, in characters. It bounds what is built from them: a
 * place per problem, gap or correction, and lookups among these, which V8 makes by comparing long strings in full.
 */
export const PATH_CHARACTERS_LIMIT = 8_000_000;

/** What to do about a value over the limit of its paths. */
export const PATHS_TOO_LONG_FIX = "shorten the names of its members, or spread the content over several entries";

/** What is wrong with a value whose paths are `characters` long together where `most` are read. */
export const pathsTooLongCause = (characters: number, most: number = PATH_CHARACTERS_LIMIT): string =>
  `the paths to its values are ${characters} characters long together and at most ${most} are read`;

function holdsMembers(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  for (const key in value) if (Object.hasOwn(value, key)) return true;
  return false;
}

const digits = (index: number): number => {
  let count = 1;
  for (let rest = index; rest >= 10; rest = Math.floor(rest / 10)) count += 1;
  return count;
};

/** How deep `value` nests, how many values it holds and how long the JSON Pointers to all of them are together. It builds none of them. */
export function measure(value: unknown): { depth: number; nodes: number; pathCharacters: number } {
  const open: object[] = [];
  const levels: number[] = [];
  const lengths: number[] = [];
  let nodes = 0;
  let depth = 0;
  let pathCharacters = 0;
  const count = (node: unknown, level: number, length: number): void => {
    nodes += 1;
    pathCharacters += length;
    if (level > depth) depth = level;
    if (!holdsMembers(node)) return;
    open.push(node);
    levels.push(level);
    lengths.push(length);
  };
  count(value, 0, 0);
  for (let node = open.pop(); node !== undefined; node = open.pop()) {
    const level = (levels.pop() ?? 0) + 1;
    const length = (lengths.pop() ?? 0) + 1;
    if (Array.isArray(node))
      for (let index = 0; index < node.length; index++) count(node[index], level, length + digits(index));
    else
      for (const key in node) if (Object.hasOwn(node, key)) count(Reflect.get(node, key), level, length + key.length);
  }
  return { depth, nodes, pathCharacters };
}

/** The size of a value the module looks into when its config says nothing else. */
export const SIZE_LIMITS = { maxDepth: 32, maxNodes: 20_000 } as const;
