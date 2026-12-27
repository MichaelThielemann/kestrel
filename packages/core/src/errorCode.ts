import { constants } from "node:os";
import { memberOf, stringMember } from "./causes.ts";

const NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(constants.errno).map(([name, number]) => [number, name]),
);
const UNNAMED = /^(?:UNKNOWN|Unknown system error -\d+)$/;

/**
 * The `code` of an error, such as `ENOSPC`. For an error number Node has no name for, where the code is `UNKNOWN` or
 * `Unknown system error -<number>`, it is the name the system has, such as `EDQUOT` for an exhausted disk quota.
 * `undefined` for a value without a code.
 */
export function errorCodeOf(error: unknown): string | undefined {
  const code = stringMember(error, "code");
  const errno = memberOf(error, "errno");
  return code !== undefined && UNNAMED.test(code) && typeof errno === "number" ? (NAMES.get(-errno) ?? code) : code;
}
