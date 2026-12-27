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

describe("examples/minimal: a save from an outdated read", () => {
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
    dataDir = tempDir("kestrel-minimal-stale-");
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

  it("keeps a redirect rule another editor saved after the read", async () => {
    await saved("PUT", "/redirects", { rules: [{ from: "/a", to: "/b" }] });
    const read = await saved("GET", "/redirects");
    const theirs = await saved("PUT", `/redirects?expectedUpdatedAt=${String(read.updatedAt)}`, {
      rules: [
        { from: "/a", to: "/b" },
        { from: "/c", to: "/d" },
      ],
    });
    const stale = await request("PUT", `/redirects?expectedUpdatedAt=${String(read.updatedAt)}`, {
      rules: [
        { from: "/a", to: "/b" },
        { from: "/e", to: "/f" },
      ],
    });
    expect(stale.status).toBe(409);
    expect(stale.json.details).toEqual({ reason: "stale", updatedAt: theirs.updatedAt });
    expect((await saved("GET", "/redirects")).rules).toEqual([
      { from: "/a", to: "/b" },
      { from: "/c", to: "/d" },
    ]);
  });

  it("refuses a page update and a translation removal from an outdated read and writes nothing", async () => {
    const page = await saved("POST", "/pages", { slug: "kontakt", title: "Kontakt", status: "draft", locale: "de" });
    const read = await saved("PATCH", `/pages/${String(page.id)}`, {
      locale: "en",
      slug: "contact",
      title: "Contact",
      status: "draft",
    });
    await saved("PATCH", `/pages/${String(page.id)}`, { locale: "de", title: "Kontakt und Anfahrt" });
    const update = await request("PATCH", `/pages/${String(page.id)}?expectedUpdatedAt=${String(read.updatedAt)}`, {
      locale: "de",
      title: "Kontakt",
    });
    expect(update.status).toBe(409);
    expect(update.json.details).toMatchObject({ reason: "stale" });
    const removal = await request(
      "DELETE",
      `/pages/${String(page.id)}/translations/en?expectedUpdatedAt=${String(read.updatedAt)}`,
    );
    expect(removal.status).toBe(409);
    const current = await saved("GET", `/admin/pages/${String(page.id)}?locale=en`);
    expect(current).toMatchObject({ title: "Contact", _translations: { de: true, en: true } });
    expect((await saved("GET", `/admin/pages/${String(page.id)}`)).title).toBe("Kontakt und Anfahrt");
    await saved("DELETE", `/pages/${String(page.id)}/translations/en?expectedUpdatedAt=${String(current.updatedAt)}`);
  });
});
