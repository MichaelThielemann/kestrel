import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boot, defineModule, definePipeline, silentLogger, type Kestrel } from "@michaelthielemann/kestrel";
import content from "@michaelthielemann/kestrel-content-default";
import events from "@michaelthielemann/kestrel-events-inmemory";
import migrations from "@michaelthielemann/kestrel-migrations-default";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import references from "@michaelthielemann/kestrel-references-default";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const COUNT = 2000;
const mediaIds = Array.from({ length: COUNT }, (_, n) => `m${n}`);
const configSchema = z.object({}).strict();
const image = { type: "ref", to: "media" };
const images = { type: "array", items: { type: "string", "x-kestrel-ref": "media" } };
const toList = {
  id: "image-to-images",
  collection: "pages",
  up: ({ document }: { document: Record<string, unknown> }) => ({ image: null, images: [document.image] }),
};

const running: Kestrel[] = [];
afterEach(async () => {
  for (const kestrel of running.splice(0)) await kestrel.stop();
});

async function booted(file: string, stage: "one image" | "apply" | "off"): Promise<Kestrel> {
  const first = stage === "one image";
  const fields = first ? { title: "text", image } : { title: "text", image: "text", images: "json" };
  const kestrel = await boot({
    config: {
      http: { port: 0, host: "127.0.0.1" },
      modules: [
        { use: "store", config: { file } },
        { use: "content", config: { types: { pages: { kind: "multi", fields } } } },
        { use: "media", config: {} },
        { use: "events", config: {} },
        ...(first ? [{ use: "seed", config: {} }] : []),
        {
          use: "references",
          config: { targets: { media: { media: true } }, ...(first ? {} : { schemas: { "pages.images": images } }) },
        },
        ...(first ? [] : [{ use: "migrations", config: { migrations: [toList], mode: stage } }]),
      ],
      triggers: [],
    },
    modules: {
      store: persistence,
      content,
      events,
      references,
      migrations,
      media: defineModule({
        name: "media/test",
        provides: [MEDIA],
        requires: [],
        configSchema,
        setup: async () => createFakeMedia(),
      }),
      seed: defineModule({
        name: "seed/test",
        provides: [],
        requires: [CONTENT],
        configSchema,
        setup: async (_config, deps) => {
          for (const id of mediaIds) expectOk(await deps.get(CONTENT).create("pages", { title: id, image: id }));
          return {};
        },
      }),
    },
    pipelines: [
      definePipeline({ name: "remove", steps: [{ atomic: ["references.guard:media"] }] }),
      definePipeline({ name: "rebuild", steps: ["references.rebuild"] }),
      ...(first ? [] : [definePipeline({ name: "migrate", steps: ["migrations.apply"] })]),
    ],
    logger: silentLogger,
  });
  running.push(kestrel);
  return kestrel;
}

const run = (kestrel: Kestrel, name: string, params: Record<string, string> = {}) =>
  kestrel.run(name, { trigger: { kind: "http", name }, params });
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function built(kestrel: Kestrel): Promise<void> {
  while (kestrel.health().modules.some((module) => module.ok && module.progress !== undefined)) await turn();
}

async function allowed(kestrel: Kestrel, ids: readonly string[]): Promise<number> {
  let count = 0;
  for (const id of ids) {
    const { status } = await run(kestrel, "remove", { id });
    expect([200, 409, 503]).toContain(status);
    if (status === 200) count += 1;
  }
  return count;
}

let seeded = "";
beforeAll(async () => {
  seeded = join(tempDir("references-migration-"), "seeded.db");
  const before = await booted(seeded, "one image");
  await built(before);
  await before.stop();
});

it.each(["apply", "off"] as const)(
  "allows no delete of media in use when the rebuild after a migration is ended in the middle, migrations in mode %s",
  async (mode) => {
    const file = join(tempDir("references-migration-"), "site.db");
    copyFileSync(seeded, file);
    const migrated = await booted(file, mode);
    await built(migrated);
    if (mode === "off") expect((await run(migrated, "migrate")).status).toBe(200);
    const rebuilding = run(migrated, "rebuild");
    const atOnce = await allowed(migrated, mediaIds.slice(0, 50));
    await turn();
    const inTheMiddle = await allowed(migrated, mediaIds.slice(-50));
    await migrated.stop({ timeoutMs: 0 });
    expect((await rebuilding).status).toBe(503);

    const next = await booted(file, mode);
    const atTheNextStart = await allowed(next, mediaIds.slice(-50));
    await built(next);
    expect({ atOnce, inTheMiddle, atTheNextStart, afterIt: await allowed(next, mediaIds) }).toEqual({
      atOnce: 0,
      inTheMiddle: 0,
      atTheNextStart: 0,
      afterIt: 0,
    });
    expect((await run(next, "remove", { id: "unused" })).status).toBe(200);
  },
);

it("allows no delete of media in use while a migration is not applied, while it runs and until the index knows what it wrote, without anybody asking for a rebuild", async () => {
  const file = join(tempDir("references-migration-"), "site.db");
  copyFileSync(seeded, file);
  const site = await booted(file, "off");
  await built(site);
  expect(site.warnings).toContainEqual(
    expect.objectContaining({
      code: "module-warning",
      module: "migrations/default",
      check: "migration-not-applied",
      message: expect.stringContaining("image-to-images (pages)") as unknown,
    }),
  );
  const refused = await run(site, "remove", { id: "m0" });
  const notApplied = await allowed(site, mediaIds);

  let applied = false;
  const migrating = run(site, "migrate").then(({ status }) => {
    applied = true;
    return status;
  });
  let whileItRuns = 0;
  let asked = 0;
  for (; !applied; asked += 1) whileItRuns += await allowed(site, [mediaIds[(asked * 7) % COUNT]!]);
  expect(asked).toBeGreaterThan(100);
  expect(await migrating).toBe(200);
  const atItsEnd = await allowed(site, mediaIds);
  await built(site);
  expect({ notApplied, whileItRuns, atItsEnd, afterIt: await allowed(site, mediaIds) }).toEqual({
    notApplied: 0,
    whileItRuns: 0,
    atItsEnd: 0,
    afterIt: 0,
  });
  expect(refused).toMatchObject({
    status: 503,
    code: "TRANSIENT",
    retryable: false,
    details: { reason: "reference-index-migration-pending", migrations: ["image-to-images"] },
  });
  expect((await run(site, "remove", { id: "unused" })).status).toBe(200);
});
