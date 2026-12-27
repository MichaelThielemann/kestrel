import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot } from "@michaelthielemann/kestrel";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import content from "./module.ts";
import { z } from "zod";

const MODEL: ContentModel & { trashRetentionDays: number } = {
  locales: ["de", "en"],
  defaultLocale: "de",
  trashRetentionDays: 30,
  types: {
    events: { kind: "multi", fields: { at: { type: "date" }, on: { type: "date", localized: true } } },
    settings: { kind: "single", fields: { since: { type: "date" } } },
  },
};

const ROUTES: Array<[string, PipelineDefinition["steps"]]> = [
  ["POST /validate", ["content.validate:events"]],
  ["POST /events", ["content.create:events"]],
  ["PATCH /events/:id", ["content.update:events"]],
  ["PUT /settings", ["content.set:settings"]],
  ["POST /plan/:id", ["content.planImport:events"]],
  ["POST /import/:id", ["content.createWithId:events?origin=import"]],
  ["POST /keep/:id", ["content.createWithId:events"]],
  ["DELETE /events/:id", ["content.trash:events", "content.remove:events"]],
  [
    "POST /restore/:entry",
    [
      "content.loadTrash:events?kind=document",
      "content.planImport:events",
      "content.requireRestorable:events",
      "content.createWithId:events?origin=trash",
      "content.dropTrash:events",
    ],
  ],
];

const persistence = defineModule({
  name: "persistence/fake",
  provides: [PERSISTENCE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakePersistence();
  },
});

const DAY = Date.UTC(2024, 4, 1);
const FORMS: Array<[string | number, number]> = [
  ["2024-05-01", DAY],
  ["2024-05-01T10:00:00Z", DAY + 36_000_000],
  [DAY, DAY],
];

async function start() {
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: {} },
        { use: "content", config: MODEL },
      ],
      triggers: ROUTES.map(([http], i) => ({ http, pipeline: `route${i}` })),
      http: { port: 0 },
    },
    modules: { persistence, content },
    pipelines: ROUTES.map(([, steps], i) => definePipeline({ name: `route${i}`, steps })),
    logger: silentLogger,
  });
  const base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown>; text: string }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text === "" ? {} : boundaryCast<Record<string, unknown>>(JSON.parse(text), "json"),
      text,
    };
  };
  return { kestrel, send };
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let app: Awaited<ReturnType<typeof start>>;
beforeAll(async () => {
  app = await start();
});
afterAll(async () => {
  await app.kestrel.stop();
});

describe("content/default: ISO dates over HTTP", () => {
  it.each(FORMS)("every write accepts %s and answers milliseconds", async (written, stored) => {
    const { send } = app;
    expect((await send("POST", "/validate", { at: written })).status).toBeLessThan(300);
    const created = await send("POST", "/events", { at: written, on: written });
    expect(created.body).toMatchObject({ at: stored, on: stored });
    const id = String(created.body.id);
    expect((await send("PATCH", `/events/${id}?locale=en`, { at: written, on: written })).body).toMatchObject({
      at: stored,
      on: stored,
    });
    expect((await send("PUT", "/settings", { since: written })).body).toMatchObject({ since: stored });
  });

  it.each(FORMS)("an import accepts %s", async (written, stored) => {
    const { send } = app;
    const id = uuid(FORMS.findIndex(([form]) => form === written));
    expect((await send("POST", `/plan/${id}`, { at: written })).status).toBeLessThan(300);
    expect((await send("POST", `/import/${id}`, { at: written })).body).toMatchObject({ at: stored });
    expect(
      (await send("POST", `/keep/${uuid(100 + FORMS.findIndex(([form]) => form === written))}`, { at: written })).body,
    ).toMatchObject({ at: stored });
  });

  it("restores a date from the trash", async () => {
    const { send } = app;
    const created = await send("POST", "/events", { at: "2024-05-01" });
    const id = String(created.body.id);
    expect((await send("DELETE", `/events/${id}`)).status).toBeLessThan(300);
    expect((await send("POST", `/restore/${id}@${String(created.body.updatedAt)}`)).body).toMatchObject({ at: DAY });
  });

  it("empties a date field with null", async () => {
    const { send } = app;
    const created = await send("POST", "/events", { at: "2024-05-01" });
    expect((await send("PATCH", `/events/${String(created.body.id)}`, { at: null })).body).toMatchObject({ at: null });
  });

  it.each([
    ["2024-05-01T10:00", "expected an ISO date with offset or milliseconds"],
    ["2024-02-31", "expected an ISO date with offset or milliseconds"],
    [true, "$.at expected number or string, got boolean"],
    [`2024-05-01T10:00:00.${"0".repeat(60)}Z`, "$.at longer than maxLength 64"],
  ])("refuses %s, naming the cause", async (written, message) => {
    const { send } = app;
    const id = String((await send("POST", "/events", {})).body.id);
    for (const [method, path] of [
      ["POST", "/events"],
      ["PATCH", `/events/${id}`],
    ] as const) {
      const res = await send(method, path, { at: written });
      expect(res.status).toBe(400);
      expect(res.text).toContain(message);
    }
  });
});
