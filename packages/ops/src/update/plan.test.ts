import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { notesOf, OpsError } from "../errors.ts";
import type { ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";
import { computePlan, pinsCutover, planHash, versionSet } from "./plan.ts";
import type { UpdatePlan } from "./types.ts";
import type * as Storages from "./storages.ts";

const storages = vi.hoisted(() => ({ list: [] as ModuleStorage[] }));
vi.mock("./storages.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Storages>()),
  releaseStorages: async () => storages.list,
}));

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  storages.list = [];
  for (const h of harnesses.splice(0)) await h.dispose();
});

const harness = (...args: Parameters<typeof createUpdateHarness>): UpdateHarness => {
  const h = createUpdateHarness(...args);
  harnesses.push(h);
  return h;
};

function installPersistence(releaseDir: string): void {
  const scope = join(releaseDir, "node_modules", "@michaelthielemann");
  mkdirSync(scope, { recursive: true });
  symlinkSync(
    resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "persistence-sqlite"),
    join(scope, "kestrel-persistence-sqlite"),
  );
}

function database(file: string, ledger: string[] = [], stored: Record<string, string> = {}): string {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE pages ("id" TEXT PRIMARY KEY, "title" TEXT)`);
  db.exec(`CREATE TABLE content_migrations ("id" TEXT PRIMARY KEY, "appliedAt" REAL)`);
  for (const id of ledger) db.prepare(`INSERT INTO content_migrations VALUES (?, 1)`).run(id);
  db.exec(
    `CREATE TABLE kestrel_storage_versions ("id" TEXT PRIMARY KEY, "module" TEXT, "version" TEXT, "migrations" TEXT, "updatedAt" REAL)`,
  );
  for (const [module, version] of Object.entries(stored))
    db.prepare(`INSERT INTO kestrel_storage_versions VALUES (?, ?, ?, '[]', 1)`).run(`row-${module}`, module, version);
  db.close();
  return file;
}

function oldForm(pending: number, introducedIn = "6.0.0"): ModuleStorage {
  return {
    module: "media/default",
    version: introducedIn,
    convertsFrom: "5.0.0",
    migrations: [
      {
        id: "media-default:key-layout",
        introducedIn,
        kind: "auto",
        blobWrites: true,
        summary: "moves originals to id keys",
        questions: [
          {
            id: "media-default:key-layout:missing",
            text: "missing original",
            choices: ["skip", "stop"],
            default: "stop",
          },
        ],
        detect: async () => ok({ pending, sample: [] }),
        plan: async () => ok({ counts: { originals: pending }, notes: [] }),
        apply: async () => ok({ counts: {}, notes: [] }),
      },
    ],
  };
}

const plan = (overrides: Partial<UpdatePlan> = {}): UpdatePlan => ({
  versions: {
    from: { "@michaelthielemann/kestrel": "5.8.1" },
    to: { "@michaelthielemann/kestrel": "6.0.0", "@michaelthielemann/kestrel-ops": "6.0.0" },
  },
  storage: [
    {
      module: "media/default",
      id: "media-default:key-layout",
      kind: "auto",
      blobWrites: true,
      pending: 3,
      introducedIn: "6.0.0",
      stored: null,
    },
  ],
  content: ["pages-add-summary"],
  questions: [],
  ...overrides,
});

describe("the version set of an update", () => {
  it("keeps the kestrel packages only, sorted by name", () => {
    expect(
      Object.entries(
        versionSet({
          zod: "4.0.0",
          "@michaelthielemann/kestrel-ops": "6.0.0",
          "@michaelthielemann/kestrel": "6.0.0",
          "@other/kestrel": "1.0.0",
        }),
      ),
    ).toEqual([
      ["@michaelthielemann/kestrel", "6.0.0"],
      ["@michaelthielemann/kestrel-ops", "6.0.0"],
    ]);
  });
});

describe("the pin of a cutover backup", () => {
  const plan = (
    from: Record<string, string> | null,
    to: Record<string, string>,
    storage: UpdatePlan["storage"] = [],
  ): UpdatePlan => ({ versions: { from, to }, storage, content: [], questions: [] });
  const v = (version: string): Record<string, string> => ({ "@michaelthielemann/kestrel": version });

  it("is taken for a change of the major, for unknown running versions and for a pending storage migration", () => {
    expect(pinsCutover(plan(v("5.8.1"), v("6.0.0")))).toBe(true);
    expect(pinsCutover(plan(null, v("6.0.0")))).toBe(true);
    expect(
      pinsCutover(
        plan(v("6.0.0"), v("6.0.0"), [
          {
            module: "media/default",
            id: "media-default:key-layout",
            kind: "auto",
            blobWrites: true,
            pending: 1,
            introducedIn: "6.0.0",
            stored: null,
          },
        ]),
      ),
    ).toBe(true);
  });

  it("is not taken within a major without a storage migration, where the retention keeps the backup", () => {
    expect(pinsCutover(plan(v("6.0.0"), v("6.0.0")))).toBe(false);
    expect(pinsCutover(plan(v("6.0.0"), v("6.1.0")))).toBe(false);
  });
});

describe("the plan hash", () => {
  it("ignores counts, questions and the order of ids", () => {
    const base = planHash(plan());
    expect(
      planHash(
        plan({
          storage: [
            {
              module: "media/default",
              id: "media-default:key-layout",
              kind: "auto",
              blobWrites: true,
              pending: 900,
              introducedIn: "6.0.0",
              stored: null,
            },
          ],
          questions: ["a"],
        }),
      ),
    ).toBe(base);
    expect(planHash(plan({ content: ["b", "a"] }))).toBe(planHash(plan({ content: ["a", "b"] })));
    expect(
      planHash(
        plan({
          versions: {
            from: null,
            to: { "@michaelthielemann/kestrel-ops": "6.0.0", "@michaelthielemann/kestrel": "6.0.0" },
          },
        }),
      ),
    ).toBe(base);
  });

  it("changes with the target versions, a migration's kind or blob writes, and the content migrations", () => {
    const base = planHash(plan());
    expect(planHash(plan({ versions: { from: null, to: { "@michaelthielemann/kestrel": "6.0.1" } } }))).not.toBe(base);
    expect(
      planHash(
        plan({
          storage: [
            {
              module: "media/default",
              id: "media-default:key-layout",
              kind: "ask",
              blobWrites: true,
              pending: 3,
              introducedIn: "6.0.0",
              stored: null,
            },
          ],
        }),
      ),
    ).not.toBe(base);
    expect(
      planHash(
        plan({
          storage: [
            {
              module: "media/default",
              id: "media-default:key-layout",
              kind: "auto",
              blobWrites: false,
              pending: 3,
              introducedIn: "6.0.0",
              stored: null,
            },
          ],
        }),
      ),
    ).not.toBe(base);
    expect(planHash(plan({ content: [] }))).not.toBe(base);
  });
});

describe("planning an update on a replica copy", () => {
  it("lists the pending storage migrations with their questions, the content migrations the ledger lacks, and the version change", async () => {
    const h = harness();
    installPersistence(h.releaseDir);
    storages.list = [oldForm(3)];
    const ctx = await h.context();
    ctx.host = { ...ctx.host, ...{ contentMigrations: ["pages-add-summary", "pages-split-title"] } };
    const found = await computePlan(ctx, database(join(h.root, "copy.db"), ["pages-split-title"]));
    expect(found.storage).toEqual([
      {
        module: "media/default",
        id: "media-default:key-layout",
        kind: "auto",
        blobWrites: true,
        pending: 3,
        introducedIn: "6.0.0",
        stored: null,
      },
    ]);
    expect(found.questions).toEqual(["media-default:key-layout:missing"]);
    expect(found.content).toEqual(["pages-add-summary"]);
    expect(found.versions.from?.["@michaelthielemann/kestrel"]).toBe("6.0.0");
    expect(found.versions.to["@michaelthielemann/kestrel"]).toBe("7.0.0");
    expect((h.bucket?.writes ?? []).filter((w) => !w.key.startsWith("kestrel-backups/"))).toEqual([]);
  });

  it("names the storage version row of a module with a pending migration", async () => {
    const h = harness();
    installPersistence(h.releaseDir);
    storages.list = [oldForm(2, "6.1.0")];
    const found = await computePlan(
      await h.context(),
      database(join(h.root, "copy.db"), [], { "media/default": "6.0.0" }),
    );
    expect(found.storage).toEqual([
      {
        module: "media/default",
        id: "media-default:key-layout",
        kind: "auto",
        blobWrites: true,
        pending: 2,
        introducedIn: "6.1.0",
        stored: "6.0.0",
      },
    ]);
  });

  it("warns about stored items that the conversion keeps as .bin downloads and names them", async () => {
    const h = harness();
    installPersistence(h.releaseDir);
    const base = oldForm(3);
    const notes = [
      {
        item: "m1",
        reason:
          "media/anim/spin.apng is stored as image/apng, a type media/default does not publish as itself: it is kept as spin-apng.bin and served as application/octet-stream",
      },
      { item: "m2", reason: "original media/gone.png is missing" },
      {
        item: "m3",
        reason:
          "media/photo.jpg is stored as image/jpg, a type media/default does not publish as itself: it is kept as photo-jpg.bin and served as application/octet-stream",
      },
    ];
    storages.list = [
      {
        ...base,
        migrations: base.migrations.map((m) => ({
          ...m,
          plan: async () => ok({ counts: { items: 3, typeDemoted: 2 }, notes }),
        })),
      },
    ];
    const ctx = await h.context();
    await computePlan(ctx, database(join(h.root, "copy.db")));
    expect(h.output.warn).toEqual([
      "2 stored item(s) of a type media/default does not publish as itself would be kept as .bin downloads and served as application/octet-stream: m1, m3",
    ]);
    expect(h.output.hints).toEqual([
      "upload them again as a listed type after the update to serve them as their own type",
    ]);
  });

  it("does not warn when the conversion keeps no item as a .bin download", async () => {
    const h = harness();
    installPersistence(h.releaseDir);
    storages.list = [oldForm(3)];
    await computePlan(await h.context(), database(join(h.root, "copy.db")));
    expect(h.output.warn).toEqual([]);
  });

  const keepingSvgs = (): ModuleStorage => {
    const base = oldForm(3);
    return {
      ...base,
      migrations: base.migrations.map((m) => ({
        ...m,
        plan: async () => ok({ counts: { items: 3, svgDemoted: 2 }, notes: [] }),
      })),
    };
  };

  it("refuses with exit 2 a conversion that would keep stored SVGs as downloads when the release has no SVG sanitizer", async () => {
    const h = harness();
    installPersistence(h.releaseDir);
    storages.list = [keepingSvgs()];
    const error = await computePlan(await h.context(), database(join(h.root, "copy.db"))).catch(
      (caught: unknown) => caught,
    );
    expect(error instanceof OpsError ? [error.exitCode, error.message] : error).toEqual([
      2,
      "2 stored SVG(s) would be kept as downloads, because the release has no @michaelthielemann/kestrel-sanitize-svg to clean them with, and visitors would get a download in place of the picture",
    ]);
    expect(notesOf(error).hint).toBe("install it in the project and bundle again");
  });

  it("plans the same conversion once the release has the SVG sanitizer installed", async () => {
    const h = harness();
    installPersistence(h.releaseDir);
    symlinkSync(
      resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "sanitize-svg"),
      join(h.releaseDir, "node_modules", "@michaelthielemann", "kestrel-sanitize-svg"),
    );
    storages.list = [keepingSvgs()];
    const found = await computePlan(await h.context(), database(join(h.root, "copy.db")));
    expect(found.storage.map((m) => m.id)).toEqual(["media-default:key-layout"]);
  });

  it("finds nothing pending once the old form is gone", async () => {
    const h = harness();
    installPersistence(h.releaseDir);
    storages.list = [oldForm(0)];
    const found = await computePlan(await h.context(), database(join(h.root, "copy.db")));
    expect(found.storage).toEqual([]);
    expect(found.content).toEqual([]);
  });
});
