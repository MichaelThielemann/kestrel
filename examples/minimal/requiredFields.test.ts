import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const root = dirname(fileURLToPath(import.meta.url));

interface Answer {
  status: number;
  json: Record<string, unknown>;
}

describe("examples/minimal: required fields of live content", () => {
  let kestrel: Kestrel | undefined;
  let dataDir = "";
  let base = "";
  let token = "";

  const request = async (method: string, path: string, json?: unknown): Promise<Answer> => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (json !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    return { status: response.status, json: boundaryCast<Record<string, unknown>>(await response.json(), "json") };
  };
  const saved = async (method: string, path: string, json?: unknown): Promise<Record<string, unknown>> => {
    const answer = await request(method, path, json);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.json)}`).toBe(200);
    return answer.json;
  };

  beforeAll(async () => {
    const loaded = await loadConfig(join(root, "kestrel.config.ts"));
    dataDir = tempDir("kestrel-minimal-required-");
    const config: KestrelConfigInput = {
      ...loaded,
      http: { ...boundaryCast<Record<string, unknown>>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
      modules: loaded.modules.map((m) => {
        const own = boundaryCast<Record<string, unknown>>(m.config, "host");
        if (m.use === "@michaelthielemann/kestrel-persistence-sqlite")
          return { ...m, config: { ...own, file: ":memory:" } };
        if (m.use === "@michaelthielemann/kestrel-replication-sqlite")
          return { ...m, config: { ...own, file: join(dataDir, "replication.db") } };
        if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
          return { ...m, config: { ...own, root: join(dataDir, "blobs") } };
        return m;
      }),
    };
    kestrel = await boot({
      config,
      modules: await loadModules(root, config),
      pipelines: await loadPipelines(root, "pipelines"),
      root,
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

  const hero = (heading: string, more: Record<string, unknown> = {}) => ({ type: "hero", props: { heading }, ...more });

  it("keeps a published page as it is when a save would empty its title or a block in it", async () => {
    const page = await saved("POST", "/pages", {
      slug: "preise",
      title: "Preise",
      status: "published",
      body: [hero("Preise")],
    });
    const body = [
      hero("Preise"),
      hero("", { slots: { default: [hero("")] } }),
      hero("", { hidden: true, slots: { default: [hero("")] } }),
    ];
    const refused = await request("PATCH", `/pages/${String(page.id)}`, { title: "", body });
    expect(refused.status).toBe(400);
    expect(refused.json.details).toEqual({
      reason: "incomplete",
      locale: "de",
      gaps: [
        { locale: "de", paths: ["/title", "/body/1/props/heading", "/body/1/slots/default/0/props/heading"], total: 3 },
      ],
      total: 3,
    });
    expect(await saved("GET", `/admin/pages/${String(page.id)}`)).toMatchObject({
      title: "Preise",
      body: [hero("Preise")],
      updatedAt: page.updatedAt,
    });
    expect((await saved("GET", `/admin/pages/${String(page.id)}/revisions`)).total).toBe(1);
  });

  it("saves the same page as a draft, and publishes it once the gap is filled", async () => {
    const page = await saved("POST", "/pages", { slug: "team", title: "Team", status: "draft", body: [hero("")] });
    await saved("PATCH", `/pages/${String(page.id)}`, { title: "" });
    expect((await request("PATCH", `/pages/${String(page.id)}`, { status: "published" })).status).toBe(400);
    await saved("PATCH", `/pages/${String(page.id)}`, { status: "published", title: "Team", body: [hero("Team")] });
  });

  it("judges the settings, which have no draft", async () => {
    await saved("PUT", "/settings", { title: "Beispiel" });
    const refused = await request("PUT", "/settings", { title: "" });
    expect(refused.status).toBe(400);
    expect(refused.json.details).toMatchObject({ reason: "incomplete", gaps: [{ paths: ["/title"] }] });
    expect((await saved("GET", "/settings")).title).toBe("Beispiel");
  });
});
