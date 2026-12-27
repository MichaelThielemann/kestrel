import { describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { CONTENT, type ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { EVENTS, type Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Migration } from "@michaelthielemann/kestrel-contracts/migrations";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { AttachContext, Deps, ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import module, { configSchema, type MigrationsInstance } from "./module.ts";

const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    notes: {
      kind: "multi",
      fields: { title: "text", teaser: "text", intro: "richtext", outro: { type: "richtext", localized: true } },
    },
  },
};
const EVIL = "5 < 6 <script>alert(1)</script>";

const toIntro: Migration = {
  id: "teaser-to-intro",
  collection: "notes",
  up: ({ document }) => ({ ...document, intro: document.teaser }),
};
const toOutro: Migration = {
  id: "teaser-to-outro",
  collection: "notes",
  up: ({ document }) => ({ ...document, outro: document.teaser }),
};
const rename: Migration = { id: "rename", collection: "notes", up: ({ document }) => ({ ...document, title: "New" }) };
const empties: Migration = {
  id: "empties",
  collection: "notes",
  up: ({ document }) => ({ ...document, intro: null, outro: "" }),
};
const broken: Migration = {
  id: "broken",
  collection: "notes",
  up: () => {
    throw new Error("old shape");
  },
};

const events: Events = { emit: async () => {}, on: () => () => {} };

async function site(migrations: Migration[], mode: "apply" | "off" = "off") {
  const db = createFakePersistence();
  const content = await createContentDefault(MODEL, db);
  expectOk(await content.create("notes", { title: "A", teaser: EVIL }));
  expectOk(await content.create("notes", { title: "B", teaser: EVIL }));
  const logged: string[] = [];
  const providers = new Map<unknown, unknown>([
    [CONTENT, content],
    [PERSISTENCE, db],
    [EVENTS, events],
  ]);
  const deps = boundaryCast<Deps>(
    {
      get: <T>(contract: Contract<T>) => boundaryCast<T>(providers.get(contract), "host"),
      find: () => undefined,
      logger: { step() {}, info() {}, error() {}, warn: (message: string) => void logged.push(message) },
      root: process.cwd(),
      eventTriggers: [],
    },
    "host",
  );
  const setup = async () =>
    boundaryCast<MigrationsInstance>(await module.setup(configSchema.parse({ migrations, mode }), deps), "host");
  const warnings = (instance: MigrationsInstance) => {
    const found: ModuleWarningInput[] = [];
    module.attach?.(
      instance,
      boundaryCast<AttachContext>({ warn: (warning: ModuleWarningInput) => void found.push(warning) }, "host"),
    );
    return found;
  };
  const apply = async (instance: MigrationsInstance, body: Record<string, unknown> = {}) =>
    module.steps!(instance).apply(createContext({ trigger: { kind: "http", name: "t" }, body, payload: body }));
  return { setup, warnings, apply, logged };
}

const intro = {
  migration: "teaser-to-intro",
  collection: "notes",
  field: "intro",
  message:
    'migration "teaser-to-intro" writes the richtext field "intro" of "notes", which is not cleaned, so a script in the HTML it returns is stored',
  hint: "list the stored HTML that cleaning would change with: kestrel upgrade data --db <copy of the database>",
};

describe("a migration that writes a richtext field", () => {
  it("is named in the result of apply, once per field, dry run included", async () => {
    const { setup, apply } = await site([toIntro, toOutro, rename]);
    const instance = await setup();
    const outro = {
      ...intro,
      migration: "teaser-to-outro",
      field: "outro",
      message: intro.message.replaceAll("intro", "outro"),
    };
    expect(expectOk(await apply(instance, { dry: true })).result).toMatchObject({
      dry: true,
      uncleaned: [intro, outro],
    });
    expect(expectOk(await apply(instance)).result).toMatchObject({
      applied: [{ id: "teaser-to-intro" }, { id: "teaser-to-outro" }, { id: "rename" }],
      uncleaned: [intro, outro],
    });
    expect(expectOk(await apply(instance)).result).toEqual({ applied: [] });
  });

  it("is a warning of the boot that applied it, and of no later one", async () => {
    const { setup, warnings } = await site([toIntro], "apply");
    expect(warnings(await setup())).toEqual([
      { check: "migrated-html-not-cleaned", message: intro.message, hint: intro.hint },
    ]);
    expect(warnings(await setup())).toEqual([]);
  });

  it("is in the log when a later migration of the same run fails", async () => {
    const { setup, apply, logged } = await site([toIntro, broken]);
    expectErr(await apply(await setup()), "MIGRATION_FAILED");
    expect(logged).toEqual([`migrations: ${intro.message}; ${intro.hint}`]);
  });

  it("is in the log when the migration that writes it fails behind a stored entry", async () => {
    let calls = 0;
    const half: Migration = {
      ...toIntro,
      up: (ctx) => {
        calls += 1;
        if (calls > 1) throw new Error("old shape");
        return toIntro.up(ctx);
      },
    };
    const { setup, apply, logged } = await site([half]);
    expectErr(await apply(await setup()), "MIGRATION_FAILED");
    expect(logged).toEqual([`migrations: ${intro.message}; ${intro.hint}`]);
  });

  it("is not named for another field or an empty value", async () => {
    const { setup, apply } = await site([rename, empties]);
    expect(expectOk(await apply(await setup())).result).not.toHaveProperty("uncleaned");
  });
});
