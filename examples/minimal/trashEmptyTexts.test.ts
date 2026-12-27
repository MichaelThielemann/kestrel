import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import validateModule from "@michaelthielemann/kestrel-validate-jsonschema";
import { tempDir } from "../../test-fixtures/tempDir.ts";

type Json = Record<string, unknown>;

const TEXT: Json = { type: ["string", "null"] };
const card = (tones: string[], more: Json = {}): Json => ({
  type: "object",
  properties: {
    type: { const: "card" },
    tone: { type: "string", enum: tones, "x-kestrel-choice": true },
    title: { type: "string", maxLength: 8 },
    text: TEXT,
    link: TEXT,
  },
  required: ["type"],
  additionalProperties: false,
  ...more,
});
const LINK_IS_TEXT: Json = {
  allOf: [{ if: { properties: { type: { const: "card" } } }, then: { properties: { link: { type: "string" } } } }],
};

function site(file: string, tones: string[], longest = 8): Promise<Kestrel> {
  const ruled = card(["kept"], LINK_IS_TEXT);
  boundaryCast<Record<string, Json>>(ruled.properties, "host").title = { type: "string", maxLength: longest };
  const text = { type: "text", localized: true };
  const checks = ["validate.check:notes.card?origin=trash", "validate.check:notes.ruled?origin=trash"];
  return boot({
    config: {
      modules: [
        { use: "persistence", config: { file } },
        {
          use: "content",
          config: {
            locales: ["de", "en"],
            defaultLocale: "de",
            trashRetentionDays: 30,
            types: {
              notes: {
                kind: "multi",
                fields: {
                  title: { ...text, required: true },
                  teaser: text,
                  remark: "text",
                  card: "json",
                  ruled: "json",
                },
              },
            },
          },
        },
        { use: "validate", config: { schemas: { "notes.card": card(tones), "notes.ruled": ruled } } },
        { use: "events", config: {} },
      ],
      triggers: [],
      http: null,
    },
    modules: {
      persistence: persistenceModule,
      content: contentModule,
      validate: validateModule,
      events: eventsInmemory,
    },
    pipelines: [
      definePipeline({ name: "create", steps: ["content.create:notes"] }),
      definePipeline({ name: "update", steps: ["content.update:notes"] }),
      definePipeline({ name: "read", steps: ["content.get:notes?fallback=true"] }),
      definePipeline({ name: "trash", steps: [{ atomic: ["content.trash:notes", "content.remove:notes"] }] }),
      definePipeline({ name: "listTrash", steps: ["content.listTrash:notes"] }),
      definePipeline({
        name: "document",
        steps: [
          "content.loadTrash:notes?kind=document",
          "content.planImport:notes",
          "content.requireRestorable:notes",
          ...checks,
          { atomic: ["content.createWithId:notes?origin=trash", "content.dropTrash:notes"] },
        ],
      }),
      definePipeline({
        name: "translation",
        steps: [
          "content.loadTrash:notes?kind=translation",
          "content.requireRestorable:notes",
          { atomic: ["content.update:notes?origin=trash", "content.dropTrash:notes"] },
        ],
      }),
    ],
    logger: silentLogger,
    validateOutput: true,
  });
}

describe("restoring from the trash an entry that holds empty texts of 6.x", () => {
  const dir = tempDir("kestrel-trash-empty-texts-");
  const file = join(dir, "site.db");
  const ids = new Map<string, string>();
  const before = new Map<string, unknown>();
  let kestrel: Kestrel;

  const run = async (name: string, params: Record<string, string> = {}, payload: Json = {}): Promise<Json> => {
    const { status, error, details, result } = await kestrel.run(name, {
      trigger: { kind: "cron", name },
      params,
      payload,
    });
    expect(status, `${name}: ${error ?? ""} ${JSON.stringify(details ?? {})}`).toBe(200);
    return boundaryCast<Json>(result, "json");
  };
  const english = async (id: string): Promise<unknown> => (await run("read", { id }, { locale: "en" })).teaser;
  const restore = async (name: string, kind: "document" | "translation"): Promise<Json> => {
    const { items } = boundaryCast<{ items: Array<{ id: string; documentId: string; kind: string }> }>(
      await run("listTrash"),
      "json",
    );
    return run(kind, {
      entry: items.find((item) => item.documentId === ids.get(name) && item.kind === kind)?.id ?? "",
    });
  };
  const stored = async (name: string): Promise<unknown> =>
    expectOk(await kestrel.contracts.get(PERSISTENCE).findOne("notes", { id: ids.get(name) ?? "" }));

  beforeAll(async () => {
    kestrel = await site(file, ["kept", "old"], 20);
    await kestrel.start();
    const value = { type: "card", text: "@", link: "@" };
    for (const [name, teaser] of [
      ["emptied", ""],
      ["never entered", null],
    ] as const) {
      const { id } = await run(
        "create",
        {},
        {
          title: "Preise",
          teaser: "Ab 5",
          remark: "@",
          card: { ...value, tone: "old" },
          ruled: { ...value, title: "longer than now" },
        },
      );
      ids.set(name, String(id));
      await run("update", { id: String(id) }, { locale: "en", title: "Prices", teaser });
      before.set(name, await english(String(id)));
      await run("trash", { id: String(id) });
    }
    await kestrel.stop();
    const db = new DatabaseSync(file);
    db.exec(`UPDATE content_trash SET fields = replace(fields, '"@"', '""')`);
    db.close();
    kestrel = await site(file, ["kept"]);
    await kestrel.start();
  });
  afterAll(async () => {
    await kestrel.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(["emptied", "never entered"])(
    "shows in the further language what it showed before, for a text %s",
    async (name) => {
      expect(before.get(name)).toBe(name === "emptied" ? "" : "Ab 5");
      const back = await restore(name, "document");
      expect(back).toMatchObject({
        remark: null,
        card: { type: "card", tone: "old", text: null, link: null },
        _unoffered: { gaps: [{ paths: ["/card/tone"] }] },
      });
      await restore(name, "translation");
      expect(await english(ids.get(name) ?? "")).toBe(before.get(name));
      expect(await stored(name)).toMatchObject({
        teaser__de: "Ab 5",
        teaser__en: name === "emptied" ? "" : null,
        remark: null,
      });
    },
  );

  it("keeps the empty texts of a value over a bound whose schema refuses null there", async () => {
    for (const name of ids.keys())
      expect(await stored(name)).toMatchObject({
        ruled: { type: "card", title: "longer than now", text: "", link: "" },
      });
  });
});
