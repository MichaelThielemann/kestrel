const CHAIN_LIMIT = 10;

/** A member of any value, `undefined` when it has none or refuses to be read. */
export function memberOf(value: unknown, key: string): unknown {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

/** {@link memberOf} for a member that counts only when it is a string. */
export function stringMember(value: unknown, key: string): string | undefined {
  const member = memberOf(value, key);
  return typeof member === "string" ? member : undefined;
}

/** `instanceof Error` for any value, `false` for one that refuses the question. */
export function isError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

/** A value and its causes from the outside in: at most ten, ending before one that is in the chain already. */
export function causeChain(outer: unknown): unknown[] {
  const links = [outer];
  for (
    let link = memberOf(outer, "cause");
    link !== undefined && link !== null && links.length < CHAIN_LIMIT && !links.includes(link);
    link = memberOf(link, "cause")
  )
    links.push(link);
  return links;
}
