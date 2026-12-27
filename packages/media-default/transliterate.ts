const LETTERS: Readonly<Record<string, string>> = {
  ä: "ae",
  ö: "oe",
  ü: "ue",
  Ä: "Ae",
  Ö: "Oe",
  Ü: "Ue",
  ß: "ss",
  ẞ: "SS",
  æ: "ae",
  Æ: "Ae",
  œ: "oe",
  Œ: "Oe",
  ø: "o",
  Ø: "O",
  ł: "l",
  Ł: "L",
};

const MAPPED = /[äöüÄÖÜßẞæÆœŒøØłŁ]/g;
const LATIN_MARKS = /(\p{Script=Latin})\p{M}+/gu;

/**
 * Spells out the letters a name in a Latin script cannot do without (`ä` becomes `ae`, `ß` becomes `ss`, `ø`
 * becomes `o`), keeping case, and removes the accents of every other Latin letter (`é` becomes `e`). Composed and
 * decomposed input give the same result; other scripts, accents included (`й`), are left as they are.
 */
export function transliterate(text: string): string {
  return text
    .normalize("NFC")
    .replace(MAPPED, (letter) => LETTERS[letter] ?? letter)
    .normalize("NFD")
    .replace(LATIN_MARKS, "$1")
    .normalize("NFC");
}
