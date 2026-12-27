import { dirname, resolve } from "node:path";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import {
  compilePattern,
  schemaPatterns,
  unfollowedRefs,
} from "@michaelthielemann/kestrel-validate-jsonschema/patterns";
import { isRecord } from "./guards.ts";
import type { Rule, RuleContext } from "./plugin.ts";
import type { Finding, FindingLocation } from "./report.ts";
import { finding, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";

const ID = "validate/schema-pattern";

const SPACE = "\\t\\n\\v\\f\\r\\p{Z}\uFEFF";
const SPACE_ADVICE = `to keep what it matched, write [${SPACE}] for \\s and [^${SPACE}] for \\S, inside a class ${SPACE} for \\s (\\S has no form inside a class: split it into alternatives); the last character of each is U+FEFF itself, \\uFEFF in a JSON or JavaScript string`;

const escaped = (rest: string): RegExp => new RegExp(`(?<!\\\\)(?:\\\\\\\\)*\\\\(?:${rest})`);

const ADVICE: ReadonlyArray<readonly [RegExp, string]> = [
  [/\(\?<?[=!]/, "RE2 has no lookahead or lookbehind: state the condition as a further pattern under allOf or not"],
  [escaped("[1-9]|k<"), "RE2 has no back reference: write the alternatives out, such as (?:aa|bb)"],
  [escaped("u"), "write the character itself instead of \\u…, in a JSON or JavaScript string with one backslash"],
  [
    escaped("[pP]\\{(?:Script|Script_Extensions|sc|scx)="),
    "no spelling of a script boots on 6.x and 7.0: write the characters themselves as ranges of a class",
  ],
  [
    escaped("[pP]\\{(?!(?:Script|Script_Extensions|sc|scx)=)[A-Za-z_=]{3,}\\}"),
    "name a category by its short form, such as \\p{L} for \\p{Letter}; write other properties as ranges of characters",
  ],
  [/\[\^\]/, "write [\\p{L}\\P{L}] for [^]"],
  [escaped("c[A-Za-z]"), "write a control escape as \\x and two hex digits, \\x0a for \\cJ"],
  [/\[(?:[^\]\\]|\\.)*\\b/, "write \\x08 for \\b inside a class"],
];

const REPEAT_ADVICE =
  "RE2 repeats at most 1000 times, nested counts multiplied: lower the counts, bound the length with maxLength, or write a{1001} as a{1000}a";

function adviceFor(pattern: string, error: string): string {
  const matched = ADVICE.flatMap(([when, advice]) => (when.test(pattern) ? [advice] : []));
  if (error.includes("invalid repeat count")) matched.push(REPEAT_ADVICE);
  return ["write it in RE2 syntax", ...matched].join("; ");
}

/** Whether `pattern` uses `\s` or `\S`, which RE2 reads as ASCII white space only. */
export function classEscapeIn(pattern: string): boolean {
  return escaped("[sS]").test(pattern);
}

/** The schema a module config gives for one field, inline or as a path beside the config file, and the file that holds it; without a schema when the file cannot be read. */
export function schemaAt(ctx: RuleContext, source: unknown): { schema: unknown; file: string } {
  if (typeof source !== "string") return { schema: source, file: ctx.project.configFile };
  const file = resolve(dirname(ctx.project.configFile), source);
  const text = ctx.readFile(file);
  try {
    return { schema: text === undefined ? undefined : boundaryCast<unknown>(JSON.parse(text), "json"), file };
  } catch {
    return { schema: undefined, file };
  }
}

function compileError(pattern: string): string | undefined {
  try {
    compilePattern(pattern);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * `validate/schema-pattern`: a `pattern` or `patternProperties` key in a schema of the `validate-jsonschema` config that
 * 7.0 cannot compile as RE2 syntax (error), or that uses `\s` or `\S`, which then match ASCII white space only
 * (warning). No fix: what the expression is meant to allow is the project's decision.
 */
export const schemaPatternRule: Rule = {
  id: ID,
  since: "7.0.0",
  check(ctx) {
    const entry = moduleEntry(ctx, "validate-jsonschema");
    const schemas = isRecord(entry?.config) && isRecord(entry.config.schemas) ? entry.config.schemas : {};
    const findings: Finding[] = [];
    for (const [target, source] of Object.entries(schemas)) {
      const { schema, file } = schemaAt(ctx, source);
      const where = (place: string): FindingLocation => ({
        file,
        ...(entry === undefined ? {} : { module: entry.use }),
        path: `${target} ${place}`,
      });
      for (const place of unfollowedRefs(schema)) {
        const message = `the $ref at ${place} of ${target} is not by JSON pointer, so patterns reachable only through it are not judged`;
        findings.push(
          finding(
            `${ID}:${target}:${place}`,
            ID,
            message,
            "refer by a JSON pointer such as #/$defs/name, then run the check again",
            where(place),
            undefined,
            upgradingDocs("validate-schema-pattern"),
            "warning",
          ),
        );
      }
      for (const { place, pattern } of schemaPatterns(schema)) {
        const error = compileError(pattern);
        if (error === undefined && !classEscapeIn(pattern)) continue;
        const message =
          error === undefined
            ? `the pattern ${JSON.stringify(pattern)} of ${target} at ${place} uses \\s or \\S; from 7.0.0 on they stand for ASCII white space only, no longer for every Unicode white space`
            : `the pattern ${JSON.stringify(pattern)} of ${target} at ${place} is no RE2 syntax (${error}); from 7.0.0 on the start fails with it`;
        const suggestion = error === undefined ? SPACE_ADVICE : adviceFor(pattern, error);
        findings.push(
          finding(
            `${ID}:${target}:${place}`,
            ID,
            message,
            suggestion,
            where(place),
            undefined,
            upgradingDocs("validate-schema-pattern"),
            error === undefined ? "warning" : "error",
          ),
        );
      }
    }
    return findings;
  },
};
