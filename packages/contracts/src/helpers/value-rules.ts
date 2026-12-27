import { isEmptyValue } from "./completeness.ts";

/** The names of the built-in rules on a string value. */
export const VALUE_RULES = ["noEmptyContent", "email", "url"] as const;

/** The name of a built-in rule. */
export type ValueRuleName = (typeof VALUE_RULES)[number];

/** A rule of the project: the value must hold a match of `pattern`, in RE2 syntax. */
export interface PatternRule {
  pattern: string;
}

/** A built-in rule by name, or a pattern rule. */
export type ValueRule = ValueRuleName | PatternRule;

/** Whether `pattern` occurs in `value`, as `matchesPattern` of `kestrel-validate-jsonschema/patterns` answers it. */
export type PatternMatcher = (pattern: string, value: string) => boolean;

/** How a value is read: as it stands, or as HTML, where `noEmptyContent` judges its text and images. */
export type ValueKind = "text" | "html";

const SENTENCES: Readonly<Record<ValueRuleName, string>> = {
  noEmptyContent: "must hold a character that is not white space or, in rich text, an image (rule noEmptyContent)",
  email: "must be exactly one e-mail address, without spaces around it (rule email)",
  url: "must be an absolute http:// or https:// address without white space or control characters (rule url)",
};

const PATTERN_SENTENCE = /^must have the form its pattern allows \(rule pattern, place ([1-9][0-9]*) in the list\)$/;

const WHITE_SPACE = /\p{White_Space}/u;
const NOT_WHITE_SPACE = /\P{White_Space}/u;

const EMAIL =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

const WHITE_SPACE_REFERENCES: ReadonlySet<string> = new Set([
  "nbsp",
  "NonBreakingSpace",
  "ensp",
  "emsp",
  "emsp13",
  "emsp14",
  "numsp",
  "puncsp",
  "thinsp",
  "ThinSpace",
  "hairsp",
  "VeryThinSpace",
  "MediumSpace",
  "ThickSpace",
  "Tab",
  "NewLine",
]);

const NUMERIC_REFERENCE = /#(?:[xX]([0-9a-fA-F]+)|([0-9]+));?/y;
const NAMED_REFERENCE = /([A-Za-z][A-Za-z0-9]*);/y;
const ASCII_LETTER = /[A-Za-z]/;
const TAG_NAME_END = /[\t\n\f\r />]/;

function afterWhiteSpaceReference(html: string, start: number): number | undefined {
  const from = start + 1;
  if (html.startsWith("nbsp", from)) return html[from + 4] === ";" ? from + 5 : from + 4;
  NUMERIC_REFERENCE.lastIndex = from;
  const numeric = NUMERIC_REFERENCE.exec(html);
  if (numeric !== null) {
    const [, hex, decimal] = numeric;
    const code = hex === undefined ? Number.parseInt(decimal ?? "", 10) : Number.parseInt(hex, 16);
    const space = code <= 0xffff && !(code >= 0x80 && code <= 0x9f) && WHITE_SPACE.test(String.fromCharCode(code));
    return space ? NUMERIC_REFERENCE.lastIndex : undefined;
  }
  NAMED_REFERENCE.lastIndex = from;
  const named = NAMED_REFERENCE.exec(html);
  return named !== null && WHITE_SPACE_REFERENCES.has(named[1] ?? "") ? NAMED_REFERENCE.lastIndex : undefined;
}

function afterComment(html: string, start: number): number {
  for (let i = start + 2; i < html.length; i += 1) {
    if (html.startsWith("-->", i)) return i + 3;
    if (i >= start + 4 && html.startsWith("--!>", i)) return i + 4;
  }
  return html.length;
}

function afterTag(html: string, from: number): number | undefined {
  let quote = "";
  let valueStarts = false;
  for (let i = from; i < html.length; i += 1) {
    const char = html.charAt(i);
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === ">") {
      return i + 1;
    } else if (valueStarts && (char === '"' || char === "'")) {
      quote = char;
      valueStarts = false;
    } else if (char === "=") {
      valueStarts = true;
    } else if (!WHITE_SPACE.test(char)) {
      valueStarts = false;
    }
  }
  return undefined;
}

function holdsHtmlContent(html: string): boolean {
  let i = 0;
  while (i < html.length) {
    const char = html.charAt(i);
    const next = html.charAt(i + 1);
    if (char === "<" && html.startsWith("<!--", i)) {
      i = afterComment(html, i);
    } else if (
      char === "<" &&
      (next === "!" || next === "?" || (next === "/" && !ASCII_LETTER.test(html.charAt(i + 2))))
    ) {
      const end = html.indexOf(">", i + 2);
      i = end === -1 ? html.length : end + 1;
    } else if (char === "<" && (next === "/" || ASCII_LETTER.test(next))) {
      let nameEnd = i + 1 + (next === "/" ? 1 : 0);
      while (nameEnd < html.length && !TAG_NAME_END.test(html.charAt(nameEnd))) nameEnd += 1;
      const end = afterTag(html, nameEnd);
      if (end !== undefined && html.slice(i + 1, nameEnd).toLowerCase() === "img") return true;
      i = end ?? html.length;
    } else if (char === "&") {
      const end = afterWhiteSpaceReference(html, i);
      if (end === undefined) return true;
      i = end;
    } else if (WHITE_SPACE.test(char)) {
      i += 1;
    } else {
      return true;
    }
  }
  return false;
}

function isUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) && !/[\p{White_Space}\p{Cc}]/u.test(value) && URL.canParse(value);
}

const ALLOWS: Readonly<Record<ValueRuleName, (value: string, kind: ValueKind) => boolean>> = {
  noEmptyContent: (value, kind) => (kind === "html" ? holdsHtmlContent(value) : NOT_WHITE_SPACE.test(value)),
  email: (value) => EMAIL.test(value),
  url: isUrl,
};

/**
 * The rules out of `rules` that `value` breaks, in the order of `rules`. An empty value ({@link isEmptyValue}) breaks
 * none. `email`, `url` and a pattern read the value as it stands, markup included. A pattern rule is judged by
 * `matches` and not at all without it. The value is never changed.
 *
 * `email` is the valid e-mail address of the WHATWG HTML standard. HTML is read as a browser reads it: `&nbsp` needs no
 * semicolon, and the numeric references 128 to 159 stand for Windows-1252 characters, none of them white space. `url`
 * refuses white space and control characters before the URL parser sees the value, since the parser drops them.
 */
export function brokenValueRules(
  value: string,
  rules: readonly ValueRule[],
  kind: ValueKind,
  matches?: PatternMatcher,
): ValueRule[] {
  if (isEmptyValue(value)) return [];
  return rules.filter((rule) =>
    typeof rule === "string" ? !ALLOWS[rule](value, kind) : matches !== undefined && !matches(rule.pattern, value),
  );
}

/** The English sentence of a broken built-in rule: it names the rule and says what is allowed. */
export function valueRuleSentence(rule: ValueRuleName): string {
  return SENTENCES[rule];
}

/** The English sentence of a broken pattern rule, with its place in the list of rules, counted from 1. */
export function patternRuleSentence(place: number): string {
  return `must have the form its pattern allows (rule pattern, place ${place} in the list)`;
}

/**
 * The rule whose {@link valueRuleSentence} this is, `{ place }` for a {@link patternRuleSentence}, or `undefined` for
 * any other text.
 */
export function valueRuleOfSentence(sentence: string): ValueRuleName | { place: number } | undefined {
  const place = PATTERN_SENTENCE.exec(sentence)?.[1];
  return place === undefined ? VALUE_RULES.find((rule) => SENTENCES[rule] === sentence) : { place: Number(place) };
}
