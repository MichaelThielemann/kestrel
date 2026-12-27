import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, KestrelBootError } from "@michaelthielemann/kestrel";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import {
  CONTENT,
  type Content,
  type ContentModel,
  type TypeDefinition,
} from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { RevisionPage, RevisionSummary } from "@michaelthielemann/kestrel-contracts/revisions";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step, StepFactory } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps, StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module, { configSchema } from "./module.ts";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields: { title: "text", status: "enum" } } },
};

const IDENTITY = { id: "u1", claims: { username: "alice" } };

function fakeContent(types: ContentModel["types"] = model.types): Content {
  const notImplemented = () => Promise.reject(new Error("not needed"));
  return {
    model: () => ({ ...model, types }),
    validate: () => ({ ok: true, data: {} }),
    get: notImplemented,
    list: notImplemented,
    create: notImplemented,
    set: notImplemented,
    update: notImplemented,
    remove: notImplemented,
    removeTranslation: notImplemented,
  };
}

const pagesWith = (fields: TypeDefinition["fields"]): ContentModel["types"] => ({ pages: { kind: "multi", fields } });

function depsWith(providers: Map<string, unknown>): Deps {
  return {
    get<T>(contract: Contract<T>): T {
      if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
}

async function bootOn(db: Persistence, config: Record<string, unknown> = {}, content: Content | null = fakeContent()) {
  const providers = new Map<string, unknown>([[PERSISTENCE.name, db]]);
  if (content !== null) providers.set(CONTENT.name, content);
  return module.setup(configSchema.parse(config), depsWith(providers));
}

async function boot(config: Record<string, unknown> = {}, content: Content | null = fakeContent()) {
  return bootOn(createFakePersistence(), config, content);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const helpers: Record<string, Step | StepFactory> = {
  "test.identify": async (ctx: Context) => ok({ ...ctx, identity: IDENTITY }),
  "test.seed": async (ctx: Context) => ok({ ...ctx, result: { id: "p1", title: "A", status: "draft" } }),
  "test.save": async (ctx: Context) => ok({ ...ctx, result: { id: "p1", ...ctx.payload } }),
  "test.judged": async (ctx: Context) =>
    ok({
      ...ctx,
      undeclaredRestore: {
        ...ctx.undeclaredRestore,
        body: [{ path: "/0", kind: "type" as const, name: "gone" }],
        teaser: [{ path: "/old", kind: "member" as const, name: "old" }],
      },
    }),
  "test.keepTitle": async (ctx: Context) => ok({ ...ctx, keptFields: { except: ["title", "teaser"] } }),
  "test.verifiedUser": async (ctx: Context) => {
    const raw = ctx.payload.verifiedReassignTo;
    if (raw === undefined) return ok(ctx);
    if (raw === null) return ok({ ...ctx, verifiedUser: null });
    if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string")
      throw new Error("test.verifiedUser: verifiedReassignTo must be { id, name } or null");
    return ok({ ...ctx, verifiedUser: { id: raw.id, name: raw.name } });
  },
};

function run(steps: string[], input: Record<string, unknown>, instance: unknown): Promise<RunResult> {
  return runPipeline(definePipeline({ name: "test", steps }), input, {
    modules: [{ module, instance }],
    steps: helpers,
    writes: {
      "test.identify": ["identity"],
      "test.seed": ["result"],
      "test.save": ["result"],
      "test.judged": ["undeclaredRestore"],
      "test.keepTitle": ["keptFields"],
      "test.verifiedUser": ["verifiedUser?"],
    },
  });
}

const page = (result: unknown): RevisionPage => boundaryCast<RevisionPage>(result, "json");
const summary = (result: unknown): RevisionSummary => boundaryCast<RevisionSummary>(result, "json");

describe("revisions/default module steps", () => {
  it("records the saved document with the author, status and locale of the run", async () => {
    const instance = await boot();
    expect((await run(["test.identify", "test.seed", "revisions.record:pages"], {}, instance)).status).toBe(200);
    const listed = await run(["revisions.list:pages"], { params: { id: "p1" } }, instance);
    expect(listed.status).toBe(200);
    const [first] = page(listed.result).items;
    expect(first).toMatchObject({
      collection: "pages",
      documentId: "p1",
      locale: "de",
      parentId: null,
      kind: "save",
      status: "draft",
      live: false,
      label: null,
    });
    expect(first?.author).toEqual({ id: "u1", name: "alice" });
    expect(page(listed.result).head).toBe(first?.id);
  });

  it("records the author of a run without identity as { id: null, name: null }, or with the name ?author= gives; an identity wins", async () => {
    const authorAfter = async (steps: string[]) => {
      const instance = await boot();
      expect((await run(steps, {}, instance)).status).toBe(200);
      return page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items[0]?.author;
    };
    expect(await authorAfter(["test.seed", "revisions.record:pages"])).toEqual({ id: null, name: null });
    expect(await authorAfter(["test.identify", "test.seed", "revisions.record:pages"])).toEqual({
      id: "u1",
      name: "alice",
    });
    expect(await authorAfter(["test.seed", "revisions.record:pages?author=schedule"])).toEqual({
      id: null,
      name: "schedule",
    });
    expect(await authorAfter(["test.identify", "test.seed", "revisions.record:pages?author=schedule"])).toEqual({
      id: "u1",
      name: "alice",
    });
  });

  it("refuses an author that is not a plain name at wiring, and warns about another argument while recording as before", async () => {
    const instance = await boot();
    await expect(async () => run(["test.seed", "revisions.record:pages?author=a b"], {}, instance)).rejects.toThrow(
      /author must be a name/,
    );
    expect((await run(["test.seed", "revisions.record:pages?by=schedule"], {}, instance)).status).toBe(200);
    expect(
      page((await run(["revisions.list:pages?by=schedule"], { params: { id: "p1" } }, instance)).result).total,
    ).toBe(1);
    expect(page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).total).toBe(0);
  });

  it("keeps a separate history per locale", async () => {
    const instance = await boot();
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    await run(["test.seed", "revisions.record:pages"], { query: { locale: "en" } }, instance);
    expect(page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).total).toBe(1);
    expect(
      page((await run(["revisions.list:pages"], { params: { id: "p1" }, query: { locale: "en" } }, instance)).result)
        .total,
    ).toBe(1);
  });

  it("records under * when no content model declares locales", async () => {
    const instance = await boot({}, null);
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    const listed = await run(["revisions.list:pages"], { params: { id: "p1" } }, instance);
    expect(page(listed.result).items[0]?.locale).toBe("*");
  });

  it("reads one revision with its snapshot and answers 404 for an unknown one", async () => {
    const instance = await boot();
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    const [first] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items;
    const read = await run(["revisions.read:pages"], { params: { id: "p1", revisionId: first?.id ?? "" } }, instance);
    expect(read.status).toBe(200);
    expect(boundaryCast<{ snapshot: unknown }>(read.result, "json").snapshot).toEqual({ title: "A", status: "draft" });
    const missing = await run(["revisions.read:pages"], { params: { id: "p1", revisionId: "nope" } }, instance);
    expect(missing.status).toBe(404);
    expect(missing.code).toBe("NOT_FOUND");
  });

  it("read, restore and label ignore a revision id that belongs to another document or collection", async () => {
    const instance = await boot();
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    const [only] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items;
    const revisionId = only?.id ?? "";

    const readOtherDoc = await run(["revisions.read:pages"], { params: { id: "p2", revisionId } }, instance);
    expect(readOtherDoc.status).toBe(404);
    const readOtherCollection = await run(["revisions.read:posts"], { params: { id: "p1", revisionId } }, instance);
    expect(readOtherCollection.status).toBe(404);
    provesObjectBinding("revisions/default", "read");

    const restoreOtherDoc = await run(["revisions.restore:pages"], { params: { id: "p2", revisionId } }, instance);
    expect(restoreOtherDoc.status).toBe(404);
    const restoreOtherCollection = await run(
      ["revisions.restore:posts"],
      { params: { id: "p1", revisionId } },
      instance,
    );
    expect(restoreOtherCollection.status).toBe(404);
    provesObjectBinding("revisions/default", "restore");

    const labelOtherDoc = await run(
      ["revisions.label:pages"],
      { params: { id: "p2", revisionId }, body: { label: "x" } },
      instance,
    );
    expect(labelOtherDoc.status).toBe(404);
    const labelOtherCollection = await run(
      ["revisions.label:posts"],
      { params: { id: "p1", revisionId }, body: { label: "x" } },
      instance,
    );
    expect(labelOtherCollection.status).toBe(404);
    provesObjectBinding("revisions/default", "label");
  });

  it("restore puts the snapshot into the body and the next record branches at the restored revision", async () => {
    const instance = await boot();
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    const [older] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items;
    await run(
      ["test.save", "revisions.record:pages"],
      { body: { title: "B", status: "draft" }, payload: { title: "B", status: "draft" } },
      instance,
    );

    const restored = await run(
      ["revisions.restore:pages", "test.save", "revisions.record:pages"],
      { params: { id: "p1", revisionId: older?.id ?? "" } },
      instance,
    );
    expect(restored.status).toBe(200);
    expect(restored.result).toMatchObject({ id: "p1", title: "A", status: "draft", locale: "de" });

    const listed = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result);
    expect(listed.total).toBe(3);
    expect(listed.items[0]).toMatchObject({ parentId: older?.id, kind: "restore" });
    expect(listed.head).toBe(listed.items[0]?.id);
    expect(listed.items[1]?.kind).toBe("save");
  });

  it("drops the fields the model lost, names the ones it gained and reports both into the result", async () => {
    const db = createFakePersistence();
    const before = await bootOn(db, {}, fakeContent(pagesWith({ title: "text", teaser: "text", status: "enum" })));
    const fields = { title: "A", teaser: "T", status: "draft" };
    await run(["test.save", "revisions.record:pages"], { body: fields, payload: fields }, before);
    const [only] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, before)).result).items;
    const params = { id: "p1", revisionId: only?.id ?? "" };

    const after = await bootOn(db, {}, fakeContent(pagesWith({ title: "text", status: "enum", author: "text" })));
    const restored = await run(["revisions.restore:pages", "test.save", "revisions.reportRestore"], { params }, after);
    expect(restored.status).toBe(200);
    expect(restored.result).toMatchObject({
      id: "p1",
      title: "A",
      status: "draft",
      restore: { revisionId: only?.id, dropped: ["teaser"], missing: ["author"] },
    });
    expect(restored.result).not.toHaveProperty("teaser");
  });

  it("read reports the same analysis next to the snapshot, so a UI can warn before restoring", async () => {
    const db = createFakePersistence();
    const before = await bootOn(db, {}, fakeContent(pagesWith({ title: "text", teaser: "text", status: "enum" })));
    const fields = { title: "A", teaser: "T", status: "draft" };
    await run(["test.save", "revisions.record:pages"], { body: fields, payload: fields }, before);
    const [only] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, before)).result).items;

    const after = await bootOn(db, {}, fakeContent(pagesWith({ title: "text", status: "enum", author: "text" })));
    const read = await run(["revisions.read:pages"], { params: { id: "p1", revisionId: only?.id ?? "" } }, after);
    expect(read.result).toMatchObject({
      snapshot: fields,
      restore: { revisionId: only?.id, dropped: ["teaser"], missing: ["author"] },
    });
  });

  it("hands the snapshot over untouched and reports nothing when no content model is known", async () => {
    const instance = await boot({}, null);
    const fields = { title: "A", teaser: "T", status: "draft" };
    await run(["test.save", "revisions.record:pages"], { body: fields, payload: fields }, instance);
    const [only] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items;
    const params = { id: "p1", revisionId: only?.id ?? "" };

    const restored = await run(
      ["revisions.restore:pages", "test.save", "revisions.reportRestore"],
      { params },
      instance,
    );
    expect(restored.result).toMatchObject({ teaser: "T" });
    expect(restored.result).not.toHaveProperty("restore");
    expect((await run(["revisions.read:pages"], { params }, instance)).result).not.toHaveProperty("restore");
  });

  it("reports nothing for a collection the content model does not describe", async () => {
    const instance = await boot({}, fakeContent(pagesWith({ title: "text" })));
    await run(["test.seed", "revisions.record:posts"], {}, instance);
    const [only] = page((await run(["revisions.list:posts"], { params: { id: "p1" } }, instance)).result).items;
    const restored = await run(
      ["revisions.restore:posts", "test.save", "revisions.reportRestore"],
      { params: { id: "p1", revisionId: only?.id ?? "" } },
      instance,
    );
    expect(restored.result).toMatchObject({ status: "draft" });
    expect(restored.result).not.toHaveProperty("restore");
  });

  it("names what came back although the site no longer declares it, with the language, beside what was left out", async () => {
    const db = createFakePersistence();
    const instance = await bootOn(db, {}, fakeContent(pagesWith({ title: "text", body: "json", teaser: "json" })));
    const fields = { title: "A", body: [{ type: "gone" }], teaser: { old: 1 } };
    await run(
      ["test.save", "revisions.record:pages"],
      { body: fields, payload: fields, params: { locale: "en" } },
      instance,
    );
    const [only] = page(
      (await run(["revisions.list:pages"], { params: { id: "p1", locale: "en" } }, instance)).result,
    ).items;
    const params = { id: "p1", revisionId: only?.id ?? "" };
    const steps = ["revisions.restore:pages", "test.judged", "test.save", "revisions.reportRestore"];
    const place = {
      body: { path: "/body/0", kind: "type", name: "gone" },
      teaser: { path: "/teaser/old", kind: "member", name: "old" },
    };

    expect((await run(steps, { params }, instance)).result).toMatchObject({
      body: fields.body,
      restore: { dropped: [] },
      _undeclared: { locale: "en", places: [place.body, place.teaser], total: 2 },
    });
    const seenInPart = (await run(["test.keepTitle", ...steps], { params }, instance)).result;
    expect(seenInPart).toMatchObject({
      restore: { notice: { code: "kept-fields" } },
      _undeclared: { locale: "en", places: [place.teaser], total: 1 },
    });

    const withoutModel = (await run(steps, { params }, await bootOn(db, {}, null))).result;
    expect(withoutModel).toMatchObject({ _undeclared: { total: 2 } });
    expect(withoutModel).not.toHaveProperty("restore");
  });

  it("refuses to restore a revision recorded without a snapshot", async () => {
    const instance = await boot({ maxSnapshotBytes: 8 });
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    const [only] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items;
    expect(only?.skipped).toBe(true);
    const restored = await run(
      ["revisions.restore:pages"],
      { params: { id: "p1", revisionId: only?.id ?? "" } },
      instance,
    );
    expect(restored.status).toBe(409);
    expect(restored.code).toBe("CONFLICT");
  });

  it("sets and clears a label and rejects a body the schema does not allow", async () => {
    const instance = await boot();
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    const [only] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items;
    const params = { id: "p1", revisionId: only?.id ?? "" };
    expect(
      summary((await run(["revisions.label:pages"], { params, body: { label: "launch" } }, instance)).result).label,
    ).toBe("launch");
    expect(
      summary((await run(["revisions.label:pages"], { params, body: { label: null } }, instance)).result).label,
    ).toBeNull();
    const invalid = await run(["revisions.label:pages"], { params, body: { label: 5 } }, instance);
    expect(invalid.status).toBe(400);
    expect(invalid.code).toBe("VALIDATION");
  });

  it("keeps the name of a version as it was typed, and says which characters no text column holds", async () => {
    const instance = await boot();
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    const [only] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items;
    const label = async (name: string) =>
      (
        await run(
          ["revisions.label:pages"],
          { params: { id: "p1", revisionId: only?.id ?? "" }, body: { label: name } },
          instance,
        )
      ).result;
    expect(await label("  Launch\t\u0007 ")).toMatchObject({ label: "  Launch\t\u0007 " });
    expect(await label("  ")).toMatchObject({ label: "  " });
    const corrected = await label(" La\u0000unch\ud800");
    expect(corrected).toMatchObject({
      label: " Launch",
      _corrected: {
        corrections: [
          { path: "/label", changes: ["control-characters"], removed: ["U+0000", "U+D800"], written: " Launch" },
        ],
      },
    });
    const [stored] = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items;
    expect(stored?.label).toBe(" Launch");
    expect(summary(await label("")).label).toBeNull();
  });

  it("prune reports what it inspected and removed", async () => {
    const instance = await boot({ keep: 1 });
    for (let i = 0; i < 3; i += 1) await run(["test.seed", "revisions.record:pages"], {}, instance);
    const pruned = await run(["revisions.prune"], {}, instance);
    expect(pruned.status).toBe(200);
    expect(pruned.result).toMatchObject({ inspected: 1, removed: 0 });
    expect(page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).total).toBe(1);
  });

  it("drops a document's revisions and, for a translation, only that locale's", async () => {
    const instance = await boot();
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    await run(["test.seed", "revisions.record:pages"], { query: { locale: "en" } }, instance);
    expect(
      (await run(["revisions.removeTranslation:pages"], { params: { id: "p1", locale: "en" } }, instance)).status,
    ).toBe(200);
    expect(
      page((await run(["revisions.list:pages"], { params: { id: "p1" }, query: { locale: "en" } }, instance)).result)
        .total,
    ).toBe(0);
    expect((await run(["revisions.remove:pages"], { params: { id: "p1" } }, instance)).status).toBe(200);
    expect(page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).total).toBe(0);
  });

  it("removeTrashed drops the revisions of the trashed locales of a document that is not stored", async () => {
    const instance = await boot({}, { ...fakeContent(), get: () => Promise.resolve(ok(null)) });
    await run(["test.seed", "revisions.record:pages"], {}, instance);
    await run(["test.seed", "revisions.record:pages"], { query: { locale: "en" } }, instance);
    const selected = (entries: Array<Record<string, unknown>>) => ({
      "test.select": async (ctx: Context) => ok({ ...ctx, result: { entries, skipped: [] } }),
    });
    const withSelection = (entries: Array<Record<string, unknown>>) =>
      runPipeline(
        definePipeline({ name: "test", steps: ["test.select", "revisions.removeTrashed:pages"] }),
        {},
        { modules: [{ module, instance }], steps: selected(entries), writes: { "test.select": ["result"] } },
      );
    const ref = (locale: string | null) => ({ id: "e1", type: "pages", documentId: "p1", kind: "translation", locale });
    expect((await withSelection([ref("en"), { ...ref("en"), type: "other", documentId: "p9" }])).status).toBe(200);
    expect(
      page((await run(["revisions.list:pages"], { params: { id: "p1" }, query: { locale: "en" } }, instance)).result)
        .total,
    ).toBe(0);
    expect(page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).total).toBe(1);
    expect((await withSelection([ref(null)])).status).toBe(200);
    expect(page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).total).toBe(0);
    expect((await run(["revisions.removeTrashed:pages"], {}, instance)).status).toBe(400);
  });

  it("removeTrashed keeps the revisions of a locale whose translation is stored again", async () => {
    const content = {
      ...fakeContent(),
      get: () => Promise.resolve(ok({ id: "p1", createdAt: 1, updatedAt: 1, _translations: { de: true, en: true } })),
    };
    const instance = await boot({}, content);
    await run(["test.seed", "revisions.record:pages"], { query: { locale: "en" } }, instance);
    const res = await runPipeline(
      definePipeline({ name: "test", steps: ["test.select", "revisions.removeTrashed:pages"] }),
      {},
      {
        modules: [{ module, instance }],
        steps: {
          "test.select": async (ctx: Context) =>
            ok({
              ...ctx,
              result: {
                entries: [{ id: "e1", type: "pages", documentId: "p1", kind: "translation", locale: "en" }],
                skipped: [],
              },
            }),
        },
        writes: { "test.select": ["result"] },
      },
    );
    expect(res.status).toBe(200);
    expect(
      page((await run(["revisions.list:pages"], { params: { id: "p1" }, query: { locale: "en" } }, instance)).result)
        .total,
    ).toBe(1);
  });

  it("reassignAuthor moves a history to the user a preceding step verified, ignoring payload.reassignTo", async () => {
    const instance = await boot();
    await run(["test.identify", "test.seed", "revisions.record:pages"], {}, instance);
    const reassigned = await run(
      ["test.verifiedUser", "revisions.reassignAuthor"],
      {
        params: { id: "u1" },
        payload: { reassignTo: { id: "u3", name: "ignored" }, verifiedReassignTo: { id: "u2", name: "bob" } },
      },
      instance,
    );
    expect(reassigned.status).toBe(200);
    expect(reassigned.result).toEqual({ from: "u1", to: { id: "u2", name: "bob" }, revisions: 1 });
    const listed = page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result);
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.author).toEqual({ id: "u2", name: "bob" });
  });

  it("reassignAuthor anonymises when the preceding step verifies no target, and repeats without effect", async () => {
    const instance = await boot();
    await run(["test.identify", "test.seed", "revisions.record:pages"], {}, instance);
    const first = await run(
      ["test.verifiedUser", "revisions.reassignAuthor"],
      { params: { id: "u1" }, payload: { verifiedReassignTo: null } },
      instance,
    );
    expect(first.result).toEqual({ from: "u1", to: null, revisions: 1 });
    const again = await run(
      ["test.verifiedUser", "revisions.reassignAuthor"],
      { params: { id: "u1" }, payload: { verifiedReassignTo: null } },
      instance,
    );
    expect(again.status).toBe(200);
    expect(again.result).toEqual({ from: "u1", to: null, revisions: 0 });
    expect(
      page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items[0]?.author,
    ).toEqual({ id: null, name: null });
  });

  it("reassignAuthor rejects the former author again, and a missing id", async () => {
    const instance = await boot();
    await run(["test.identify", "test.seed", "revisions.record:pages"], {}, instance);
    const itself = await run(
      ["test.verifiedUser", "revisions.reassignAuthor"],
      { params: { id: "u1" }, payload: { verifiedReassignTo: { id: "u1", name: "alice" } } },
      instance,
    );
    expect(itself).toMatchObject({ status: 400, code: "VALIDATION" });
    const noId = await run(
      ["test.verifiedUser", "revisions.reassignAuthor"],
      { payload: { verifiedReassignTo: null } },
      instance,
    );
    expect(noId).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(
      page((await run(["revisions.list:pages"], { params: { id: "p1" } }, instance)).result).items[0]?.author,
    ).toEqual({ id: "u1", name: "alice" });
  });

  it("reassignAuthor is a wiring error without a preceding step providing verifiedUser", async () => {
    const instance = await boot();
    await run(["test.identify", "test.seed", "revisions.record:pages"], {}, instance);
    const result = await run(["revisions.reassignAuthor"], { params: { id: "u1" }, payload: {} }, instance);
    expect(result.status).toBe(500);
  });

  it("rejects a limit above the declared maximum", async () => {
    const instance = await boot({ maxLimit: 5 });
    const listed = await run(["revisions.list:pages"], { params: { id: "p1" }, query: { limit: "50" } }, instance);
    expect(listed.status).toBe(400);
    expect(listed.code).toBe("VALIDATION");
  });
});

describe("revisions/default restore against the real content/default", () => {
  async function wire(db: Persistence, fields: TypeDefinition["fields"]) {
    const content = await createContentDefault({ types: pagesWith(fields) }, db);
    const revisions = await bootOn(db, {}, content);
    return (steps: string[], input: Record<string, unknown>): Promise<RunResult> =>
      runPipeline(definePipeline({ name: "test", steps }), input, {
        modules: [
          { module, instance: revisions },
          { module: contentModule, instance: { ...content, maxLimit: 200 } },
        ],
      });
  }

  const document = (result: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(result, "json");

  it("restores a snapshot the model has outgrown, and the content update takes the reduced body", async () => {
    const db = createFakePersistence();
    const before = await wire(db, { title: "text", teaser: "text", status: "text" });
    const fields = { title: "A", teaser: "T", status: "draft" };
    const created = await before(["content.create:pages", "revisions.record:pages"], { body: fields, payload: fields });
    expect(created.status).toBe(200);
    const id = String(document(created.result).id);
    const revisionId = page((await before(["revisions.list:pages"], { params: { id } })).result).items[0]?.id ?? "";

    const after = await wire(db, { title: "text", status: "text", author: "text" });
    const edited = { title: "B", status: "published", author: "Bob" };
    expect((await after(["content.update:pages"], { params: { id }, body: edited, payload: edited })).status).toBe(200);
    const rejected = await after(["content.update:pages"], {
      params: { id },
      body: { teaser: "T" },
      payload: { teaser: "T" },
    });
    expect(rejected.status).toBe(400);
    expect(rejected.error).toContain("teaser");

    const restored = await after(
      ["revisions.restore:pages", "content.update:pages", "revisions.record:pages", "revisions.reportRestore"],
      { params: { id, revisionId } },
    );
    expect(restored.status).toBe(200);
    expect(restored.result).toMatchObject({
      id,
      title: "A",
      status: "draft",
      author: "Bob",
      restore: { revisionId, dropped: ["teaser"], missing: ["author"] },
    });
    expect(document(restored.result)).not.toHaveProperty("teaser");

    const listed = page((await after(["revisions.list:pages"], { params: { id } })).result);
    expect(listed.items[0]).toMatchObject({ kind: "restore", parentId: revisionId });
  });
});

describe("revisions/default: atomicSafe is pinned", () => {
  it("matches the shipped table", async () => {
    const instance = await boot();
    const describeMap = boundaryCast<Record<string, StepDescription | ((arg: string) => StepDescription)>>(
      module.describe!(instance),
      "host",
    );
    const expected: Record<string, boolean> = {
      record: true,
      remove: true,
      removeTranslation: true,
      restore: true,
      reportRestore: true,
      list: true,
      read: true,
      label: true,
      reassignAuthor: true,
      prune: true,
      saveCopy: true,
      readCopy: true,
      applyCopy: true,
      dropCopy: true,
      keepLive: true,
      markCopies: true,
      listCopies: true,
    };
    for (const [name, expect_] of Object.entries(expected)) {
      const description = describeMap[name];
      const resolved = typeof description === "function" ? description("x") : description;
      expect(resolved?.atomicSafe === true, `${name}.atomicSafe`).toBe(expect_);
    }
  });
});

describe("revisions/default: a collection the content model does not know", () => {
  const bootLogging = async (content: Content | null) => {
    const warnings: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
    const providers = new Map<string, unknown>([[PERSISTENCE.name, createFakePersistence()]]);
    if (content !== null) providers.set(CONTENT.name, content);
    const deps = {
      ...depsWith(providers),
      logger: {
        ...silentLogger,
        warn: (message: string, data?: Record<string, unknown>) => warnings.push({ message, data }),
      },
    };
    const instance = await module.setup(configSchema.parse({}), deps);
    return { steps: module.steps!(instance), warnings };
  };

  it("writes one warning per built step naming the step and the collection", async () => {
    const { steps, warnings } = await bootLogging(fakeContent());
    steps.record("pagse");
    steps.list("pagse");
    expect(warnings.map((w) => w.data)).toEqual([
      { step: "revisions.record:pagse", collection: "pagse" },
      { step: "revisions.list:pagse", collection: "pagse" },
    ]);
    expect(warnings[0]?.message).toContain('revisions.record:pagse: the content model has no type "pagse"');
  });

  it("warns about an unknown argument of record and keeps the whole argument as the collection", async () => {
    const { steps, warnings } = await bootLogging(fakeContent());
    steps.record("pages?by=schedule");
    expect(warnings[0]?.message).toContain('revisions.record:pages?by=schedule: unknown argument "by"');
    expect(warnings.map((w) => w.data)).toContainEqual({
      step: "revisions.record:pages?by=schedule",
      collection: "pages?by=schedule",
    });
  });

  it("stays silent for a collection of the model and without a content provider", async () => {
    const known = await bootLogging(fakeContent());
    known.steps.record("pages");
    known.steps.restore("pages");
    expect(known.warnings).toEqual([]);
    const without = await bootLogging(null);
    without.steps.record("pagse");
    without.steps.removeTranslation("pagse");
    expect(without.warnings).toEqual([]);
  });

  it("still records and lists revisions of a collection outside the model", async () => {
    const instance = await boot();
    const saved = await run(
      ["test.identify", "test.seed", "revisions.record:notes"],
      { params: { id: "p1" } },
      instance,
    );
    expect(saved.status).toBe(200);
    const listed = await run(["revisions.list:notes"], { params: { id: "p1" } }, instance);
    expect(page(listed.result).items).toHaveLength(1);
  });
});

describe("revisions/default: record and the step that writes the identity", () => {
  const persistence = defineModule({
    name: "persistence/fake",
    provides: [PERSISTENCE],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return createFakePersistence();
    },
  });
  const probe = defineModule({
    name: "probe/steps",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return {};
    },
    steps: () => ({
      save: async (ctx: Context) => ok({ ...ctx, result: { id: "p1", title: "A", status: "draft" } }),
      identify: async (ctx: Context) => ok({ ...ctx, identity: IDENTITY }),
    }),
    describe: () => ({
      save: {
        effect: "write",
        summary: "saves a document",
        reads: [],
        writes: ["result"],
        output: { type: "object", additionalProperties: true },
      },
      identify: {
        effect: "none",
        summary: "identifies the caller when there is one",
        reads: [],
        writes: ["identity?"],
      },
    }),
  });
  const bootOrdered = (steps: string[]) =>
    bootKestrel({
      config: {
        modules: [
          { use: "./persistence-fake.ts" },
          { use: "./probe.ts" },
          { use: "@michaelthielemann/kestrel-revisions-default", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: {
        "./persistence-fake.ts": persistence,
        "./probe.ts": probe,
        "@michaelthielemann/kestrel-revisions-default": module,
      },
      pipelines: [
        definePipeline({ name: "savePage", steps }),
        definePipeline({ name: "listRevisions", steps: ["revisions.list:pages"] }),
      ],
      logger: silentLogger,
    });

  it("refuses to boot revisions.record before the step that writes the identity", async () => {
    const failure = await bootOrdered(["probe.save", "revisions.record:pages", "probe.identify"]).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(KestrelBootError);
    expect(failure).toMatchObject({ code: "optional-read-order" });
    expect(String(failure)).toContain(
      'step "revisions.record:pages" optionally reads "identity" but step "probe.identify" writes it later',
    );
  });

  it("boots revisions.record after the step that writes the identity and records its author", async () => {
    const kestrel = await bootOrdered(["probe.identify", "probe.save", "revisions.record:pages"]);
    expect(kestrel.warnings).toEqual([]);
    const trigger = { kind: "http" as const, name: "test" };
    expect((await kestrel.run("savePage", { trigger })).status).toBe(200);
    const listed = await kestrel.run("listRevisions", { trigger, params: { id: "p1" } });
    expect(page(listed.result).items.map((item) => item.author)).toEqual([{ id: "u1", name: "alice" }]);
    await kestrel.stop();
  });
});

describe("revisions/default: content writes without a revision step", () => {
  const persistence = defineModule({
    name: "persistence/fake",
    provides: [PERSISTENCE],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return createFakePersistence();
    },
  });
  const bootWith = (pipelines: Record<string, string[]>, trash = false) =>
    bootKestrel({
      config: {
        modules: [
          { use: "./persistence-fake.ts" },
          {
            use: "@michaelthielemann/kestrel-content-default",
            config: {
              types: {
                pages: { kind: "multi", fields: { title: "text" } },
                notes: { kind: "multi", fields: { title: "text" } },
              },
              ...(trash ? { trashRetentionDays: 30 } : {}),
            },
          },
          { use: "@michaelthielemann/kestrel-revisions-default", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: {
        "./persistence-fake.ts": persistence,
        "@michaelthielemann/kestrel-content-default": contentModule,
        "@michaelthielemann/kestrel-revisions-default": module,
      },
      pipelines: Object.entries(pipelines).map(([name, steps]) => definePipeline({ name, steps })),
      logger: silentLogger,
    });

  it("boots and warns for an update of a recorded type that records no revision", async () => {
    const kestrel = await bootWith({
      createPage: ["content.create:pages", "revisions.record:pages"],
      updatePage: ["content.update:pages"],
      deletePage: ["content.remove:pages", "revisions.remove:pages"],
      createNote: ["content.create:notes"],
    });
    expect(kestrel.warnings.filter((warning) => warning.code === "module-warning")).toEqual([
      {
        code: "module-warning",
        module: "revisions/default",
        check: "write-without-revision",
        pipeline: "updatePage",
        message:
          'pipeline "updatePage" runs content.update:pages without revisions.record:pages after it; a save through it records no revision',
        hint: "add revisions.record:pages after content.update:pages",
      },
    ]);
    await kestrel.stop();
  });

  it("warns for a purge of the content trash of a recorded type that drops no revisions", async () => {
    const kestrel = await bootWith(
      {
        createPage: ["content.create:pages", "revisions.record:pages"],
        purgePages: ["content.selectAllTrash:pages", "content.purgeTrash:pages"],
        purgeNotes: ["content.selectAllTrash:notes", "content.purgeTrash:notes"],
      },
      true,
    );
    expect(kestrel.warnings.filter((warning) => warning.code === "module-warning")).toEqual([
      {
        code: "module-warning",
        module: "revisions/default",
        check: "write-without-revision",
        pipeline: "purgePages",
        message:
          'pipeline "purgePages" runs content.purgeTrash:pages without revisions.removeTrashed:pages; the revisions of what it deletes for good stay',
        hint: "to delete those revisions as well, run revisions.removeTrashed:pages before content.purgeTrash:pages",
      },
    ]);
    await kestrel.stop();
  });

  it("stays silent for a purge that drops the revisions of what it deletes", async () => {
    const kestrel = await bootWith(
      {
        createPage: ["content.create:pages", "revisions.record:pages"],
        purgePages: ["content.selectAllTrash:pages", "revisions.removeTrashed:pages", "content.purgeTrash:pages"],
      },
      true,
    );
    expect(kestrel.warnings.filter((warning) => warning.code === "module-warning")).toEqual([]);
    await kestrel.stop();
  });

  it("stays silent when every write of a recorded type records its revision", async () => {
    const kestrel = await bootWith({
      createPage: ["content.create:pages", "revisions.record:pages"],
      updatePage: ["content.update:pages", "revisions.record:pages"],
      deletePage: ["revisions.remove:pages", "content.remove:pages"],
    });
    expect(kestrel.warnings.filter((warning) => warning.code === "module-warning")).toEqual([]);
    await kestrel.stop();
  });
});
