import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { ContentDefault } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    notes: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], required: true },
        body: "json",
      },
    },
    settings: { kind: "single", fields: { title: { type: "text" } } },
  },
};

const WRITES = new Set(["createOne", "updateOne", "updateMany", "deleteOne", "deleteMany", "ensureCollection"]);

async function boot(types: Record<string, unknown> = {}) {
  const fake = createFakePersistence();
  const counted = { writes: 0 };
  const db = new Proxy<Persistence>(fake, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof property === "string" && WRITES.has(property) && typeof value === "function") {
        return (...args: unknown[]) => {
          counted.writes++;
          return Reflect.apply(boundaryCast<(...a: unknown[]) => unknown>(value, "host"), target, args);
        };
      }
      return value;
    },
  });
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== PERSISTENCE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(db, "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      contract.name === PERSISTENCE.name ? boundaryCast<T>(db, "host") : undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  const instance = boundaryCast<ContentDefault>(
    await module.setup(configSchema.parse({ ...MODEL, types: { ...MODEL.types, ...types } }), deps),
    "host",
  );
  counted.writes = 0;
  return { instance, counted };
}

function run(
  steps: string[],
  input: Record<string, unknown>,
  instance: ContentDefault,
  extra: Record<string, (ctx: Context) => Promise<ReturnType<typeof ok<Context>>>> = {},
) {
  return runPipeline(definePipeline({ name: "test", steps }), input, { modules: [{ module, instance }], steps: extra });
}

async function plan(
  instance: ContentDefault,
  type: string,
  id: string | undefined,
  body: Record<string, unknown>,
  query: Record<string, string> = {},
): Promise<ImportCheck | undefined> {
  let seen: ImportCheck | undefined;
  const res = await run(
    [`content.planImport:${type}`, "check.record"],
    { params: id === undefined ? {} : { id }, body, query },
    instance,
    {
      "check.record": async (ctx) => {
        seen = ctx.importCheck;
        return ok(ctx);
      },
    },
  );
  expect(res.status, res.error).toBe(200);
  return seen;
}

const NOTE = { slug: "first", title: "Erste", status: "draft", body: { blocks: [{ type: "text", text: "Hallo" }] } };

describe("content.createWithId", () => {
  it("stores the document under params.id, exactly as content.create stores it otherwise", async () => {
    const { instance } = await boot();
    const id = randomUUID();
    const res = await run(["content.createWithId:notes"], { params: { id }, body: NOTE }, instance);
    expect(res.status).toBe(200);
    const doc = boundaryCast<ContentDocument>(res.result, "host");
    expect(doc).toMatchObject({ id, ...NOTE });
    const created = await run(["content.create:notes"], { body: { ...NOTE, slug: "second" } }, instance);
    const plain = boundaryCast<ContentDocument>(created.result, "host");
    expect(Object.keys(doc).sort()).toEqual(Object.keys(plain).sort());
    expect((await instance.get("notes", id)).ok).toBe(true);
  });

  it("validates, checks unique fields and completeness like content.create", async () => {
    const { instance } = await boot();
    await run(["content.create:notes"], { body: NOTE }, instance);
    const invalid = await run(
      ["content.createWithId:notes"],
      { params: { id: randomUUID() }, body: { ...NOTE, slug: "x", status: "archived" } },
      instance,
    );
    expect(invalid.status).toBe(400);
    const systemField = await instance.imports.createWithId("notes", randomUUID(), {
      ...NOTE,
      slug: "y",
      createdAt: 1,
    });
    expect(systemField.ok ? null : systemField.error.message).toMatch(/createdAt is set by the system/);
    const duplicate = await run(["content.createWithId:notes"], { params: { id: randomUUID() }, body: NOTE }, instance);
    expect(duplicate.status).toBe(400);
    expect(duplicate.error).toMatch(/slug must be unique/);
    const incomplete = await run(
      ["content.createWithId:notes"],
      { params: { id: randomUUID() }, body: { slug: "z", status: "draft" } },
      instance,
    );
    expect(incomplete.status).toBe(400);
  });

  it("answers 409 with the reason exists for an id that is taken", async () => {
    const { instance } = await boot();
    const id = randomUUID();
    await run(["content.createWithId:notes"], { params: { id }, body: NOTE }, instance);
    const again = await run(
      ["content.createWithId:notes"],
      { params: { id }, body: { ...NOTE, slug: "other" } },
      instance,
    );
    expect(again.status).toBe(409);
    expect(again.details).toMatchObject({ reason: "exists" });
  });

  it.each([
    ["a path", "../notes"],
    ["a slash", "a/b"],
    ["an encoded slash", "%2f"],
    ["a NUL", `${randomUUID().slice(0, 35)}\0`],
    ["an upper-case UUID", randomUUID().toUpperCase()],
    ["an over-long value", `${randomUUID()}${"0".repeat(4096)}`],
  ])("refuses %s as id with 400 and stores nothing", async (_label, id) => {
    const { instance, counted } = await boot();
    const res = await run(["content.createWithId:notes"], { params: { id }, body: NOTE }, instance);
    expect(res.status).toBe(400);
    expect(counted.writes).toBe(0);
    const planned = await run(["content.planImport:notes"], { params: { id }, body: NOTE }, instance);
    expect(planned.status).toBe(400);
  });
});

describe("content.planImport", () => {
  it("answers new, unchanged and changed against the document of the same id, and writes nothing", async () => {
    const { instance, counted } = await boot();
    const id = randomUUID();
    expect(await plan(instance, "notes", id, NOTE)).toEqual({ status: "new" });
    await instance.imports.createWithId("notes", id, NOTE);
    counted.writes = 0;
    expect(await plan(instance, "notes", id, NOTE)).toEqual({ status: "unchanged", existingId: id });
    expect(await plan(instance, "notes", id, { ...NOTE, body: { blocks: [] } })).toEqual({
      status: "changed",
      existingId: id,
      reason: "differs",
    });
    expect(await plan(instance, "notes", id, { title: "First" }, { locale: "en" })).toEqual({
      status: "changed",
      existingId: id,
      reason: "differs",
    });
    expect(counted.writes).toBe(0);
  });

  it("matches the document holding the same value in a unique field when the id is unknown", async () => {
    const { instance } = await boot();
    const existing = randomUUID();
    await instance.imports.createWithId("notes", existing, NOTE);
    expect(await plan(instance, "notes", randomUUID(), NOTE)).toEqual({ status: "unchanged", existingId: existing });
    expect(await plan(instance, "notes", randomUUID(), { ...NOTE, status: "published" })).toEqual({
      status: "changed",
      existingId: existing,
      reason: "differs",
    });
  });

  it("answers conflict when the id names one document and a unique value another", async () => {
    const { instance } = await boot();
    const first = randomUUID();
    await instance.imports.createWithId("notes", first, NOTE);
    const second = randomUUID();
    await instance.imports.createWithId("notes", second, { ...NOTE, slug: "second" });
    expect(await plan(instance, "notes", second, NOTE)).toEqual({
      status: "conflict",
      existingId: second,
      reason: "unique",
    });
  });

  it("names no document when two unique values lead to different ones and neither has the id", async () => {
    const { instance } = await boot({
      codes: {
        kind: "multi",
        fields: { slug: { type: "slug", unique: true }, code: { type: "number", unique: true } },
      },
    });
    await instance.imports.createWithId("codes", randomUUID(), { slug: "one", code: 1 });
    await instance.imports.createWithId("codes", randomUUID(), { slug: "two", code: 2 });
    expect(await plan(instance, "codes", randomUUID(), { slug: "one", code: 2 })).toEqual({
      status: "conflict",
      reason: "unique",
    });
  });

  it("compares a single type with its one stored document", async () => {
    const { instance } = await boot();
    expect(await plan(instance, "settings", undefined, { title: "Site" })).toEqual({ status: "new" });
    const stored = await instance.set("settings", { title: "Site" });
    const id = stored.ok ? stored.value.id : "";
    expect(await plan(instance, "settings", undefined, { title: "Site" })).toEqual({
      status: "unchanged",
      existingId: id,
    });
    expect(await plan(instance, "settings", undefined, { title: "Other" })).toEqual({
      status: "changed",
      existingId: id,
      reason: "differs",
    });
  });

  it("refuses an invalid entry with 400", async () => {
    const { instance } = await boot();
    const res = await run(
      ["content.planImport:notes"],
      { params: { id: randomUUID() }, body: { ...NOTE, status: "archived" } },
      instance,
    );
    expect(res.status).toBe(400);
  });
});

describe("content.createWithId with origin=import and content.planImport with origin=new", () => {
  it("store and accept null in a localized required field that is no text, which content.createWithId refuses otherwise", async () => {
    const { instance } = await boot({
      talks: { kind: "multi", fields: { title: "text", day: { type: "date", required: true, localized: true } } },
    });
    const id = randomUUID();
    const body = { title: "Erste", day: null };
    expect((await run(["content.createWithId:talks"], { params: { id }, body }, instance)).status).toBe(400);
    expect((await run(["content.planImport:talks?origin=new"], { params: { id }, body }, instance)).status).toBe(200);
    const stored = await run(["content.createWithId:talks?origin=import"], { params: { id }, body }, instance);
    expect(stored.result).toMatchObject({ id, day: null, title: "Erste" });
  });

  it.each([
    ["null in a field without languages", { ...NOTE, status: null }],
    ["a required field left out", { title: "Erste", status: "draft" }],
    ["an unknown field", { ...NOTE, colour: "red" }],
  ])("refuse %s alike", async (_, body) => {
    const { instance, counted } = await boot();
    const id = randomUUID();
    for (const step of ["content.planImport:notes?origin=new", "content.createWithId:notes?origin=import"]) {
      expect((await run([step], { params: { id }, body }, instance)).status, step).toBe(400);
    }
    expect(counted.writes).toBe(0);
  });

  it("compare an entry that is stored by what it names, as an update does", async () => {
    const { instance } = await boot();
    const id = randomUUID();
    await instance.imports.createWithId("notes", id, NOTE);
    expect(
      (await run(["content.planImport:notes?origin=new"], { params: { id }, body: { title: "Zweite" } }, instance))
        .status,
    ).toBe(200);
  });

  it.each([
    "content.createWithId:notes?origin=new",
    "content.createWithId:notes?origin=import&x=1",
    "content.planImport:notes?origin=import",
    "content.planImport:notes?draft=true",
    "content.planImport:notes?completeWhen=false",
  ])("fail the boot for the argument of %s", async (step) => {
    const { instance } = await boot();
    await expect(async () => run([step], { params: { id: randomUUID() }, body: NOTE }, instance)).rejects.toThrow(
      /after the type it takes origin=/,
    );
  });

  it("refuse with completeWhen=true exactly what completeWhen keeps from being written", async () => {
    const title = { type: "text", required: true, localized: true };
    const status = { type: "enum", options: ["draft", "published"], localized: true };
    const completeWhen = { field: "status", equals: "published" };
    const { instance, counted } = await boot({
      posts: { kind: "multi", fields: { title, status }, completeWhen },
      about: { kind: "single", fields: { title: { ...title, required: false }, lead: title, status }, completeWhen },
    });
    const id = randomUUID();
    const cleared = { title: null, status: "published" };
    const alike = async (type: string, write: string, body: Record<string, unknown>, expected: number) => {
      const steps = [`content.planImport:${type}?completeWhen=true`, `content.${write}`];
      for (const step of steps)
        expect((await run([step], { params: { id }, body }, instance)).status, step).toBe(expected);
    };
    await alike("posts", "createWithId:posts?origin=import", cleared, 400);
    expect((await run(["content.planImport:posts"], { params: { id }, body: cleared }, instance)).status).toBe(200);
    expect(counted.writes).toBe(0);
    await alike("posts", "createWithId:posts?origin=import", { title: null, status: "draft" }, 200);
    await alike("posts", "update:posts", { status: "published" }, 400);
    await alike("posts", "update:posts", { title: "Voll", status: "published" }, 200);
    await alike("posts", "update:posts", { title: null }, 400);
    await alike("about", "set:about", { lead: "Da", status: "published" }, 200);
  });
});
