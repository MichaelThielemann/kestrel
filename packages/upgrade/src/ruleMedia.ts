import { pipelineSteps } from "@michaelthielemann/kestrel/definePipeline";
import { replaceModuleConfigValue, setModuleConfigProperties, swapPipelineSteps } from "./edits.ts";
import { isRecord } from "./guards.ts";
import type { Rule, RuleContext } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { finding, fileForPipeline, hasModule, infoFinding, moduleEntry, pipelinesTriggeredBy, upgradingDocs } from "./ruleHelpers.ts";
import { mediaRepairRule } from "./ruleMediaCopy.ts";

function normalizePublicPath(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

function stringConfig(config: unknown, key: string): string | undefined {
  return isRecord(config) && typeof config[key] === "string" ? config[key] : undefined;
}

const MEDIA_PUBLIC_PATH_RULE_ID = "modules/media-public-path";

/** `modules/media-public-path`: images-default's `publicPath` must match media-default's, without a trailing slash a 5.x regex once allowed. */
export const mediaPublicPathRule: Rule = {
  id: MEDIA_PUBLIC_PATH_RULE_ID,
  check(ctx) {
    const mediaDefault = moduleEntry(ctx, "media-default");
    const imagesDefault = moduleEntry(ctx, "images-default");
    if (mediaDefault === undefined || imagesDefault === undefined) return [];
    const mediaPath = normalizePublicPath(stringConfig(mediaDefault.config, "publicPath") ?? "/media");
    const rawImagesPath = stringConfig(imagesDefault.config, "publicPath") ?? "/media";
    const imagesPath = normalizePublicPath(rawImagesPath);
    if (imagesPath === mediaPath && rawImagesPath === imagesPath) return [];

    const where = { module: imagesDefault.use, path: "publicPath" };
    const message = `images-default's publicPath ("${rawImagesPath}") does not match media-default's ("${mediaPath}"); a mismatch answers 404 for every image variant path`;
    const suggestion = `set images-default's publicPath to "${mediaPath}"`;
    const docs = upgradingDocs("modules-media-public-path");
    const source = ctx.readFile(ctx.project.configFile);
    if (source === undefined) return [finding(MEDIA_PUBLIC_PATH_RULE_ID, MEDIA_PUBLIC_PATH_RULE_ID, message, `${suggestion} by hand`, where, undefined, docs, "warning")];
    const edits = setModuleConfigProperties(ctx.project.configFile, source, { use: imagesDefault.use, assignments: { publicPath: `"${mediaPath}"` } });
    return [finding(MEDIA_PUBLIC_PATH_RULE_ID, MEDIA_PUBLIC_PATH_RULE_ID, message, edits === undefined ? `${suggestion} by hand` : suggestion, where, edits, docs, "warning")];
  },
};

function pipelinesRunning(ctx: RuleContext, step: string): string[] {
  return ctx.project.input.pipelines.filter((def) => pipelineSteps(def.steps).some((s) => s.split(":")[0] === step)).map((def) => def.name);
}

function anonymousGrants(ctx: RuleContext, permission: string): boolean {
  const authz = moduleEntry(ctx, "authz-roles");
  if (authz === undefined || !isRecord(authz.config) || !Array.isArray(authz.config.anonymous)) return false;
  return authz.config.anonymous.some((p) => p === permission || p === "*");
}

const IMAGES_RESUME_CRON_RULE_ID = "pipelines/images-resume-cron";

/** `pipelines/images-resume-cron`: images-default's availability now depends on the background repair pass (`images.resume`) running on a schedule. */
export const imagesResumeCronRule: Rule = {
  id: IMAGES_RESUME_CRON_RULE_ID,
  check(ctx) {
    if (!hasModule(ctx, "images-default")) return [];
    const runners = pipelinesRunning(ctx, "images.resume");
    const cronPipelines = pipelinesTriggeredBy(ctx, "cron");
    if (runners.some((name) => cronPipelines.has(name))) return [];
    const message =
      runners.length === 0
        ? "images-default is configured, but no pipeline runs images.resume; availability now depends on the background repair pass for a failed placement, a missed plan or an idempotent re-upload"
        : `images-default is configured and ${runners.join(", ")} runs images.resume, but it has no cron trigger, so the repair pass never runs on a schedule`;
    return [
      finding(
        IMAGES_RESUME_CRON_RULE_ID,
        IMAGES_RESUME_CRON_RULE_ID,
        message,
        'add a resumeImages pipeline (steps: ["images.resume"]) on a cron trigger, e.g. { cron: "*/5 * * * *", pipeline: "resumeImages" }',
        {},
        undefined,
        upgradingDocs("pipelines-images-resume-cron"),
        "warning",
      ),
    ];
  },
};

const MEDIA_DELETE_ORDER_RULE_ID = "pipelines/media-delete-order";
const DELETE_ORDER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["media.remove", "images.remove"],
  ["media.removeFolder", "images.removeMany"],
  ["media.purge", "images.removeMany"],
];

/** `pipelines/media-delete-order`: a delete must run before the images cleanup it triggers, or a render finishing in between leaves a public copy or a private blob behind; a folder delete should also raise `media.deleted` for a subscriber to react to. */
export const mediaDeleteOrderRule: Rule = {
  id: MEDIA_DELETE_ORDER_RULE_ID,
  check(ctx) {
    const findings: Finding[] = [];
    for (const def of ctx.project.input.pipelines) {
      const steps = pipelineSteps(def.steps);
      const base = steps.map((s) => s.split(":")[0]!);
      for (const [mediaStep, imagesStep] of DELETE_ORDER_PAIRS) {
        const mediaIndex = base.indexOf(mediaStep);
        const imagesIndex = base.indexOf(imagesStep);
        if (mediaIndex === -1 || imagesIndex === -1 || mediaIndex < imagesIndex) continue;
        const message = `pipeline "${def.name}" runs ${imagesStep} before ${mediaStep}; a render finishing after the delete can leave a public copy or a private blob behind`;
        const suggestion = `move ${mediaStep} before ${imagesStep}`;
        const docs = upgradingDocs("pipelines-media-delete-order");
        const file = fileForPipeline(ctx, def.name);
        const source = file === undefined ? undefined : ctx.readFile(file);
        if (file === undefined || source === undefined) {
          findings.push(finding(`${MEDIA_DELETE_ORDER_RULE_ID}:${def.name}:${imagesStep}`, MEDIA_DELETE_ORDER_RULE_ID, message, `${suggestion} by hand`, { pipeline: def.name }, undefined, docs, "warning"));
          continue;
        }
        const edits = swapPipelineSteps(file, source, { pipelineName: def.name, earlier: mediaStep, later: imagesStep });
        findings.push(finding(`${MEDIA_DELETE_ORDER_RULE_ID}:${def.name}:${imagesStep}`, MEDIA_DELETE_ORDER_RULE_ID, message, edits === undefined ? `${suggestion} by hand` : suggestion, { pipeline: def.name }, edits, docs, "warning"));
      }
      if (base.includes("media.removeFolder") && !steps.includes("events.emit:media.deleted")) {
        findings.push(
          infoFinding(
            `${MEDIA_DELETE_ORDER_RULE_ID}:${def.name}:emit`,
            MEDIA_DELETE_ORDER_RULE_ID,
            `pipeline "${def.name}" runs media.removeFolder without events.emit:media.deleted afterwards`,
            "add events.emit:media.deleted (and events.relay) after the removal, so a subscriber can react to the deleted ids",
            { pipeline: def.name },
            upgradingDocs("pipelines-media-delete-order"),
          ),
        );
      }
    }
    return findings;
  },
};

const ANONYMOUS_MEDIA_LIST_RULE_ID = "runtime/anonymous-media-list";

/** `runtime/anonymous-media-list`: an anonymous `media.read` grant no longer opens listing and folders — media-default's own `anonymousList: "all"` does that now. */
export const anonymousMediaListRule: Rule = {
  id: ANONYMOUS_MEDIA_LIST_RULE_ID,
  check(ctx) {
    if (!anonymousGrants(ctx, "media.read")) return [];
    const mediaDefault = moduleEntry(ctx, "media-default");
    if (mediaDefault === undefined) return [];
    const anonymousList = stringConfig(mediaDefault.config, "anonymousList") ?? "ids";
    if (anonymousList === "all") return [];
    return [
      infoFinding(
        ANONYMOUS_MEDIA_LIST_RULE_ID,
        ANONYMOUS_MEDIA_LIST_RULE_ID,
        'authz-roles grants anonymous media.read, but media-default\'s anonymousList is "ids" (the default): an anonymous caller can still only fetch media by explicit ids, not list or browse folders (401)',
        'set media-default\'s anonymousList to "all" to let anonymous callers list and browse folders too, or leave it as is if that is intended',
        { module: mediaDefault.use },
        upgradingDocs("runtime-anonymous-media-list"),
      ),
    ];
  },
};
const MEDIA_COLLECTION = "media_items";

const REFERENCES_MEDIA_TARGET_RULE_ID = "modules/references-media-target";

/** `modules/references-media-target`: a references-default target reading media-default's collection becomes `{ media: true }`, which reads the ready files through `media@1`; any other `{ collection }` target must name the project's own collection. */
export const referencesMediaTargetRule: Rule = {
  id: REFERENCES_MEDIA_TARGET_RULE_ID,
  check(ctx) {
    const references = moduleEntry(ctx, "references-default");
    if (references === undefined || !isRecord(references.config) || !isRecord(references.config.targets)) return [];
    const mediaProvided = hasModule(ctx, "media-default");
    const docs = upgradingDocs("modules-references-media-target");
    const source = ctx.readFile(ctx.project.configFile);
    const findings: Finding[] = [];
    for (const [name, target] of Object.entries(references.config.targets)) {
      const collection = isRecord(target) ? stringConfig(target, "collection") : undefined;
      if (collection === undefined) continue;
      const id = `${REFERENCES_MEDIA_TARGET_RULE_ID}:${name}`;
      const where = { module: references.use, path: `targets.${name}` };
      if (collection !== MEDIA_COLLECTION) {
        findings.push(infoFinding(id, REFERENCES_MEDIA_TARGET_RULE_ID, `references-default's target "${name}" reads the collection "${collection}" directly`, 'keep it only if the collection is the project\'s own; for another module\'s data, use a target that reads through that module\'s contract ({ content: "<type>" }, { media: true })', where, docs));
        continue;
      }
      if (!mediaProvided) continue;
      const message = `references-default's target "${name}" reads media-default's collection "${MEDIA_COLLECTION}" directly; { media: true } reads the ready files through media@1 instead, so an upload in flight or a file being deleted no longer counts as existing`;
      const suggestion = `set references-default's target "${name}" to { media: true }`;
      const edit = source === undefined ? undefined : replaceModuleConfigValue(ctx.project.configFile, source, { use: references.use, path: ["targets", name], toText: "{ media: true }" });
      findings.push(finding(id, REFERENCES_MEDIA_TARGET_RULE_ID, message, edit === undefined ? `${suggestion} by hand` : suggestion, where, edit === undefined ? undefined : [edit], docs, "warning"));
    }
    return findings;
  },
};

const IMAGES_VARIANTS_CHANGED_RULE_ID = "events/images-variants-changed";

/** `events/images-variants-changed`: images-default announces a changed variant set as its own event, `images.variantsChanged`, never as `media.updated`. */
export const imagesVariantsChangedRule: Rule = {
  id: IMAGES_VARIANTS_CHANGED_RULE_ID,
  check(ctx) {
    if (!hasModule(ctx, "images-default")) return [];
    const triggers = ctx.project.input.config.triggers.flatMap((t) => ("event" in t ? [t] : []));
    const onVariants = new Set(triggers.filter((t) => t.event === "images.variantsChanged").map((t) => t.pipeline));
    const pipelines = [...new Set(triggers.filter((t) => t.event === "media.updated" && !onVariants.has(t.pipeline)).map((t) => t.pipeline))];
    return pipelines.map((pipeline) =>
      infoFinding(
        `${IMAGES_VARIANTS_CHANGED_RULE_ID}:${pipeline}`,
        IMAGES_VARIANTS_CHANGED_RULE_ID,
        `pipeline "${pipeline}" runs on media.updated; images-default announces that an item's variants changed (placed, a size added or changed, a size pruned, a re-crop rendered, the focus changed, or any render that gave a variant a new ?v= (a changed size or format, a repair by images.resume, images.retryFailed, a size registered again after a prune)) as images.variantsChanged, never as media.updated`,
        `if "${pipeline}" should also react to variant changes (it re-renders pages that show media, for one), add the trigger { event: "images.variantsChanged", pipeline: "${pipeline}" }`,
        { pipeline },
        upgradingDocs("events-images-variants-changed"),
      ),
    );
  },
};

export const mediaRules: readonly Rule[] = [
  referencesMediaTargetRule,
  imagesVariantsChangedRule,
  mediaPublicPathRule,
  mediaRepairRule,
  imagesResumeCronRule,
  mediaDeleteOrderRule,
  anonymousMediaListRule,
];
