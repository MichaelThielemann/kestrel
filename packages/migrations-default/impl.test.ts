import { describe, expect, it, vi } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import {
  migrationsContractTests,
  MIGRATIONS_TEST_MODEL,
} from "@michaelthielemann/kestrel-contracts/migrations.contract.test";
import type {
  ApplyResult,
  LedgerEntry,
  Migration,
  MigrationContext,
  MigrationsError,
} from "@michaelthielemann/kestrel-contracts/migrations";
import type { Result } from "@michaelthielemann/kestrel-contracts/errors";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { isKestrelBootError } from "@michaelthielemann/kestrel/errors";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Validate, Validation } from "@michaelthielemann/kestrel-contracts/validate";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { defineMigration, mapBlocks, omit, renameBlock, type Block } from "./helpers.ts";
import { createMigrations, LEDGER, type Config, type MigrationsDefault } from "./impl.ts";

const noLogger: Logger = { step() {}, info() {}, error() {} };

const MODEL_WITH_REDIRECTS: ContentModel = {
  ...MIGRATIONS_TEST_MODEL,
  types: { ...MIGRATIONS_TEST_MODEL.types, redirects: { kind: "multi", fields: { rules: "json" } } },
};

const MODEL_WITH_PRIORITY: ContentModel = {
  ...MIGRATIONS_TEST_MODEL,
  types: {
    ...MIGRATIONS_TEST_MODEL.types,
    pages: {
      ...MIGRATIONS_TEST_MODEL.types.pages!,
      fields: { ...MIGRATIONS_TEST_MODEL.types.pages!.fields, priority: "number" },
    },
  },
};

const MODEL_WITH_TAGS: ContentModel = {
  ...MIGRATIONS_TEST_MODEL,
  types: {
    ...MIGRATIONS_TEST_MODEL.types,
    pages: {
      ...MIGRATIONS_TEST_MODEL.types.pages!,
      fields: { ...MIGRATIONS_TEST_MODEL.types.pages!.fields, tags: "json" },
    },
  },
};

function fakeEvents(): Events & { emitted: Array<{ name: string; data: Record<string, unknown> }> } {
  const emitted: Array<{ name: string; data: Record<string, unknown> }> = [];
  return {
    emitted,
    emit: vi.fn(async (name: string, data: Record<string, unknown>) => {
      emitted.push({ name, data: Object.freeze({ ...data }) });
    }),
    on: () => () => {},
  };
}

function fakeValidate(target: string, rejects: (value: unknown) => boolean, message = "invalid"): Validate {
  return {
    targets: () => [target],
    check: (t, value): Validation =>
      t === target && rejects(value) ? { ok: false, problems: [{ path: "/", message }] } : { ok: true, problems: [] },
  };
}

interface TestSetup {
  migrations: MigrationsDefault;
  content: Content;
  db: ReturnType<typeof createFakePersistence>;
  events: Events & { emitted: Array<{ name: string; data: Record<string, unknown> }> };
}

async function createTestMigrations(options: {
  migrations: Migration[];
  model?: ContentModel;
  content?: Content;
  chunk?: number;
  validate?: Validate;
  now?: () => number;
  rejectNullRequired?: boolean;
}): Promise<TestSetup> {
  const db = createFakePersistence();
  const content =
    options.content ??
    (await createContentDefault(options.model ?? MIGRATIONS_TEST_MODEL, db, Date.now, {
      rejectNullRequired: options.rejectNullRequired === true,
    }));
  const events = fakeEvents();
  const migrations = await createMigrations(
    { migrations: options.migrations, chunk: options.chunk ?? 50 },
    {
      content,
      db,
      events,
      logger: noLogger,
      ...(options.validate === undefined ? {} : { validate: options.validate }),
      ...(options.now === undefined ? {} : { now: options.now }),
    },
  );
  return { migrations, content, db, events };
}

function applied(result: ApplyResult): LedgerEntry[] {
  if (result.dry) throw new Error("expected a non-dry apply result");
  return result.applied;
}

migrationsContractTests(async ({ migrations, model }) => {
  const setup = await createTestMigrations({ migrations, ...(model === undefined ? {} : { model }) });
  return { migrations: setup.migrations, content: setup.content };
});

describe("migrations/default construction", () => {
  it("rejects a duplicate id", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    const migrations: Migration[] = [
      { id: "m1", collection: "pages", up: () => null },
      { id: "m1", collection: "pages", up: () => null },
    ];
    await expect(
      createMigrations({ migrations, chunk: 50 }, { content, db, events: fakeEvents(), logger: noLogger }),
    ).rejects.toThrow(/duplicate id "m1"/);
  });

  it("rejects a migration naming an unknown collection", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    const migrations: Migration[] = [{ id: "m1", collection: "nope", up: () => null }];
    await expect(
      createMigrations({ migrations, chunk: 50 }, { content, db, events: fakeEvents(), logger: noLogger }),
    ).rejects.toThrow(/unknown collection "nope"/);
  });

  it("rejects an id that does not match the id pattern", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    const migrations: Migration[] = [{ id: "bad id!", collection: "pages", up: () => null }];
    await expect(
      createMigrations({ migrations, chunk: 50 }, { content, db, events: fakeEvents(), logger: noLogger }),
    ).rejects.toThrow('invalid id "bad id!"; must match ^[A-Za-z0-9][A-Za-z0-9._-]*$');
  });

  it("fails construction when the ledger collection cannot be prepared", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    db.failNext("TRANSIENT");
    await expect(
      createMigrations({ migrations: [], chunk: 50 }, { content, db, events: fakeEvents(), logger: noLogger }),
    ).rejects.toThrow(/ledger collection could not be prepared/);
  });
});

describe("migrations/default transient persistence", () => {
  it("propagates a transient ledger read as TRANSIENT from list, check and apply", async () => {
    const { migrations, db } = await createTestMigrations({
      migrations: [{ id: "m1", collection: "pages", up: () => null }],
    });

    const calls: Array<() => Promise<Result<unknown, MigrationsError>>> = [
      () => migrations.list(),
      () => migrations.check(),
      () => migrations.apply(),
    ];
    for (const call of calls) {
      db.failNext("TRANSIENT");
      const error = expectErr(await call(), "TRANSIENT");
      expect(error.status).toBe(503);
      expect(error.retryable).toBe(true);
    }
  });
});

describe("migrations/default events", () => {
  it("emits exactly one migrations.applied event with the applied ids and total changed documents", async () => {
    const m1: Migration = { id: "m1", collection: "pages", up: (ctx) => ({ ...ctx.document, title: "X" }) };
    const m2: Migration = {
      id: "m2",
      collection: "pages",
      up: (ctx) => ({ ...ctx.document, title: `${boundaryCast<string>(ctx.document.title, "host")}!` }),
    };
    const { migrations, content, events } = await createTestMigrations({ migrations: [m1, m2] });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    expectOk(await content.create("pages", { slug: "b", title: "B", status: "draft" }));

    expectOk(await migrations.apply());

    expect(events.emitted).toEqual([{ name: "migrations.applied", data: { migrations: ["m1", "m2"], documents: 4 } }]);
  });

  it("logs a failing migrations.applied listener instead of failing the run", async () => {
    const migration: Migration = {
      id: "m1",
      collection: "pages",
      up: ({ document }) => ({ ...document, title: `${boundaryCast<string>(document.title, "host")}!` }),
    };
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    const errors: string[] = [];
    const logger: Logger = { ...noLogger, error: (message) => void errors.push(message) };
    const events: Events = {
      emit: async () => {
        throw new AggregateError([new Error("boom")], "events: 1 handler(s) failed");
      },
      on: () => () => {},
    };
    const migrations = await createMigrations({ migrations: [migration], chunk: 50 }, { content, db, events, logger });
    expect(applied(expectOk(await migrations.apply()))).toHaveLength(1);
    expect(errors).toEqual([expect.stringContaining("a listener of it failed")]);
    expect(expectOk(await migrations.list()).pending).toEqual([]);
  });

  it("does not emit anything when nothing was pending", async () => {
    const { migrations, events } = await createTestMigrations({ migrations: [] });
    expectOk(await migrations.apply());
    expect(events.emitted).toEqual([]);
  });

  it("does not emit anything on a dry run", async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (ctx) => ({ ...ctx.document, title: "X" }) };
    const { migrations, content, events } = await createTestMigrations({ migrations: [migration] });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    expectOk(await migrations.apply({ dry: true }));
    expect(events.emitted).toEqual([]);
  });
});

describe("migrations/default busy", () => {
  it("a second concurrent apply() answers CONFLICT while the first is still running", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowContent: Content = {
      ...content,
      async get(type, id, options) {
        await gate;
        return content.get(type, id, options);
      },
    };

    const migration: Migration = {
      id: "m1",
      collection: "pages",
      up: (ctx) => ({ ...ctx.document, title: "changed" }),
    };
    const migrations = await createMigrations(
      { migrations: [migration], chunk: 50 },
      { content: slowContent, db, events: fakeEvents(), logger: noLogger },
    );

    const first = migrations.apply();
    const error = expectErr(await migrations.apply(), "CONFLICT");
    expect(error.status).toBe(409);
    expect(error.message).toBe("migrations: apply is running");
    release();
    expectOk(await first);
  });
});

describe("migrations/default validate@1", () => {
  it("a validate@1 problem on a patch field fails the migration and leaves the ledger untouched", async () => {
    const validate = fakeValidate("pages.body", (value) => value === "bad");
    const migration: Migration = { id: "m1", collection: "pages", up: (ctx) => ({ ...ctx.document, body: "bad" }) };
    const { migrations, content } = await createTestMigrations({ migrations: [migration], validate });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft", body: "ok" }));

    const error = expectErr(await migrations.apply(), "MIGRATION_FAILED");
    expect(error.status).toBe(500);
    expect(error.message).toMatch(/body \/ invalid/);
    expect(error.details?.migration).toBe("m1");
    expect(error.details?.locale).toBe("de");
    expect(error.details?.problems).toEqual([{ field: "body", path: "/", message: "invalid" }]);
    expect(expectOk(await migrations.list()).pending).toEqual([{ id: "m1", collection: "pages" }]);
  });

  it("does not check a patch field with no registered validate@1 target, even against another field's own target", async () => {
    const validate = fakeValidate("pages.title", (value) => value === "bad-value");
    const migration: Migration = {
      id: "m1",
      collection: "pages",
      up: (ctx) => ({ ...ctx.document, body: "bad-value" }),
    };
    const { migrations, content } = await createTestMigrations({ migrations: [migration], validate });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    expect(applied(expectOk(await migrations.apply()))).toEqual([expect.objectContaining({ id: "m1", documents: 1 })]);
  });

  it("does not call validate for a registered target whose patch value is null", async () => {
    let validateCalled = false;
    const validate: Validate = {
      targets: () => ["pages.tags"],
      check: (): Validation => {
        validateCalled = true;
        return { ok: false, problems: [{ path: "/", message: "should not be called" }] };
      },
    };
    const migration: Migration = {
      id: "m1",
      collection: "pages",
      up: (ctx) => ({ ...ctx.document, title: "New Title", tags: null }),
    };
    const { migrations, content } = await createTestMigrations({
      migrations: [migration],
      model: MODEL_WITH_TAGS,
      validate,
    });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft", tags: null }));

    expect(applied(expectOk(await migrations.apply()))).toEqual([expect.objectContaining({ id: "m1", documents: 1 })]);
    expect(validateCalled).toBe(false);
  });
});

const MODEL_WITH_NOTES: ContentModel = {
  ...MIGRATIONS_TEST_MODEL,
  types: {
    ...MIGRATIONS_TEST_MODEL.types,
    notes: {
      kind: "multi",
      fields: { label: { type: "text", required: true }, total: { type: "number", required: true }, count: "number" },
    },
  },
};

describe("migrations/default dry run validation", () => {
  it("fails a dry run whose migration writes a value of the wrong type, in the shape of the real run", async () => {
    const migration: Migration = { id: "m1", collection: "notes", up: (ctx) => ({ ...ctx.document, total: "many" }) };
    const { migrations, content } = await createTestMigrations({ migrations: [migration], model: MODEL_WITH_NOTES });
    const created = expectOk(await content.create("notes", { label: "A", total: 1 }));

    const dry = expectErr(await migrations.apply({ dry: true }), "MIGRATION_FAILED");
    expect(dry.message).toMatch(new RegExp(`^migrations: "m1" failed on notes/${created.id}: notes: total `));
    expect(dry.details).toEqual({ migration: "m1", document: created.id });
    const real = expectErr(await migrations.apply(), "MIGRATION_FAILED");
    expect(real.message).toBe(dry.message);
  });

  it("fails a dry run whose migration empties a required field that is no text when explicit nulls on required fields are rejected", async () => {
    const migration: Migration = {
      id: "m1",
      collection: "notes",
      up: (ctx) => ({ ...ctx.document, label: null, total: null }),
    };
    const { migrations, content } = await createTestMigrations({
      migrations: [migration],
      model: MODEL_WITH_NOTES,
      rejectNullRequired: true,
    });
    expectOk(await content.create("notes", { label: "A", total: 1 }));

    expect(expectErr(await migrations.apply({ dry: true }), "MIGRATION_FAILED").message).toMatch(
      /notes: total required$/,
    );
  });

  it("validates a localized write with the locale of its pass", async () => {
    const migration: Migration = {
      id: "m1",
      collection: "pages",
      up: (ctx) => ({ ...ctx.document, slug: "Not A Slug" }),
    };
    const { migrations, content } = await createTestMigrations({ migrations: [migration] });
    const created = expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    const error = expectErr(await migrations.apply({ dry: true }), "MIGRATION_FAILED");
    expect(error.details).toEqual({ migration: "m1", document: created.id, locale: "de" });
    expect(error.message).toMatch(/ locale de: pages: slug /);
  });

  it("skips the check for a document an earlier pending migration of the same dry run changes", async () => {
    const fill: Migration = { id: "a-fill", collection: "notes", up: (ctx) => ({ ...ctx.document, count: 3 }) };
    const copy: Migration = {
      id: "b-copy",
      collection: "notes",
      up: (ctx) => ({ ...ctx.document, total: ctx.document.count }),
    };
    const { migrations, content } = await createTestMigrations({
      migrations: [fill, copy],
      model: MODEL_WITH_NOTES,
      rejectNullRequired: true,
    });
    const created = expectOk(await content.create("notes", { label: "A", total: 1 }));

    expect(expectOk(await migrations.apply({ dry: true }))).toEqual({
      dry: true,
      changes: [
        { id: "a-fill", documents: 1 },
        { id: "b-copy", documents: 1 },
      ],
    });
    expect(applied(expectOk(await migrations.apply())).map((entry) => entry.id)).toEqual(["a-fill", "b-copy"]);
    expect(expectOk(await content.get("notes", created.id))).toMatchObject({ count: 3, total: 3 });
  });

  it("still checks a document no earlier pending migration changed", async () => {
    const copy: Migration = {
      id: "b-copy",
      collection: "notes",
      up: (ctx) => ({ ...ctx.document, total: ctx.document.count }),
    };
    const { migrations, content } = await createTestMigrations({
      migrations: [copy],
      model: MODEL_WITH_NOTES,
      rejectNullRequired: true,
    });
    expectOk(await content.create("notes", { label: "A", total: 1 }));

    expect(expectErr(await migrations.apply({ dry: true }), "MIGRATION_FAILED").message).toMatch(
      /notes: total required$/,
    );
  });
});

describe("migrations/default locale selection", () => {
  it("migrates a collection with no localized fields in a localized model with a single pass (locale undefined)", async () => {
    const calls: (string | undefined)[] = [];
    const up = (ctx: MigrationContext) => {
      calls.push(ctx.locale);
      return { ...ctx.document, rules: [{ from: "/old", to: "/new" }] };
    };
    const migration: Migration = { id: "m1", collection: "redirects", up };
    const { migrations, content } = await createTestMigrations({
      migrations: [migration],
      model: MODEL_WITH_REDIRECTS,
    });
    expectOk(await content.create("redirects", { rules: [] }));

    expectOk(await migrations.apply());

    expect(calls).toEqual([undefined]);
  });

  it("gives one pass with locale undefined when a document's localized fields are null in every locale", async () => {
    const calls: (string | undefined)[] = [];
    const up = (ctx: MigrationContext) => {
      calls.push(ctx.locale);
      return null;
    };
    const migration: Migration = { id: "m1", collection: "settings", up };
    const { migrations, content } = await createTestMigrations({ migrations: [migration] });
    expectOk(await content.set("settings", {}));

    expectOk(await migrations.apply());

    expect(calls).toEqual([undefined]);
  });
});

describe("migrations/default patch diffing", () => {
  it("does not rewrite a non-localized field again in a later locale pass once up returns it unchanged", async () => {
    const up = (ctx: MigrationContext) => ({ ...ctx.document, priority: 5 });
    const migration: Migration = { id: "m1", collection: "pages", up };
    const { migrations, content } = await createTestMigrations({ migrations: [migration], model: MODEL_WITH_PRIORITY });
    const created = expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft", priority: 1 }));
    expectOk(await content.update("pages", created.id, { title: "A", status: "draft" }, { locale: "en" }));
    const updateSpy = vi.spyOn(content, "update");

    expectOk(await migrations.apply());

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith("pages", created.id, { priority: 5 }, { locale: "de" });
  });

  it("does not write a locale's null localized field left untouched by up (no translation invented)", async () => {
    const up = (ctx: MigrationContext) => ({
      ...ctx.document,
      title: `${boundaryCast<string>(ctx.document.title, "host")}!`,
    });
    const migration: Migration = { id: "m1", collection: "pages", up };
    const { migrations, content } = await createTestMigrations({ migrations: [migration] });
    const created = expectOk(
      await content.create("pages", { slug: "a", title: "A", status: "draft", body: "de-body" }),
    );
    expectOk(await content.update("pages", created.id, { title: "A", status: "draft" }, { locale: "en" }));
    const updateSpy = vi.spyOn(content, "update");

    expectOk(await migrations.apply());

    const en = expectOk(await content.get("pages", created.id, { locale: "en" }));
    expect(en?.body).toBeNull();
    const enCall = updateSpy.mock.calls.find((call) => (call[3] as { locale?: string } | undefined)?.locale === "en");
    expect(enCall?.[2]).not.toHaveProperty("body");
  });

  it("counts an up returning a partial object of only-unchanged values as no change", async () => {
    const up = (ctx: MigrationContext) => ({ title: ctx.document.title });
    const migration: Migration = { id: "m1", collection: "pages", up };
    const { migrations, content } = await createTestMigrations({ migrations: [migration] });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    expect(applied(expectOk(await migrations.apply()))).toEqual([expect.objectContaining({ id: "m1", documents: 0 })]);
  });
});

describe("migrations/default partial failure", () => {
  it("emits migrations.applied for the migrations already applied in this run before answering MIGRATION_FAILED", async () => {
    const m1: Migration = { id: "m1", collection: "pages", up: (ctx) => ({ ...ctx.document, title: "X" }) };
    const m2: Migration = { id: "m2", collection: "pages", up: (ctx) => ({ ...ctx.document, status: "nonsense" }) };
    const { migrations, content, events } = await createTestMigrations({ migrations: [m1, m2] });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    const error = expectErr(await migrations.apply(), "MIGRATION_FAILED");
    expect(error.details?.migration).toBe("m2");

    expect(events.emitted).toEqual([{ name: "migrations.applied", data: { migrations: ["m1"], documents: 1 } }]);
    expect(expectOk(await migrations.list()).pending).toEqual([{ id: "m2", collection: "pages" }]);
  });

  it("reports a throwing up as MIGRATION_FAILED naming the migration and the document", async () => {
    const migration: Migration = {
      id: "boom",
      collection: "pages",
      up: () => {
        throw new Error("up exploded");
      },
    };
    const { migrations, content } = await createTestMigrations({ migrations: [migration] });
    const created = expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    const error = expectErr(await migrations.apply(), "MIGRATION_FAILED");
    expect(error.message).toBe(`migrations: "boom" failed on pages/${created.id} locale de: up exploded`);
    expect(error.details).toMatchObject({ migration: "boom", document: created.id, locale: "de" });
  });
});

describe("migrations/default asynchronous up", () => {
  it.each([
    ["resolves", async () => ({ title: "X" })],
    ["rejects", () => Promise.reject(new Error("offline"))],
  ])("refuses an up whose promise %s, in the dry run as in the real one, and stays pending", async (_, up) => {
    const migration: Migration = { id: "m1", collection: "pages", up: boundaryCast<Migration["up"]>(up, "host") };
    const { migrations, content } = await createTestMigrations({ migrations: [migration] });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    for (const dry of [true, false])
      expect(expectErr(await migrations.apply({ dry }), "MIGRATION_FAILED").message).toMatch(/up returned a promise/);
    expect(expectOk(await migrations.list()).pending).toEqual([{ id: "m1", collection: "pages" }]);
  });

  it("refuses it for a revision recorded before the ledger named the migration", async () => {
    const up = boundaryCast<Migration["up"]>(async () => ({ title: "X" }), "host");
    const { migrations, db } = await createTestMigrations({ migrations: [{ id: "m1", collection: "pages", up }] });
    expectOk(await db.createOne(LEDGER, { id: "m1", appliedAt: 5, documents: 0, durationMs: 0 }));
    const refused = await migrations.upgrade("pages", "00000000-0000-4000-8000-000000000001", { title: "A" }, 1);
    expect(expectErr(refused, "MIGRATION_FAILED").message).toMatch(/up returned a promise/);
  });
});

describe("migrations/default runBoot", () => {
  it('mode "check" throws the exact spec message listing every pending migration', async () => {
    const migrations: Migration[] = [
      { id: "m1", collection: "pages", up: () => null },
      { id: "m2", collection: "pages", up: () => null },
    ];
    const { migrations: m } = await createTestMigrations({ migrations });
    await expect(m.runBoot("check")).rejects.toThrow(
      'migrations: 2 pending migration(s): m1 (pages), m2 (pages) — set mode "apply" to run them',
    );
  });

  it('mode "check" refuses with the boot error code pending-migrations, so a host can tell it from any other failure', async () => {
    const { migrations: m } = await createTestMigrations({
      migrations: [{ id: "m1", collection: "pages", up: () => null }],
    });
    const error: unknown = await m.runBoot("check").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isKestrelBootError(error)).toBe(true);
    expect(error).toMatchObject({ code: "pending-migrations", module: "migrations/default" });
  });

  it('mode "off" applies nothing', async () => {
    const up = vi.fn(() => null);
    const { migrations: m } = await createTestMigrations({ migrations: [{ id: "m1", collection: "pages", up }] });
    await m.runBoot("off");
    expect(expectOk(await m.list()).pending).toEqual([{ id: "m1", collection: "pages" }]);
    expect(up).not.toHaveBeenCalled();
  });

  it('mode "apply" applies every pending migration', async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (ctx) => ({ ...ctx.document, title: "X" }) };
    const { migrations: m, content } = await createTestMigrations({ migrations: [migration] });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    await m.runBoot("apply");
    expect(expectOk(await m.list()).pending).toEqual([]);
  });

  it('mode "apply" turns a failing migration into a boot failure carrying its message', async () => {
    const migration: Migration = {
      id: "bad",
      collection: "pages",
      up: (ctx) => ({ ...ctx.document, status: "nonsense" }),
    };
    const { migrations: m, content } = await createTestMigrations({ migrations: [migration] });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    await expect(m.runBoot("apply")).rejects.toThrow(/^migrations: "bad" failed on pages\//);
  });
});

describe("migrations/default paging", () => {
  it("visits every document exactly once across pages", async () => {
    const seen: string[] = [];
    const up = (ctx: MigrationContext) => {
      seen.push(ctx.document.id);
      return null;
    };
    const { migrations, content } = await createTestMigrations({
      migrations: [{ id: "m1", collection: "pages", up }],
      chunk: 2,
    });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.push(expectOk(await content.create("pages", { slug: `s${i}`, title: `T${i}`, status: "draft" })).id);

    expectOk(await migrations.apply());

    expect(seen.slice().sort()).toEqual(ids.slice().sort());
    expect(seen).toHaveLength(5);
  });
});

describe("migrations/default worked example (helpers)", () => {
  it("moves serviced-apartments.images into the first category, end to end", async () => {
    const migration = defineMigration({
      id: "serviced-apartments-images",
      collection: "pages",
      up: ({ document }) =>
        mapBlocks(document, "serviced-apartments", (block) => {
          const props = block.props ?? {};
          const images = props.images;
          const categories = boundaryCast<Array<Record<string, unknown>> | undefined>(props.categories, "host") ?? [];
          if (!Array.isArray(images) || categories.length === 0) return block;
          const [first, ...rest] = categories;
          return { ...block, props: omit({ ...props, categories: [{ ...first, images }, ...rest] }, "images") };
        }),
    });
    const { migrations, content } = await createTestMigrations({ migrations: [migration] });
    const created = expectOk(
      await content.create("pages", {
        slug: "a",
        title: "A",
        status: "draft",
        body: [
          {
            type: "serviced-apartments",
            props: { images: ["a.jpg", "b.jpg"], categories: [{ name: "Studio" }, { name: "Suite" }] },
          },
        ],
      }),
    );

    expectOk(await migrations.apply());

    const after = expectOk(await content.get("pages", created.id));
    const blocks = boundaryCast<Block[]>(after?.body, "host");
    expect(blocks[0]?.props?.images).toBeUndefined();
    expect(blocks[0]?.props?.categories).toEqual([{ name: "Studio", images: ["a.jpg", "b.jpg"] }, { name: "Suite" }]);
  });

  it("renames a block type, end to end", async () => {
    const migration: Migration = {
      id: "rename-apartments",
      collection: "pages",
      up: ({ document }) => renameBlock(document, "serviced-apartments", "apartments"),
    };
    const { migrations, content } = await createTestMigrations({ migrations: [migration] });
    const created = expectOk(
      await content.create("pages", {
        slug: "a",
        title: "A",
        status: "draft",
        body: [{ type: "serviced-apartments", props: {} }],
      }),
    );

    expectOk(await migrations.apply());

    const after = expectOk(await content.get("pages", created.id));
    expect(boundaryCast<Block[]>(after?.body, "host")[0]?.type).toBe("apartments");
  });
});

describe("migrations/default liveWhen", () => {
  const completeness: Completeness = {
    targets: () => ["news.body"],
    gaps: (_target, value) => {
      if (JSON.stringify(value).includes("deep")) throw new MarkupRefused("markup-too-deep", "/1/name");
      const paths = Array.isArray(value)
        ? value.flatMap((row, i) => (boundaryCast<{ name?: string }>(row, "host").name ? [] : [`/${i}/name`]))
        : [];
      return { paths, total: paths.length };
    },
    withoutEmptyTexts: (_target, value) => value,
    withoutUndeclared: (_target, value) => ({ value }),
    undeclared: () => ({ places: [], total: 0, unhidden: 0 }),
  };
  const fields = {
    title: { type: "text", required: true, localized: true },
    seats: { type: "number", required: true },
    tags: { type: "json", required: true },
    body: { type: "json" },
  } as const;
  const MODEL: ContentModel = {
    locales: ["de", "en"],
    defaultLocale: "de",
    types: {
      news: { kind: "multi", fields: { ...fields, status: { type: "enum", options: ["draft", "published"] } } },
      team: { kind: "multi", fields },
      site: { kind: "single", fields },
      events: {
        kind: "multi",
        fields: { ...fields, status: { type: "enum", options: ["draft", "published"], localized: true } },
      },
    },
  };
  const rule = { field: "status", equals: "published" };
  const WHEN = { news: rule, events: rule };

  async function setup(
    collection: "news" | "events" | "team" | "site",
    up: Migration["up"],
    options: {
      status?: string;
      en?: string;
      before?: Record<string, unknown>;
      breakEn?: boolean;
      liveWhen?: Config["liveWhen"];
    } = {},
  ) {
    const db = createFakePersistence();
    const content = await createContentDefault(MODEL, db, Date.now, { rejectNullRequired: false });
    const status = options.status ?? "published";
    const values = {
      title: "Secret title",
      seats: 1,
      tags: ["a"],
      body: [{ name: "x" }],
      ...(collection === "news" || collection === "events" ? { status } : {}),
    };
    const { id } = expectOk(
      collection === "site"
        ? await content.set(collection, values, { locale: "de" })
        : await content.create(collection, values, { locale: "de" }),
    );
    if (options.en !== undefined)
      expectOk(await content.update(collection, id, { title: "Secret title", status: options.en }, { locale: "en" }));
    if (options.before !== undefined) expectOk(await content.update(collection, id, options.before, { locale: "de" }));
    if (options.breakEn === true) expectOk(await content.update(collection, id, { title: "" }, { locale: "en" }));
    const liveWhen = options.liveWhen ?? WHEN;
    const migrations = await createMigrations(
      { migrations: [{ id: "m1", collection, up }], chunk: 50, liveWhen },
      { content, db, events: fakeEvents(), logger: noLogger, completeness },
    );
    const stored = async (locale = "de") => expectOk(await content.get(collection, id, { locale }));
    return { migrations, id, stored };
  }

  const emptied: Migration["up"] = (ctx) => ({
    ...ctx.document,
    title: "",
    tags: [],
    body: [{ name: "x" }, { name: "" }],
  });

  it("lets a draft take gaps, empty texts, empty lists and places inside a field", async () => {
    const { migrations, stored } = await setup("news", emptied, { status: "draft" });

    expect(applied(expectOk(await migrations.apply()))[0]?.documents).toBe(1);
    expect((await stored())?.tags).toEqual([]);
  });

  it("refuses the same on a live document, in the dry run as in the real one, and writes nothing", async () => {
    const { migrations, id, stored } = await setup("news", emptied);

    const dry = expectErr(await migrations.apply({ dry: true }), "MIGRATION_FAILED");
    const real = expectErr(await migrations.apply(), "MIGRATION_FAILED");
    expect(real.message).toBe(
      `migrations: "m1" failed on news/${id} locale de: it leaves required places of a live document empty: title, tags, body/1/name`,
    );
    expect(dry.message).toBe(real.message);
    expect(real.hint).toBe("return a value for these places from up, or take the document offline in it");
    expect(real.details).toMatchObject({ migration: "m1", document: id, locale: "de" });
    expect((await stored())?.tags).toEqual(["a"]);
  });

  it("names a text that a rule cannot read, and lets a migration correct one", async () => {
    const deep = { body: [{ name: "x" }, { name: "deep" }] };
    const kept = await setup("news", (ctx) => ({ ...ctx.document, status: "published" }), {
      status: "draft",
      before: deep,
    });
    const refused = expectErr(await kept.migrations.apply(), "MIGRATION_FAILED");
    expect(refused).toMatchObject({
      message: `migrations: "m1" failed on news/${kept.id} locale de: the HTML at /body/1/name has more than 512 elements inside each other`,
      details: {
        problems: [{ field: "body", path: "/body/1/name", message: "has more than 512 elements inside each other" }],
      },
    });

    const corrected = await setup("news", (ctx) => ({ ...ctx.document, body: [{ name: "x" }] }), { before: deep });
    expect(applied(expectOk(await corrected.migrations.apply()))[0]?.documents).toBe(1);
  });

  it("lets a migration that takes the document offline pass", async () => {
    const { migrations, stored } = await setup("news", (ctx) => ({ ...ctx.document, seats: null, status: "draft" }), {
      en: "published",
    });

    expectOk(await migrations.apply());
    expect((await stored())?.seats).toBeNull();
  });

  it("lets a migration pass over a place a live document had empty before", async () => {
    const { migrations } = await setup("news", (ctx) => ({ ...ctx.document, body: [{ name: "y" }] }), {
      before: { seats: null },
    });

    expect(applied(expectOk(await migrations.apply()))[0]?.documents).toBe(1);
  });

  it("judges each language by its own state where the state is localized", async () => {
    const draftOnly = await setup("events", (ctx) => (ctx.locale === "en" ? { ...ctx.document, title: "" } : null), {
      en: "draft",
    });
    expectOk(await draftOnly.migrations.apply());

    const live = await setup("events", (ctx) => (ctx.locale === "en" ? { ...ctx.document, title: "" } : null), {
      en: "published",
    });
    expect(expectErr(await live.migrations.apply(), "MIGRATION_FAILED").message).toContain("locale en: ");
  });

  it("refuses to empty a shared field while another language is live", async () => {
    const { migrations, id, stored } = await setup("events", (ctx) => ({ ...ctx.document, seats: null }), {
      status: "draft",
      en: "published",
    });

    expect(expectErr(await migrations.apply(), "MIGRATION_FAILED").message).toBe(
      `migrations: "m1" failed on events/${id} locale en: it leaves required places of a live document empty: seats`,
    );
    expect((await stored())?.seats).toBe(1);
  });

  it("lets a shared field be emptied where the migration takes every language offline", async () => {
    const { migrations, stored } = await setup("events", (ctx) => ({ ...ctx.document, seats: null, status: "draft" }), {
      en: "published",
    });

    expectOk(await migrations.apply());
    expect((await stored("en"))?.status).toBe("draft");
  });

  it.each(["team", "site"] as const)("treats every entry of %s as live where its rule is true", async (collection) => {
    const { migrations, stored } = await setup(collection, (ctx) => ({ ...ctx.document, seats: null }), {
      liveWhen: { [collection]: true },
    });

    expect(expectErr(await migrations.apply(), "MIGRATION_FAILED").message).toContain("seats");
    expect((await stored())?.seats).toBe(1);
  });

  it("judges every required place of a document the migration takes live, also the ones it left alone", async () => {
    const { migrations, id, stored } = await setup("news", (ctx) => ({ ...ctx.document, status: "published" }), {
      status: "draft",
      before: { seats: null },
    });

    expect(expectErr(await migrations.apply(), "MIGRATION_FAILED").message).toBe(
      `migrations: "m1" failed on news/${id} locale de: it leaves required places of a live document empty: seats`,
    );
    expect((await stored())?.status).toBe("draft");
  });

  it("judges every language in use where a shared state takes the document live", async () => {
    const publish: Migration["up"] = (ctx) => ({ ...ctx.document, status: "published" });
    const { migrations, id } = await setup("news", publish, { status: "draft", en: "draft", breakEn: true });

    expect(expectErr(await migrations.apply(), "MIGRATION_FAILED").message).toBe(
      `migrations: "m1" failed on news/${id} locale en: it leaves required places of a live document empty: title`,
    );
  });

  it("judges a language a localized state takes live, and no other", async () => {
    const publish: Migration["up"] = (ctx) => (ctx.locale === "en" ? { ...ctx.document, status: "published" } : null);
    const { migrations } = await setup("events", publish, { status: "draft", en: "draft", breakEn: true });

    expect(expectErr(await migrations.apply(), "MIGRATION_FAILED").message).toContain(
      "locale en: it leaves required places of a live document empty: title",
    );
  });

  it("lets a migration take a complete draft live", async () => {
    const { migrations } = await setup("news", (ctx) => ({ ...ctx.document, status: "published" }), {
      status: "draft",
    });

    expectOk(await migrations.apply());
  });

  it("reads what up leaves out as unchanged in another language too, so a live one does not slip through", async () => {
    const up: Migration["up"] = (ctx) => (ctx.locale === "de" ? { status: "draft", seats: null } : { title: "F" });
    const { migrations, stored } = await setup("events", up, { en: "published" });

    expect(expectErr(await migrations.apply(), "MIGRATION_FAILED").message).toContain(
      "locale en: it leaves required places of a live document empty: seats",
    );
    expect((await stored())?.seats).toBe(1);
  });

  it("takes a complete document with a translation live on a return that names the state alone", async () => {
    const { migrations } = await setup("news", () => ({ status: "published" }), { status: "draft", en: "draft" });

    expectOk(await migrations.apply());
  });

  it.each([
    [
      "the default language fills a shared field and every language goes live",
      "events",
      { status: "draft", en: "draft", before: { seats: null } },
      (ctx: MigrationContext) => (ctx.locale === "de" ? { seats: 5, status: "published" } : { status: "published" }),
    ],
    [
      "the default language fills a shared field and takes a shared state live",
      "news",
      { status: "draft", en: "draft", before: { seats: null } },
      (ctx: MigrationContext) => (ctx.locale === "de" ? { seats: 5, status: "published" } : null),
    ],
    [
      "the default language takes a shared state offline and another one then empties its title",
      "news",
      { en: "published" },
      (ctx: MigrationContext) => (ctx.locale === "de" ? { status: "draft" } : { title: "" }),
    ],
  ] as const)("answers the dry run as the real one where %s", async (_case, collection, options, up) => {
    const { migrations } = await setup(collection, up, options);

    expect(expectOk(await migrations.apply({ dry: true }))).toMatchObject({ changes: [{ id: "m1", documents: 1 }] });
    expect(applied(expectOk(await migrations.apply()))[0]?.documents).toBe(1);
  });

  it.each([
    ["without a liveWhen entry", { events: rule }],
    ["whose liveWhen entry is false", { events: rule, news: false }],
  ] as const)("judges no collection %s, in the dry run as in the real one", async (_name, liveWhen) => {
    const { migrations, stored } = await setup("news", emptied, { liveWhen });

    expect(expectOk(await migrations.apply({ dry: true }))).toMatchObject({ changes: [{ id: "m1", documents: 1 }] });
    expect(applied(expectOk(await migrations.apply()))[0]?.documents).toBe(1);
    expect((await stored())?.tags).toEqual([]);
  });

  it("refuses to start with a rule the content model does not have", async () => {
    await expect(
      setup("news", () => null, { liveWhen: { news: { field: "state", equals: "published" } } }),
    ).rejects.toThrow('liveWhen.news names unknown field "state"');
    await expect(
      setup("news", () => null, { liveWhen: { news: { field: "status", equals: "live" } } }),
    ).rejects.toThrow('liveWhen.news: "live" is no option of "status" (draft, published)');
    for (const given of [rule, true, false])
      await expect(setup("news", () => null, { liveWhen: { nothing: given } })).rejects.toThrow(
        'liveWhen names unknown collection "nothing"',
      );
  });
});
