import { dirname, resolve } from "node:path";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { RE2JS } from "re2js";
import { isRecord } from "./guards.ts";
import type { Rule, RuleContext } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { finding, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";
import { classEscapeIn, schemaPatterns } from "./schemaPatterns.ts";

const ID = "validate/schema-pattern";

function schemaAt(ctx: RuleContext, source: unknown): { schema: unknown; file: string } {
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
    RE2JS.compile(pattern);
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
      for (const { place, pattern } of schemaPatterns(schema)) {
        const error = compileError(pattern);
        if (error === undefined && !classEscapeIn(pattern)) continue;
        const message =
          error === undefined
            ? `the pattern ${JSON.stringify(pattern)} of ${target} at ${place} uses \\s or \\S; from 7.0.0 on they stand for ASCII white space only, no longer for every Unicode white space`
            : `the pattern ${JSON.stringify(pattern)} of ${target} at ${place} is no RE2 syntax (${error}); from 7.0.0 on the start fails with it`;
        const suggestion =
          error === undefined
            ? "to keep what it matched, write [\\s\\v\\p{Z}\\x{feff}] for \\s and [^\\s\\v\\p{Z}\\x{feff}] for \\S, inside a class \\s\\v\\p{Z}\\x{feff} for \\s"
            : "write it in RE2 syntax: no lookahead, lookbehind or back reference, the character itself or \\x{…} instead of \\u…, at most 1000 repetitions";
        findings.push(finding(`${ID}:${target}:${place}`, ID, message, suggestion, { file, ...(entry === undefined ? {} : { module: entry.use }), path: `${target} ${place}` }, undefined, upgradingDocs("validate-schema-pattern"), error === undefined ? "warning" : "error"));
      }
    }
    return findings;
  },
};
