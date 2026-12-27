import { describe, expect, it } from "vitest";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import type { ImportedDocument, ImportGaps } from "@michaelthielemann/kestrel-contracts/importGaps";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { ContentDefault } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const status = { type: "enum", options: ["draft", "finished", "published"], required: true };
const title = { type: "text", required: true, localized: true };
const MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title,
        category: { type: "text", required: true },
        body: { type: "json", localized: true },
        status: { ...status, localized: true },
      },
    },
    articles: { kind: "multi", fields: { title, category: { type: "text", required: true }, status } },
    notes: { kind: "multi", fields: { title } },
    settings: { kind: "single", fields: { title } },
  },
};
const ID = "1a1a1a1a-0000-4000-8000-00000000001a";
const PAGE = { title: "Zeiten", category: "info", status: "published" };
const STATE: Record<string, string> = {
  pages: "status=published&initial=draft",
  articles: "status=published&initial=draft",
};
const step = (name: string, type: string, extra = ""): string => {
  const argument = [STATE[type] ?? "", extra].filter((part) => part !== "").join("&");
  return `${name}:${type}${argument === "" ? "" : `?${argument}`}`;
};

async function boot(): Promise<ContentDefault> {
  const providers = new Map<string, unknown>([
    [PERSISTENCE.name, createFakePersistence()],
    [COMPLETENESS.name, createFakeCompleteness({ "pages.body": { entries: { required: ["text"] } } })],
  ]);
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => boundaryCast<T>(providers.get(contract.name), "host"),
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  return boundaryCast<ContentDefault>(await module.setup(configSchema.parse(MODEL), deps), "host");
}

interface Entry {
  type: string;
  id?: string;
  locale?: string;
  fields: Record<string, unknown>;
  payload?: Record<string, unknown>;
  mode?: "import" | "migration";
  file?: ImportedDocument;
}

async function run(
  content: ContentDefault,
  steps: string[],
  { id = ID, locale = "de", fields, payload = {}, mode = "migration", file }: Entry,
): Promise<{ result: RunResult; lines: TransferReportLine[]; gaps: ImportGaps | undefined }> {
  const lines: TransferReportLine[] = [];
  const seen: { gaps?: ImportGaps | undefined } = {};
  const result = await runPipeline(
    definePipeline({ name: "test", steps: ["test.load", ...steps, "test.look"] }),
    { params: { id }, body: { ...fields, locale } },
    {
      modules: [{ module, instance: content }],
      steps: {
        "test.load": async (ctx: Context) =>
          ok({
            ...ctx,
            payload: { ...ctx.payload, ...payload },
            transferJob: { mode, report: (line: TransferReportLine) => void lines.push(line) },
            importedDocument: file ?? { locales: [locale], offline: false },
          }),
        "test.look": async (ctx: Context) => {
          seen.gaps = ctx.importGaps;
          return ok(ctx);
        },
      },
      writes: { "test.load": ["payload", "transferJob", "importedDocument"] },
    },
  );
  return { result, lines, gaps: seen.gaps };
}

const importOne = (content: ContentDefault, entry: Entry, write = "createWithId") =>
  run(content, [step("content.complete", entry.type, "origin=import"), `content.${write}:${entry.type}`], entry);
const planOne = (content: ContentDefault, entry: Entry, guarded = false) =>
  run(
    content,
    [`content.planImport:${entry.type}`, step("content.planComplete", entry.type, guarded ? "guarded=true" : "")],
    entry,
  );

async function stored(content: ContentDefault, type: string, locale = "de"): Promise<ContentDocument | null> {
  return expectOk(await content.get(type, type === "settings" ? undefined : ID, { locale }));
}

describe("content.complete: an entry of a transfer file", () => {
  it("writes a new entry with a gap in the initial state and says so in its report", async () => {
    const content = await boot();
    const { result, lines } = await importOne(content, { type: "pages", fields: { ...PAGE, body: [{ text: "" }] } });
    expect(result.status, result.error).toBe(200);
    expect(await stored(content, "pages")).toMatchObject({ status: "draft", title: "Zeiten" });
    expect(lines).toEqual([
      { reason: "incomplete", document: ID, locale: "de", field: "status", value: "published", written: "draft" },
    ]);
  });

  it("leaves a complete entry live and a draft as it is, without a line", async () => {
    const content = await boot();
    const live = await importOne(content, { type: "pages", fields: PAGE });
    expect(live.lines).toEqual([]);
    expect(await stored(content, "pages")).toMatchObject({ status: "published" });
    const draft = await importOne(
      content,
      { type: "pages", locale: "en", fields: { ...PAGE, title: "", status: "finished" } },
      "update",
    );
    expect(draft.result.status, draft.result.error).toBe(200);
    expect(draft.lines).toEqual([]);
    expect(await stored(content, "pages", "en")).toMatchObject({ status: "finished", title: "" });
  });

  it("refuses an entry that would put a gap into a stored live document, and keeps that document", async () => {
    const content = await boot();
    expectOk(await content.imports.createWithId("pages", ID, PAGE, { locale: "de" }));
    const before = await stored(content, "pages");
    const { result, lines } = await importOne(content, { type: "pages", fields: { ...PAGE, title: "" } }, "update");
    expect(result).toMatchObject({
      status: 400,
      details: { reason: "incomplete", gaps: [{ locale: "de", paths: ["/title"], total: 1 }], total: 1 },
    });
    expect(result.error).toContain("the entry was not imported");
    expect(lines).toEqual([]);
    expect(await stored(content, "pages")).toEqual(before);
  });

  it("refuses a draft translation that would empty a shared field of a live language", async () => {
    const content = await boot();
    expectOk(await content.imports.createWithId("pages", ID, PAGE, { locale: "de" }));
    const { result } = await importOne(
      content,
      { type: "pages", locale: "en", fields: { title: "", category: "", status: "published" } },
      "update",
    );
    expect(result.details).toMatchObject({ reason: "incomplete", gaps: [{ locale: "de", paths: ["/category"] }] });
    expect(await stored(content, "pages")).toMatchObject({ category: "info" });
  });

  it("refuses an entry of a type without a state, which cannot arrive offline", async () => {
    const content = await boot();
    expect((await importOne(content, { type: "settings", fields: { title: "" } }, "set")).result.details).toMatchObject(
      { reason: "incomplete" },
    );
    expect(await stored(content, "settings")).toBeNull();
    expect((await importOne(content, { type: "notes", fields: { title: "" } })).result.details).toMatchObject({
      reason: "incomplete",
    });
  });

  it("names the gap in a job that starts every entry in the initial state anyway", async () => {
    const content = await boot();
    const guarded = { payload: { status: "draft" }, mode: "import" as const };
    const lacking = await importOne(content, { type: "pages", fields: { ...PAGE, title: "" }, ...guarded });
    expect(lacking.result.status, lacking.result.error).toBe(200);
    expect(lacking.lines).toMatchObject([{ reason: "incomplete", value: "published", written: "draft" }]);
    const whole = await boot();
    expect((await importOne(whole, { type: "pages", fields: PAGE, ...guarded })).lines).toEqual([]);
    const reported = await boot();
    expect(
      (await importOne(reported, { type: "pages", fields: { ...PAGE, title: "" }, payload: { status: "draft" } }))
        .lines,
    ).toEqual([]);
  });

  it("holds a document offline as a whole when the languages share the state and the check found a gap in one", async () => {
    const content = await boot();
    const file = { locales: ["de", "en"], offline: true };
    const german = await importOne(content, { type: "articles", fields: PAGE, file });
    expect(german.lines).toMatchObject([{ locale: "de", written: "draft" }]);
    const english = await importOne(
      content,
      { type: "articles", locale: "en", fields: { ...PAGE, title: "" }, file },
      "update",
    );
    expect(english.result.status, english.result.error).toBe(200);
    expect(await stored(content, "articles")).toMatchObject({ status: "draft", title: "Zeiten" });
  });

  it("takes a document whose languages share the state live only with the entry that fills its last gap", async () => {
    const content = await boot();
    const file = { locales: ["en", "de"], offline: false };
    const english = await importOne(content, {
      type: "articles",
      locale: "en",
      fields: { ...PAGE, title: "Hours" },
      file,
    });
    expect(english.lines).toEqual([
      { reason: "incomplete", document: ID, locale: "en", field: "status", value: "published", written: "draft" },
    ]);
    expect(await stored(content, "articles", "en")).toMatchObject({ status: "draft", title: "Hours" });
    const german = await importOne(content, { type: "articles", fields: PAGE, file }, "update");
    expect(german.lines).toEqual([]);
    expect(await stored(content, "articles", "en")).toMatchObject({ status: "published" });
  });

  it("does not wait for a language of the file that is not stored yet", async () => {
    const content = await boot();
    const { lines } = await importOne(content, {
      type: "articles",
      fields: PAGE,
      file: { locales: ["de", "en"], offline: false },
    });
    expect(lines).toEqual([]);
    expect(await stored(content, "articles")).toMatchObject({ status: "published" });
  });
});

describe("content.planComplete", () => {
  it("names the gaps and that the entry arrives offline, and writes nothing", async () => {
    const content = await boot();
    const { result, gaps } = await planOne(content, {
      type: "pages",
      fields: { ...PAGE, title: "", body: [{ text: "a" }, {}] },
    });
    expect(result.status, result.error).toBe(200);
    expect(gaps).toEqual({
      action: "offline",
      gaps: [{ locale: "de", paths: ["/title", "/body/1/text"], total: 2 }],
      total: 2,
    });
    expect(await stored(content, "pages")).toBeNull();
  });

  it("names nothing for a draft, a complete entry and an unchanged one", async () => {
    const content = await boot();
    expect(
      (await planOne(content, { type: "pages", fields: { ...PAGE, title: "", status: "draft" } })).gaps,
    ).toBeUndefined();
    expect((await planOne(content, { type: "pages", fields: PAGE })).gaps).toBeUndefined();
    expectOk(await content.imports.createWithId("pages", ID, { ...PAGE, title: "" }, { locale: "de" }));
    expect((await planOne(content, { type: "pages", fields: { ...PAGE, title: "" } })).gaps).toBeUndefined();
  });

  it("says that an entry is left out where a live document or a type without a state would get the gap", async () => {
    const content = await boot();
    expectOk(await content.imports.createWithId("pages", ID, PAGE, { locale: "de" }));
    expect((await planOne(content, { type: "pages", fields: { ...PAGE, title: "" } })).gaps).toEqual({
      action: "skip",
      gaps: [{ locale: "de", paths: ["/title"], total: 1 }],
      total: 1,
    });
    expect((await planOne(content, { type: "settings", fields: { title: "" } })).gaps).toMatchObject({
      action: "skip",
    });
    expect(
      (
        await planOne(content, {
          type: "pages",
          locale: "en",
          fields: { title: "", category: "", status: "published" },
        })
      ).gaps,
    ).toMatchObject({ action: "skip" });
  });

  it("goes by the stored state where the import keeps it", async () => {
    const content = await boot();
    expectOk(await content.imports.createWithId("pages", ID, { ...PAGE, status: "draft" }, { locale: "de" }));
    const entry = { type: "pages", fields: { ...PAGE, title: "" } };
    expect((await planOne(content, entry, true)).gaps).toBeUndefined();
    expect((await planOne(content, entry)).gaps).toMatchObject({ action: "offline" });
  });

  it("marks a gap that keeps every language of a document offline, and blames no language for another entry of the file", async () => {
    const content = await boot();
    const file = { locales: ["de", "en"], offline: false };
    expect(
      (await planOne(content, { type: "articles", locale: "en", fields: { ...PAGE, title: "" }, file })).gaps,
    ).toEqual({ action: "offline", shared: true, gaps: [{ locale: "en", paths: ["/title"], total: 1 }], total: 1 });
    expect((await planOne(content, { type: "articles", fields: PAGE, file })).gaps).toBeUndefined();
    expect(
      (
        await planOne(content, {
          type: "articles",
          locale: "en",
          fields: { title: "Hours", status: "published" },
          file,
        })
      ).gaps,
    ).toBeUndefined();
  });
});
