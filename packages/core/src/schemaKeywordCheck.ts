import type { JsonSchema, StepDescription } from "./defineModule.ts";
import type { StepRegistry } from "./registry.ts";
import type { ResolvedPipeline } from "./runner.ts";
import { findSchemaKeywordProblems, type SchemaSide } from "./schema.ts";
import type { Sink } from "./sink.ts";

function declaredSchemas(description: StepDescription): Array<{ path: string; schema: JsonSchema; side: SchemaSide }> {
  const schemas: Array<{ path: string; schema: JsonSchema; side: SchemaSide }> = [];
  if (description.input !== undefined) schemas.push({ path: "$.input", schema: description.input, side: "input" });
  for (const [name, schema] of Object.entries(description.query ?? {}))
    schemas.push({ path: `$.query.${name}`, schema, side: "input" });
  for (const key of ["output", "extendsOutput", "extendsItems", "terminalOutput"] as const) {
    const schema = description[key];
    if (schema !== undefined) schemas.push({ path: `$.${key}`, schema, side: "output" });
  }
  return schemas;
}

function keywordPath(path: string, keyword: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(keyword) ? `${path}.${keyword}` : `${path}[${JSON.stringify(keyword)}]`;
}

export function checkUnsupportedSchemaKeywords(
  sink: Sink,
  pipelines: ReadonlyMap<string, ResolvedPipeline>,
  steps: StepRegistry,
): void {
  const seen = new Set<string>();
  for (const pipeline of pipelines.values()) {
    for (const step of pipeline.steps) {
      for (const declared of declaredSchemas(step.description)) {
        for (const { path, keyword, message } of findSchemaKeywordProblems(
          declared.schema,
          declared.side,
          declared.path,
        )) {
          const at = keywordPath(path, keyword);
          const id = JSON.stringify([step.name, at]);
          if (seen.has(id)) continue;
          seen.add(id);
          const owner = steps.owner(step.name.split(":")[0] ?? step.name) ?? `pipelines/${pipeline.name}`;
          sink.fail("unsupported-schema-keyword", owner, `step "${step.name}" declares ${message}`, {
            step: step.name,
            path: at,
          });
        }
      }
    }
  }
}
