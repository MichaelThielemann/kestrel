/** A character found in a text. */
export interface FoundCharacter {
  /** Its code point in the notation `U+0007`. */
  character: string;
  /** Where it stands, counted from 0 as `String.slice` counts. */
  position: number;
}

const CONTROL_CHARACTERS = /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu;
const UNSTORABLE = /[\0\p{Cs}]/gu;

function foundIn(text: string, characters: RegExp): FoundCharacter[] {
  return [...text.matchAll(characters)].map((match) => ({
    character: `U+${(match[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`,
    position: match.index,
  }));
}

/** Every control character of `text` in the order of its position; see {@link withoutControlCharacters}. */
export function controlCharactersIn(text: string): FoundCharacter[] {
  return foundIn(text, CONTROL_CHARACTERS);
}

/**
 * `text` without its control characters: U+0000 to U+001F, tab and line break included, U+007F to U+009F, U+FFFE,
 * U+FFFF and a surrogate without its partner. A format character such as U+200B stays.
 */
export function withoutControlCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTERS, "");
}

/** Every character of `text` that a text column does not hold, in the order of its position; see {@link withoutUnstorableCharacters}. */
export function unstorableCharactersIn(text: string): FoundCharacter[] {
  return foundIn(text, UNSTORABLE);
}

/**
 * `text` without U+0000 and without a surrogate that lacks its partner. A text column of SQLite gives neither back: it
 * reads as ended at the first and as U+FFFD for the second. Every other character stays, the control characters too.
 */
export function withoutUnstorableCharacters(text: string): string {
  return text.replace(UNSTORABLE, "");
}

/** `text` with each character {@link withoutUnstorableCharacters} removes in visible form instead, as `\u0000`: for a value a machine made, such as a path or the text of an error, where the reader has to see what stood there. */
export function maskUnstorableCharacters(text: string): string {
  return text.replace(UNSTORABLE, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** How many characters {@link removedCharacters} names. */
export const REMOVED_LIMIT = 16;

/** The code points among `found`, such as `U+0007`, each once in the order they stand; the first {@link REMOVED_LIMIT} of them. */
export function removedCharacters(found: readonly FoundCharacter[]): string[] {
  return [...new Set(found.map(({ character }) => character))].slice(0, REMOVED_LIMIT);
}
