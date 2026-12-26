import { RE2JS } from "re2js";

const compiled = new Map<string, RE2JS>();

/** Whether `pattern`, in RE2 syntax like every pattern of a schema, occurs in `value`. Keeps each compiled pattern. Throws for one that does not compile. */
export function matchesPattern(pattern: string, value: string): boolean {
  let known = compiled.get(pattern);
  if (known === undefined) {
    known = RE2JS.compile(pattern);
    compiled.set(pattern, known);
  }
  return known.test(value);
}
