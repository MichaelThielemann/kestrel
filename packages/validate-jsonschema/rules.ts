import type { Ajv2020, ErrorObject } from "ajv/dist/2020.js";
import { HTML_ALLOWED_TAGS } from "@michaelthielemann/kestrel-contracts/helpers/html-allowlist";
import { textLength } from "@michaelthielemann/kestrel-contracts/helpers/field-bounds";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import {
  brokenValueRules,
  patternRuleSentence,
  VALUE_RULES,
  valueRuleSentence,
  type PatternMatcher,
  type ValueRule,
} from "@michaelthielemann/kestrel-contracts/helpers/value-rules";
import { compilePattern, matchesPattern } from "./patterns.ts";
import { assertNodeOfType } from "./pointer.ts";
import type { HtmlReading } from "./sanitize.ts";

const RULES_KEYWORD = "x-kestrel-rules";

const BARE_TAG = new RegExp(`</?(?:${HTML_ALLOWED_TAGS.join("|")})[\\t\\n\\f\\r ]*/?>`, "gi");
const OPENING_TAG = /<[a-z]/i;

interface RulesValidate {
  (data: unknown, place?: { instancePath: string }): boolean;
  errors?: Partial<ErrorObject>[];
}

function ruleOf(entry: unknown): ValueRule | undefined {
  if (!isRecord(entry)) return VALUE_RULES.find((name) => name === entry);
  const { pattern, ...rest } = entry;
  return typeof pattern === "string" && pattern !== "" && Object.keys(rest).length === 0 ? { pattern } : undefined;
}

function rulesOf(schema: unknown, place: string): ValueRule[] {
  const list: unknown[] = Array.isArray(schema) ? schema : [];
  const rules = list.flatMap((entry) => ruleOf(entry) ?? []);
  if (
    rules.length === 0 ||
    rules.length !== list.length ||
    new Set(rules.map((rule) => JSON.stringify(rule))).size !== rules.length
  ) {
    throw new Error(
      `${RULES_KEYWORD} at ${place} must be a non-empty list of unique rules, each ${VALUE_RULES.join(", ")} or {"pattern":"<RE2 syntax>"}, not ${JSON.stringify(schema)}`,
    );
  }
  return rules;
}

function limitOfPatterns(rules: readonly ValueRule[], maxLength: unknown, place: string): number {
  let patterned = false;
  for (const [index, rule] of rules.entries()) {
    if (typeof rule === "string") continue;
    patterned = true;
    try {
      compilePattern(rule.pattern);
    } catch (err) {
      throw new Error(
        `${RULES_KEYWORD} at ${place}: the pattern in place ${index + 1} does not compile: ${err instanceof Error ? err.message : String(err)}; write it in RE2 syntax`,
        { cause: err },
      );
    }
  }
  if (typeof maxLength === "number") return maxLength;
  if (patterned)
    throw new Error(
      `${RULES_KEYWORD} at ${place}: a pattern rule needs maxLength beside it, which bounds the time of a match; add maxLength`,
    );
  return Number.POSITIVE_INFINITY;
}

function longerThan(value: string, limit: number): boolean {
  return value.length > limit && (value.length > 2 * limit || textLength(value) > limit);
}

function sanitizedAt(path: string | undefined, value: string, reading: HtmlReading): string {
  try {
    return reading.sanitized(value);
  } catch (thrown) {
    throw thrown instanceof MarkupRefused ? thrown.within(path ?? "") : thrown;
  }
}

function brokenInHtml(
  value: string,
  rules: readonly ValueRule[],
  matches: PatternMatcher,
  path: string | undefined,
  reading: HtmlReading,
): ValueRule[] {
  if (rules.every((rule) => rule === "noEmptyContent") && !value.replace(BARE_TAG, "").includes("<")) {
    const broken = brokenValueRules(value, rules, "html");
    if (broken.length === 0 || OPENING_TAG.test(value)) return broken;
  }
  return brokenValueRules(sanitizedAt(path, value, reading), rules, "html", matches);
}

/** Adds the keyword `x-kestrel-rules` to `ajv`, which reads HTML through `reading`. Compiling a schema with a list of the wrong form, a pattern that does not compile or a pattern without `maxLength` throws. */
export function addRulesKeyword(ajv: Ajv2020, reading: HtmlReading): void {
  ajv.addKeyword({
    keyword: RULES_KEYWORD,
    errors: true,
    compile(schema: unknown, parentSchema, it) {
      assertNodeOfType("string", RULES_KEYWORD, parentSchema, it.errSchemaPath);
      const rules = rulesOf(schema, it.errSchemaPath);
      const limit = limitOfPatterns(rules, parentSchema.maxLength, it.errSchemaPath);
      const html = parentSchema.format === "html";
      const validate: RulesValidate = (data, place) => {
        if (typeof data !== "string" || longerThan(data, limit)) return true;
        const broken = html
          ? brokenInHtml(data, rules, matchesPattern, place?.instancePath, reading)
          : brokenValueRules(data, rules, "text", matchesPattern);
        validate.errors = broken.map((rule) => ({
          keyword: RULES_KEYWORD,
          params: { rule },
          message: typeof rule === "string" ? valueRuleSentence(rule) : patternRuleSentence(rules.indexOf(rule) + 1),
        }));
        return broken.length === 0;
      };
      return validate;
    },
  });
}
