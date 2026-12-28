import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { CONTENT, type Content } from "@michaelthielemann/kestrel-contracts/content";
import { CONTENT_LOCALES } from "@michaelthielemann/kestrel-contracts/content-locales";
import { EVENTS, type Events } from "@michaelthielemann/kestrel-contracts/events";
import { MIGRATIONS_TEST_MODEL } from "@michaelthielemann/kestrel-contracts/migrations.contract.test";
import type { Migration } from "@michaelthielemann/kestrel-contracts/migrations";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { REVISIONS, type Revision, type Revisions } from "@michaelthielemann/kestrel-contracts/revisions";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { VALIDATE, type Validate, type Validation } from "@michaelthielemann/kestrel-contracts/validate";
import { boot as bootKestrel, type Kestrel } from "@michaelthielemann/kestrel";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context, type Step } from "@michaelthielemann/kestrel/context";
import type { Deps, ModuleDefinition, ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { renameBlock } from "./helpers.ts";
import { LEDGER, type MigrationsDefault } from "./impl.ts";
import module, { configSchema, type MigrationsInstance } from "./module.ts";

const noLogger: Logger = { step() {}, info() {}, error() {} };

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

function ctx(payload: Record<string, unknown> = {}): Context {
  return createContext({ trigger: { kind: "http", name: "t" }, payload });
}

function fakeValidate(target: string, rejects: (value: unknown) => boolean, message = "invalid"): Validate {
  return {
    targets: () => [target],
    check: (t, value): Validation =>
      t === target && rejects(value) ? { ok: false, problems: [{ path: "/", message }] } : { ok: true, problems: [] },
  };
}

interface BootOptions {
  mode?: "apply" | "check" | "off";
  validate?: Validate;
  content?: Content;
  db?: FakePersistence;
  revisions?: Revisions;
}

async function boot(migrations: Migration[], options: BootOptions = {}) {
  const db = options.db ?? createFakePersistence();
  const content = options.content ?? (await createContentDefault(MIGRATIONS_TEST_MODEL, db));
  const events = fakeEvents();
  const providers = new Map<string, unknown>([
    [CONTENT.name, content],
    ...(options.content === undefined ? ([[CONTENT_LOCALES.name, content]] as [string, unknown][]) : []),
    [PERSISTENCE.name, db],
    [EVENTS.name, events],
    ...(options.validate === undefined ? [] : ([[VALIDATE.name, options.validate]] as [string, unknown][])),
    ...(options.revisions === undefined ? [] : ([[REVISIONS.name, options.revisions]] as [string, unknown][])),
  ]);
  const deps: Deps = {
    get<T>(contract: Contract<T>): T {
      if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: noLogger,
    root: ".",
    eventTriggers: [],
  };
  const config = configSchema.parse({ migrations, mode: options.mode ?? "off" });
  const instance = boundaryCast<MigrationsInstance>(await module.setup(config, deps), "host");
  return { instance, content, db, events };
}

function stepOf(instance: MigrationsDefault, name: "list" | "apply"): Step {
  return module.steps!(instance)[name];
}

describe("migrations/default configSchema", () => {
  it("applies defaults", () => {
    const parsed = configSchema.parse({ migrations: [] });
    expect(parsed).toMatchObject({ migrations: [], mode: "apply", chunk: 50 });
  });

  it("rejects unknown keys", () => {
    expect(configSchema.safeParse({ migrations: [], nope: true }).success).toBe(false);
  });

  it("passes the configured up function through unchanged (same identity)", () => {
    const up = () => null;
    const parsed = configSchema.parse({ migrations: [{ id: "m1", collection: "pages", up }] });
    expect(parsed.migrations[0]?.up).toBe(up);
  });

  it("takes for a collection in liveWhen a field with its value, true for always and false for never", () => {
    const liveWhen = { pages: { field: "status", equals: "published" }, settings: true, notes: false };
    expect(configSchema.parse({ migrations: [], liveWhen }).liveWhen).toEqual(liveWhen);
  });

  it.each([["published"], [1], [null], [[]]])(
    "refuses to boot with %j in liveWhen, naming the three forms",
    async (rule) => {
      const db = createFakePersistence();
      const provider = <T>(name: string, contract: Contract<T>, instance: T): ModuleDefinition => ({
        name,
        provides: [contract],
        requires: [],
        configSchema: z.object({}).strict(),
        setup: async () => instance,
      });
      const modules = {
        "./persistence.ts": provider("persistence/test", PERSISTENCE, db),
        "./content.ts": provider("content/test", CONTENT, await createContentDefault(MIGRATIONS_TEST_MODEL, db)),
        "./events.ts": provider("events/test", EVENTS, fakeEvents()),
        "./migrations.ts": module,
      };
      const config = {
        modules: Object.keys(modules).map((use) => ({
          use,
          config: use === "./migrations.ts" ? { migrations: [], liveWhen: { pages: rule } } : {},
        })),
        triggers: [],
        http: null,
      };
      await expect(bootKestrel({ config, modules, pipelines: [], logger: noLogger })).rejects.toThrow(
        "liveWhen.pages: must be { field, equals }, true for a collection that is always live or false for one that never is",
      );
    },
  );
});

describe("migrations/default boot modes", () => {
  it.each([
    ["does not count the write as a save of a language", undefined, false],
    ["writes through content@1 where nothing else is provided", true, true],
  ])("%s", async (_, alone, present) => {
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    const { id } = expectOk(
      await db.createOne("pages", {
        slug__de: "start",
        title__de: "Start",
        status__de: "draft",
        slug__en: "home",
        status__en: "draft",
        body__en: "[]",
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    const migrations: Migration[] = [
      { id: "m1", collection: "pages", up: ({ locale }) => (locale === "en" ? { body: [{ type: "text" }] } : null) },
    ];
    await boot(migrations, { mode: "apply", db, ...(alone === true ? { content } : {}) });
    expect(expectOk(await content.get("pages", id, { locale: "en" }))).toMatchObject({
      body: [{ type: "text" }],
      _translations: { de: true, en: present },
    });
  });

  async function filled() {
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    return { db, content };
  }

  it('mode "check" enters what is pending as applied on a database without documents, and refuses a later migration', async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    const up = vi.fn(() => null);
    const first: Migration = { id: "m1", collection: "pages", up };
    const { instance } = await boot([first], { mode: "check", db, content });
    expect(expectOk(await instance.list())).toMatchObject({ applied: [{ id: "m1", documents: 0 }], pending: [] });
    expect(up).not.toHaveBeenCalled();

    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    await boot([first], { mode: "check", db, content });
    await expect(boot([first, { ...first, id: "m2" }], { mode: "check", db, content })).rejects.toThrow("m2 (pages)");
  });

  it('mode "check" rejects setup() with the list of pending migrations', async () => {
    const migrations: Migration[] = [
      { id: "m1", collection: "pages", up: () => null },
      { id: "m2", collection: "pages", up: () => null },
    ];
    await expect(boot(migrations, { mode: "check", ...(await filled()) })).rejects.toThrow(
      'migrations: 2 pending migration(s): m1 (pages), m2 (pages) — set mode "apply" to run them',
    );
  });

  it('mode "check" rejects setup() with the boot error code pending-migrations, named for the module', async () => {
    await expect(
      boot([{ id: "m1", collection: "pages", up: () => null }], { mode: "check", ...(await filled()) }),
    ).rejects.toMatchObject({
      code: "pending-migrations",
      module: module.name,
    });
  });

  it('mode "off" boots without applying anything', async () => {
    const up = vi.fn(() => null);
    const { instance } = await boot([{ id: "m1", collection: "pages", up }], { mode: "off" });
    expect(expectOk(await instance.list()).pending).toEqual([{ id: "m1", collection: "pages" }]);
    expect(up).not.toHaveBeenCalled();
  });

  it.each([
    ["warns", "off", true, ["migration-not-applied"]],
    ["says nothing on a database without documents", "off", false, []],
    ["says nothing after applying", "apply", true, []],
  ] as const)('%s in mode "%s"', async (_what, mode, filled, checks) => {
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    if (filled) expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    const { instance } = await boot([{ id: "m1", collection: "pages", up: () => null }], { mode, db, content });
    const warnings: ModuleWarningInput[] = [];
    module.attach?.(
      instance,
      boundaryCast<Kestrel>({ warn: (warning: ModuleWarningInput) => warnings.push(warning) }, "host"),
    );
    expect(warnings.map(({ check }) => check)).toEqual(checks);
    for (const { message, hint } of warnings) {
      expect(message).toContain("not applied to the stored content: m1 (pages)");
      expect(hint).toContain("migrations.apply");
    }
  });

  it('mode "apply" applies every pending migration at boot', async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, title: "X" }) };
    const db = createFakePersistence();
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, db);
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    const { instance } = await boot([migration], { mode: "apply", db, content });
    expect(expectOk(await instance.list()).pending).toEqual([]);
  });
});

describe("migrations/default steps", () => {
  it("list reports applied and pending migrations", async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, title: "X" }) };
    const { instance, content } = await boot([migration]);
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    const before = boundaryCast<{ applied: unknown[]; pending: unknown[] }>(
      expectOk(await stepOf(instance, "list")(ctx())).result,
      "host",
    );
    expect(before.pending).toEqual([{ id: "m1", collection: "pages" }]);
    expect(before.applied).toEqual([]);
  });

  it("apply dry-runs when payload.dry === true, without writing", async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, title: "Changed" }) };
    const { instance, content } = await boot([migration]);
    const created = expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    const dry = expectOk(await stepOf(instance, "apply")(ctx({ dry: true }))).result;
    expect(dry).toEqual({ dry: true, changes: [{ id: "m1", documents: 1 }] });
    expect(expectOk(await content.get("pages", created.id))?.title).toBe("A");
  });

  it("apply reads dry from the body, not from a query parameter of the same name", async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, title: "Changed" }) };
    const { instance, content } = await boot([migration]);
    const created = expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    const result = boundaryCast<{ dry?: boolean; applied?: unknown[] }>(
      expectOk(
        await stepOf(
          instance,
          "apply",
        )(createContext({ trigger: { kind: "http", name: "t" }, body: {}, payload: { dry: true } })),
      ).result,
      "host",
    );
    expect(result.dry).toBeUndefined();
    expect(result.applied).toHaveLength(1);
    expect(expectOk(await content.get("pages", created.id))?.title).toBe("Changed");
  });

  it("apply applies every pending migration and reports the ledger entries", async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, title: "Changed" }) };
    const { instance, content } = await boot([migration]);
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    const result = boundaryCast<{ applied: Array<{ id: string; documents: number }> }>(
      expectOk(await stepOf(instance, "apply")(ctx())).result,
      "host",
    );
    expect(result.applied).toEqual([expect.objectContaining({ id: "m1", documents: 1 })]);
  });

  it("apply answers CONFLICT while another apply is running", async () => {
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
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, title: "X" }) };
    const { instance } = await boot([migration], { db, content: slowContent });
    const apply = stepOf(instance, "apply");

    const first = apply(ctx());
    const error = expectErr(await apply(ctx()), "CONFLICT");
    expect(error.status).toBe(409);
    expect(error.message).toBe("migrations: apply is running");
    release();
    expectOk(await first);
  });

  it("apply answers MIGRATION_FAILED with the migration's own message", async () => {
    const migration: Migration = { id: "bad", collection: "pages", up: (c) => ({ ...c.document, status: "nonsense" }) };
    const { instance, content } = await boot([migration]);
    const created = expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    const error = expectErr(await stepOf(instance, "apply")(ctx()), "MIGRATION_FAILED");
    expect(error.status).toBe(500);
    expect(error.message).toMatch(new RegExp(`^migrations: "bad" failed on pages/${created.id}`));
    expect(error.details).toMatchObject({ migration: "bad", document: created.id });
  });

  it("both steps answer 503 with retryable: true on a transient persistence failure", async () => {
    const { instance, db } = await boot([{ id: "m1", collection: "pages", up: () => null }]);

    for (const name of ["list", "apply"] as const) {
      db.failNext("TRANSIENT");
      const error = expectErr(await stepOf(instance, name)(ctx()), "TRANSIENT");
      expect(error.status).toBe(503);
      expect(error.retryable).toBe(true);
    }
  });
});

describe("migrations/default validate@1 wiring", () => {
  it("uses a validate@1 provider found via deps.find, failing apply with MIGRATION_FAILED naming the target", async () => {
    const validate = fakeValidate("pages.body", (value) => value === "bad");
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, body: "bad" }) };
    const { instance, content } = await boot([migration], { validate });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft", body: "ok" }));

    const error = expectErr(await stepOf(instance, "apply")(ctx()), "MIGRATION_FAILED");
    expect(error.message).toMatch(/\bbody\b/);
  });

  it("applies the migration successfully when deps.find(VALIDATE) returns undefined", async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, body: "bad" }) };
    const { instance, content } = await boot([migration]);
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft", body: "ok" }));

    const result = boundaryCast<{ applied: Array<{ id: string; documents: number }> }>(
      expectOk(await stepOf(instance, "apply")(ctx())).result,
      "host",
    );
    expect(result.applied).toEqual([expect.objectContaining({ id: "m1", documents: 1 })]);
  });
});

describe("migrations/default describe", () => {
  it("describes both steps with their dataflow", () => {
    const descriptions = module.describe!(undefined);
    const list = boundaryCast<{ summary?: string; reads?: string[]; writes?: string[] }>(descriptions.list, "host");
    expect(typeof list.summary).toBe("string");
    expect(list.reads).toEqual([]);
    expect(list.writes).toEqual(["result"]);

    const apply = boundaryCast<{
      summary?: string;
      reads?: string[];
      writes?: string[];
      errors?: Record<number, string>;
    }>(descriptions.apply, "host");
    expect(typeof apply.summary).toBe("string");
    expect(apply.reads).toEqual([]);
    expect(apply.writes).toEqual(["result"]);
    expect(Object.keys(apply.errors ?? {}).sort()).toEqual(["409", "500"]);
    expect(typeof apply.errors?.[409]).toBe("string");
    expect(typeof apply.errors?.[500]).toBe("string");
  });
});

describe("migrations/default steps via runPipeline", () => {
  it("list and apply run through the real runner with the module's own schema applied", async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, title: "X" }) };
    const { instance, content } = await boot([migration], { mode: "off" });
    expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));

    const list = definePipeline({ name: "list", steps: ["migrations.list"] });
    const listed = await runPipeline(list, {}, { modules: [{ module, instance }] });
    expect(listed.status).toBe(200);
    expect(boundaryCast<{ pending: unknown[] }>(listed.result, "host").pending).toEqual([
      { id: "m1", collection: "pages" },
    ]);

    const apply = definePipeline({ name: "apply", steps: ["migrations.apply"] });
    const applied = await runPipeline(apply, { body: { dry: true } }, { modules: [{ module, instance }] });
    expect(applied.status).toBe(200);
    expect(applied.result).toEqual({ dry: true, changes: [{ id: "m1", documents: 1 }] });
  });

  it("apply rejects a non-boolean dry flag as VALIDATION before the step runs", async () => {
    const { instance } = await boot([{ id: "m1", collection: "pages", up: () => null }], { mode: "off" });
    const apply = definePipeline({ name: "apply-invalid", steps: ["migrations.apply"] });
    const result = await runPipeline(apply, { body: { dry: "yes" } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });

  it("apply refuses dry in the query as VALIDATION and applies nothing", async () => {
    const migration: Migration = { id: "m1", collection: "pages", up: (c) => ({ ...c.document, title: "X" }) };
    const { instance, content } = await boot([migration], { mode: "off" });
    const created = expectOk(await content.create("pages", { slug: "a", title: "A", status: "draft" }));
    const apply = definePipeline({ name: "apply-query-dry", steps: ["migrations.apply"] });
    const result = await runPipeline(
      apply,
      { query: { dry: "true" }, payload: { dry: "true" }, body: {} },
      { modules: [{ module, instance }] },
    );
    expect(result).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(boundaryCast<{ pending: unknown[] }>(expectOk(await instance.list()), "host").pending).toHaveLength(1);
    expect(expectOk(await content.get("pages", created.id))).toMatchObject({ title: "A" });
  });

  it("apply rejects an unknown body key as VALIDATION", async () => {
    const { instance } = await boot([{ id: "m1", collection: "pages", up: () => null }], { mode: "off" });
    const apply = definePipeline({ name: "apply-extra-key", steps: ["migrations.apply"] });
    const result = await runPipeline(apply, { body: { nope: true } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });
});

function fakeRevisions(createdAt: number, stored: Record<string, unknown> = {}): Revisions {
  const notNeeded = () => Promise.reject(new Error("not needed"));
  return {
    async read(collection, documentId, revisionId) {
      if (revisionId !== "r1") return ok(null);
      const revision: Revision = {
        id: revisionId,
        collection,
        documentId,
        locale: "de",
        parentId: null,
        createdAt,
        author: { id: null, name: null },
        kind: "save",
        label: null,
        status: null,
        live: false,
        bytes: 0,
        skipped: false,
        snapshot: stored,
      };
      return ok(revision);
    },
    record: notNeeded,
    list: notNeeded,
    label: notNeeded,
    head: notNeeded,
    prune: notNeeded,
    remove: notNeeded,
  };
}

function restored(fields: Record<string, unknown>, revisionParent = "r1"): Context {
  return {
    ...createContext({ trigger: { kind: "http", name: "t" }, params: { id: "p1" }, body: fields, payload: fields }),
    revisionParent,
  };
}

const textToProse: Migration = {
  id: "text-to-prose",
  collection: "pages",
  up: ({ document }) => renameBlock(document, "text", "prose"),
};
const snapshot = { slug: "a", title: "A", status: "draft", body: [{ type: "text", props: { value: "hello" } }] };

async function bootUpgrade(
  migrations: Migration[],
  revisionCreatedAt: number,
  ledger: Array<{ id: string; appliedAt: number }>,
  stored?: Record<string, unknown>,
) {
  const booted = await boot(migrations, { revisions: fakeRevisions(revisionCreatedAt, stored) });
  for (const entry of ledger) expectOk(await booted.db.createOne(LEDGER, { ...entry, documents: 0, durationMs: 0 }));
  return { ...booted, step: module.steps!(booted.instance).upgrade("pages") };
}

describe("migrations/default upgrade", () => {
  it("runs a restored snapshot older than an applied migration through it, into body and payload", async () => {
    const { step } = await bootUpgrade([textToProse], 1000, [{ id: "text-to-prose", appliedAt: 2000 }]);
    const next = expectOk(await step(restored(snapshot)));
    const expected = { ...snapshot, body: [{ type: "prose", props: { value: "hello" } }] };
    expect(next.body).toEqual(expected);
    expect(next.payload).toEqual(expected);
    expect(next.revisionParent).toBe("r1");
  });

  it("counts a migration applied in the same millisecond as the revision", async () => {
    const { step } = await bootUpgrade([textToProse], 2000, [{ id: "text-to-prose", appliedAt: 2000 }]);
    expect(expectOk(await step(restored(snapshot))).body).toMatchObject({ body: [{ type: "prose" }] });
  });

  it("leaves a snapshot recorded after the migration alone, even when up is not idempotent", async () => {
    const suffix: Migration = {
      id: "suffix",
      collection: "pages",
      up: ({ document }) => ({ ...document, title: `${String(document.title)}!` }),
    };
    const { step } = await bootUpgrade([suffix], 3000, [{ id: "suffix", appliedAt: 2000 }]);
    const next = expectOk(await step(restored({ ...snapshot, title: "A!" })));
    expect(next.body).toEqual({ ...snapshot, title: "A!" });
    expect(next.payload).toEqual({ ...snapshot, title: "A!" });
  });

  it("does not apply a pending migration or one of another collection", async () => {
    const other: Migration = {
      id: "settings-title",
      collection: "settings",
      up: ({ document }) => ({ ...document, title: "S" }),
    };
    const up = vi.fn((ctx: { document: Record<string, unknown> }) => renameBlock(ctx.document, "text", "prose"));
    const { step } = await bootUpgrade([{ ...textToProse, up }, other], 1000, [
      { id: "settings-title", appliedAt: 2000 },
    ]);
    expect(expectOk(await step(restored(snapshot))).body).toEqual(snapshot);
    expect(up).not.toHaveBeenCalled();
  });

  it("applies the due migrations in config order, each on the result of the one before", async () => {
    const append = (id: string): Migration => ({
      id,
      collection: "pages",
      up: ({ document }) => ({ ...document, title: `${String(document.title)}-${id}` }),
    });
    const { step } = await bootUpgrade([append("first"), append("second"), append("third")], 1000, [
      { id: "second", appliedAt: 3000 },
      { id: "first", appliedAt: 500 },
      { id: "third", appliedAt: 4000 },
    ]);
    expect(expectOk(await step(restored(snapshot))).body).toMatchObject({ title: "A-second-third" });
  });

  it("keeps the locale of a restore in another locale, hands it to up and never puts id into the payload", async () => {
    const seen: Array<{ document: Record<string, unknown>; locale?: string }> = [];
    const spy: Migration = {
      id: "spy",
      collection: "pages",
      up: (ctx) => {
        seen.push(ctx);
        return { ...ctx.document, id: "other", title: "B", locale: "fr" };
      },
    };
    const { step } = await bootUpgrade([spy], 1000, [{ id: "spy", appliedAt: 2000 }]);
    const next = expectOk(await step(restored({ ...snapshot, locale: "en" })));
    expect(seen).toEqual([{ document: { ...snapshot, id: "p1", createdAt: 1000, updatedAt: 1000 }, locale: "en" }]);
    expect(next.payload).toEqual({ ...snapshot, title: "B", locale: "en" });
    expect(next.body).toEqual(next.payload);
  });

  it("hands up the stored document's createdAt and the revision's createdAt as updatedAt", async () => {
    const seen: Array<{ createdAt: unknown; updatedAt: unknown }> = [];
    const spy: Migration = {
      id: "spy",
      collection: "pages",
      up: ({ document }) => {
        seen.push({ createdAt: document.createdAt, updatedAt: document.updatedAt });
        return null;
      },
    };
    const { step, content, db } = await bootUpgrade([spy], 1500, [{ id: "spy", appliedAt: 2000 }]);
    const page = expectOk(await content.create("pages", { slug: "stored", title: "A", status: "draft" }));
    expectOk(await db.updateOne("pages", page.id, { createdAt: 700 }));
    expectOk(await step({ ...restored(snapshot), params: { id: page.id } }));
    expect(seen).toEqual([{ createdAt: 700, updatedAt: 1500 }]);
  });

  it("gives up no locale for a collection without localized fields", async () => {
    const seen: Array<string | undefined> = [];
    const spy: Migration = {
      id: "spy",
      collection: "settings",
      up: (ctx) => {
        seen.push(ctx.locale);
        return null;
      },
    };
    const booted = await boot([spy], {
      revisions: fakeRevisions(1000),
      content: await createContentDefault(
        {
          ...MIGRATIONS_TEST_MODEL,
          types: { ...MIGRATIONS_TEST_MODEL.types, settings: { kind: "single", fields: { title: "text" } } },
        },
        createFakePersistence(),
      ),
    });
    expectOk(await booted.db.createOne(LEDGER, { id: "spy", appliedAt: 2000, documents: 0, durationMs: 0 }));
    const next = expectOk(
      await module.steps!(booted.instance).upgrade("settings")(restored({ title: "S", locale: "en" })),
    );
    expect(seen).toEqual([undefined]);
    expect(next.payload).toEqual({ title: "S", locale: "en" });
  });

  it("hands up the revision's values of the fields the run must not change and leaves them out of the payload", async () => {
    const seen: unknown[] = [];
    const move: Migration = {
      id: "move",
      collection: "pages",
      up: ({ document }) => {
        seen.push(document.status);
        return { ...document, title: `${String(document.title)}!`, status: "live" };
      },
    };
    const { step } = await bootUpgrade([move], 1000, [{ id: "move", appliedAt: 2000 }], {
      ...snapshot,
      gone: "dropped by the restore",
    });
    const { status, ...shown } = snapshot;
    const next = expectOk(
      await step({ ...restored({ ...shown, locale: "en" }), keptFields: { except: ["slug", "title", "body"] } }),
    );
    expect(seen).toEqual([status]);
    expect(next.body).toEqual({ ...shown, title: "A!", locale: "en" });
    expect(next.payload).toEqual(next.body);
  });

  it("answers MIGRATION_FAILED naming the migration, the document and the locale when up throws", async () => {
    const broken: Migration = {
      id: "broken",
      collection: "pages",
      up: () => {
        throw new Error("old shape");
      },
    };
    const { step } = await bootUpgrade([broken], 1000, [{ id: "broken", appliedAt: 2000 }]);
    const error = expectErr(await step(restored({ ...snapshot, locale: "en" })), "MIGRATION_FAILED");
    expect(error.status).toBe(500);
    expect(error.message).toBe('migrations: "broken" failed on pages/p1 locale en: old shape');
    expect(error.details).toEqual({ migration: "broken", document: "p1", locale: "en" });
  });

  it("answers VALIDATION without an id and NOT_FOUND for a revision revisions@1 does not know", async () => {
    const { step } = await bootUpgrade([textToProse], 1000, []);
    const noId = { ...restored(snapshot), params: {} };
    expectErr(await step(noId), "VALIDATION");
    expectErr(await step(restored(snapshot, "r2")), "NOT_FOUND");
  });

  it("is a wiring error without a revisions@1 provider or for a collection outside the model", async () => {
    const { instance } = await boot([textToProse]);
    expect(() => module.steps!(instance).upgrade("pages")).toThrow(
      "migrations.upgrade:pages: no module provides revisions@1",
    );
    const withRevisions = await boot([textToProse], { revisions: fakeRevisions(1000) });
    expect(() => module.steps!(withRevisions.instance).upgrade("nope")).toThrow(
      'migrations.upgrade:nope: the content model has no type "nope"',
    );
  });

  it("describes its dataflow", () => {
    const description = boundaryCast<
      (arg: string) => { reads?: string[]; writes?: string[]; errors?: Record<number, string> }
    >(
      module.describe!(undefined).upgrade,
      "host",
    )("pages");
    expect(description.reads).toEqual(["params.id", "body", "revisionParent"]);
    expect(description.writes).toEqual(["body", "payload"]);
    expect(Object.keys(description.errors ?? {}).sort()).toEqual(["400", "404", "500"]);
  });
});
