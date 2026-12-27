import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { Migration } from "@michaelthielemann/kestrel-contracts/migrations";
import contentModule from "@michaelthielemann/kestrel-content-default";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import migrationsModule from "@michaelthielemann/kestrel-migrations-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import siteModule from "@michaelthielemann/kestrel-site-default";
import { tempDir } from "../../test-fixtures/tempDir.ts";

type Json = Record<string, unknown>;

const text = { type: "text", localized: true };
const title = { ...text, required: true };
const slug = { type: "slug", required: true };
const status = { type: "enum", options: ["draft", "published"], required: true };
const TYPES = {
  shared: { kind: "multi", fields: { title, teaser: text, slug, status } },
  own: {
    kind: "multi",
    fields: { title, teaser: text, slug: { ...slug, localized: true }, status: { ...status, localized: true } },
  },
  optional: { kind: "multi", fields: { title: text, teaser: text, slug, status } },
};
type Kind = keyof typeof TYPES;
const KINDS = Object.keys(TYPES) as Kind[];

const ENGLISH = {
  complete: { there: true, shown: "Prices" },
  englishTitleEmpty: { there: true, shown: "" },
  germanTitleEmpty: { there: true, shown: "Prices" },
  englishTextsEmpty: { there: true, shown: "" },
  englishTeaserEmpty: { there: true, shown: "Prices" },
  englishBegun: { there: false, shown: "Preise" },
  englishNeverStored: { there: false, shown: "Preise" },
};
type Entry = keyof typeof ENGLISH;
const ENTRIES = Object.keys(ENGLISH) as Entry[];
const addressOf = (kind: Kind, entry: Entry, locale: string): string => {
  const at = `${kind}-${entry.toLowerCase()}`;
  return locale === "de" ? at : kind === "own" ? `en/${at}-en` : `en/${at}`;
};

function site(file: string, lines: string[], migrations: Migration[]): Promise<Kestrel> {
  const modules = {
    persistence: persistenceModule,
    content: contentModule,
    events: eventsInmemory,
    site: siteModule,
    migrations: migrationsModule,
  };
  const routes = Object.fromEntries(KINDS.map((kind) => [kind, { liveWhen: { status: "published" } }]));
  const config = {
    persistence: { file },
    content: { locales: ["de", "en"], defaultLocale: "de", types: TYPES },
    events: {},
    site: { routes },
    migrations: { migrations },
  };
  return boot({
    config: { modules: Object.entries(config).map(([use, one]) => ({ use, config: one })), triggers: [], http: null },
    modules,
    pipelines: [
      definePipeline({
        name: "rebuildPaths",
        steps: ["site.planRebuild", { atomic: ["site.applyRebuild"] }, "site.announcePaths"],
      }),
      ...KINDS.flatMap((kind) => [
        definePipeline({ name: `${kind}List`, steps: [`content.list:${kind}`] }),
        definePipeline({ name: `${kind}State`, steps: [`content.translationState:${kind}`] }),
        definePipeline({ name: `${kind}Resolve`, steps: [`site.resolve:${kind}?status=published&fallback=true`] }),
        definePipeline({
          name: `${kind}Save`,
          steps: [
            {
              atomic: [`content.complete:${kind}?status=published`, `content.update:${kind}`, `site.indexPath:${kind}`],
            },
            "site.announcePaths",
          ],
        }),
      ]),
    ],
    logger: { ...silentLogger, info: (line) => void (line.includes("empty texts") && lines.push(line)) },
    validateOutput: true,
  });
}

describe("examples/minimal: the languages of a database of 6.1.0", () => {
  const dir = tempDir("kestrel-stored-languages-");
  const file = join(dir, "site.db");
  const lines: string[] = [];
  const ids = new Map<string, string>();
  let kestrel: Kestrel;
  let migrations: Migration[] = [];

  const run = (name: string, params: Record<string, string> = {}, payload: Json = {}) =>
    kestrel.run(name, { trigger: { kind: "cron", name }, params, payload });
  const start = async (): Promise<void> => {
    kestrel = await site(file, lines, migrations);
    await kestrel.start();
  };
  const rows = (): Json[][] => {
    const db = new DatabaseSync(file);
    try {
      return KINDS.map((kind) =>
        db
          .prepare(`SELECT * FROM "${kind}" ORDER BY id`)
          .all()
          .map((row) => ({ ...row })),
      );
    } finally {
      db.close();
    }
  };
  const answered = async (): Promise<Record<string, Json>> => {
    const found: Record<string, Json> = {};
    for (const kind of KINDS) {
      for (const entry of ENTRIES) {
        const { result } = await run(`${kind}State`, { id: ids.get(`${kind} ${entry}`) ?? "" });
        const { locales } = boundaryCast<{ locales: Record<string, Json> }>(result, "json");
        const served = await Promise.all(
          ["de", "en"].map((locale) => run(`${kind}Resolve`, { path: addressOf(kind, entry, locale) })),
        );
        const [german, english] = served.map((one) => boundaryCast<Json | undefined>(one.result, "json"));
        found[`${kind} ${entry}`] = {
          _translations: [german?._translations, english?._translations],
          stored: { de: locales.de?.stored, en: locales.en?.stored },
          times: Object.values(locales).flatMap((one) => [one.changedAt, one.basedOn]),
          status: served.map((one) => one.status),
          shown: english?.title,
        };
      }
    }
    return found;
  };
  const AS_BEFORE = Object.fromEntries(
    KINDS.flatMap((kind) =>
      ENTRIES.map((entry) => {
        const { there, shown } = ENGLISH[entry];
        const isServed = there || kind !== "own";
        const begunTitle = kind === "optional" && entry === "englishBegun" ? "Prices" : shown;
        return [
          `${kind} ${entry}`,
          {
            _translations: [{ de: true, en: there }, isServed ? { de: true, en: there } : undefined],
            stored: { de: true, en: there },
            times: [null, null, null, null],
            status: [200, isServed ? 200 : 404],
            shown: isServed ? begunTitle : undefined,
          },
        ];
      }),
    ),
  );

  beforeAll(async () => {
    const db = new DatabaseSync(file);
    db.exec(readFileSync(new URL("./__fixtures__/languages-6.1.0.sql", import.meta.url), "utf8"));
    for (const kind of KINDS)
      for (const entry of ENTRIES)
        ids.set(
          `${kind} ${entry}`,
          String(
            db
              .prepare(`SELECT id FROM "${kind}" WHERE ${kind === "own" ? "slug__de" : "slug"} = ?`)
              .get(addressOf(kind, entry, "de"))?.id,
          ),
        );
    db.close();
    await start();
  });
  afterAll(async () => {
    await kestrel.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("are the same at the first start, after the conversion and at the next start, which finds nothing to convert", async () => {
    expect(await answered()).toEqual(AS_BEFORE);
    await expect
      .poll(() => lines, { timeout: 30_000 })
      .toEqual([
        "content/default: empty texts are stored as null now: 3 in text fields, and those inside the JSON fields of 0 entries",
      ]);
    expect(await answered()).toEqual(AS_BEFORE);
    const converted = rows();
    await kestrel.stop();
    await start();
    expect(await answered()).toEqual(AS_BEFORE);
    expect(rows()).toEqual(converted);
    expect(lines).toHaveLength(1);
  });

  it("are saved as before: a live one that lacks a required text only with that text, the other one as it is", async () => {
    const save = (kind: Kind, entry: Entry, locale: string, fields: Json) =>
      run(`${kind}Save`, { id: ids.get(`${kind} ${entry}`) ?? "" }, { ...fields, locale });
    for (const kind of KINDS) {
      for (const [entry, lacking, other] of [
        ["englishTitleEmpty", "en", "de"],
        ["germanTitleEmpty", "de", "en"],
      ] as const) {
        expect((await save(kind, entry, other, { teaser: "Neu" })).status, `${kind} ${entry}`).toBe(200);
        const saved = await save(kind, entry, lacking, { teaser: "Neu" });
        if (kind === "optional") expect(saved.status, `${kind} ${entry}`).toBe(200);
        else
          expect(saved, `${kind} ${entry}`).toMatchObject({
            status: 400,
            details: { reason: "incomplete", gaps: [{ locale: lacking, paths: ["/title"], total: 1 }] },
          });
        expect((await save(kind, entry, lacking, { title: "Neu", teaser: "Neu" })).status, `${kind} ${entry}`).toBe(
          200,
        );
      }
    }
  });

  it("stay as they are when a migration changes their texts at a start: the site shows one that was only begun as little as before", async () => {
    const before = await answered();
    await kestrel.stop();
    const dotted: Migration["up"] = ({ document }) =>
      Object.fromEntries(
        ["title", "teaser"].flatMap((name) =>
          typeof document[name] === "string" && document[name] !== "" ? [[name, `${document[name]}.`]] : [],
        ),
      );
    migrations = KINDS.map((collection) => ({ id: `dotted-${collection}`, collection, up: dotted }));
    await start();
    expect((await run("rebuildPaths")).status).toBe(200);
    const after = await answered();
    for (const kind of KINDS) {
      const begun = `${kind} englishBegun`;
      expect(
        rows()
          .flat()
          .find(({ id }) => id === ids.get(begun)),
        begun,
      ).toMatchObject(kind === "optional" ? { title__en: "Prices." } : { teaser__en: "From 5." });
      expect(after[begun], begun).toMatchObject(
        kind === "own"
          ? { status: [200, 404] }
          : {
              _translations: [
                { de: true, en: false },
                { de: true, en: false },
              ],
            },
      );
    }
    for (const [name, { _translations, stored, status }] of Object.entries(before))
      expect(after[name], name).toMatchObject({ _translations, stored, status });
  });
});
