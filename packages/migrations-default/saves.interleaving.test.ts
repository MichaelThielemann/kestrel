import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createContentDefault, type ContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Migration } from "@michaelthielemann/kestrel-contracts/migrations";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { countGateCalls, patchGate, runWithGapAt } from "../../test-fixtures/interleave.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createMigrations, type Config } from "./impl.ts";

const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: { type: "text", required: true, localized: true },
        body: { type: "json", localized: true },
        code: { type: "text", unique: true },
        seats: { type: "number", required: true },
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
  },
};
const DE = { locale: "de" };
const EN = { locale: "en" };

interface TextBlock {
  type: string;
  text: string;
}
const blocks = (value: unknown): TextBlock[] => boundaryCast<TextBlock[]>(value ?? [], "host");
const old = (text: string): TextBlock[] => [{ type: "old", text }];
const renamed = (text: string): TextBlock[] => [{ type: "new", text }];

const rename: Migration = {
  id: "rename-block",
  collection: "pages",
  up: ({ document }) => ({ body: blocks(document.body).map((block) => ({ ...block, type: "new" })) }),
};
const exclaim: Migration = {
  id: "exclaim",
  collection: "pages",
  up: ({ document }) => ({ title: `${String(document.title)}!` }),
};

const PAGE = { title: "Prices", seats: 1, body: old("first") };

interface Setup {
  migration: Migration;
  stores?: { migrating: Persistence; serving: Persistence };
  config?: Partial<Config>;
  contentAlone?: boolean;
}

async function setup({ migration, stores, config, contentAlone = false }: Setup) {
  const shared = createFakePersistence();
  const { migrating, serving } = stores ?? { migrating: shared, serving: shared };
  const own = await createContentDefault(MODEL, migrating);
  const other = await createContentDefault(MODEL, serving);
  let beforeWrite: (write: number) => Promise<void> = async () => {};
  let writes = 0;
  const held =
    <A extends unknown[], R>(write: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      writes += 1;
      await beforeWrite(writes);
      return write(...args);
    };
  const migrations = await createMigrations(
    { chunk: 50, migrations: [migration], ...config },
    {
      db: migrating,
      content: { ...own, update: held((...args: Parameters<ContentDefault["update"]>) => own.update(...args)) },
      ...(contentAlone
        ? {}
        : {
            contentLocales: {
              ...own,
              amend: held((...args: Parameters<ContentDefault["amend"]>) => own.amend(...args)),
            },
          }),
      events: { emit: async () => undefined, on: () => () => undefined },
      logger: silentLogger,
    },
  );
  const read = async (id: string, options = DE) => expectOk(await other.get("pages", id, options));
  return {
    migrations,
    other,
    read,
    create: async (data: Record<string, unknown> = {}) =>
      expectOk(await other.create("pages", { ...PAGE, ...data }, DE)).id,
    save: async (id: string, text: string, options = DE) => {
      const document = await read(id, options);
      const body = blocks(document?.body).map((block) => ({ ...block, text }));
      const expected = { ...options, expectedUpdatedAt: document?.updatedAt ?? 0 };
      return expectOk(await other.guarded.update("pages", id, { body }, expected));
    },
    atWrite: (run: (write: number) => Promise<void>) => void (beforeWrite = run),
    writes: () => writes,
  };
}

function twoConnections(): { migrating: Persistence; serving: Persistence } {
  const file = join(tempDir("kestrel-migration-"), "data.db");
  return { migrating: createPersistenceSqlite({ file }), serving: createPersistenceSqlite({ file }) };
}

type Run = Awaited<ReturnType<typeof setup>>;

const pendingOf = async ({ migrations }: Run) => expectOk(await migrations.list()).pending.map(({ id }) => id);

describe("migrations/default: a save by a second process during a run", () => {
  it("is migrated when it was answered before the run", async () => {
    const run = await setup({ migration: rename, stores: twoConnections() });
    const id = await run.create();
    await run.save(id, "second");
    expectOk(await run.migrations.apply());
    expect((await run.read(id))?.body).toEqual(renamed("second"));
  });

  it("is kept and migrated when it was answered between the read and the write", async () => {
    const run = await setup({ migration: rename, stores: twoConnections() });
    const id = await run.create();
    run.atWrite(async (write) => void (write === 1 && (await run.save(id, "second"))));
    expect(expectOk(await run.migrations.apply())).toMatchObject({ applied: [{ id: "rename-block", documents: 1 }] });
    expect((await run.read(id))?.body).toEqual(renamed("second"));
    expect(run.writes()).toBe(2);
  });

  it("is kept in another language and in a field the languages share", async () => {
    const run = await setup({ migration: rename, stores: twoConnections() });
    const id = await run.create();
    expectOk(await run.other.update("pages", id, { title: "Preise", body: old("one") }, EN));
    run.atWrite(async (write) => {
      if (write === 1) await run.save(id, "two", EN);
      if (write === 3) expectOk(await run.other.update("pages", id, { seats: 7 }));
    });
    expectOk(await run.migrations.apply());
    expect(await run.read(id)).toMatchObject({ body: renamed("first"), seats: 7 });
    expect((await run.read(id, EN))?.body).toEqual(renamed("two"));
  });

  it("is not migrated a second time when it was the same migration in the other process", async () => {
    const run = await setup({ migration: exclaim, stores: twoConnections() });
    const id = await run.create();
    run.atWrite(async () => void expectOk(await run.other.update("pages", id, { title: "Prices!" }, DE)));
    expectOk(await run.migrations.apply());
    expect((await run.read(id))?.title).toBe("Prices!");
  });
});

describe("migrations/default: a write of the same process during a run", () => {
  const METHODS = ["findOne", "findMany", "updateOne", "updateMany"] as const;

  async function gated() {
    const store = createFakePersistence();
    patchGate(store, METHODS);
    const run = await setup({
      migration: rename,
      stores: { migrating: store, serving: store },
      config: { liveWhen: { pages: true } },
    });
    const id = await run.create();
    expectOk(await run.other.update("pages", id, { title: "Preise", body: old("one") }, EN));
    return { ...run, id, apply: async () => void expectOk(await run.migrations.apply()) };
  }

  it("keeps and migrates a save at every point of the run", async () => {
    const calls = await countGateCalls((await gated()).apply);
    expect(calls).toBeGreaterThan(10);
    for (let index = 0; index < calls; index++) {
      const { id, apply, save, read } = await gated();
      await runWithGapAt(index, apply, async () => {
        await save(id, "second");
        await save(id, "two", EN);
      });
      const stored = [(await read(id))?.body, (await read(id, EN))?.body];
      expect(stored, `before call ${index}`).toEqual([renamed("second"), renamed("two")]);
    }
  });

  it("goes on without a document that is deleted at any point of the run", async () => {
    const calls = await countGateCalls((await gated()).apply);
    for (let index = 0; index < calls; index++) {
      const { id, apply, other, read, migrations } = await gated();
      await runWithGapAt(index, apply, async () => void expectOk(await other.remove("pages", id)));
      expect(await read(id), `before call ${index}`).toBeNull();
      expect(expectOk(await migrations.list()).pending, `before call ${index}`).toEqual([]);
    }
  });
});

describe("migrations/default: a document that changes its shape during a run", () => {
  it("migrates a translation that is added while another language is written", async () => {
    const run = await setup({ migration: rename });
    const id = await run.create();
    run.atWrite(async (write) => {
      if (write === 1) expectOk(await run.other.update("pages", id, { title: "Preise", body: old("one") }, EN));
    });
    expectOk(await run.migrations.apply());
    expect((await run.read(id))?.body).toEqual(renamed("first"));
    expect((await run.read(id, EN))?.body).toEqual(renamed("one"));
  });

  it.each([
    ["saved", (run: Run, id: string) => run.other.update("pages", id, { body: old("again") }, DE)],
    [
      "restored from the trash",
      (run: Run, id: string) =>
        run.other.restoreEntry(
          { type: "pages", documentId: id, kind: "translation", locale: "de" },
          { title: "Prices", body: old("again") },
        ),
    ],
  ])("migrates a language again that is %s in the old shape before the next one is written", async (_, change) => {
    const run = await setup({ migration: rename });
    const id = await run.create();
    expectOk(await run.other.update("pages", id, { title: "Preise", body: old("one") }, EN));
    run.atWrite(async (write) => {
      if (write === 2) expectOk(await change(run, id));
    });
    expectOk(await run.migrations.apply());
    const stored = [(await run.read(id))?.body, (await run.read(id, EN))?.body];
    expect(stored).toEqual([renamed("again"), renamed("one")]);
  });

  it("does not bring a translation back that is removed before its turn", async () => {
    const run = await setup({ migration: rename });
    const id = await run.create();
    expectOk(await run.other.update("pages", id, { title: "Preise", body: old("one") }, EN));
    run.atWrite(async (write) => {
      if (write === 2) expectOk(await run.other.removeTranslation("pages", id, "en"));
    });
    expectOk(await run.migrations.apply());
    expect(await run.read(id, EN)).toMatchObject({ title: null, body: null, _translations: { de: true, en: false } });
    expect((await run.read(id))?.body).toEqual(renamed("first"));
  });

  it("migrates a document created in front of the one it is at, once", async () => {
    const run = await setup({ migration: exclaim });
    await run.create();
    const ids = ["00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-bfff-fffffffffffe"];
    run.atWrite(async (write) => {
      if (write > 1) return;
      for (const id of ids) expectOk(await run.other.imports.createWithId("pages", id, PAGE, DE));
    });
    expect(expectOk(await run.migrations.apply())).toMatchObject({ applied: [{ documents: 3 }] });
    for (const id of ids) expect((await run.read(id))?.title).toBe("Prices!");
  });

  it("migrates a document that is created, deleted before its turn and brought back from the trash", async () => {
    const run = await setup({ migration: rename, config: { chunk: 2 } });
    const idOf = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const create = async (n: number) => void expectOk(await run.other.imports.createWithId("pages", idOf(n), PAGE, DE));
    await create(1);
    await create(2);
    run.atWrite(async (write) => {
      if (write === 1) for (const n of [3, 4, 5]) await create(n);
      if (write === 3) expectOk(await run.other.remove("pages", idOf(4)));
      if (write !== 4) return;
      await setTimeout(2);
      const entry = { type: "pages", documentId: idOf(4), kind: "document", locale: "de" } as const;
      expectOk(await run.other.restoreEntry(entry, PAGE));
    });
    expectOk(await run.migrations.apply());
    expect((await run.read(idOf(4)))?.body).toEqual(renamed("first"));
  });

  it("ends although every document it writes is followed by a new one", async () => {
    const run = await setup({ migration: rename });
    await run.create();
    const most = 400;
    run.atWrite(async (write) => {
      if (write > most) return;
      const id = `00000000-0000-4000-8000-${String(write).padStart(12, "0")}`;
      expectOk(await run.other.imports.createWithId("pages", id, PAGE, DE));
    });
    expectOk(await run.migrations.apply());
    expect(run.writes()).toBeLessThan(most);
  });

  it("drops a refusal that no longer holds for the stored document", async () => {
    const run = await setup({
      migration: {
        id: "code",
        collection: "pages",
        up: ({ document }) => (document.code === null ? { code: "a" } : null),
      },
    });
    const id = await run.create();
    run.atWrite(async () => {
      expectOk(await run.other.update("pages", id, { code: "b" }));
      await run.create({ code: "a" });
    });
    expectOk(await run.migrations.apply());
    expect((await run.read(id))?.code).toBe("b");
  });

  it("goes on without a deleted document where the provider answers content@1 alone", async () => {
    const run = await setup({ migration: rename, contentAlone: true });
    const [first, second] = [await run.create(), await run.create()];
    let gone = "";
    run.atWrite(async (write) => {
      if (write > 1) return;
      gone = first < second ? first : second;
      expectOk(await run.other.remove("pages", gone));
    });
    expectOk(await run.migrations.apply());
    expect(await run.read(gone)).toBeNull();
    expect((await run.read(gone === first ? second : first))?.body).toEqual(renamed("first"));
  });
});

describe("migrations/default: a document that is saved again and again during a run", () => {
  async function busyPage() {
    const run = await setup({ migration: rename });
    const id = await run.create();
    run.atWrite(async (write) => void (await run.save(id, `save ${write}`)));
    return { ...run, id };
  }

  it("fails the migration after five tries, keeps the last save and stays pending", async () => {
    const run = await busyPage();
    const error = expectErr(await run.migrations.apply(), "MIGRATION_FAILED");
    expect(error.message).toBe(
      `migrations: "rename-block" failed on pages/${run.id} locale de: the document was saved 5 times while it was migrated`,
    );
    expect(error.details).toEqual({
      migration: "rename-block",
      document: run.id,
      locale: "de",
      reason: "document-changing",
    });
    expect(error.hint).toBe("apply the migrations again while nothing else saves this document");
    expect((await run.read(run.id))?.body).toEqual(old("save 5"));
    expect(await pendingOf(run)).toEqual(["rename-block"]);
    run.atWrite(async () => {});
    expectOk(await run.migrations.apply());
    expect((await run.read(run.id))?.body).toEqual(renamed("save 5"));
  });

  it("fails after five rounds as well when every second write meets a save of both languages", async () => {
    const run = await setup({ migration: rename });
    const id = await run.create();
    expectOk(await run.other.update("pages", id, { title: "Preise", body: old("one") }, EN));
    run.atWrite(async (write) => {
      if (write % 2 === 1 || write > 40) return;
      for (const locale of [DE, EN]) expectOk(await run.other.update("pages", id, { body: old("again") }, locale));
    });
    expect(expectErr(await run.migrations.apply(), "MIGRATION_FAILED").details?.reason).toBe("document-changing");
    expect(run.writes()).toBe(10);
  });

  it("names the fix when that fails a start", async () => {
    const run = await busyPage();
    await expect(run.migrations.runBoot("apply")).rejects.toThrow(
      /was saved 5 times while it was migrated; apply the migrations again while nothing else saves this document$/,
    );
  });
});

describe("migrations/default: a run repeated after a failure", () => {
  const exclaimUnless =
    (refuses: (title: string, locale: string | undefined) => boolean): Migration["up"] =>
    (context) => {
      if (refuses(String(context.document.title), context.locale)) throw new Error("not readable");
      return exclaim.up(context);
    };
  const titleOf = (document: Awaited<ReturnType<ContentDefault["get"]>>) => expectOk(document)?.title;

  it("leaves the documents it rewrote alone, and migrates one that was saved since", async () => {
    const run = await setup({ migration: { ...exclaim, up: exclaimUnless((title) => title === "Broken") } });
    const ids = [await run.create(), await run.create(), await run.create()].sort();
    const [kept = "", saved = "", broken = ""] = ids;
    expectOk(await run.other.update("pages", broken, { title: "Broken" }, DE));
    expectErr(await run.migrations.apply(), "MIGRATION_FAILED");
    expectOk(await run.other.update("pages", saved, { title: "Saved" }, DE));
    expectOk(await run.other.update("pages", broken, { title: "Mended" }, DE));
    expect(expectOk(await run.migrations.apply({ dry: true }))).toMatchObject({ changes: [{ documents: 2 }] });
    expectOk(await run.migrations.apply());
    const titles = await Promise.all([kept, saved, broken].map((id) => run.other.get("pages", id, DE)));
    expect(titles.map(titleOf)).toEqual(["Prices!", "Saved!", "Mended!"]);
  });

  it("goes on with the language it failed on", async () => {
    let broken = true;
    const run = await setup({ migration: { ...exclaim, up: exclaimUnless((_, locale) => broken && locale === "en") } });
    const id = await run.create();
    expectOk(await run.other.update("pages", id, { title: "Preise" }, EN));
    expectErr(await run.migrations.apply(), "MIGRATION_FAILED");
    broken = false;
    expectOk(await run.migrations.apply());
    expect([(await run.read(id))?.title, (await run.read(id, EN))?.title]).toEqual(["Prices!", "Preise!"]);
  });
});
