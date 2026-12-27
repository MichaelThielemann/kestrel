import type { ResolvedPipeline } from "./runner.ts";
import { throwSink, type Sink } from "./sink.ts";
import type { Route } from "./triggers/http.ts";
import { CONTEXT_KEYS, overlaps, satisfied, stripOptional } from "./writes.ts";

function routeParams(route: Route): Set<string> {
  const names = new Set<string>();
  for (const segment of route.segments) {
    if (segment.startsWith(":") || segment.startsWith("*")) names.add(segment.slice(1));
  }
  return names;
}

function commonParams(routes: readonly Route[]): string[] {
  const [first, ...rest] = routes;
  if (first === undefined) return [];
  return [...routeParams(first)].filter((name) => rest.every((route) => routeParams(route).has(name)));
}

function apply(write: string, sets: readonly Set<string>[]): void {
  if (write.endsWith("?")) return;
  for (const set of sets) {
    for (const existing of [...set]) {
      if (existing.startsWith(`${write}.`)) set.delete(existing);
    }
    set.add(write);
  }
}

/** Checks a pipeline's reads against what runs before them, reporting every bad read of every step through the sink. */
export function checkDataflowCollecting(
  sink: Sink,
  pipeline: ResolvedPipeline,
  httpRoutes: readonly Route[],
  hasCronTrigger: boolean,
  hasEventTrigger: boolean,
): void {
  const available = new Set<string>(CONTEXT_KEYS);
  for (const param of commonParams(httpRoutes)) available.add(`params.${param}`);
  const written = new Set<string>();
  const optionallyWritten = new Set<string>();

  for (let i = 0; i < pipeline.steps.length; i++) {
    const step = pipeline.steps[i]!;
    for (const read of step.description.reads) {
      const optional = read.endsWith("?");
      const key = stripOptional(read);
      if (key.startsWith("payload.")) continue;
      let ok: boolean;
      if (key.startsWith("params.")) {
        ok = available.has(key) || hasEventTrigger || (httpRoutes.length === 0 && !hasCronTrigger);
      } else {
        ok = satisfied(key, available);
      }
      if (ok) continue;
      if (optional) {
        if (satisfied(key, optionallyWritten)) continue;
        const laterWriter = pipeline.steps
          .slice(i + 1)
          .find((later) => later.description.writes.some((write) => overlaps(key, stripOptional(write))));
        if (laterWriter) {
          sink.fail(
            "optional-read-order",
            `pipelines/${pipeline.name}`,
            `step "${step.name}" optionally reads "${key}" but step "${laterWriter.name}" writes it later`,
            { step: step.name },
          );
        }
        continue;
      }
      sink.fail(
        "unsatisfied-read",
        `pipelines/${pipeline.name}`,
        `step "${step.name}" reads "${read}" but no earlier step writes it (earlier writes: ${written.size === 0 ? "none" : [...written].join(", ")})`,
        { step: step.name },
      );
    }
    const missingQuery = (step.description.requiredQuery ?? []).filter((key) => !satisfied(`query.${key}`, written));
    if ((hasCronTrigger || hasEventTrigger) && missingQuery.length > 0) {
      sink.fail(
        "unsatisfied-read",
        `pipelines/${pipeline.name}`,
        `step "${step.name}" requires the query parameter${missingQuery.length === 1 ? "" : "s"} ${missingQuery.map((key) => `"${key}"`).join(", ")}, which a run of the pipeline's ${hasCronTrigger ? "cron" : "event"} trigger never carries and no earlier step is sure to write`,
        { step: step.name },
      );
    }
    for (const write of step.description.writes) {
      if (write.endsWith("?")) optionallyWritten.add(stripOptional(write));
      apply(write, [available, written]);
    }
  }
}

/** Throws on the first bad read. */
export function checkDataflow(
  pipeline: ResolvedPipeline,
  httpRoutes: readonly Route[],
  hasCronTrigger: boolean,
  hasEventTrigger: boolean,
): void {
  checkDataflowCollecting(throwSink(), pipeline, httpRoutes, hasCronTrigger, hasEventTrigger);
}
