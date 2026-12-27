import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, definePipeline, type Kestrel, type RunResult } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const root = dirname(fileURLToPath(import.meta.url));
const GUARD = ["authn.requireUser", "authz.requireRole"];
const FAILING = "vertraulich";

let kestrel: Kestrel;
let dataDir: string;

async function run(
  pipeline: string,
  token: string | undefined,
  payload: Record<string, unknown> = {},
): Promise<RunResult> {
  return kestrel.run(pipeline, {
    trigger: { kind: "http", name: "test" },
    ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
    body: payload,
    payload,
  });
}

async function done<T>(pipeline: string, token: string | undefined, payload?: Record<string, unknown>): Promise<T> {
  const answer = await run(pipeline, token, payload);
  expect(answer.status, `${pipeline}: ${answer.error ?? ""}`).toBe(200);
  return boundaryCast<T>(answer.result, "json");
}

beforeAll(async () => {
  dataDir = tempDir("kestrel-minimal-delivery-status-");
  const loaded = await loadConfig(join(root, "kestrel.config.ts"));
  const config: KestrelConfigInput = {
    ...loaded,
    http: null,
    modules: loaded.modules.map((m) => {
      const own = boundaryCast<Record<string, unknown>>(m.config, "host");
      if (m.use === "@michaelthielemann/kestrel-persistence-sqlite")
        return { ...m, config: { ...own, file: ":memory:" } };
      if (m.use === "@michaelthielemann/kestrel-replication-sqlite")
        return { ...m, config: { ...own, file: join(dataDir, "replication.db") } };
      if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
        return { ...m, config: { ...own, root: join(dataDir, "blobs") } };
      if (m.use === "@michaelthielemann/kestrel-authz-roles")
        return {
          ...m,
          config: {
            ...own,
            roles: {
              ...boundaryCast<Record<string, string[]>>(own.roles, "host"),
              pageEditor: ["pages.*"],
              postEditor: ["posts.*"],
            },
          },
        };
      if (m.use === "@michaelthielemann/kestrel-delivery-static") {
        const reserved = boundaryCast<string[]>(own.reservedPaths, "host");
        return {
          ...m,
          config: {
            ...own,
            types: { ...boundaryCast<Record<string, unknown>>(own.types, "host"), posts: {} },
            reservedPaths: [...reserved, `/${FAILING}`],
          },
        };
      }
      if (m.use === "@michaelthielemann/kestrel-content-default") {
        const types = boundaryCast<Record<string, unknown>>(own.types, "host");
        return {
          ...m,
          config: {
            ...own,
            types: {
              ...types,
              posts: {
                kind: "multi",
                fields: {
                  slug: { type: "slug", required: true },
                  title: { type: "text" },
                  status: { type: "enum", options: ["draft", "published"] },
                },
              },
            },
          },
        };
      }
      return m;
    }),
  };
  const pipelines = await loadPipelines(root, "pipelines");
  pipelines.push(
    definePipeline({
      name: "createPost",
      steps: [...GUARD, "authz.require:posts.write", "content.create:posts", "delivery.publish:posts"],
    }),
    definePipeline({
      name: "postsDeliveryStatus",
      steps: [...GUARD, "authz.require:posts.manage", "delivery.readTypeStatus:posts"],
    }),
  );
  kestrel = await boot({ config, modules: await loadModules(root, config), pipelines, root, validateOutput: true });
  await kestrel.start();
});

afterAll(async () => {
  await kestrel.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("examples/minimal: who sees which entries of the delivery", () => {
  it("answers the entries of a type only to an account that may manage it, and the overview names none", async () => {
    const admin = await done<{ token: string }>("login", undefined, { username: "admin", password: "kestrel-demo" });
    const accounts: Record<string, string> = {};
    for (const role of ["pageEditor", "postEditor"]) {
      await done("createUser", admin.token, { username: role, password: "long-enough", roles: [role] });
      accounts[role] = (
        await done<{ token: string }>("login", undefined, { username: role, password: "long-enough" })
      ).token;
    }
    const post = await done<{ id: string }>("createPost", accounts.postEditor, {
      slug: FAILING,
      title: "Titel",
      status: "published",
    });

    expect(await done("postsDeliveryStatus", accounts.postEditor)).toMatchObject({
      failures: { total: 1, outputs: [{ type: "posts", docId: post.id, what: "render" }] },
    });
    const refused = await run("postsDeliveryStatus", accounts.pageEditor);
    expect([refused.status, refused.code]).toEqual([403, "FORBIDDEN"]);
    expect(JSON.stringify(refused)).not.toContain(post.id);

    const overview = await done<object>("deliveryOverview", accounts.pageEditor);
    expect(overview).toMatchObject({ failures: { total: 1 } });
    for (const name of [post.id, FAILING]) expect(JSON.stringify(overview)).not.toContain(name);
    expect(await done("pagesDeliveryStatus", accounts.pageEditor)).toEqual({
      failures: { total: 0, outputs: [] },
      withheld: { redirected: 0, gone: 0, outputs: [] },
      withoutText: { total: 0, outputs: [] },
    });
    expect((await run("postsDeliveryStatus", undefined)).status).toBe(401);
  });
});
