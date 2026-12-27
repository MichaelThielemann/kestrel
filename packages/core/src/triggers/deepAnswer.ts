const DEPTH_JSON_IS_WRITTEN_WITH = 512;

function membersOf(value: object): object[] {
  return Object.values(value).filter((member): member is object => typeof member === "object" && member !== null);
}

function depthsIn(value: object): Map<object, number> | undefined {
  const depths = new Map<object, number>();
  const entered = new Set<object>();
  const open = [value];
  for (let current = open.at(-1); current !== undefined; current = open.at(-1)) {
    const members = depths.has(current) ? [] : membersOf(current);
    if (depths.has(current) || entered.has(current)) {
      open.pop();
      if (entered.delete(current))
        depths.set(current, 1 + members.reduce((deepest, member) => Math.max(deepest, depths.get(member) ?? 0), 0));
      continue;
    }
    entered.add(current);
    for (const member of members) {
      if (entered.has(member)) return undefined;
      if (!depths.has(member)) open.push(member);
    }
  }
  return depths;
}

/**
 * The failure of an answer that cannot be written as JSON because too many lists and objects stand inside each other in
 * it: it names the field that has the most of them and, when the answer or the entry of its `items` around it has one,
 * the `id`. `undefined` when the answer has no more of them than JSON is written with, or stands inside itself, so that
 * it failed for another reason.
 */
export function tooDeepAnswer(result: unknown): { error: string; details: Record<string, unknown> } | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const depths = depthsIn(result);
  if (depths === undefined || (depths.get(result) ?? 0) <= DEPTH_JSON_IS_WRITTEN_WITH) return undefined;
  const depthOf = (value: unknown): number =>
    typeof value === "object" && value !== null ? (depths.get(value) ?? 0) : 0;
  const deepestMember = (value: object): [string, unknown] | undefined => {
    let found: [string, unknown] | undefined;
    for (const member of Object.entries(value))
      if (found === undefined || depthOf(member[1]) > depthOf(found[1])) found = member;
    return found;
  };
  let entry: unknown = result;
  if ("items" in result && typeof result.items === "object" && result.items !== null)
    entry = deepestMember(result.items)?.[1] ?? result;
  const field = typeof entry === "object" && entry !== null ? deepestMember(entry)?.[0] : undefined;
  const id =
    typeof entry === "object" && entry !== null && "id" in entry && typeof entry.id === "string" ? entry.id : undefined;
  const place = [
    ...(field === undefined ? [] : [`in its field "${field}"`]),
    ...(id === undefined ? [] : [`of the entry ${id}`]),
  ].join(" ");
  return {
    error: `the answer cannot be written as JSON, because too many lists and objects stand inside each other${place === "" ? "" : ` ${place}`}; save the entry with another value there`,
    details: {
      reason: "answer-too-deep",
      ...(field === undefined ? {} : { field }),
      ...(id === undefined ? {} : { id }),
    },
  };
}
