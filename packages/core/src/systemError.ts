import { constants } from "node:os";
import { memberOf, stringMember } from "./causes.ts";

const NAMES: ReadonlyMap<number, string> = new Map(Object.entries(constants.errno).map(([name, number]) => [number, name]));
const UNNAMED = /^(?:UNKNOWN|Unknown system error -\d+)$/;

/**
 * The name the system has for an error number that Node has none for, such as `EDQUOT` for an exhausted disk quota. Such
 * an error has the code `UNKNOWN` or `Unknown system error -122`, or only an `errno`. `undefined` for every other value.
 */
export function systemErrorName(error: unknown): string | undefined {
  const errno = memberOf(error, "errno");
  if (typeof errno !== "number" || !UNNAMED.test(stringMember(error, "code") ?? "UNKNOWN")) return undefined;
  return NAMES.get(-errno);
}
