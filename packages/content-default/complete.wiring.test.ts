import { describe, expect, it } from "vitest";
import { z } from "zod";
import { checkBoot } from "@michaelthielemann/kestrel";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline, type PipelineEntry } from "@michaelthielemann/kestrel/definePipeline";
import type { Context } from "@michaelthielemann/kestrel/context";
import { ok } from "@michaelthielemann/kestrel/result";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import module from "./module.ts";

const status = { type: "enum", options: ["draft", "finished", "published"], required: true };
const TYPES = {
  pages: { kind: "multi", fields: { title: { type: "text", required: true }, slug: { type: "slug" }, status } },
  news: {
    kind: "multi",
    fields: { title: { type: "text", required: true, localized: true }, status: { ...status, localized: true } },
    completeWhen: { field: "status", equals: "published" },
  },
  notes: {
    kind: "multi",
    fields: { title: { type: "text", required: true }, color: { type: "enum", options: ["red", "blue"] } },
  },
  settings: { kind: "single", fields: { title: { type: "text", required: true } } },
};
const PAGES = "content.complete:pages?status=published&initial=draft";
const entries = defineModule({
  name: "test/entries",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => ({}),
  steps: () => ({
    load: async (ctx: Context) =>
      ok({ ...ctx, params: { id: "1" }, transferJob: { mode: "import" as const, report: () => undefined } }),
    state: async (ctx: Context) => ok({ ...ctx, payload: { ...ctx.payload, status: "published" } }),
    point: async (ctx: Context) => ok({ ...ctx, params: { id: "2" } }),
    look: async (ctx: Context) => ok(ctx),
  }),
  describe: () => ({
    load: { summary: "an entry of a transfer job", reads: [], writes: ["params.id", "transferJob"], atomicSafe: true },
    state: { summary: "sets the state", reads: ["payload"], writes: ["payload?"], atomicSafe: true },
    point: { summary: "names another document", reads: [], writes: ["params.id"], atomicSafe: true },
    look: { summary: "writes nothing", reads: [], writes: [], atomicSafe: true },
  }),
});
const persistence = defineModule({
  name: "persistence/fake",
  provides: [PERSISTENCE],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => createFakePersistence(),
  atomicScope: (db, info, body) => db.scope(info, body),
});

async function problemsOf(
  pipelines: Record<string, PipelineEntry[]>,
  config: Record<string, unknown> = {},
): Promise<string> {
  const result = await checkBoot(
    {
      config: {
        modules: [
          { use: "./persistence" },
          {
            use: "./content",
            config: { locales: ["de", "en"], defaultLocale: "de", types: TYPES, trashRetentionDays: 30, ...config },
          },
          { use: "./entries" },
        ],
        triggers: [],
        http: null,
      },
      modules: { "./persistence": persistence, "./content": module, "./entries": entries },
      pipelines: Object.entries(pipelines).map(([name, steps]) => definePipeline({ name, steps })),
      logger: silentLogger,
    },
    { setup: "all" },
  );
  return result.errors.map((error) => error.reason).join("\n");
}

describe("content.complete: where boot lets it stand", () => {
  it("takes the save, the restore from the trash and the restore of a revision", async () => {
    expect(
      await problemsOf(
        {
          createPage: [`${PAGES}&origin=new`, "content.create:pages"],
          updatePage: [PAGES, "content.update:pages"],
          saveBoth: [PAGES, "content.update:pages", "content.complete:notes", "content.update:notes"],
          restoreRevision: [`${PAGES}&origin=revision`, "content.update:pages"],
          restorePage: [
            "content.loadTrash:pages",
            `${PAGES}&origin=trash`,
            "content.createWithId:pages?origin=trash",
            "content.dropTrash:pages",
          ],
          restoreTranslation: [
            "content.loadTrash:news",
            "content.complete:news?status=published&initial=draft&origin=trash",
            "content.update:news?origin=trash",
            "content.dropTrash:news",
          ],
          setSettings: ["content.complete:settings", "content.set:settings"],
          importCreatePage: ["test.load", `${PAGES}&origin=import`, "content.createWithId:pages?origin=import"],
          importUpdatePage: ["test.load", `${PAGES}&origin=import`, "content.update:pages"],
          importSetSettings: ["test.load", "content.complete:settings?origin=import", "content.set:settings"],
        },
        { liveWhen: { pages: { status: "published" }, notes: { title: { ne: "x" } } } },
      ),
    ).toBe("");
  });

  it("refuses origin=trash in a pipeline that restores nothing, where it would let every gap pass", async () => {
    const save = await problemsOf({ savePage: [`${PAGES}&origin=trash`, "content.update:pages"] });
    expect(save).toContain(
      `pipeline "savePage" runs ${PAGES}&origin=trash without content.loadTrash:pages before it and content.dropTrash:pages after it`,
    );
    expect(save).toContain("leave origin=trash out in a save");
    const silent = await problemsOf({
      restorePage: ["content.loadTrash:pages", `${PAGES}&origin=trash`, "content.createWithId:pages"],
    });
    expect(silent).toContain("without content.dropTrash:pages after it");
    expect(silent).not.toContain("before it");
    expect(
      await problemsOf({
        restorePage: [
          "content.loadTrash:notes",
          `${PAGES}&origin=trash`,
          "content.createWithId:pages",
          "content.dropTrash:pages",
        ],
      }),
    ).toContain("without content.loadTrash:pages before it");
  });

  it("refuses a question before the restore that names another state than the entry comes back in", async () => {
    const restore = (question: string, judged = [`${PAGES}&origin=trash`]) =>
      problemsOf({
        restorePage: [
          "content.loadTrash:pages",
          question,
          ...judged,
          "content.createWithId:pages?origin=trash",
          "content.dropTrash:pages",
        ],
      });
    const question = "content.requireRestorable:pages?liveField=status&live=published";
    expect(await restore(question)).toContain(
      `pipeline "restorePage" runs ${question}, which asks as if every live entry came back live, but ${PAGES}&origin=trash brings one with a gap back in the state draft; add initial=draft`,
    );
    expect(await restore(`${question}&initial=draft`, [])).toContain(
      "no content.complete:pages with origin=trash behind it",
    );
    expect(await restore(`${question}&initial=finished`)).toContain("add initial=draft");
    expect(await restore(`${question}&initial=draft`)).toBe("");
    expect(await restore("content.requireRestorable:pages")).toBe("");
    expect(await restore(`${question}&initial=published`)).toContain('initial must be another state than "published"');
    expect(await restore("content.requireRestorable:pages?initial=draft")).toContain(
      "initial needs liveField and live",
    );
  });

  it("refuses a question before the restore that asks about another address than the restore judges", async () => {
    const restore = (question: string, judged: string) =>
      problemsOf({
        restorePage: [
          "content.loadTrash:pages",
          question,
          judged,
          "content.createWithId:pages?origin=trash",
          "content.dropTrash:pages",
        ],
      });
    const question = "content.requireRestorable:pages?liveField=status&live=published&initial=draft";
    const judged = `${PAGES}&origin=trash`;
    expect(await restore(question, `${judged}&address=slug`)).toContain(
      `runs ${question}, which does not ask about what the address slug needs, but ${judged}&address=slug judges it; add address=slug`,
    );
    expect(await restore(`${question}&address=slug`, judged)).toContain(
      `runs ${question}&address=slug, which asks about the address slug, but ${judged} does not judge it; add address=slug there`,
    );
    expect(await restore(`${question}&address=slug`, `${judged}&address=slug`)).toBe("");
  });

  it("refuses origin=import where no transfer job is told, and asks for it where one is", async () => {
    expect(await problemsOf({ savePage: [`${PAGES}&origin=import`, "content.update:pages"] })).toContain(
      `pipeline "savePage" runs ${PAGES}&origin=import without a step before it that loads the entry of a transfer job`,
    );
    const without = await problemsOf({ importPage: ["test.load", PAGES, "content.createWithId:pages"] });
    expect(without).toContain("before content.createWithId:pages and needs origin=import");
    expect(without).not.toContain("origin=trash");
  });

  it("refuses a write that would turn back an entry the step lets pass, and the other way round", async () => {
    const trash = (judge: string, write: string) =>
      problemsOf({ restorePage: ["content.loadTrash:pages", judge, write, "content.dropTrash:pages"] });
    for (const write of [
      "content.createWithId:pages",
      "content.update:pages",
      "content.update:pages?expectedUpdatedAt=required",
    ]) {
      expect(await trash(`${PAGES}&origin=trash`, write)).toContain(
        `runs ${PAGES}&origin=trash before ${write}, which refuses an entry without a value in a required field; add origin=trash to ${write}`,
      );
    }
    expect(await trash(`${PAGES}&origin=trash`, "content.update:pages?expectedUpdatedAt=required&origin=trash")).toBe(
      "",
    );
    expect(
      await problemsOf({ importPage: ["test.load", `${PAGES}&origin=import`, "content.createWithId:pages"] }),
    ).toContain("add origin=import to content.createWithId:pages");
    expect(await trash(PAGES, "content.update:pages?origin=trash")).toContain(
      `runs ${PAGES} before content.update:pages?origin=trash, which brings an entry of the trash back, and would refuse it for a gap; add origin=trash`,
    );
  });

  it("refuses a write with origin=trash where no entry of that type was loaded, whatever judges it", async () => {
    for (const write of ["content.createWithId:pages?origin=trash", "content.update:pages?origin=trash"]) {
      const says = `pipeline "savePage" runs ${write} without content.loadTrash:pages before it, so it has no entry to bring back`;
      expect(await problemsOf({ savePage: [write] })).toContain(says);
      expect(await problemsOf({ savePage: ["content.loadTrash:notes", write, "content.loadTrash:pages"] })).toContain(
        says,
      );
      expect(await problemsOf({ savePage: ["content.loadTrash:pages", write] })).toBe("");
    }
  });

  it("refuses a step between it and the write that changes what is written", async () => {
    for (const between of ["test.state", "test.point"]) {
      for (const judge of [PAGES, `${PAGES}&origin=revision`]) {
        expect(
          await problemsOf({ savePage: [{ atomic: [judge, "test.look", between, "content.update:pages"] }] }),
        ).toContain(
          `pipeline "savePage" runs ${judge}, but ${between} behind it changes what content.update:pages writes, which nothing judges; put ${between} before ${judge}`,
        );
      }
    }
    expect(
      await problemsOf({
        savePage: [{ atomic: ["test.state", "test.point", PAGES, "test.look", "content.update:pages", "test.state"] }],
      }),
    ).toBe("");
  });

  it("refuses a step that does not share the atomic group of the write, whose document may change in between", async () => {
    const says = `pipeline "savePage" runs ${PAGES} outside the atomic group of content.update:pages, so the stored document may change after it was judged; put both into one group`;
    expect(await problemsOf({ savePage: [PAGES, { atomic: ["content.update:pages"] }] })).toContain(says);
    expect(await problemsOf({ savePage: [{ atomic: [PAGES] }, { atomic: ["content.update:pages"] }] })).toContain(says);
    expect(await problemsOf({ savePage: [{ atomic: [PAGES] }, "content.update:pages"] })).toContain(says);
    expect(await problemsOf({ savePage: [{ atomic: [PAGES, "content.update:pages"] }] })).toBe("");
  });

  it("refuses the step behind the write", async () => {
    expect(await problemsOf({ savePage: ["content.update:pages", PAGES] })).toContain(
      `pipeline "savePage" runs ${PAGES} after content.update:pages, which has stored the document unjudged; put it before content.update:pages`,
    );
  });

  it("refuses the step for another type than the one written", async () => {
    expect(await problemsOf({ savePage: [PAGES, "content.update:notes"] })).toContain(
      `pipeline "savePage" runs ${PAGES}, but content.update:notes behind it writes notes, which nothing judges; name the type that is written`,
    );
  });

  it("refuses a create without origin=new, whose params.id may name another document", async () => {
    expect(await problemsOf({ createPage: [PAGES, "content.create:pages"] })).toContain(
      `pipeline "createPage" runs ${PAGES} before content.create:pages and needs origin=new`,
    );
    expect(await problemsOf({ savePage: [`${PAGES}&origin=new`, "content.update:pages"] })).toContain(
      `pipeline "savePage" runs ${PAGES}&origin=new before content.update:pages`,
    );
  });

  it("refuses a step that leaves out the state of a type that has one, and names where it is declared", async () => {
    const steps = { savePage: ["content.complete:pages", "content.update:pages"] };
    const missing = await problemsOf(steps, { liveWhen: { pages: { status: "published" } } });
    expect(missing).toContain(
      'pipeline "savePage" runs content.complete:pages without the state of pages, so it takes a draft for live; liveWhen names status=published',
    );
    expect(await problemsOf({ ...steps, publishPage: [PAGES, "content.update:pages"] })).toContain(
      'pipeline "publishPage" names status=published',
    );
    expect(await problemsOf({ saveNews: ["content.complete:news", "content.update:news"] })).toContain(
      "completeWhen names status=published",
    );
    const other = await problemsOf(
      { savePage: ["content.complete:pages?status=finished&initial=draft", "content.update:pages"] },
      { liveWhen: { pages: { status: "published" } } },
    );
    expect(other).toContain("judges by status=finished, but liveWhen names status=published");
  });
});
