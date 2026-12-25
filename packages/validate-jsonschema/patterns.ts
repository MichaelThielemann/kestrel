import { RE2JS } from "re2js";

/** A compiled pattern in RE2 syntax. */
export interface Pattern {
  /** Whether the pattern occurs in `value`. Anchors `^` and `$` make it judge the whole value. */
  test(value: string): boolean;
}

/** A pattern that is not valid RE2 syntax; `cause` is the engine's error. */
export class PatternError extends Error {}

/** Compiles `pattern`, or throws a {@link PatternError}. */
export function compilePattern(pattern: string): Pattern {
  try {
    const compiled = RE2JS.compile(pattern);
    return { test: (value) => compiled.test(value) };
  } catch (err) {
    throw new PatternError(err instanceof Error ? err.message : String(err), { cause: err });
  }
}

const compiled = new Map<string, Pattern>();

/**
 * Whether `pattern` occurs in `value`: the matcher of `brokenValueRules`. Keeps each compiled pattern, so pass only
 * patterns from code, never one a user typed. Throws a {@link PatternError} like {@link compilePattern}.
 */
export function matchesPattern(pattern: string, value: string): boolean {
  let known = compiled.get(pattern);
  if (known === undefined) {
    known = compilePattern(pattern);
    compiled.set(pattern, known);
  }
  return known.test(value);
}
