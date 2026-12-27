import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, defineModule, type Kestrel, type Logger } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import type { Corrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const root = dirname(fileURLToPath(import.meta.url));

const STORED = {
  "U+0007": "\u0007",
  "U+001B": "\u001b",
  "U+0085": "\u0085",
  "U+2028": "\u2028",
  "U+FFFE": "\ufffe",
  "a line feed": "\n",
  "a carriage return": "\r",
};
const REMOVED = { "U+0000": "\u0000", "a lone surrogate": "\ud800" };
const CHARACTERS = Object.entries({ ...STORED, ...REMOVED });
const EVERY = `Every${CHARACTERS.map(([, character]) => character).join("x")}one`;
const KEPT = EVERY.replace(/[\0\ud800]/gu, "");

type Json = Record<string, unknown>;
const member = (value: unknown, path: string): unknown =>
  path
    .split("/")
    .slice(1)
    .reduce<unknown>((at, name) => (typeof at === "object" && at !== null ? Reflect.get(at, name) : undefined), value);

async function configIn(dataDir: string): Promise<KestrelConfigInput> {
  const loaded = await loadConfig(join(root, "kestrel.config.ts"));
  return {
    ...loaded,
    http: { ...boundaryCast<Json>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
    modules: loaded.modules.map((m) => {
      const own = boundaryCast<Json>(m.config, "host");
      if (
        m.use === "@michaelthielemann/kestrel-persistence-sqlite" ||
        m.use === "@michaelthielemann/kestrel-replication-sqlite"
      )
        return { ...m, config: { ...own, file: join(dataDir, "kestrel.db") } };
      if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
        return { ...m, config: { ...own, root: join(dataDir, "blobs") } };
      if (m.use === "@michaelthielemann/kestrel-events-direct")
        return {
          use: "@michaelthielemann/kestrel-events-queue",
          config: { pollMs: 5, relayMs: 0, maxAttempts: 2, backoffSeconds: [1] },
        };
      if (m.use === "@michaelthielemann/kestrel-workflow-default")
        return {
          ...m,
          config: {
            collections: {
              news: {
                template: "default",
                transitions: { publish: { from: "draft", to: "published", schedulable: true, comment: "optional" } },
              },
            },
          },
        };
      if (m.use === "@michaelthielemann/kestrel-delivery-static")
        return { ...m, config: { ...own, robots: { policy: "allow" } } };
      return m;
    }),
  };
}

const custom = defineModule({
  name: "custom/test",
  provides: [],
  requires: [PERSISTENCE],
  configSchema: z.object({}).strict(),
  async setup(_config, deps) {
    const db = deps.get(PERSISTENCE);
    const prepared = await db.ensureCollection("custom_rows", { text: "string" });
    if (isErr(prepared)) throw new Error(prepared.error.message);
    return db;
  },
  steps: (db) => ({
    store: async (ctx: Context) => {
      const created = await db.createOne("custom_rows", { text: String(ctx.payload.text) });
      return isErr(created) ? ctx.fail(created.error) : ok({ ...ctx, result: created.value });
    },
    header: async (ctx: Context) => ok({ ...ctx, result: {}, responseHeaders: { "x-text": String(ctx.payload.text) } }),
  }),
  describe: () => ({
    store: {
      effect: "write",
      summary: "stores a text without correcting it",
      reads: [],
      writes: ["result"],
      input: { type: "object", additionalProperties: true },
      output: { type: "object", additionalProperties: true },
    },
    header: {
      effect: "none",
      summary: "answers a text as a header",
      reads: [],
      writes: ["result", "responseHeaders"],
      input: { type: "object", additionalProperties: true },
      output: { type: "object", additionalProperties: true },
    },
  }),
});

describe("examples/minimal: control characters in what people write", { timeout: 60_000 }, () => {
  let kestrel: Kestrel;
  let dataDir = "";
  let base = "";
  let token = "";
  let sequence = 0;
  const lines: string[] = [];

  const send = (method: string, path: string, body?: Json | FormData): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined || body instanceof FormData ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
    });
  const saved = async (method: string, path: string, body?: Json | FormData): Promise<Json> => {
    const response = await send(method, path, body);
    const json = boundaryCast<Json>(await response.json(), "json");
    expect(response.status, `${method} ${path}: ${JSON.stringify(json)}`).toBe(200);
    return json;
  };
  const next = (): string => `n${(sequence += 1)}`;
  const page = (fields: Json): Promise<Json> =>
    saved("POST", "/pages", { title: "Page", slug: next(), status: "draft", ...fields });
  const medium = async (provenance = "human"): Promise<Json> => {
    const form = new FormData();
    form.set("provenance", provenance);
    form.append("file", new Blob([`%PDF-1.4\n${next()}`], { type: "application/pdf" }), `${next()}.pdf`);
    return saved("POST", "/media", form);
  };
  const written = ({ id, updatedAt }: Json, change: Json): Promise<Json> =>
    saved("PATCH", `/media/${String(id)}?expectedUpdatedAt=${String(updatedAt)}`, change);
  const settled = async (): Promise<Json> => {
    for (;;) {
      const status = await saved("GET", "/queue");
      if (status.pending === 0 && status.running === 0) return status;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-characters-");
    const config = await configIn(dataDir);
    const modules = { ...(await loadModules(root, config)), "custom/test": custom };
    const pipelines = [
      ...(await loadPipelines(root, "pipelines")),
      definePipeline({
        name: "storeCustom",
        steps: ["authn.requireUser", "authz.requireRole", "authz.require:system.manage", "custom.store"],
      }),
      definePipeline({
        name: "queueStatus",
        steps: ["authn.requireUser", "authz.requireRole", "authz.require:system.manage", "events.readQueueStatus"],
      }),
      definePipeline({
        name: "answerHeader",
        steps: ["authn.requireUser", "authz.requireRole", "authz.require:system.manage", "custom.header"],
      }),
    ];
    const log = (message: string, data?: object): void => void lines.push(`${message} ${JSON.stringify(data)}`);
    const logger: Logger = { info: log, error: log, step: (line) => void lines.push(JSON.stringify(line)) };
    kestrel = await boot({
      config: {
        ...config,
        modules: [...config.modules, { use: "custom/test", config: {} }],
        triggers: [
          ...config.triggers,
          { http: "POST /custom", pipeline: "storeCustom" },
          { http: "GET /queue", pipeline: "queueStatus" },
          { http: "POST /header", pipeline: "answerHeader" },
        ],
      },
      modules,
      pipelines,
      root,
      logger,
      validateOutput: true,
    });
    const started = await kestrel.start();
    base = `http://127.0.0.1:${started.http?.port ?? 0}`;
    token = String((await saved("POST", "/login", { username: "admin", password: "kestrel-demo" })).token);
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  interface Place {
    path: string;
    write(text: string): Promise<Json>;
    read(answer: Json): Promise<unknown>;
  }

  const readPage =
    (path: string) =>
    async ({ id }: Json) =>
      member(await saved("GET", `/admin/pages/${String(id)}`), path);
  const readNews =
    (path: string) =>
    async ({ id }: Json) =>
      member(await saved("GET", `/admin/news/${String(id)}`), path);
  const mediumPlace = (path: string, body: (text: string) => Json): Place => ({
    path,
    write: async (text) => written(await medium(), body(text)),
    read: async ({ id }) => member(await saved("GET", `/media/${String(id)}`), path),
  });

  const PLACES: Readonly<Record<string, Place>> = {
    "the title of a page": { path: "/title", write: (title) => page({ title }), read: readPage("/title") },
    "a text of a block": {
      path: "/body/0/props/heading",
      write: (heading) => page({ body: [{ id: "a", type: "hero", props: { heading } }] }),
      read: readPage("/body/0/props/heading"),
    },
    "a JSON field": { path: "/seo/title", write: (title) => page({ seo: { title } }), read: readPage("/seo/title") },
    "a long text of the news": {
      path: "/body",
      write: (body) => saved("POST", "/admin/news", { title: "News", status: "draft", body }),
      read: readNews("/body"),
    },
    "a text of the settings": {
      path: "/description",
      write: (description) => saved("PUT", "/settings", { title: "Site", description }),
      read: async () => (await saved("GET", "/settings")).description,
    },
    "the label of a navigation entry": {
      path: "/navigation/0/label",
      write: (label) => saved("PUT", "/settings", { title: "Site", navigation: [{ label, path: "/a" }] }),
      read: async () => member(await saved("GET", "/settings"), "/navigation/0/label"),
    },
    "the name of a version": {
      path: "/label",
      write: async (label) => {
        const { id } = await page({});
        const revisions = `/admin/pages/${String(id)}/revisions`;
        return saved("PATCH", `${revisions}/${String(member(await saved("GET", revisions), "/items/0/id"))}`, {
          label,
        });
      },
      read: async ({ documentId }) =>
        member(await saved("GET", `/admin/pages/${String(documentId)}/revisions`), "/items/0/label"),
    },
    "the comment of a transition": {
      path: "/comment",
      write: async (comment) =>
        saved(
          "POST",
          `/admin/news/${String((await saved("POST", "/admin/news", { title: "News", status: "draft" })).id)}/transitions/publish`,
          { comment },
        ),
      read: async ({ id }) =>
        member(await saved("GET", `/admin/news/${String(id)}/workflow/history`), "/items/0/comment"),
    },
    "the alternative text of a medium": mediumPlace("/alt", (alt) => ({ alt })),
    "the tool a text came from": mediumPlace("/textOrigin/alt/tool", (tool) => ({
      alt: "Alt",
      textOrigin: { alt: { kind: "ai", tool, model: "M" } },
    })),
    "the model of a medium": mediumPlace("/provenance/model", (model) => ({ provenance: { origin: "ai", model } })),
    "the tool in the form of an upload": {
      path: "/provenance/tool",
      write: (tool) => medium(JSON.stringify({ origin: "ai", tool })),
      read: async ({ id }) => member(await saved("GET", `/media/${String(id)}`), "/provenance/tool"),
    },
    "the name of an account": {
      path: "/username",
      write: (username) => saved("POST", "/users", { username, password: "long-enough", roles: ["editor"] }),
      read: async ({ id }) => (await saved("GET", `/users/${String(id)}`)).username,
    },
  };

  const corrected = (answer: Json, path: string) =>
    boundaryCast<Corrections | undefined>(answer._corrected, "json")?.corrections.find((one) => one.path === path);

  it.each(Object.keys(PLACES))("%s reads as it was sent, or the answer names what is stored instead", async (name) => {
    const place = PLACES[name];
    if (place === undefined) throw new Error(name);
    for (const [i, [character, sign]] of CHARACTERS.entries()) {
      const sent = `a${sign}b${i}`;
      const answer = await place.write(sent);
      const correction = corrected(answer, place.path);
      const read = await place.read(answer);
      if (correction === undefined) expect(read, character).toBe(sent);
      else
        expect({ read, changes: correction.changes }, character).toEqual({
          read: correction.written,
          changes: ["control-characters"],
        });
      if (name !== "the name of an account") expect(correction !== undefined, character).toBe(character in REMOVED);
    }
  });

  it("answers a path with a character no text column holds as any path nobody has, and leaves no error and no work behind", async () => {
    const from = lines.length;
    for (const path of ["/%00", "/site/%00", "/site/a%00b", "/_search/%00", "/_data/%00/%00", "/media/%00/%00"])
      expect((await fetch(`${base}${path}`)).status, path).toBe(404);
    expect(await settled()).toMatchObject({ pending: 0, dead: 0 });
    expect(
      lines.slice(from).filter((line) => line.includes("text-not-storable") || line.includes('"level":"error"')),
    ).toEqual([]);
    expect(JSON.stringify(await saved("GET", "/admin/insights/stats"))).not.toContain("text-not-storable");
  });

  it("answers a step that stores such a text uncorrected for good: the field, the character and what to do, and no time to come back", async () => {
    const response = await send("POST", "/custom", { text: `a${REMOVED["U+0000"]}b` });
    expect(response.headers.get("retry-after")).toBeNull();
    expect({ status: response.status, body: boundaryCast<Json>(await response.json(), "json") }).toMatchObject({
      status: 503,
      body: {
        code: "TRANSIENT",
        retryable: false,
        details: {
          reason: "text-not-storable",
          collection: "custom_rows",
          field: "text",
          character: "U+0000",
          position: 1,
        },
      },
    });
  });

  it("answers no header a text could start", async () => {
    const response = await send("POST", "/header", { text: "a\r\nx-other: b" });
    expect([response.status, response.headers.get("x-other")]).toEqual([500, null]);
    await response.arrayBuffer();
    expect((await fetch(`${base}/settings`)).status).toBe(200);
  });

  it("publishes them so that every file still reads: the page, the search index, the data, the site map and llms.txt", async () => {
    await page({
      title: EVERY,
      slug: "characters",
      status: "published",
      body: [{ id: "a", type: "hero", props: { heading: EVERY } }],
    });
    const news = await saved("POST", "/admin/news", { title: EVERY, status: "draft", body: EVERY });
    await saved("POST", `/admin/news/${String(news.id)}/transitions/publish`, { comment: EVERY });
    const file = (name: string): string => {
      const path = join(dataDir, "blobs", "site", name);
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    };
    await expect
      .poll(
        () =>
          [file("_search/de.json"), file("_data/news/de.json"), file("sitemap.xml"), file("llms.txt")].map((text) =>
            /Every|characters/.test(text),
          ),
        { timeout: 30_000 },
      )
      .toEqual([true, true, true, true]);
    expect(await settled()).toMatchObject({ dead: 0 });

    const onOneLine = KEPT.replace(/\s+/g, " ");
    expect(file("characters/index.html")).toContain(`<h1>${KEPT}</h1>`);
    expect(JSON.parse(file("_search/de.json"))).toMatchObject({ entries: [{ url: "/characters", title: onOneLine }] });
    expect(boundaryCast<{ items: Json[] }>(JSON.parse(file("_data/news/de.json")), "json").items).toContainEqual(
      expect.objectContaining({ title: KEPT, body: KEPT }),
    );
    expect(file("sitemap.xml")).toMatch(/^<\?xml .*<loc>[^<]*\/characters<\/loc>/s);
    expect(file("sitemap.xml").replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
    expect(
      file("llms.txt")
        .split("\n")
        .filter((line) => line.includes("Every")),
    ).toEqual([expect.stringMatching(/^- \[Every.*one\]\(\S+\/characters\)$/)]);
  });
});
