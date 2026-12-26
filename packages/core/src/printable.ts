const ACTING = /[\p{Cc}\p{Cs}\u2028\u2029]/gu;

/**
 * `text` with every character that a terminal or a program reading lines acts on written as `\u001b`: U+0000 to U+001F,
 * line break and tab included, U+007F to U+009F, U+2028, U+2029 and a surrogate without its partner. For a text from
 * elsewhere that is printed: it stays on its line and starts no terminal command. JSON on one line stays the same JSON.
 */
export function printable(text: string): string {
  return text.replace(ACTING, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
