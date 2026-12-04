import type { EventEntry, ModuleDefinition } from "./defineModule.ts";
import type { UnemittedEventWarning } from "./bootWarning.ts";
import { pipelineSteps, type PipelineDefinition } from "./definePipeline.ts";
import { logWarn, type Logger } from "./logger.ts";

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
  if (!Array.isArray(names) || !names.every((n): n is string => typeof n === "string" && n !== "")) return "emitsFromConfig() must return an array of non-empty event names";
  return [...new Set(names)];
}

export function warnUnemittedEvents(modules: readonly ModuleDefinition[], computedEmits: ReadonlyMap<ModuleDefinition, readonly string[]>, definitions: ReadonlyMap<string, PipelineDefinition>, events: readonly EventEntry[], logger: Logger): UnemittedEventWarning[] {
  const emitted = new Set<string>();
  for (const def of definitions.values()) {
    for (const step of pipelineSteps(def.steps)) {
      const event = emittedEvent(step);
      if (event !== undefined) emitted.add(event);
    }
  }
  for (const mod of modules) for (const event of [...(mod.emits ?? []), ...(computedEmits.get(mod) ?? [])]) emitted.add(event);
  const warnings: UnemittedEventWarning[] = [];
  for (const entry of events) {
    if (emitted.has(entry.event)) continue;
    const message = "event trigger listens to an event no pipeline emits via events.emit and no module declares in emits";
    logWarn(logger, message, { event: entry.event, pipeline: entry.pipeline });
    warnings.push({ code: "unemitted-event", message, pipeline: entry.pipeline, event: entry.event });
  }
  return warnings;
}
