import { afterEach, describe, expect, it } from "vitest";
import type { PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { bootSite, ROUTES, stopSites, type SiteOptions } from "./__fixtures__/site.ts";
import module, { configSchema } from "./module.ts";

afterEach(stopSites);

const changed =
  (name: string, change: (steps: PipelineDefinition["steps"]) => PipelineDefinition["steps"]) =>
  (pipelines: PipelineDefinition[]) =>
    pipelines.map((pipeline) => (pipeline.name === name ? { ...pipeline, steps: change(pipeline.steps) } : pipeline));
const issues = (config: unknown): string[] =>
  configSchema.safeParse(config).error?.issues.map((issue) => issue.message) ?? [];

describe("the boot with bulk/default", () => {
  it("fails for a pipeline that leaves out a check of the single action", async () => {
    const without = changed("bulkPublishPage", (steps) => steps.filter((step) => step !== "authz.requireRole"));
    await expect(bootSite({ derived: without })).rejects.toThrow(
      /bulk\/default: the bulk pipelines do not match the pipelines of the single entry: bulkPublishPage differs from its source/,
    );
  });

  it("fails for a pipeline that does not note its write in the transaction", async () => {
    const without = changed("bulkDeletePage", (steps) =>
      steps.map((step) =>
        typeof step === "string" ? step : { atomic: step.atomic.filter((spec) => spec !== "bulk.recordWrite") },
      ),
    );
    await expect(bootSite({ derived: without })).rejects.toThrow(
      /do not match the pipelines of the single entry: bulkDeletePage /,
    );
  });

  it("fails for a pipeline of the config that is not booted", async () => {
    await expect(
      bootSite({ derived: (pipelines) => pipelines.filter(({ name }) => name !== "bulkDeletePage") }),
    ).rejects.toThrow(/bulkDeletePage/);
  });

  it("fails for a route that says of a step it does not run behind the change that something else makes up for it", async () => {
    const naming = (pipeline: string, ...madeUpFor: string[]) =>
      bootSite({ routes: ROUTES.map((route) => (route.pipeline === pipeline ? { ...route, madeUpFor } : route)) });
    const says = (pipeline: string, step: string, why: string) =>
      `bulk/default: the route ${pipeline} names "${step}" in madeUpFor, ${why}`;
    const missing = "and its pipeline has no such step; write the step as the pipeline";
    const early =
      "which runs no later than the change itself, so a run lost behind the change has carried it out; take it out of madeUpFor";
    await expect(naming("bulkPublishPage", "events.relay")).rejects.toThrow(
      says("bulkPublishPage", "events.relay", `${missing} "publishPage" does, or take it out of madeUpFor`),
    );
    for (const step of ["authz.requireRole", "workflow.apply:pages?transition=publish"])
      await expect(naming("bulkPublishPage", step), step).rejects.toThrow(says("bulkPublishPage", step, early));
    await expect(naming("bulkDeleteMedia", "media.remove")).rejects.toThrow(
      says("bulkDeleteMedia", "media.remove", early),
    );
    for (const pipeline of ["bulkPublishPage", "bulkDeleteMedia"])
      await expect(naming(pipeline, "test.hook:after"), pipeline).resolves.toBeDefined();
    const lost =
      "and nothing makes up for an event that was not raised, so the audit entry and the public page would be missing unnoticed; take it out of madeUpFor";
    for (const step of ["events.emit:page.updated", "events.emit"])
      await expect(naming("bulkPublishPage", step), step).rejects.toThrow(
        says("bulkPublishPage", step, `${lost}, or put the step into the atomic group of "publishPage"`),
      );
    await expect(naming("bulkDeleteMedia", "events.emit:media.deleted")).rejects.toThrow(
      new RegExp(`${says("bulkDeleteMedia", "events.emit:media.deleted", lost).replaceAll(".", "\\.")}$`),
    );
  });

  it("fails for a start that sets what a step of the pipeline refuses, which every entry would fail for", async () => {
    const starting = (argument: string, options: SiteOptions = {}) =>
      bootSite({ ...options, starts: { startSetting: argument } });
    const step = "content.update:pages?expectedUpdatedAt=required";
    await expect(starting("bulkUpdatePage?action=publish&set.statsu=published")).rejects.toThrow(
      `bulk.start:bulkUpdatePage?action=publish&set.statsu=published: "set.statsu" sets a field the step ${step} of bulkUpdatePage does not take, so every entry would be refused; name one it takes (title, status, parent, locale), or take it out of the argument`,
    );
    await expect(starting("bulkPublishPage?action=publish&set.status=published")).rejects.toThrow(
      '"set.status" sets a field the step workflow.apply:pages?transition=publish of bulkPublishPage does not take, so every entry would be refused; name one it takes (comment), or take it out of the argument',
    );
    await expect(starting("bulkUpdatePage?action=publish&set.status=publishd")).rejects.toThrow(
      `"set.status" sets "publishd", which the step ${step} of bulkUpdatePage does not take, so every entry would be refused; write a value that fits {"anyOf":[{"type":"string","enum":["draft","published"]},{"type":"null"}]}, or take it out of the argument`,
    );
    await expect(starting("bulkPublishPage?action=publish&set.comment=Autumn")).rejects.toThrow(
      'bulk.start:bulkPublishPage?action=publish&set.comment=Autumn: "set.comment" sets a comment, and the transition "publish" the action runs on "pages" takes none, so every entry would be refused; take it out of the argument, or set comment to "optional" for "publish" in the workflow of "pages"',
    );
    await expect(
      starting("bulkPublishPage?action=publish&set.comment=Autumn", {
        workflow: {
          template: "default",
          transitions: { publish: { from: "draft", to: "published", schedulable: true, comment: "optional" } },
        },
      }),
    ).resolves.toBeDefined();
  });

  it("does not judge what a start sets where the steps leave it open", async () => {
    const saved = changed("updatePage", (steps) => ["test.fill", ...steps]);
    const site = await bootSite({ saved, starts: { startSetting: "bulkUpdatePage?action=fill&set.source=import" } });
    const { id } = await site.start("startSetting", "owner", await site.addPages(["One"]));
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    const published = changed("publishPage", (steps) => ["test.fill", ...steps]);
    await expect(
      bootSite({ saved: published, starts: { startSetting: "bulkPublishPage?action=publish&set.comment=Autumn" } }),
    ).resolves.toBeDefined();
  });

  it("raises an event per pipeline of the config, and lists them in the manifest", async () => {
    const site = await bootSite();
    const emits = site.kestrel.describe().modules.find((entry) => entry.name === "bulk/default")?.emits ?? [];
    expect(emits).toEqual(
      expect.arrayContaining(["bulk.finished", "bulk.bulkPublishPage.scheduled", "bulk.bulkDeleteMedia.scheduled"]),
    );
  });

  it("warns when nothing starts the step that removes ended jobs or the one that removes the jobs of a deleted user", async () => {
    const warned = async (options: SiteOptions) =>
      ((await bootSite(options)).kestrel.describe().warnings ?? []).flatMap((warning) =>
        warning.code === "module-warning" && warning.module === "bulk/default"
          ? [[warning.check, warning.message, warning.hint]]
          : [],
      );
    const retention = [
      "retention",
      expect.stringMatching(/no trigger starts a pipeline that runs bulk\.advance, so .*retentionDays/),
      expect.stringContaining("cron"),
    ];
    const erasure = [
      "erasure",
      expect.stringMatching(/no event starts a pipeline that runs bulk\.removeUser, so .*deleted account/),
      expect.stringContaining("user.deleted"),
    ];
    expect(await warned({})).toEqual([]);
    expect(await warned({ untriggered: ["advanceBulkJobs"] })).toEqual([retention]);
    expect(await warned({ untriggered: ["removeUserBulkJobs"] })).toEqual([erasure]);
    expect(await warned({ untriggered: ["advanceBulkJobs", "removeUserBulkJobs"], routes: [] })).toEqual([]);
  });

  it("starts with no action configured", async () => {
    const site = await bootSite({ routes: [] });
    expect(await site.advance()).toMatchObject({ status: 200, result: { jobs: 0, removed: 0 } });
  });
});

describe("the config of bulk/default", () => {
  it("names the collection of documents and none for media, and each pipeline once", () => {
    const route = { pipeline: "bulkPublishPage", source: "publishPage", kind: "change", collection: "pages" };
    expect(issues({ routes: [route] })).toEqual([]);
    expect(issues({ routes: [{ ...route, collection: undefined }] })).toEqual([
      "a route for documents names its collection, and a route for media names none",
    ]);
    expect(issues({ routes: [{ ...route, kind: "deleteMedia" }] })).toEqual([
      "a route for documents names its collection, and a route for media names none",
    ]);
    const restore = {
      pipeline: "bulkRestorePage",
      source: "restorePage",
      kind: "restore",
      collection: "pages",
      translations: "bulkRestorePageTranslation",
    };
    const translation = {
      pipeline: "bulkRestorePageTranslation",
      source: "restorePageTranslation",
      kind: "restoreTranslation",
      collection: "pages",
    };
    expect(issues({ routes: [restore, translation] })).toEqual([]);
    expect(issues({ routes: [{ ...route, translations: "bulkRestorePageTranslation" }, translation] })).toEqual([
      "only a restore route names one for its translations",
    ]);
    for (const other of [route, { ...translation, collection: "news" }])
      expect(issues({ routes: [restore, other] })).toEqual([
        "translations names no route of kind restoreTranslation for the same collection",
      ]);
    expect(issues({ routes: [route, route] })).toEqual(["a pipeline is named by two routes"]);
    expect(issues({ routes: [{ ...route, pipeline: "publishPages" }] })).toEqual([
      expect.stringContaining('starts with "bulk"'),
    ]);
  });
});

describe("the steps of bulk/default", () => {
  it("take the arguments the module knows and name what is wrong with another one", async () => {
    const site = await bootSite();
    const bulk = site.kestrel.describe().modules.find((entry) => entry.name === "bulk/default");
    expect(bulk).toBeDefined();
    const rejects = async (spec: string, message: RegExp | string) => {
      const other = changed("bulkUpdatePage", (steps) => [spec, ...steps]);
      await expect(bootSite({ derived: other })).rejects.toThrow(message);
    };
    await rejects(
      "bulk.start:bulkUnknown?action=publish",
      /"bulkUnknown" is not a pipeline of the config's routes; name one of them \(bulkUpdatePage/,
    );
    await rejects(
      "bulk.start:bulkUpdatePage",
      "bulk.start:bulkUpdatePage: the argument names no action for the job to show; write it as bulkUpdatePage?action=publish, a name of letters, digits and hyphens that starts with a small letter",
    );
    await rejects(
      "bulk.start:bulkUpdatePage?action=publish&now=true",
      'the step does not know "now" in its argument; it takes action and, for a field of the body it sets, set.<field>=<value>',
    );
    for (const name of ["set.", "set.seo.title"])
      await rejects(
        `bulk.start:bulkUpdatePage?action=publish&${name}=x`,
        `"${name}" names no field of the body, which is a name without a dot; write it as set.<field>=<value>, such as set.status=published`,
      );
    for (const pipeline of ["bulkDeletePage", "bulkDeleteMedia"])
      await rejects(
        `bulk.start:${pipeline}?action=delete&set.status=draft`,
        `"set.status" sets a field of the body, and ${pipeline} deletes its entries, which takes no body; take it out of the argument`,
      );
    await rejects(
      "bulk.start:bulkRestoreNote?action=restore&set.status=draft",
      '"set.status" sets a field of the body, and bulkRestoreNote restores its entries as the trash holds them; take it out of the argument',
    );
    await rejects(
      "bulk.start:bulkMoveMedia?action=archive&set.folder=/archive /",
      '"set.folder" names the folder "/archive /", which is stored as "archive"; write it as set.folder=archive',
    );
    await rejects(
      `bulk.start:bulkMoveMedia?action=archive&set.folder=${"f".repeat(1025)}`,
      '"set.folder" has 1025 characters, more than the 1024 allowed, so every start would be refused; name a shorter folder',
    );
    await rejects(
      "bulk.start:bulkRestoreNoteTranslation?action=restore",
      "bulk.start:bulkRestoreNoteTranslation?action=restore: the route restores the translations behind the documents of another one and has no start of its own; name the route of kind restore that names it in translations",
    );
    await rejects(
      "bulk.loadEntry:bulkUnknown",
      /"bulkUnknown" is not a pipeline of the config's routes; deriveBulkPipelines writes this step/,
    );
  });

  it("say in the description of a start which fields of the body it sets", async () => {
    const site = await bootSite({
      starts: { startPublishing: "bulkUpdatePage?action=publish&set.status=published&set.title=Autumn%20%26%20winter" },
    });
    const summary = (name: string) =>
      site.kestrel
        .describe()
        .pipelines.find((pipeline) => pipeline.name === name)
        ?.steps.find((step) => step.name === "bulk.start")?.description?.summary;
    expect(summary("startPublishing")).toContain(
      'It sets status to "published" and title to "Autumn & winter" in the body of every entry',
    );
    expect(summary("startUpdatePages")).not.toContain("It sets");
  });

  it("run where they belong: the removal of a user on an event only, which names one", async () => {
    const site = await bootSite();
    const event = { kind: "event" as const, name: "user.deleted" };
    expect(
      await site.kestrel.run("removeUserBulkJobs", {
        trigger: { kind: "http", name: "test" },
        payload: { id: "someone" },
      }),
    ).toMatchObject({ status: 400 });
    expect(await site.kestrel.run("removeUserBulkJobs", { trigger: event, payload: {} })).toMatchObject({
      status: 400,
    });
    expect(await site.kestrel.run("removeUserBulkJobs", { trigger: event, payload: { id: "someone" } })).toMatchObject({
      status: 200,
      result: { removed: 0 },
    });
  });

  it("provides no contract", () => {
    expect(module.provides).toEqual([]);
  });
});
