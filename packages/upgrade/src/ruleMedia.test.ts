import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BootCheck, PipelineDefinition } from "@michaelthielemann/kestrel";
import { applyEdits } from "./apply.ts";
import type { LoadedProject, RuleContext } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { readFileOrUndefined } from "./rules.ts";
import { anonymousMediaListRule, imagesResumeCronRule, imagesVariantsChangedRule, mediaDeleteOrderRule, mediaPublicPathRule, referencesMediaTargetRule } from "./ruleMedia.ts";
import { mediaRepairRule } from "./ruleMediaCopy.ts";

interface ModuleSpec {
  use: string;
  config?: Record<string, unknown>;
  defaults?: { from: string; values: Record<string, unknown> };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kestrel-upgrade-media-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function bootCheck(): BootCheck {
  return { errors: [], warnings: [], notChecked: [] };
}

async function project(
  modules: ModuleSpec[],
  extra: { pipelines?: PipelineDefinition[]; triggers?: unknown[]; moduleFiles?: Record<string, string>; withPipelinesDir?: boolean } = {},
): Promise<LoadedProject> {
  const configFile = join(dir, "kestrel.config.ts");
  const modulesText = modules.map((m) => `{ use: "${m.use}", config: ${JSON.stringify(m.config ?? {})}${m.defaults === undefined ? "" : `, defaults: ${JSON.stringify(m.defaults)}`} }`).join(", ");
  await writeFile(configFile, `export default defineConfig({ modules: [${modulesText}], triggers: ${JSON.stringify(extra.triggers ?? [])} });\n`);
  const pipelineFiles = extra.withPipelinesDir === true ? [{ file: join(dir, "pipelines", "existing.ts"), pipelines: ["existing"] }] : [];
  return {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    input: { config: { modules, triggers: (extra.triggers ?? []) as never }, modules: [], pipelines: extra.pipelines ?? [] },
    kind: "backend",
    configFile,
    moduleFiles: new Map(Object.entries(extra.moduleFiles ?? {})),
    pipelineFiles,
  };
}

function contextFor(p: LoadedProject): RuleContext {
  return { root: dir, scratch: dir, project: p, bootCheck: bootCheck(), readFile: readFileOrUndefined, answers: new Map() };
}
const MEDIA_DEFAULT = "@michaelthielemann/kestrel-media-default";
const IMAGES_DEFAULT = "@michaelthielemann/kestrel-images-default";
const AUTHZ_ROLES = "@michaelthielemann/kestrel-authz-roles";
const REFERENCES = "@michaelthielemann/kestrel-references-default";

function applied(p: LoadedProject, edits: Parameters<typeof applyEdits>[1]): string {
  return applyEdits(readFileOrUndefined(p.configFile)!, edits).text;
}

describe("modules/media-public-path", () => {
  it("does not fire when both publicPaths already match", async () => {
    const p = await project([
      { use: MEDIA_DEFAULT, config: { publicPath: "/api" } },
      { use: IMAGES_DEFAULT, config: { publicPath: "/api" } },
    ]);
    expect(await mediaPublicPathRule.check(contextFor(p))).toEqual([]);
  });

  it("sets images-default's publicPath to match media-default's", async () => {
    const p = await project([
      { use: MEDIA_DEFAULT, config: { publicPath: "/api" } },
      { use: IMAGES_DEFAULT, config: { publicPath: "/media" } },
    ]);
    const findings = await mediaPublicPathRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("warning");
    expect(findings[0]?.fix.kind).toBe("auto");
    const edits = findings[0]!.fix.kind === "auto" ? findings[0]!.fix.edits : [];
    const source = readFileOrUndefined(p.configFile)!;
    const { text } = applyEdits(source, edits);
    expect(text).toContain('kestrel-images-default", config: {"publicPath":"/api"}');
  });

  it("fires on a trailing slash a 5.x regex allowed, even when the paths otherwise agree", async () => {
    const p = await project([
      { use: MEDIA_DEFAULT, config: { publicPath: "/api" } },
      { use: IMAGES_DEFAULT, config: { publicPath: "/api/" } },
    ]);
    const findings = await mediaPublicPathRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
  });
});

describe("pipelines/media-repair", () => {
  it("does not fire without publicCopy configured anywhere", async () => {
    const p = await project([{ use: MEDIA_DEFAULT, config: {} }]);
    expect(await mediaRepairRule.check(contextFor(p))).toEqual([]);
  });

  it("does not fire once a pipeline runs the sync step of every module with publicCopy", async () => {
    const p = await project([{ use: MEDIA_DEFAULT, config: { publicCopy: { prefix: "site/" } } }], { pipelines: [{ name: "syncPublicMedia", steps: ["media.syncPublic", "images.syncPublic"] }] });
    expect(await mediaRepairRule.check(contextFor(p))).toEqual([]);
  });

  it("fires manual, without a pipelines directory to scaffold into", async () => {
    const p = await project([{ use: MEDIA_DEFAULT, config: { publicCopy: { prefix: "site/" } } }]);
    const findings = await mediaRepairRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fix.kind).toBe("manual");
    expect(findings[0]?.severity).toBe("info");
  });

  it("auto-fixes by creating both pipeline files and both triggers, when only media-default has publicCopy", async () => {
    const p = await project([{ use: MEDIA_DEFAULT, config: { publicCopy: { prefix: "site/" } } }], { triggers: [{ http: "GET /me", pipeline: "me" }], withPipelinesDir: true });
    const findings = await mediaRepairRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fix.kind).toBe("auto");
    const edits = findings[0]!.fix.kind === "auto" ? findings[0]!.fix.edits : [];
    const byFile = new Map(edits.map((e) => [e.file, e]));
    expect(byFile.get(join(dir, "pipelines", "repairPublicMedia.ts"))?.text).toContain("authz.require:media.manage");
    expect(byFile.get(join(dir, "pipelines", "syncPublicMedia.ts"))?.text).not.toContain("images.syncPublic");
    expect(byFile.get(join(dir, "pipelines", "repairPublicMedia.ts"))?.text).not.toContain("images.syncPublic");
    expect(findings[0]?.message).not.toContain("images.syncPublic");
    expect(findings[0]?.suggestion).not.toContain("images.syncPublic");
    const configEdit = edits.find((e) => e.file === p.configFile)!;
    const { text } = applyEdits(readFileOrUndefined(p.configFile)!, [configEdit]);
    expect(text).toContain('{ http: "POST /admin/media/repair-public", pipeline: "repairPublicMedia" }');
    expect(text).toContain('{ cron: "45 3 * * *", pipeline: "syncPublicMedia" }');
  });
  const syncStepsOf = async (modules: { use: string; config: Record<string, unknown> }[]): Promise<{ repair: string | undefined; sync: string | undefined; message: string | undefined }> => {
    const p = await project(modules, { withPipelinesDir: true });
    const [finding] = await mediaRepairRule.check(contextFor(p));
    const edits = finding?.fix.kind === "auto" ? finding.fix.edits : [];
    const byFile = new Map(edits.map((e) => [e.file, e.text]));
    return { repair: byFile.get(join(dir, "pipelines", "repairPublicMedia.ts")), sync: byFile.get(join(dir, "pipelines", "syncPublicMedia.ts")), message: finding?.message };
  };

  it("adds images.syncPublic only when images-default has publicCopy", async () => {
    const copy = { publicCopy: { prefix: "site/" } };
    const without = await syncStepsOf([{ use: MEDIA_DEFAULT, config: copy }, { use: IMAGES_DEFAULT, config: {} }]);
    expect(without.sync).toContain('"media.syncPublic"');
    expect(without.sync).not.toContain("images.syncPublic");
    expect(without.repair).not.toContain("images.syncPublic");
    expect(without.message).not.toContain("images.syncPublic");
    const withCopy = await syncStepsOf([{ use: MEDIA_DEFAULT, config: copy }, { use: IMAGES_DEFAULT, config: copy }]);
    expect(withCopy.sync).toContain('"images.syncPublic"');
    expect(withCopy.repair).toContain('"images.syncPublic"');
    expect(withCopy.message).toContain("images.syncPublic");
  });

  it("leaves out media.syncPublic when only images-default has publicCopy", async () => {
    const only = await syncStepsOf([{ use: MEDIA_DEFAULT, config: {} }, { use: IMAGES_DEFAULT, config: { publicCopy: { prefix: "site/" } } }]);
    expect(only.sync).toContain('"images.syncPublic"');
    expect(only.sync).not.toContain("media.syncPublic");
    expect(only.repair).not.toContain("media.syncPublic");
  });
});

describe("pipelines/media-repair with one sync step already running", () => {
  const copy = { publicCopy: { prefix: "site/" } };
  const both = [{ use: MEDIA_DEFAULT, config: copy }, { use: IMAGES_DEFAULT, config: copy }];
  const editsOf = (finding: Awaited<ReturnType<typeof mediaRepairRule.check>>[number] | undefined) => (finding?.fix.kind === "auto" ? finding.fix.edits : []);

  it("proposes only images.syncPublic when media.syncPublic runs", async () => {
    const p = await project(both, { pipelines: [{ name: "syncMedia", steps: ["media.syncPublic"] }], withPipelinesDir: true });
    const findings = await mediaRepairRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("images.syncPublic");
    expect(findings[0]?.message).not.toContain("media.syncPublic");
    const byFile = new Map(editsOf(findings[0]).map((e) => [e.file, e.text]));
    expect(byFile.get(join(dir, "pipelines", "syncPublicImages.ts"))).toContain('"images.syncPublic"');
    expect(byFile.get(join(dir, "pipelines", "syncPublicImages.ts"))).not.toContain("media.syncPublic");
    expect(byFile.get(join(dir, "pipelines", "repairPublicImages.ts"))).toContain("authz.require:media.manage");
    expect(byFile.has(join(dir, "pipelines", "syncPublicMedia.ts"))).toBe(false);
  });

  it("proposes only media.syncPublic when images.syncPublic runs", async () => {
    const p = await project(both, { pipelines: [{ name: "syncImages", steps: ["images.syncPublic"] }], withPipelinesDir: true });
    const [finding] = await mediaRepairRule.check(contextFor(p));
    expect(finding?.message).toContain("media.syncPublic");
    expect(finding?.message).not.toContain("images.syncPublic");
    const byFile = new Map(editsOf(finding).map((e) => [e.file, e.text]));
    expect(byFile.get(join(dir, "pipelines", "syncPublicMedia.ts"))).not.toContain("images.syncPublic");
    expect(byFile.get(join(dir, "pipelines", "syncPublicMedia.ts"))).toContain('"media.syncPublic"');
  });

  it("stays manual when the proposed pipeline name is already taken", async () => {
    const p = await project(both, { pipelines: [{ name: "syncPublicMedia", steps: ["media.syncPublic"] }, { name: "syncPublicImages", steps: ["noop"] }], withPipelinesDir: true });
    const [finding] = await mediaRepairRule.check(contextFor(p));
    expect(finding?.message).toContain("images.syncPublic");
    expect(finding?.fix.kind).toBe("manual");
  });

  it("stays manual when the admin trigger path is already in use", async () => {
    const p = await project(both, {
      pipelines: [{ name: "syncMedia", steps: ["media.syncPublic"] }],
      triggers: [{ http: "POST /admin/images/repair-public", pipeline: "other" }],
      withPipelinesDir: true,
    });
    const [finding] = await mediaRepairRule.check(contextFor(p));
    expect(finding?.fix.kind).toBe("manual");
  });

  it("stays manual when the admin trigger path is in use with a trailing slash", async () => {
    const p = await project(both, {
      pipelines: [{ name: "syncMedia", steps: ["media.syncPublic"] }],
      triggers: [{ http: "POST /admin/images/repair-public/", pipeline: "other" }],
      withPipelinesDir: true,
    });
    const [finding] = await mediaRepairRule.check(contextFor(p));
    expect(finding?.fix.kind).toBe("manual");
  });

  it("stays manual when both steps are missing and a pipeline of the proposed name exists", async () => {
    const p = await project(both, { pipelines: [{ name: "syncPublicMedia", steps: ["noop"] }], withPipelinesDir: true });
    const [finding] = await mediaRepairRule.check(contextFor(p));
    expect(finding?.message).toContain("media.syncPublic or images.syncPublic");
    expect(finding?.fix.kind).toBe("manual");
  });

  it("does not fire once both steps run, in separate pipelines", async () => {
    const p = await project(both, { pipelines: [{ name: "a", steps: ["media.syncPublic"] }, { name: "b", steps: ["images.syncPublic"] }] });
    expect(await mediaRepairRule.check(contextFor(p))).toEqual([]);
  });

  it("does not ask for a step of a module without publicCopy", async () => {
    const p = await project([{ use: MEDIA_DEFAULT, config: copy }, { use: IMAGES_DEFAULT, config: {} }], { pipelines: [{ name: "syncMedia", steps: ["media.syncPublic"] }] });
    expect(await mediaRepairRule.check(contextFor(p))).toEqual([]);
  });
});

describe("pipelines/images-resume-cron", () => {
  it("does not fire without images-default configured", async () => {
    const p = await project([]);
    expect(await imagesResumeCronRule.check(contextFor(p))).toEqual([]);
  });

  it("fires when no pipeline runs images.resume at all", async () => {
    const p = await project([{ use: IMAGES_DEFAULT, config: {} }]);
    const findings = await imagesResumeCronRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("no pipeline runs images.resume");
  });

  it("fires a different message when a pipeline runs it but has no cron trigger", async () => {
    const p = await project([{ use: IMAGES_DEFAULT, config: {} }], { pipelines: [{ name: "resumeImages", steps: ["images.resume"] }], triggers: [{ http: "POST /admin/images/retry-failed", pipeline: "resumeImages" }] });
    const findings = await imagesResumeCronRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("no cron trigger");
  });

  it("does not fire once a cron-triggered pipeline runs images.resume", async () => {
    const p = await project([{ use: IMAGES_DEFAULT, config: {} }], { pipelines: [{ name: "resumeImages", steps: ["images.resume"] }], triggers: [{ cron: "*/5 * * * *", pipeline: "resumeImages" }] });
    expect(await imagesResumeCronRule.check(contextFor(p))).toEqual([]);
  });
});

describe("pipelines/media-delete-order", () => {
  async function pipelineFile(name: string, steps: string[]): Promise<{ file: string; pipelines: string[] }> {
    const file = join(dir, `${name}.ts`);
    await writeFile(file, `definePipeline({ name: "${name}", steps: ${JSON.stringify(steps)} });\n`);
    return { file, pipelines: [name] };
  }

  it("does not fire for a correctly-ordered pipeline", async () => {
    const pf = await pipelineFile("deleteMedia", ["media.remove", "images.remove", "events.emit:media.deleted"]);
    const p = { ...(await project([], { pipelines: [{ name: "deleteMedia", steps: ["media.remove", "images.remove", "events.emit:media.deleted"] }] })), pipelineFiles: [pf] };
    expect(await mediaDeleteOrderRule.check(contextFor(p))).toEqual([]);
  });

  it("auto-fixes the order when images.remove runs before media.remove", async () => {
    const pf = await pipelineFile("deleteMedia", ["images.remove", "media.remove"]);
    const p = { ...(await project([], { pipelines: [{ name: "deleteMedia", steps: ["images.remove", "media.remove"] }] })), pipelineFiles: [pf] };
    const findings = await mediaDeleteOrderRule.check(contextFor(p));
    const order = findings.find((f) => f.id.includes("images.remove") && !f.id.endsWith(":emit"));
    expect(order?.fix.kind).toBe("auto");
    const edits = order!.fix.kind === "auto" ? order!.fix.edits : [];
    const source = readFileOrUndefined(pf.file)!;
    const { text } = applyEdits(source, edits);
    expect(text).toContain('"media.remove","images.remove"');
  });

  it("auto-fixes images.removeMany/media.removeFolder the same way", async () => {
    const pf = await pipelineFile("deleteMediaFolder", ["images.removeMany", "media.removeFolder", "events.emit:media.deleted"]);
    const p = { ...(await project([], { pipelines: [{ name: "deleteMediaFolder", steps: ["images.removeMany", "media.removeFolder", "events.emit:media.deleted"] }] })), pipelineFiles: [pf] };
    const findings = await mediaDeleteOrderRule.check(contextFor(p));
    const order = findings.find((f) => f.id.includes("images.removeMany"));
    expect(order?.fix.kind).toBe("auto");
    const edits = order!.fix.kind === "auto" ? order!.fix.edits : [];
    const { text } = applyEdits(readFileOrUndefined(pf.file)!, edits);
    expect(text).toContain('"media.removeFolder","images.removeMany"');
  });

  it("auto-fixes images.removeMany/media.purge the same way and accepts the purge in front of it", async () => {
    const steps = ["media.selectTrash", "references.dropReferenced:media", "images.removeMany", "media.purge", "events.emit:media.deleted"];
    const pf = await pipelineFile("purgeMedia", steps);
    const p = { ...(await project([], { pipelines: [{ name: "purgeMedia", steps }] })), pipelineFiles: [pf] };
    const findings = await mediaDeleteOrderRule.check(contextFor(p));
    expect(findings.map((f) => f.id)).toEqual(["pipelines/media-delete-order:purgeMedia:images.removeMany"]);
    const order = findings[0]!;
    expect(order.message).toContain("runs images.removeMany before media.purge");
    expect(order.fix.kind).toBe("auto");
    const edits = order.fix.kind === "auto" ? order.fix.edits : [];
    const { text } = applyEdits(readFileOrUndefined(pf.file)!, edits);
    expect(text).toContain('"media.purge","images.removeMany"');

    const fixed = ["media.selectExpiredTrash", "references.dropReferenced:media", "media.purge", "images.removeMany", "events.emit:media.deleted"];
    const ordered = await project([], { pipelines: [{ name: "purgeExpiredMedia", steps: fixed }] });
    expect(await mediaDeleteOrderRule.check(contextFor(ordered))).toEqual([]);
  });

  it("falls back to manual when the pipeline's file cannot be read", async () => {
    const p = await project([], { pipelines: [{ name: "deleteMedia", steps: ["images.remove", "media.remove"] }] });
    const findings = await mediaDeleteOrderRule.check(contextFor(p));
    const order = findings.find((f) => f.id.includes("images.remove"));
    expect(order?.fix.kind).toBe("manual");
  });

  it("reports media.removeFolder without events.emit:media.deleted afterwards", async () => {
    const pf = await pipelineFile("deleteMediaFolder", ["media.removeFolder", "images.removeMany"]);
    const p = { ...(await project([], { pipelines: [{ name: "deleteMediaFolder", steps: ["media.removeFolder", "images.removeMany"] }] })), pipelineFiles: [pf] };
    const findings = await mediaDeleteOrderRule.check(contextFor(p));
    const emitFinding = findings.find((f) => f.id.endsWith(":emit"));
    expect(emitFinding).toBeDefined();
    expect(emitFinding?.severity).toBe("info");
  });
});

describe("runtime/anonymous-media-list", () => {
  it("does not fire without authz-roles granting anonymous media.read", async () => {
    const p = await project([{ use: MEDIA_DEFAULT, config: {} }]);
    expect(await anonymousMediaListRule.check(contextFor(p))).toEqual([]);
  });

  it("does not fire without media-default configured", async () => {
    const p = await project([{ use: AUTHZ_ROLES, config: { anonymous: ["media.read"] } }]);
    expect(await anonymousMediaListRule.check(contextFor(p))).toEqual([]);
  });

  it("does not fire once anonymousList is set to all", async () => {
    const p = await project([
      { use: MEDIA_DEFAULT, config: { anonymousList: "all" } },
      { use: AUTHZ_ROLES, config: { anonymous: ["media.read"] } },
    ]);
    expect(await anonymousMediaListRule.check(contextFor(p))).toEqual([]);
  });

  it("fires when anonymous grants media.read but anonymousList stays the ids default", async () => {
    const p = await project([
      { use: MEDIA_DEFAULT, config: {} },
      { use: AUTHZ_ROLES, config: { anonymous: ["media.read"] } },
    ]);
    const findings = await anonymousMediaListRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("info");
  });
});

describe("modules/references-media-target", () => {
  it("does not fire without references-default, or for a content target", async () => {
    expect(await referencesMediaTargetRule.check(contextFor(await project([{ use: MEDIA_DEFAULT, config: {} }])))).toEqual([]);
    const p = await project([{ use: MEDIA_DEFAULT, config: {} }, { use: REFERENCES, config: { targets: { pages: { content: "pages" }, media: { media: true } } } }]);
    expect(await referencesMediaTargetRule.check(contextFor(p))).toEqual([]);
  });

  it("turns a target on media-default's collection into { media: true } with an auto fix", async () => {
    const p = await project([
      { use: MEDIA_DEFAULT, config: {} },
      { use: REFERENCES, config: { targets: { pages: { content: "pages" }, media: { collection: "media_items" } } } },
    ]);
    const findings = await referencesMediaTargetRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ rule: "modules/references-media-target", severity: "warning", where: { module: REFERENCES, path: "targets.media" }, docs: upgradingDocs("modules-references-media-target") });
    const edits = findings[0]!.fix.kind === "auto" ? findings[0]!.fix.edits : [];
    expect(applied(p, edits)).toContain('"targets":{"pages":{"content":"pages"},"media":{ media: true }}');
  });

  it("leaves the media_items target alone without media-default, which would provide media@1", async () => {
    const p = await project([{ use: REFERENCES, config: { targets: { media: { collection: "media_items" } } } }]);
    expect(await referencesMediaTargetRule.check(contextFor(p))).toEqual([]);
  });

  it("notes a target on any other collection: it must be the project's own", async () => {
    const p = await project([{ use: MEDIA_DEFAULT, config: {} }, { use: REFERENCES, config: { targets: { products: { collection: "shop_products" } } } }]);
    const findings = await referencesMediaTargetRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("info");
    expect(findings[0]?.message).toContain("shop_products");
  });
});

describe("events/images-variants-changed", () => {
  it("does not fire without images-default, or when the pipeline also listens to images.variantsChanged", async () => {
    const triggers = [{ event: "media.updated", pipeline: "mediaDependents" }];
    expect(await imagesVariantsChangedRule.check(contextFor(await project([{ use: MEDIA_DEFAULT, config: {} }], { triggers })))).toEqual([]);
    const both = [...triggers, { event: "images.variantsChanged", pipeline: "mediaDependents" }];
    expect(await imagesVariantsChangedRule.check(contextFor(await project([{ use: IMAGES_DEFAULT, config: {} }], { triggers: both })))).toEqual([]);
  });

  it("notes each pipeline on media.updated that does not also listen to images.variantsChanged", async () => {
    const triggers = [
      { event: "media.updated", pipeline: "mediaDependents" },
      { event: "media.updated", pipeline: "auditMedia" },
      { event: "images.variantsChanged", pipeline: "auditMedia" },
    ];
    const findings = await imagesVariantsChangedRule.check(contextFor(await project([{ use: IMAGES_DEFAULT, config: {} }], { triggers })));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ rule: "events/images-variants-changed", severity: "info", where: { pipeline: "mediaDependents" }, docs: upgradingDocs("events-images-variants-changed") });
    expect(findings[0]?.suggestion).toContain('{ event: "images.variantsChanged", pipeline: "mediaDependents" }');
    expect(findings[0]?.message).toContain("a re-crop rendered, the focus changed");
    expect(findings[0]?.message).toContain("any render that gave a variant a new ?v= (a changed size or format, a repair by images.resume, images.retryFailed, a size registered again after a prune)");
  });
});
