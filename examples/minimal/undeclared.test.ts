import { readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { tempDir } from "../../test-fixtures/tempDir.ts";

type Json = Record<string, unknown>;

const root = dirname(fileURLToPath(import.meta.url));

const prose = (body: string, extra: Json = {}) => ({ type: "prose", props: { body: `<p>${body}</p>`, ...extra } });
const REMOVED = [
  "GONEBLOCK",
  "GONEMEMBER",
  "GONESLOT",
  "GONEITEM",
  "GONESEO",
  "GONEHIDDEN",
  "teaser",
  "footnote",
  "middle",
  "badge",
  "noindex",
  "_links",
];
const bodyWith = (linked: string) => [
  prose("SHOWN", { footnote: "GONEMEMBER" }),
  {
    type: "teaser",
    props: { text: "GONEBLOCK", href: `kestrel:pages:${linked}` },
    slots: { left: [prose("GONEBLOCK inside")] },
  },
  { ...prose("GONEHIDDEN"), hidden: true },
  {
    type: "columns",
    props: {},
    slots: {
      left: [prose("SHOWN inside"), { ...prose("GONEHIDDEN inside"), hidden: true }],
      middle: [prose("GONESLOT")],
    },
  },
];
const NAVIGATION = [{ label: "SHOWN", path: "/a", children: [{ label: "SHOWN too", path: "/b", badge: "GONEITEM" }] }];

const SEO = { description: "SHOWN inside", owner: "GONESEO", title: "GONESEO title", noindex: false };
const SEO_SCHEMA = { type: "object", properties: { description: { type: "string" } }, additionalProperties: false };

function blocksWithoutHiddenMark(): unknown {
  return JSON.parse(readFileSync(join(root, "schemas", "blocks.json"), "utf8"), (key, value: unknown) =>
    key === "properties"
      ? Object.fromEntries(Object.entries(boundaryCast<Json>(value, "json")).filter(([name]) => name !== "hidden"))
      : value,
  );
}

const removedIn = (text: string): string[] => REMOVED.filter((word) => text.includes(word));

const store = defineModule({
  name: "stored/test",
  provides: [],
  requires: [PERSISTENCE],
  configSchema: z.object({}).strict(),
  setup: async (_config, deps) => Promise.resolve(deps.get(PERSISTENCE)),
  steps: (db) => ({
    patch: async (ctx: Context) => {
      const rows = await db.findMany(ctx.params.collection ?? "", {}, { limit: 10 });
      if (isErr(rows)) return ctx.fail(rows.error);
      for (const { id } of rows.value.items) {
        const written = await db.updateOne(ctx.params.collection ?? "", id, ctx.body);
        if (isErr(written)) return ctx.fail(written.error);
      }
      return ok({ ...ctx, result: {} });
    },
  }),
  describe: () => ({
    patch: {
      effect: "write",
      summary: "stores values without checking them",
      reads: ["params.collection"],
      writes: ["result"],
      input: { type: "object", additionalProperties: true },
      output: { type: "object", additionalProperties: true },
    },
  }),
});

describe("examples/minimal: content the site no longer declares", { timeout: 60_000 }, () => {
  let kestrel: Kestrel;
  let dataDir = "";
  let base = "";
  let token = "";
  let id = "";
  let linked = "";
  let body: unknown[] = [];
  const logged: { message: string; locale: unknown }[] = [];

  const answer = async (path: string, signedIn = false): Promise<{ status: number; text: string }> => {
    const response = await fetch(`${base}${path}`, { headers: signedIn ? { authorization: `Bearer ${token}` } : {} });
    return { status: response.status, text: await response.text() };
  };
  const send = async (method: string, path: string, body: Json): Promise<Json> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json: unknown = await response.json();
    expect(response.status, `${method} ${path}: ${JSON.stringify(json).slice(0, 300)}`).toBe(200);
    return boundaryCast<Json>(json, "json");
  };
  const site = join("blobs", "site");
  const file = (...path: string[]): string => readFileSync(join(dataDir, site, ...path), "utf8");
  const filesUnder = (folder: string): string[] =>
    readdirSync(join(dataDir, site, folder), { recursive: true, withFileTypes: true }).flatMap((entry) =>
      entry.isFile() && !entry.name.endsWith(".gz") ? [readFileSync(join(entry.parentPath, entry.name), "utf8")] : [],
    );
  const until = (check: () => void | Promise<void>): Promise<void> =>
    vi.waitFor(check, { timeout: 20_000, interval: 50 });

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-undeclared-");
    const loaded = await loadConfig(join(root, "kestrel.config.ts"));
    const modulesIn = loaded.modules.map((entry) => {
      const own = boundaryCast<Json>(entry.config, "host");
      if (
        entry.use === "@michaelthielemann/kestrel-persistence-sqlite" ||
        entry.use === "@michaelthielemann/kestrel-replication-sqlite"
      )
        return { ...entry, config: { ...own, file: join(dataDir, "kestrel.db") } };
      if (entry.use === "@michaelthielemann/kestrel-delivery-static")
        return {
          ...entry,
          config: {
            ...own,
            precompress: false,
            data: {
              collections: { pages: { liveWhen: { status: "published" }, fields: ["title", { whole: "seo" }] } },
            },
          },
        };
      if (entry.use === "@michaelthielemann/kestrel-validate-jsonschema")
        return {
          ...entry,
          config: {
            ...own,
            schemas: {
              ...boundaryCast<Json>(own.schemas, "host"),
              "pages.body": blocksWithoutHiddenMark(),
              "pages.seo": SEO_SCHEMA,
            },
          },
        };
      return entry.use === "@michaelthielemann/kestrel-blobstore-filesystem"
        ? { ...entry, config: { ...own, root: join(dataDir, "blobs") } }
        : entry;
    });
    const config = {
      ...loaded,
      http: { ...boundaryCast<Json>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
      modules: modulesIn,
    };
    kestrel = await boot({
      config: {
        ...config,
        modules: [...config.modules, { use: "stored/test", config: {} }],
        triggers: [...config.triggers, { http: "PUT /stored/:collection", pipeline: "storeRaw" }],
      },
      modules: { ...(await loadModules(root, config)), "stored/test": store },
      pipelines: [
        ...(await loadPipelines(root, "pipelines")),
        definePipeline({
          name: "storeRaw",
          steps: ["authn.requireUser", "authz.requireRole", "authz.require:system.manage", "stored.patch"],
        }),
      ],
      root,
      logger: {
        step: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: (message, data) => void logged.push({ message, locale: data?.locale }),
      },
    });
    base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
    token = String((await send("POST", "/login", { username: "admin", password: "kestrel-demo" })).token);
    id = String(
      (await send("POST", "/pages", { title: "Start", slug: "start", status: "published", body: [prose("SHOWN")] })).id,
    );
    linked = String((await send("POST", "/pages", { title: "Linked", slug: "linked", status: "draft" })).id);
    body = bodyWith(linked);
    await send("PUT", "/settings", { title: "Site", navigation: [{ label: "SHOWN", path: "/a" }] });
    await until(() => expect(file("start", "index.html")).toContain("SHOWN"));
    await send("PUT", "/stored/pages", { body__de: body, seo__de: SEO });
    await send("PUT", "/stored/settings", { navigation__de: NAVIGATION });
    await send("POST", "/admin/publish-all/pages", {});
    await until(() => expect(file("start", "index.html")).toContain("SHOWN inside"));
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("stays in the reads an editor saves from", async () => {
    const read = await answer(`/admin/pages/${id}`, true);
    expect(JSON.parse(read.text)).toMatchObject({ body, seo: SEO });
    expect(removedIn((await answer("/admin/pages", true)).text)).toEqual(
      REMOVED.filter((word) => !["GONEITEM", "badge", "_links"].includes(word)),
    );
  });

  it.each([
    ["the page at its address", () => "/site/start"],
    ["one entry", () => `/pages/${id}`],
    ["the list", () => "/pages"],
    ["the settings", () => "/settings"],
  ])("is not in %s, with a session or without one", async (_name, path) => {
    for (const signedIn of [false, true]) {
      const { status, text } = await answer(path(), signedIn);
      expect(status).toBe(200);
      expect(text).toContain("SHOWN");
      expect(removedIn(text)).toEqual([]);
      expect(text).not.toContain(linked);
    }
  });

  it("is not in the rendered page", () => {
    const html = file("start", "index.html");
    expect(html).toContain("SHOWN inside");
    expect(removedIn(html)).toEqual([]);
  });

  it.each([
    ["the data files", "SHOWN inside", () => filesUnder("_data")],
    ["the search index", "SHOWN inside", () => filesUnder("_search")],
    ["llms.txt", "SHOWN inside", () => [file("llms.txt")]],
    ["llms-full.txt", "SHOWN inside", () => [file("llms-full.txt")]],
    ["the sitemap", "/start", () => [file("sitemap.xml")]],
  ])("is not in %s", async (_name, shown, read) => {
    await until(() => expect(read().join("\n")).toContain(shown));
    expect(removedIn(read().join("\n"))).toEqual([]);
  });

  it("goes nowhere as a whole when it is too large to be looked into: the entry is missing, and the log and the state of the page name the cause", async () => {
    const tooDeep = JSON.parse(`${'[{"type":"columns","slots":{"left":'.repeat(20)}[]${"}}]".repeat(20)}`) as unknown;
    await send("PUT", "/stored/pages", { body__de: tooDeep });
    const cause = `pages/${id} is not given out because of its field "body": it nests 60 levels deep and maxDepth of validate-jsonschema allows 32; take out lists and objects that only wrap others, or raise maxDepth`;
    const logOf = (module: string, sentence: string) =>
      logged.filter(({ message }) => message === `${module}: ${sentence}`).map(({ locale }) => locale);
    for (const path of ["/site/start", `/pages/${id}`]) {
      const { status, text } = await answer(path);
      expect(status).toBe(404);
      expect(JSON.parse(text)).toMatchObject({
        error: `content/default: ${cause}`,
        details: { reason: "value-too-large", type: "pages", id, field: "body" },
      });
    }
    expect(boundaryCast<Json>(JSON.parse((await answer("/pages")).text), "json").items).toEqual([]);
    expect((await answer(`/admin/pages/${id}`, true)).status).toBe(200);
    await send("POST", "/admin/publish-all/pages", {});
    await until(async () =>
      expect((await answer(`/admin/publish-status/pages/${id}`, true)).text).toContain('"reason":"value-too-large"'),
    );
    expect(() => file("start", "index.html")).toThrow(/ENOENT/);
    await until(() => expect(filesUnder("").join("\n")).not.toMatch(new RegExp(`${id}|SHOWN`)));
    expect([logOf("content/default", cause), logOf("delivery/static", `${cause}, then publish it again`)]).toEqual([
      ["de"],
      ["de"],
    ]);
    expect(logged.filter(({ message }) => message.includes("not given out") && message.includes(linked))).toEqual([]);
  });
});
