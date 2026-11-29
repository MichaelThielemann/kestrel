import type { AttachContext, Introspection, JsonSchema, ModuleWarningInput, StepDescription } from "./defineModule.ts";
import type { Manifest } from "./describe.ts";
import { logWarn, type Logger } from "./logger.ts";
import type { ResolvedPipeline } from "./runner.ts";
import { findUnsupportedKeywords } from "./schema.ts";

/**
 * A condition boot detects but does not treat as fatal.
 *
 * A discriminated union on `code`; today's members are {@link UnemittedEventWarning},
 * {@link UnwrittenOptionalReadWarning}, {@link UnsupportedSchemaKeywordWarning} and {@link ModuleWarning}. A minor release may add further
 * codes, so code reading `kestrel.warnings` must handle a `code` it does not recognize instead of
 * assuming the shape of this union's current members.
 *
 * Every field besides `code` and `message` names the context of the condition and is a string; a
 * context field a condition has no value for is absent.
 */
export type BootWarning = UnemittedEventWarning | UnwrittenOptionalReadWarning | UnsupportedSchemaKeywordWarning | ModuleWarning;

/** An event trigger's event that no pipeline emits via `events.emit` and no module declares in `emits`. */
export interface UnemittedEventWarning {
  code: "unemitted-event";
  message: string;
  pipeline: string;
  event: string;
}

/**
 * An optional read (`"key?"`) whose key no registered step writes, optional or not, and no
 * trigger provides — almost always a typo in the key rather than a genuinely absent value.
 */
export interface UnwrittenOptionalReadWarning {
  code: "unwritten-optional-read";
  message: string;
  pipeline: string;
  step: string;
  key: string;
}

/**
 * A keyword in a step's `input`, `query`, `output`, `extendsOutput`, `extendsItems` or `terminalOutput` schema
 * that the validator neither evaluates nor accepts as a limit or annotation. Reported once per step, whatever
 * the number of pipelines that use it.
 */
export interface UnsupportedSchemaKeywordWarning {
  code: "unsupported-schema-keyword";
  message: string;
  step: string;
  /** The `$`-rooted JSON path of the schema that carries the keyword, starting with the declaration, such as `$.input.properties.tags`. */
  path: string;
  keyword: string;
}

/** A condition a module reported from its `attach` hook through {@link AttachContext.warn}. */
export interface ModuleWarning {
  code: "module-warning";
  message: string;
  /** The name of the module that reported it. */
  module: string;
  /** The module's stable name of the check that found it. */
  check: string;
  /** The pipeline it concerns; absent when it concerns none. */
  pipeline?: string;
}

interface WarningChannel {
  contextFor(module: string, introspection: Introspection): AttachContext;
  close(): void;
}

export function moduleWarningChannel(warnings: BootWarning[], built: () => Manifest | undefined, logger: Logger): WarningChannel {
  let open = true;
  return {
    contextFor(module, introspection) {
      return {
        ...introspection,
        warn(input: ModuleWarningInput) {
          if (!open) throw new Error(`${module}: warn() was called after the attach phase ended; report boot warnings from attach()`);
          const warning: ModuleWarning = { code: "module-warning", message: input.message, module, check: input.check, ...(input.pipeline === undefined ? {} : { pipeline: input.pipeline }) };
          logWarn(logger, warning.message, { module, check: warning.check, ...(warning.pipeline === undefined ? {} : { pipeline: warning.pipeline }) });
          warnings.push(warning);
          built()?.warnings.push(warning);
        },
      };
    },
    close() {
      open = false;
    },
  };
}

function declaredSchemas(description: StepDescription): Array<{ path: string; schema: JsonSchema }> {
  const schemas: Array<{ path: string; schema: JsonSchema }> = [];
  if (description.input !== undefined) schemas.push({ path: "$.input", schema: description.input });
  for (const [name, schema] of Object.entries(description.query ?? {})) schemas.push({ path: `$.query.${name}`, schema });
  for (const key of ["output", "extendsOutput", "extendsItems", "terminalOutput"] as const) {
    const schema = description[key];
    if (schema !== undefined) schemas.push({ path: `$.${key}`, schema });
  }
  return schemas;
}

/** One warning per step, path and keyword over the schemas of every step a pipeline uses, whatever the number of pipelines that use it. */
export function warnUnsupportedSchemaKeywords(pipelines: ReadonlyMap<string, ResolvedPipeline>, logger: Logger): UnsupportedSchemaKeywordWarning[] {
  const seen = new Set<string>();
  const warnings: UnsupportedSchemaKeywordWarning[] = [];
  for (const pipeline of pipelines.values()) {
    for (const step of pipeline.steps) {
      for (const declared of declaredSchemas(step.description)) {
        for (const { path, keyword } of findUnsupportedKeywords(declared.schema, declared.path)) {
          const id = JSON.stringify([step.name, path, keyword]);
          if (seen.has(id)) continue;
          seen.add(id);
          const message = `step "${step.name}" declares the schema keyword "${keyword}" at ${path}, which the validator neither evaluates nor accepts as a limit or annotation`;
          logWarn(logger, message, { step: step.name, path, keyword });
          warnings.push({ code: "unsupported-schema-keyword", message, step: step.name, path, keyword });
        }
      }
    }
  }
  return warnings;
}
