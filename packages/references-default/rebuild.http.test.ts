import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CONTENT, type Content } from "@michaelthielemann/kestrel-contracts/content";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { MIGRATIONS, type Migrations } from "@michaelthielemann/kestrel-contracts/migrations";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { boot, defineModule, definePipeline, silentLogger, type Kestrel } from "@michaelthielemann/kestrel";
import { ok } from "@michaelthielemann/kestrel/result";
import references from "./module.ts";
import { gateAt, site, soleStore, targets } from "./site.fixture.ts";

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

interface Kept {
  db: Persistence;
  schema: Record<string, unknown>;
}

async function booted(
  content: Content,
  migrate?: () => Migrations,
  { db, schema }: Kept = { db: soleStore(), schema: {} },
): Promise<Kestrel> {
  const media = createFakeMedia();
  const configSchema = z.object({}).strict();
  const kestrel = await boot({
    config: {
      http: { port: 0, host: "127.0.0.1" },
      modules: [
        { use: "store", config: {} },
        { use: "content", config: {} },
        { use: "media", config: {} },
        { use: "references", config: { targets, schemas: { "pages.body": schema } } },
        ...(migrate === undefined ? [] : [{ use: "migrations", config: {} }]),
      ],
      triggers: [
        { http: "GET /used/:id", pipeline: "used" },
        { http: "DELETE /files/:id", pipeline: "removeFile" },
      ],
    },
    modules: {
      store: defineModule({
        name: "persistence/test",
        provides: [PERSISTENCE],
        requires: [],
        configSchema,
        setup: async () => db,
      }),
      content: defineModule({
        name: "content/test",
        provides: [CONTENT],
        requires: [],
        configSchema,
        setup: async () => content,
      }),
      media: defineModule({
        name: "media/test",
        provides: [MEDIA],
        requires: [],
        configSchema,
        setup: async () => media,
      }),
      references,
      migrations: defineModule({
        name: "migrations/test",
        provides: [MIGRATIONS],
        requires: [CONTENT],
        configSchema,
        setup: async () => migrate?.() ?? Promise.reject(new Error("not configured")),
      }),
    },
    pipelines: [
      definePipeline({ name: "used", steps: ["references.referrers:media"] }),
      definePipeline({ name: "removeFile", steps: ["references.guard:media"] }),
    ],
    logger: silentLogger,
  });
  closers.push(() => kestrel.stop());
  return kestrel;
}

describe("a server whose reference index has to be built", () => {
  it("answers requests of the process while the index is being built", async () => {
    const { content, hooks } = site(300);
    let indexed = 0;
    hooks.get = () => {
      indexed += 1;
      const until = performance.now() + 2;
      while (performance.now() < until);
    };
    const host = createServer((_request, response) => response.end(String(indexed)));
    await new Promise<void>((done) => host.listen(0, "127.0.0.1", done));
    closers.push(() => new Promise((done) => host.close(done)));
    const address = host.address();
    const url = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/`;
    const starting = booted(content);
    const answer = Number(await (await fetch(url)).text());
    await starting;
    expect(answer).toBeLessThan(300);
  });

  it("answers the health path with 200 and what is done, and what needs the index with 503 and Retry-After", async () => {
    const { content, hooks } = site(40);
    const gate = gateAt(hooks, 21);
    const kestrel = await booted(content);
    const { http } = await kestrel.start();
    const base = `http://127.0.0.1:${http?.port ?? 0}`;

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      restartRequired: false,
      progress: [{ what: "reference index", percent: 50 }],
    });

    const refused = await fetch(`${base}/used/m1`);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("5");
    expect(await refused.json()).toMatchObject({
      code: "TRANSIENT",
      retryable: true,
      details: { reason: "reference-index-building", done: 20, total: 40 },
    });

    gate.open();
    await vi.waitFor(async () =>
      expect(await (await fetch(`${base}/health`)).json()).toEqual({ ok: true, restartRequired: false }),
    );
    const used = await fetch(`${base}/used/m1`);
    expect(used.status).toBe(200);
    expect(await used.json()).toMatchObject({ referrers: expect.objectContaining({ length: 40 }) as unknown });
  });

  it("refuses to delete a file used in a block that no longer fits its schema after a restart with fewer allowed values", async () => {
    const { content, docs, add } = site();
    const id = add({ body: [{ type: "image", size: "l", file: "m9" }] });
    docs.set(id, { ...docs.get(id)!, hero: null });
    const db = soleStore();
    const answers: number[] = [];
    for (const size of [{ enum: ["s", "l"] }, { const: "s" }]) {
      const image = {
        type: "object",
        properties: { type: { const: "image" }, size, file: { type: "string", "x-kestrel-ref": "media" } },
      };
      const kestrel = await booted(content, undefined, {
        db,
        schema: {
          type: "array",
          items: { oneOf: [image, { type: "object", properties: { type: { const: "note" } } }] },
        },
      });
      const { http } = await kestrel.start();
      const base = `http://127.0.0.1:${http?.port ?? 0}`;
      await vi.waitFor(async () =>
        expect(await (await fetch(`${base}/health`)).json()).toEqual({ ok: true, restartRequired: false }),
      );
      answers.push(
        (await fetch(`${base}/files/m9`, { method: "DELETE" })).status,
        (await fetch(`${base}/files/m8`, { method: "DELETE" })).status,
      );
      await kestrel.stop();
    }
    expect(answers).toEqual([409, 200, 409, 200]);
  });

  it("indexes what a migration of the same start left, wherever the config lists it", async () => {
    const { content, docs } = site(5);
    const kestrel = await booted(content, () => {
      for (const [id, doc] of docs) docs.set(id, { ...doc, hero: "m2" });
      const notNeeded = () => Promise.reject(new Error("not needed"));
      return {
        list: async () => ok({ applied: [{ id: "move", appliedAt: 1, documents: 5, durationMs: 1 }], pending: [] }),
        check: notNeeded,
        apply: notNeeded,
      };
    });
    const used = await kestrel.run("used", { trigger: { kind: "http", name: "GET /used/:id" }, params: { id: "m2" } });
    expect(used.result).toMatchObject({ referrers: expect.objectContaining({ length: 5 }) as unknown });
  });
});
