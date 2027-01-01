import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { boot, definePipeline, silentLogger, type Kestrel } from "@michaelthielemann/kestrel";
import content from "@michaelthielemann/kestrel-content-default";
import events from "@michaelthielemann/kestrel-events-inmemory";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import site from "./module.ts";
import { modelOf } from "./__fixtures__/mounted.ts";

const running: Kestrel[] = [];
afterEach(async () => {
  for (const kestrel of running.splice(0)) await kestrel.stop();
});

async function served(file: string, reservedPaths: string[]): Promise<string> {
  const kestrel = await boot({
    config: {
      http: { port: 0, host: "127.0.0.1" },
      modules: [
        { use: "store", config: { file, allowConcurrentProcesses: true } },
        { use: "events", config: {} },
        { use: "content", config: { ...modelOf(["de", "en"]) } },
        { use: "site", config: { routes: { posts: { liveWhen: { status: "published" } } }, reservedPaths } },
      ],
      triggers: [{ http: "POST /posts", pipeline: "createPost" }],
    },
    modules: { store: persistence, events, content, site },
    pipelines: [
      definePipeline({
        name: "createPost",
        steps: [{ atomic: ["content.create:posts", "site.indexPath:posts"] }, "site.announcePaths"],
      }),
    ],
    logger: silentLogger,
  });
  running.push(kestrel);
  return `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
}

it("answers a save that would store an address by other routes with 503, the reason and when to come back, and stores one without", async () => {
  const file = join(tempDir("kestrel-other-routes-http-"), "site.db");
  const earlier = await served(file, []);
  await served(file, ["/api"]);
  const create = (fields: Record<string, unknown>): Promise<Response> =>
    fetch(`${earlier}/posts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "A", status: "draft", ...fields }),
    });
  const refused = await create({ slug: "a" });
  expect(refused.status).toBe(503);
  expect(refused.headers.get("retry-after")).toBe("60");
  expect(await refused.json()).toMatchObject({
    code: "TRANSIENT",
    retryable: true,
    details: { reason: "site-routes-differ", retryAfterSeconds: 60 },
  });
  expect((await create({})).status).toBe(200);
});
