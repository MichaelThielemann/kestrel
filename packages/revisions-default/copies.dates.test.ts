import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot } from "@michaelthielemann/kestrel";
import content from "@michaelthielemann/kestrel-content-default";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import revisions from "./module.ts";

const persistence = defineModule({
  name: "persistence/fake",
  provides: [PERSISTENCE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakePersistence();
  },
});

const ROUTES: Array<[string, PipelineDefinition["steps"]]> = [
  ["POST /pages", ["content.create:pages", "revisions.record:pages"]],
  ["PUT /pages/:id/copy", ["revisions.saveCopy:pages"]],
  ["GET /pages/:id/copy", ["revisions.readCopy:pages"]],
  [
    "POST /pages/:id/apply",
    ["revisions.applyCopy:pages", "content.update:pages", "revisions.dropCopy:pages", "revisions.record:pages"],
  ],
];

const DAY = Date.UTC(2024, 4, 1);

async function start() {
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: {} },
        {
          use: "content",
          config: {
            types: {
              pages: { kind: "multi", fields: { title: { type: "text", required: true }, at: { type: "date" } } },
            },
          },
        },
        { use: "revisions", config: { workingCopies: ["pages"] } },
      ],
      triggers: ROUTES.map(([http], i) => ({ http, pipeline: `route${i}` })),
      http: { port: 0 },
    },
    modules: { persistence, content, revisions },
    pipelines: ROUTES.map(([, steps], i) => definePipeline({ name: `route${i}`, steps })),
    logger: silentLogger,
  });
  const base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text === "" ? {} : boundaryCast<Record<string, unknown>>(JSON.parse(text), "json"),
    };
  };
  return { kestrel, send };
}

let app: Awaited<ReturnType<typeof start>>;
beforeAll(async () => {
  app = await start();
});
afterAll(async () => {
  await app.kestrel.stop();
});

describe("revisions/default: a date in a working copy", () => {
  it.each(["2024-05-01", "2024-05-01T00:00:00Z", DAY])(
    "is answered as milliseconds after saving %s, comparing and applying",
    async (written) => {
      const { send } = app;
      const created = await send("POST", "/pages", { title: "t" });
      const path = `/pages/${String(created.body.id)}`;
      const saved = await send("PUT", `${path}/copy?expectedUpdatedAt=${String(created.body.updatedAt)}`, {
        title: "t",
        at: written,
      });
      expect(saved.body).toMatchObject({ snapshot: { at: DAY } });
      expect((await send("GET", `${path}/copy?base=true`)).body).toMatchObject({ snapshot: { at: DAY } });
      expect(
        (await send("POST", `${path}/apply?expectedUpdatedAt=${String(saved.body.updatedAt)}`)).body,
      ).toMatchObject({ at: DAY });
    },
  );

  it("keeps a form the content check refuses as it was written, and applying it is refused", async () => {
    const { send } = app;
    const created = await send("POST", "/pages", { title: "t" });
    const path = `/pages/${String(created.body.id)}`;
    const saved = await send("PUT", `${path}/copy?expectedUpdatedAt=${String(created.body.updatedAt)}`, {
      at: "2024-02-31",
    });
    expect(saved.body).toMatchObject({ snapshot: { at: "2024-02-31" } });
    expect((await send("POST", `${path}/apply?expectedUpdatedAt=${String(saved.body.updatedAt)}`)).status).toBe(400);
  });
});
