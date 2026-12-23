const WORD_LIMIT = 64;
const WORD = /^[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*$/;

/**
 * `value` when it has the shape of a `code` or a `details.reason`: letters and digits, joined by single `-`, `_` or
 * `.`, starting with a letter and at most 64 characters long. `undefined` for anything else, so a sentence is left out
 * where a fixed word is stored, and never cut into a word nobody wrote.
 */
export function fixedWord(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= WORD_LIMIT && WORD.test(value) ? value : undefined;
}
