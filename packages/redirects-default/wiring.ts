import type { AttachContext } from "@michaelthielemann/kestrel/defineModule";
import { REDIRECTS_STALE } from "./impl.ts";

/**
 * Throws when a pipeline runs `redirects.requestRefresh` and nothing would write redirects.json on the request, and
 * warns when no cron writes it either, since a request an in-memory bus holds is lost when the process ends.
 */
export function checkRefreshWiring(kestrel: AttachContext): void {
  const { modules, pipelines, triggers } = kestrel.describe();
  const running = (step: string): string[] =>
    pipelines.filter(({ steps }) => steps.some(({ name }) => name === step)).map(({ name }) => name);
  const asking = running("redirects.requestRefresh");
  if (asking.length === 0) return;
  const named = `redirects/default: redirects.requestRefresh runs in ${asking.join(", ")}, but`;
  if (!modules.some(({ provides }) => provides.includes("events@1"))) {
    throw new Error(
      `${named} no active module provides "events@1", so nothing hears the request; add an events module, or run redirects.export in its place`,
    );
  }
  const exporting = new Set(running("redirects.export"));
  if (!triggers.events.some(({ event, pipeline }) => event === REDIRECTS_STALE && exporting.has(pipeline))) {
    throw new Error(
      `${named} no trigger runs a pipeline with redirects.export on "${REDIRECTS_STALE}", so redirects.json would not follow a moved page; add the trigger { event: "${REDIRECTS_STALE}", pipeline: "refreshRedirects" } and the pipeline refreshRedirects with redirects.skipCurrent and redirects.export`,
    );
  }
  if (!triggers.crons.some(({ pipeline }) => exporting.has(pipeline))) {
    kestrel.warn?.({
      check: "redirects-recovery",
      message:
        "redirects.requestRefresh asks for redirects.json, but no cron runs a pipeline with redirects.export, so a request lost with the process that held it leaves the file behind until the next moved page",
      hint: "run the pipeline with redirects.skipCurrent and redirects.export also on a cron, such as */5 * * * *",
    });
  }
}

const LIST_STEPS = ["redirects.export", "redirects.skipCurrent", "redirects.render"];
const ASKING_STEPS = [...LIST_STEPS, "redirects.listAuto"];
const FIELD = "deliveredPaths";

/**
 * Throws when a step that answers the published list, or which redirects are in it, does not learn where the pages are delivered although
 * `waitForDelivery` is on, or learns it although it is off: the list would change with the pipeline that wrote it
 * last, or the setting without effect go unnoticed. Warns when a step in front writes the field in some runs only,
 * and when it is off on a site that delivers static files.
 */
export function checkListWiring(kestrel: AttachContext, waitForDelivery: boolean): void {
  const answering = kestrel.describe().pipelines.flatMap(({ name: pipeline, steps }) =>
    steps.flatMap(({ name: step }, at) => {
      if (!ASKING_STEPS.includes(step)) return [];
      const writes = steps.slice(0, at).flatMap(({ description }) => description.writes);
      return [
        { step, where: `${step} in ${pipeline}`, knows: writes.includes(FIELD), may: writes.includes(`${FIELD}?`) },
      ];
    }),
  );
  const named = (found: ReadonlyArray<{ where: string }>): string => found.map(({ where }) => where).join(", ");
  if (!waitForDelivery) {
    const asking = answering.filter(({ knows, may }) => knows || may);
    if (asking.length > 0)
      throw new Error(
        `redirects/default: a step in front of ${named(asking)} writes ${FIELD}, but waitForDelivery is off, so automatic redirects to pages that are not delivered are published all the same; set waitForDelivery: true, or remove the step`,
      );
    return warnBeforeDelivery(
      kestrel,
      answering.some(({ step }) => LIST_STEPS.includes(step)),
    );
  }
  const without = answering.filter(({ knows, may }) => !knows && !may);
  if (without.length > 0) {
    throw new Error(
      `redirects/default: waitForDelivery is on, but no step in front of ${named(without)} writes ${FIELD}, so it cannot tell which pages are delivered; run delivery.deliveredPaths, or another step that writes ${FIELD}, in front of it`,
    );
  }
  const uncertain = answering.filter(({ knows }) => !knows);
  if (uncertain.length > 0) {
    kestrel.warn?.({
      check: "redirects-delivered-paths",
      message: `waitForDelivery is on, but the steps in front of ${named(uncertain)} write ${FIELD} in some runs only, and a run without it fails`,
      hint: "run delivery.deliveredPaths in front of it",
    });
  }
}

function warnBeforeDelivery(kestrel: AttachContext, answers: boolean): void {
  const { modules, pipelines } = kestrel.describe();
  const records = pipelines.some(({ steps }) => steps.some(({ name }) => name === "redirects.recordMoves"));
  if (!answers || !records || !modules.some(({ name }) => name === "delivery/static")) return;
  kestrel.warn?.({
    check: "redirects-before-delivery",
    message:
      "the old address of a moved page is redirected before delivery/static has stored the page at the new one, because waitForDelivery of redirects/default is off: a host that answers from the stored files and redirects.json leads visitors to an address without a page while the render runs or fails",
    hint: "set waitForDelivery: true in the config of redirects/default, run delivery.deliveredPaths in front of redirects.export, redirects.skipCurrent, redirects.render and redirects.listAuto, and trigger the pipeline that writes redirects.json on delivery.pathsChanged",
  });
}
