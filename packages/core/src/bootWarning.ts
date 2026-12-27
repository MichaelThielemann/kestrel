import type { AttachContext, Introspection, ModuleWarningInput } from "./defineModule.ts";
import type { Manifest } from "./describe.ts";
import { logWarn, type Logger } from "./logger.ts";
import { PLACEHOLDER_ARG, type StepRegistry } from "./registry.ts";
import type { ResolvedPipeline } from "./runner.ts";
import { CONTEXT_KEYS, satisfied, stripOptional } from "./writes.ts";

/**
 * A condition boot detects but does not treat as fatal.
 *
 * A discriminated union on `code`; today's members are {@link UnemittedEventWarning},
 * {@link UnwrittenOptionalReadWarning}, {@link ModuleWarning} and {@link HostWarning}. A minor release may add further
 * codes, so code reading `kestrel.warnings` must handle a `code` it does not recognize instead of
 * assuming the shape of this union's current members.
 *
 * `hint` is what to do about it, absent when no fix is certain. Every other field besides `code` and `message` names the
 * context of the condition; a context field a condition has no value for is absent.
 */
export type BootWarning = UnemittedEventWarning | UnwrittenOptionalReadWarning | ModuleWarning | HostWarning;

/** An event trigger's event that no pipeline emits via `events.emit` and no module declares in `emits`. */
export interface UnemittedEventWarning {
  code: "unemitted-event";
  message: string;
  hint?: string;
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
  hint?: string;
  pipeline: string;
  step: string;
  key: string;
}

/** A condition a module reported from its `attach` hook through {@link AttachContext.warn}. */
export interface ModuleWarning {
  code: "module-warning";
  message: string;
  /** What to do about it; see {@link ModuleWarningInput.hint}. */
  hint?: string;
  /** The name of the module that reported it. */
  module: string;
  /** The module's stable name of the check that found it. */
  check: string;
  /** The pipeline it concerns; absent when it concerns none. */
  pipeline?: string;
  /** Present when the module marked the condition as safe to start with but not safe to deploy; see {@link ModuleWarningInput.stopsDeploy}. */
  stopsDeploy?: true;
  /** Present when the condition is worth knowing and no fault; see {@link ModuleWarningInput.note}. */
  note?: true;
}

/** A condition the host found before the boot and passed in {@link BootInput.warnings}. */
export interface HostWarningInput {
  /** The host's stable name of the check that found it. */
  check: string;
  /** What is wrong and why. It reaches the log, `kestrel.warnings` and the manifest, so it names no path, account or secret. */
  message: string;
  /** What to do about it; absent when no fix is certain. */
  hint?: string;
  /** The pipeline it concerns; absent when it concerns none. */
  pipeline?: string;
}

/** A {@link HostWarningInput} as `kestrel.warnings` carries it. */
export interface HostWarning extends HostWarningInput {
  code: "host-warning";
}

/** The warnings of the host as boot warnings, each logged once. */
export function hostWarnings(inputs: readonly HostWarningInput[], logger: Logger): HostWarning[] {
  return inputs.map(({ check, message, hint, pipeline }) => {
    const context = { check, ...(pipeline === undefined ? {} : { pipeline }), ...(hint === undefined ? {} : { hint }) };
    logWarn(logger, message, context);
    return { code: "host-warning", message, ...context };
  });
}

function allDeclaredWrites(steps: StepRegistry): Set<string> {
  const keys = new Set<string>();
  for (const step of steps.list()) {
    const description = typeof step.describe === "function" ? step.describe(PLACEHOLDER_ARG) : step.describe;
    for (const write of description.writes) keys.add(stripOptional(write));
  }
  return keys;
}

/** The optional reads of the composed pipelines whose key nothing writes, each logged once per step. */
export function warnUnwrittenOptionalReads(
  pipelines: ReadonlyMap<string, ResolvedPipeline>,
  steps: StepRegistry,
  logger: Logger,
): UnwrittenOptionalReadWarning[] {
  const written = allDeclaredWrites(steps);
  const triggerProvided = new Set<string>(CONTEXT_KEYS);
  const warnings: UnwrittenOptionalReadWarning[] = [];
  for (const pipeline of pipelines.values()) {
    for (const step of pipeline.steps) {
      for (const read of step.description.reads) {
        if (!read.endsWith("?")) continue;
        const key = stripOptional(read);
        if (satisfied(key, triggerProvided) || satisfied(key, written)) continue;
        const text = {
          message: `step optionally reads "${key}" but no registered step writes it and no trigger provides it`,
          hint: "correct the key in the reads of the step, or add the module whose step writes it",
        };
        logWarn(logger, text.message, { pipeline: pipeline.name, step: step.name, key, hint: text.hint });
        warnings.push({ code: "unwritten-optional-read", ...text, pipeline: pipeline.name, step: step.name, key });
      }
    }
  }
  return warnings;
}

interface WarningChannel {
  contextFor(module: string, introspection: Introspection): AttachContext;
  close(): void;
}

export function moduleWarningChannel(
  warnings: BootWarning[],
  built: () => Manifest | undefined,
  logger: Logger,
): WarningChannel {
  let open = true;
  return {
    contextFor(module, introspection) {
      return {
        ...introspection,
        warn(input: ModuleWarningInput) {
          if (!open)
            throw new Error(
              `${module}: warn() was called after the attach phase ended; report boot warnings from attach()`,
            );
          const warning: ModuleWarning = {
            code: "module-warning",
            message: input.message,
            ...(input.hint === undefined ? {} : { hint: input.hint }),
            module,
            check: input.check,
            ...(input.pipeline === undefined ? {} : { pipeline: input.pipeline }),
            ...(input.stopsDeploy === true ? { stopsDeploy: true } : {}),
            ...(input.note === true ? { note: true } : {}),
          };
          const data = {
            module,
            check: warning.check,
            ...(warning.pipeline === undefined ? {} : { pipeline: warning.pipeline }),
            ...(warning.hint === undefined ? {} : { hint: warning.hint }),
          };
          if (warning.note === true) logger.info(warning.message, data);
          else logWarn(logger, warning.message, data);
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
