import type { AttachContext } from "@michaelthielemann/kestrel/defineModule";
import { REDIRECTS_STALE } from "./impl.ts";

/**
 * Throws when a pipeline runs `redirects.requestRefresh` and nothing would write redirects.json on the request, and
 * warns when no cron writes it either, since a request an in-memory bus holds is lost when the process ends.
 */
export function checkRefreshWiring(kestrel: AttachContext): void {
  const { modules, pipelines, triggers } = kestrel.describe();
  const running = (step: string): string[] => pipelines.filter(({ steps }) => steps.some(({ name }) => name === step)).map(({ name }) => name);
  const asking = running("redirects.requestRefresh");
  if (asking.length === 0) return;
  const named = `redirects/default: redirects.requestRefresh runs in ${asking.join(", ")}, but`;
  if (!modules.some(({ provides }) => provides.includes("events@1"))) {
    throw new Error(`${named} no active module provides "events@1", so nothing hears the request; add an events module, or run redirects.export in its place`);
  }
  const exporting = new Set(running("redirects.export"));
  if (!triggers.events.some(({ event, pipeline }) => event === REDIRECTS_STALE && exporting.has(pipeline))) {
    throw new Error(`${named} no trigger runs a pipeline with redirects.export on "${REDIRECTS_STALE}", so redirects.json would not follow a moved page; add the trigger { event: "${REDIRECTS_STALE}", pipeline: "refreshRedirects" } and the pipeline refreshRedirects with redirects.skipCurrent and redirects.export`);
  }
  if (!triggers.crons.some(({ pipeline }) => exporting.has(pipeline))) {
    kestrel.warn?.({ check: "redirects-recovery", message: "redirects.requestRefresh asks for redirects.json, but no cron runs a pipeline with redirects.export, so a request lost with the process that held it leaves the file behind until the next moved page", hint: "run the pipeline with redirects.skipCurrent and redirects.export also on a cron, such as */5 * * * *" });
  }
}
