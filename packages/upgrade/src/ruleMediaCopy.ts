import { dirname, join } from "node:path";
import { pipelineSteps } from "@michaelthielemann/kestrel/definePipeline";
import { createPipelineFile, insertTriggers } from "./edits.ts";
import { isRecord } from "./guards.ts";
import type { Rule, RuleContext } from "./plugin.ts";
import { combineEditParts, finding, hasModule, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";

export function publicCopyConfigured(ctx: RuleContext, token: string): boolean {
  const entry = moduleEntry(ctx, token);
  return entry !== undefined && isRecord(entry.config) && isRecord(entry.config.publicCopy);
}

export function deliveryStaticHasOldMedia(ctx: RuleContext): boolean {
  const entry = moduleEntry(ctx, "delivery-static");
  return entry !== undefined && isRecord(entry.config) && isRecord(entry.config.media);
}

export function runsStep(ctx: RuleContext, step: string): boolean {
  return ctx.project.input.pipelines.some((def) => pipelineSteps(def.steps).some((s) => s.split(":")[0] === step));
}

export function pipelinesDirOf(ctx: RuleContext): string | undefined {
  const first = ctx.project.pipelineFiles[0]?.file;
  return first === undefined ? undefined : dirname(first);
}

const MEDIA_REPAIR_RULE_ID = "pipelines/media-repair";

interface RepairNames {
  repair: string;
  sync: string;
  httpPath: string;
}

const MEDIA_REPAIR_NAMES: RepairNames = { repair: "repairPublicMedia", sync: "syncPublicMedia", httpPath: "/admin/media/repair-public" };
const IMAGES_REPAIR_NAMES: RepairNames = { repair: "repairPublicImages", sync: "syncPublicImages", httpPath: "/admin/images/repair-public" };

function pipelineNameTaken(ctx: RuleContext, name: string): boolean {
  return ctx.project.input.pipelines.some((def) => def.name === name);
}

function normalizedHttpTrigger(trigger: string): string {
  const [method = "", ...rest] = trigger.trim().split(/\s+/);
  const path = rest.join(" ");
  return `${method.toUpperCase()} ${path.length > 1 ? path.replace(/\/+$/, "") : path}`;
}

function httpTriggerTaken(ctx: RuleContext, path: string): boolean {
  const wanted = normalizedHttpTrigger(`POST ${path}`);
  return ctx.project.input.config.triggers.some((t) => "http" in t && normalizedHttpTrigger(t.http) === wanted);
}

/** `pipelines/media-repair`: `publicCopy` needs a pipeline running `media.syncPublic`/`images.syncPublic` for each module that has it, or that module's public copy tree never repairs itself once it drifts from what is stored. */
export const mediaRepairRule: Rule = {
  id: MEDIA_REPAIR_RULE_ID,
  check(ctx) {
    const migrating = deliveryStaticHasOldMedia(ctx);
    const mediaPublicCopy = publicCopyConfigured(ctx, "media-default") || migrating;
    const imagesPublicCopy = hasModule(ctx, "images-default") && (publicCopyConfigured(ctx, "images-default") || migrating);
    const wanted = [mediaPublicCopy && "media.syncPublic", imagesPublicCopy && "images.syncPublic"].filter((step) => step !== false);
    const syncSteps = wanted.filter((step) => !runsStep(ctx, step));
    if (syncSteps.length === 0) return [];

    const partial = syncSteps.length < wanted.length;
    const names = partial && syncSteps[0] === "images.syncPublic" ? IMAGES_REPAIR_NAMES : MEDIA_REPAIR_NAMES;
    const message = `publicCopy is set, but no pipeline runs ${syncSteps.join(" or ")}; the public copy tree drifts from what is stored without a repair pass`;
    const suggestion = `add a ${names.repair} pipeline (steps: authn.requireUser, authz.require:media.manage, ${syncSteps.join(", ")}) behind an admin HTTP trigger, and a ${names.sync} pipeline (steps: ${syncSteps.join(", ")}) on a nightly cron trigger`;
    const docs = upgradingDocs("pipelines-media-repair");
    const dir = pipelinesDirOf(ctx);
    const configSource = ctx.readFile(ctx.project.configFile);
    const nameClash = pipelineNameTaken(ctx, names.repair) || pipelineNameTaken(ctx, names.sync) || httpTriggerTaken(ctx, names.httpPath);
    if (dir === undefined || configSource === undefined || nameClash) {
      return [finding(MEDIA_REPAIR_RULE_ID, MEDIA_REPAIR_RULE_ID, message, `${suggestion} by hand`, {}, undefined, docs, "info")];
    }
    const triggerEdit = insertTriggers(ctx.project.configFile, configSource, [
      `{ http: "POST ${names.httpPath}", pipeline: "${names.repair}" }`,
      `{ cron: "45 3 * * *", pipeline: "${names.sync}" }`,
    ]);
    const { edits, missing } = combineEditParts({
      [`${names.repair} pipeline file`]: [createPipelineFile(join(dir, `${names.repair}.ts`), { name: names.repair, steps: ["authn.requireUser", "authz.require:media.manage", ...syncSteps] })],
      [`${names.sync} pipeline file`]: [createPipelineFile(join(dir, `${names.sync}.ts`), { name: names.sync, steps: syncSteps })],
      "the HTTP and cron triggers": triggerEdit === undefined ? undefined : [triggerEdit],
    });
    return [finding(MEDIA_REPAIR_RULE_ID, MEDIA_REPAIR_RULE_ID, message, missing.length > 0 ? `${suggestion} by hand; could not locate: ${missing.join(", ")}` : suggestion, {}, edits, docs, "info")];
  },
};
