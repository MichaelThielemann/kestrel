
import { pipelineSteps } from "@michaelthielemann/kestrel/definePipeline";
import { isRecord } from "./guards.ts";
import type { Rule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { hasModule, infoFinding, localModuleFiles, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";

const ON_CALL = /\.on\(\s*(['"])([^'"]+)\1/g;

function subscribedEventsIn(source: string): string[] {
  const events = new Set<string>();
  for (const match of source.matchAll(ON_CALL)) events.add(match[2]!);
  return [...events];
}

/** `runtime/bus-subscriber-queue`: with events-queue, a programmatic `events.on` subscriber no longer sees events a pipeline step emits — the queue never touches the bus. */
export const busSubscriberQueueRule: Rule = {
  id: "runtime/bus-subscriber-queue",
  check(ctx) {
    if (!hasModule(ctx, "events-queue")) return [];
    const triggerEvents = new Set(ctx.project.input.config.triggers.flatMap((t) => ("event" in t ? [t.event] : [])));
    const findings: Finding[] = [];
    for (const [moduleName, file] of localModuleFiles(ctx)) {
      const source = ctx.readFile(file);
      if (source === undefined) continue;
      const subscribed = subscribedEventsIn(source).filter((e) => triggerEvents.has(e));
      if (subscribed.length === 0) continue;
      findings.push(infoFinding(`runtime/bus-subscriber-queue:${moduleName}`, "runtime/bus-subscriber-queue", `module "${moduleName}" subscribes to ${subscribed.join(", ")} with .on(...); with events-queue, a pipeline step's events.emit never touches the bus, so this subscriber stops seeing it`, "move the logic into a pipeline the event triggers, or keep events-direct", { file, module: moduleName }, upgradingDocs("runtime-bus-subscriber-queue")));
    }
    return findings;
  },
};

/** `delivery/dependents`: a `delivery-static` project that publishes on events but does not mark dependent outputs refreshes a page only when that page itself is saved. */
export const deliveryDependentsRule: Rule = {
  id: "delivery/dependents",
  check(ctx) {
    const entry = moduleEntry(ctx, "delivery-static");
    if (entry === undefined) return [];
    const { config, pipelines } = ctx.project.input;
    const stepsOf = new Map(pipelines.map((p) => [p.name, pipelineSteps(p.steps)]));
    const runs = (pipeline: string, step: string): boolean => (stepsOf.get(pipeline) ?? []).some((s) => s === step || s.startsWith(`${step}:`));
    const eventTriggers = config.triggers.flatMap((t) => ("event" in t ? [t] : []));
    if (!eventTriggers.some((t) => runs(t.pipeline, "delivery.publish"))) return [];
    const missing: string[] = [];
    if (!pipelines.some((p) => runs(p.name, "delivery.markDependents"))) missing.push("no pipeline runs delivery.markDependents:<type>, so a page is re-rendered only when it is saved itself, not when the settings, a referenced document or a linked page change");
    if (!config.triggers.some((t) => "cron" in t && runs(t.pipeline, "delivery.resumeStale"))) missing.push("no cron runs delivery.resumeStale, the recovery pass for re-renders a stopped process left behind");
    const dependencies = isRecord(entry.config) && isRecord(entry.config.dependencies) ? entry.config.dependencies : {};
    if (dependencies.render === "events" && !eventTriggers.some((t) => t.event === "delivery.outputStale" && runs(t.pipeline, "delivery.republishOutput"))) missing.push('dependencies.render is "events" but no trigger runs delivery.republishOutput on delivery.outputStale, which fails boot');
    if (missing.length === 0) return [];
    return [infoFinding("delivery/dependents", "delivery/dependents", `delivery-static publishes on events, but ${missing.join("; ")}`, "add dependents pipelines (delivery.markDependents:<type>) on the change events of pages, settings, media and every collection a page shows, and a resumeStale cron; with render \"events\", also the job triggers on delivery.outputStale, delivery.indexesStale and, with llms.full, delivery.llmsStale", { file: ctx.project.configFile }, upgradingDocs("delivery-dependents"))];
  },
};

export const INFO_RULES: readonly Rule[] = [busSubscriberQueueRule, deliveryDependentsRule];
