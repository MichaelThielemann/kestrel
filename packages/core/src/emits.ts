import type { EventEntry, ModuleDefinition } from "./defineModule.ts";
import type { UnemittedEventWarning } from "./bootWarning.ts";
import { pipelineSteps, type PipelineDefinition } from "./definePipeline.ts";
import { logWarn, type Logger } from "./logger.ts";
import { describeConfigIssue, effectiveModuleConfig, type ConfigDefaults } from "./zodSchema.ts";

const EVENTS_EMIT = "events.emit";

function emittedEvent(spec: string): string | undefined {
  if (!spec.startsWith(`${EVENTS_EMIT}:`)) return undefined;
  const arg = spec.slice(EVENTS_EMIT.length + 1);
  const query = arg.indexOf("?");
  return query === -1 ? arg : arg.slice(0, query);
}

export function eventsFromConfig(mod: ModuleDefinition, config: unknown): string[] | string {
  let names: unknown;
  try {
    names = mod.emitsFromConfig?.(config);
  } catch (err) {
    return `emitsFromConfig() threw: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!Array.isArray(names) || !names.every((n): n is string => typeof n === "string" && n !== ""))
    return "emitsFromConfig() must return an array of non-empty event names";
  return [...new Set(names)];
}

/**
 * The event names a module's `emitsFromConfig` returns for one config entry, with the entry's config and defaults
 * merged and parsed and the names checked exactly as boot does. `{ error }` carries the text boot would fail with;
 * a module without `emitsFromConfig` yields no names.
 */
export function moduleEventsFromConfig(
  mod: ModuleDefinition,
  entry: { config?: unknown; defaults?: ConfigDefaults | undefined } = {},
): { events: string[] } | { error: string } {
  if (mod.emitsFromConfig === undefined) return { events: [] };
  const effective = effectiveModuleConfig(entry);
  const parsed = mod.configSchema.safeParse(effective);
  if (!parsed.success)
    return {
      error: `invalid config: ${parsed.error.issues.map((i) => describeConfigIssue(mod.configSchema, i, effective)).join("; ")}`,
    };
  const events = eventsFromConfig(mod, parsed.data);
  return typeof events === "string" ? { error: events } : { events };
}

export function warnUnemittedEvents(
  modules: readonly ModuleDefinition[],
  computedEmits: ReadonlyMap<ModuleDefinition, readonly string[]>,
  definitions: ReadonlyMap<string, PipelineDefinition>,
  events: readonly EventEntry[],
  logger: Logger,
): UnemittedEventWarning[] {
  const emitted = new Set<string>();
  for (const def of definitions.values()) {
    for (const step of pipelineSteps(def.steps)) {
      const event = emittedEvent(step);
      if (event !== undefined) emitted.add(event);
    }
  }
  for (const mod of modules)
    for (const event of [...(mod.emits ?? []), ...(computedEmits.get(mod) ?? [])]) emitted.add(event);
  const warnings: UnemittedEventWarning[] = [];
  for (const entry of events) {
    if (emitted.has(entry.event)) continue;
    const message =
      "event trigger listens to an event no pipeline emits via events.emit and no module declares in emits or emitsFromConfig";
    const hint =
      "correct the event name in the trigger, or let what raises the event name it: a pipeline with events.emit, a module in emits";
    logWarn(logger, message, { event: entry.event, pipeline: entry.pipeline, hint });
    warnings.push({ code: "unemitted-event", message, hint, pipeline: entry.pipeline, event: entry.event });
  }
  return warnings;
}
