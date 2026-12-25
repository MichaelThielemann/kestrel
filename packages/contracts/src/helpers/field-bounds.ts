/** How many characters `text` has: its code points, as `minLength` and `maxLength` of a JSON Schema count them. An emoji is one character, where `text.length` says two. */
export function textLength(text: string): number {
  let length = 0;
  for (let index = 0; index < text.length; length += 1) index += (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
  return length;
}

/** The most decimal places a number can be limited to. */
export const MAX_DECIMALS = 100;

/** Whether `value` can limit the decimal places of a number: a whole number from 0 to {@link MAX_DECIMALS}. */
export function isDecimals(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_DECIMALS;
}

/**
 * Whether `value` has at most `decimals` decimal places. `multipleOf: 0.01` is no replacement: it refuses values such as
 * 0.07 and 19.99. Throws a `RangeError` when `decimals` is not one {@link isDecimals} takes.
 */
export function withinDecimals(value: number, decimals: number): boolean {
  return Number(value.toFixed(decimals)) === value;
}

const DECIMALS_SENTENCE = /^must have at most (\d+) decimal /;

/** The English sentence of a number with more than `decimals` decimal places. */
export function decimalsSentence(decimals: number): string {
  return `must have at most ${decimals} decimal ${decimals === 1 ? "place" : "places"}`;
}

/** The `decimals` whose {@link decimalsSentence} this is, or `undefined` for any other text. */
export function decimalsOfSentence(sentence: string): number | undefined {
  const decimals = Number(DECIMALS_SENTENCE.exec(sentence)?.[1]);
  return isDecimals(decimals) && decimalsSentence(decimals) === sentence ? decimals : undefined;
}
