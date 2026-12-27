import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { JSON_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { tempDir } from "../../test-fixtures/tempDir.ts";

type Json = Record<string, unknown>;

const root = dirname(fileURLToPath(import.meta.url));
const CAUSE = "more than 512 lists and objects stand inside each other in it";

function nested(levels: number, inner: unknown): unknown {
  let value = inner;
  for (let level = 0; level < levels; level += 1) value = level % 2 === 0 ? [value] : { next: value };
  return value;
}

describe("examples/minimal: a value with many lists and objects inside each other", { timeout: 60_000 }, () => {
  let kestrel: Kestrel;
  let dataDir = "";
  let base = "";
  let token = "";

  const send = async (
    method: string,
    path: string,
    body?: Json,
    signedIn = true,
  ): Promise<{ status: number; json: Json }> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(signedIn ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: boundaryCast<Json>(await response.json(), "json") };
  };
  const saved = async (method: string, path: string, body?: Json): Promise<Json> => {
    const { status, json } = await send(method, path, body);
    expect(status, `${method} ${path}: ${JSON.stringify(json).slice(0, 300)}`).toBe(200);
    return json;
  };

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-depth-");
    const loaded = await loadConfig(join(root, "kestrel.config.ts"));
    const modulesIn = loaded.modules.map((entry) => {
      const own = boundaryCast<Json>(entry.config, "host");
      if (
        entry.use === "@michaelthielemann/kestrel-persistence-sqlite" ||
        entry.use === "@michaelthielemann/kestrel-replication-sqlite"
      )
        return { ...entry, config: { ...own, file: join(dataDir, "kestrel.db") } };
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
      config,
      modules: await loadModules(root, config),
      pipelines: await loadPipelines(root, "pipelines"),
      root,
      logger: silentLogger,
    });
    base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
    token = String((await saved("POST", "/login", { username: "admin", password: "kestrel-demo" })).token);
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("is stored with 512 of them, read for editors and visitors, and its links are found, resolved and kept in the versions", async () => {
    const target = String((await saved("POST", "/pages", { title: "Target", slug: "target", status: "published" })).id);
    const seo = nested(JSON_DEPTH_LIMIT - 1, {
      type: "internal",
      collection: "pages",
      id: target,
      url: "https://deep.example",
    });
    const { id, updatedAt } = await saved("POST", "/pages", { title: "Deep", slug: "deep", status: "published", seo });
    const path = `/pages/${String(id)}`;

    expect((await saved("GET", `/admin${path}`)).seo).toEqual(seo);
    expect((await send("GET", path, undefined, false)).json.seo).toEqual(seo);
    expect(JSON.stringify((await saved("GET", "/admin/pages")).items)).toContain("https://deep.example");
    expect(JSON.stringify((await send("GET", "/site/deep", undefined, false)).json.seo)).toContain('"path":"/target"');
    expect(JSON.stringify(await saved("GET", `/admin/references/to/pages/${target}`))).toContain(String(id));
    await saved("POST", "/admin/references/rebuild");
    await saved("POST", "/admin/links/rebuild");

    const changed = await saved("PATCH", `${path}?expectedUpdatedAt=${String(updatedAt)}`, { title: "Deep 2" });
    expect(changed.seo).toEqual(seo);
    const versions = boundaryCast<{ items: { id: string }[] }>(
      await saved("GET", `/admin${path}/revisions`),
      "json",
    ).items;
    expect(
      boundaryCast<{ snapshot: Json }>(
        await saved("GET", `/admin${path}/revisions/${versions.at(-1)?.id ?? ""}`),
        "json",
      ).snapshot.seo,
    ).toEqual(seo);
    expect((await saved("POST", `/admin${path}/revisions/${versions.at(-1)?.id ?? ""}/restore`)).seo).toEqual(seo);
  });

  it("is refused with more of them, however many, in a new page and in a stored one, and changes nothing", async () => {
    const { id } = await saved("POST", "/pages", { title: "Flat", slug: "flat", status: "draft", seo: { title: "x" } });
    const path = `/pages/${String(id)}`;
    const page = await saved("GET", `/admin${path}`);
    for (const levels of [JSON_DEPTH_LIMIT + 1, 3_000, 100_000]) {
      const body = `{"title":"Deep","slug":"deeper","status":"draft","seo":${"[".repeat(levels)}${"]".repeat(levels)}}`;
      for (const [method, to] of [
        ["POST", "/pages"],
        ["PATCH", `${path}?expectedUpdatedAt=${String(page.updatedAt)}`],
      ] as const) {
        const response = await fetch(`${base}${to}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body,
        });
        const answer = boundaryCast<Json>(await response.json(), "json");
        expect([response.status, answer.error, answer.details], `${method} ${levels}`).toEqual([
          400,
          `content/default: the value of pages.seo was not stored: ${CAUSE}; take out the lists and objects that only wrap others, or spread the content over several entries`,
          { reason: "value-too-deep", field: "seo", limit: 512 },
        ]);
      }
    }
    expect(await saved("GET", `/admin${path}`)).toEqual(page);
  });

  const storeDeep = (id: unknown, levels: number): void => {
    const db = new DatabaseSync(join(dataDir, "kestrel.db"));
    db.prepare("UPDATE pages SET seo__de = ? WHERE id = ?").run(
      `${"[".repeat(levels)}${"]".repeat(levels)}`,
      String(id),
    );
    db.close();
  };

  it("names the entry and the field where a value stored before cannot be read, and an editor can replace it", async () => {
    const page = await saved("POST", "/pages", { title: "Old", slug: "old", status: "published" });
    const path = `/pages/${String(page.id)}`;
    storeDeep(page.id, 100_000);
    for (const to of [path, "/pages", "/site/old"]) {
      const { status, json } = await send("GET", to, undefined, false);
      expect([status, json.code, json.details], to).toEqual([
        500,
        "INTERNAL",
        { reason: "value-too-deep", type: "pages", id: page.id, field: "seo", limit: JSON_DEPTH_LIMIT },
      ]);
      expect(json.error, to).toMatch(
        new RegExp(`${String(page.id)}.*lists and objects|lists and objects.*${String(page.id)}`),
      );
      expect(json.error, to).toContain("; save the entry with another value");
    }
    for (const to of ["/admin/references/rebuild", "/admin/links/rebuild"]) await saved("POST", to);
    await saved("PATCH", `${path}?expectedUpdatedAt=${String(page.updatedAt)}`, { seo: { title: "New" } });
    expect((await send("GET", path, undefined, false)).json.seo).toEqual({ title: "New" });
  });

  it("lets an editor save the other fields of an entry with such a value, also when the save changes nothing", async () => {
    const page = await saved("POST", "/pages", { title: "Kept", slug: "kept", status: "draft" });
    const path = `/pages/${String(page.id)}`;
    storeDeep(page.id, 3_000);
    let { updatedAt } = page;
    for (const title of ["Kept", "Changed", "Changed"]) {
      const answer = await saved("PATCH", `${path}?expectedUpdatedAt=${String(updatedAt)}`, { title });
      expect(answer.title).toBe(title);
      ({ updatedAt } = answer);
    }
    expect(
      boundaryCast<{ items: unknown[] }>(await saved("GET", `/admin${path}/revisions`), "json").items,
    ).toHaveLength(3);
  });
});
