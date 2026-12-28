import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { boot, silentLogger, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import content from "@michaelthielemann/kestrel-content-default";
import linksModule from "@michaelthielemann/kestrel-links-default";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { withStandingWalk } from "./__fixtures__/standingContent.ts";

const MANY = 600;
const running: Kestrel[] = [];
let missing: Server;
let origin = "";
let open = (): void => {};

beforeAll(async () => {
  missing = createServer((_request, response) => response.writeHead(404).end());
  await new Promise<void>((resolve) => missing.listen(0, "127.0.0.1", resolve));
  const address = missing.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");
  origin = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise((resolve) => missing.close(resolve)));
afterEach(async () => {
  open();
  for (const kestrel of running.splice(0)) await kestrel.stop();
});

async function booted(file: string, links: ModuleDefinition = linksModule): Promise<Kestrel> {
  const kestrel = await boot({
    config: {
      http: null,
      triggers: [],
      modules: [
        { use: "store", config: { file } },
        { use: "content", config: { types: { posts: { kind: "multi", fields: { title: "text", source: "text" } } } } },
        { use: "links", config: { allowPrivate: true, recheckAfterSeconds: 60 } },
      ],
    },
    modules: { store: persistence, content, links },
    pipelines: [
      definePipeline({ name: "create", steps: [{ atomic: ["content.create:posts", "links.extract:posts"] }] }),
      definePipeline({ name: "update", steps: [{ atomic: ["content.update:posts", "links.extract:posts"] }] }),
      definePipeline({ name: "remove", steps: [{ atomic: ["content.remove:posts", "links.unextract:posts"] }] }),
      definePipeline({ name: "forget", steps: ["content.remove:posts"] }),
      definePipeline({ name: "check", steps: ["links.check"] }),
      definePipeline({ name: "report", steps: ["links.report"] }),
      definePipeline({ name: "rebuild", steps: ["links.rebuild"] }),
    ],
    logger: silentLogger,
  });
  running.push(kestrel);
  return kestrel;
}

async function done<T>(
  kestrel: Kestrel,
  name: string,
  params: Record<string, string> = {},
  payload: Record<string, unknown> = {},
): Promise<T> {
  const answer = await kestrel.run(name, { trigger: { kind: "http", name }, params, payload, body: payload });
  expect(answer.status, `${name}: ${answer.error ?? ""}`).toBe(200);
  return boundaryCast<T>(answer.result, "json");
}

const create = async (kestrel: Kestrel, name: string): Promise<string> =>
  (await done<{ id: string }>(kestrel, "create", {}, { title: name, source: `${origin}/${name}` })).id;
const broken = async (kestrel: Kestrel): Promise<string[]> =>
  (await done<Array<{ url: string }>>(kestrel, "report")).map(({ url }) => url.slice(origin.length + 1)).sort();

describe("links.rebuild beside the server", () => {
  it("leaves the report of broken links complete while it runs, and with the results of the last check afterwards", async () => {
    const kestrel = await booted(join(tempDir("kestrel-links-"), "site.db"));
    for (let i = 0; i < MANY; i++) await create(kestrel, `post-${i}`);
    await done(kestrel, "check");
    const before = await broken(kestrel);
    expect(before).toHaveLength(MANY);

    let isDone = false;
    const rebuilding = done(kestrel, "rebuild").finally(() => {
      isDone = true;
    });
    const seen: number[] = [];
    while (!isDone) {
      seen.push((await broken(kestrel)).length);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await rebuilding).toEqual({ documents: MANY, entries: MANY });
    expect(seen.length).toBeGreaterThan(1);
    expect([...new Set(seen)]).toEqual([MANY]);
    expect(await broken(kestrel)).toEqual(before);
  });

  it.each(["before", "after"] as const)(
    "keeps what a save writes meanwhile, when it commits %s the entries are read, and drops the rows of a missing entry",
    async (moment) => {
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      let reached = (): void => {};
      const standing = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const kestrel = await booted(
        join(tempDir("kestrel-links-"), "site.db"),
        withStandingWalk(linksModule, { type: "posts", moment, opened, reached }),
      );
      const changed = await create(kestrel, "changed");
      const removed = await create(kestrel, "removed");
      const forgotten = await create(kestrel, "forgotten");
      await create(kestrel, "kept");
      await done(kestrel, "forget", { id: forgotten });

      const rebuilding = done(kestrel, "rebuild");
      await standing;
      await done(kestrel, "update", { id: changed }, { source: `${origin}/changed-now` });
      await done(kestrel, "remove", { id: removed });
      await create(kestrel, "added");
      open();
      await rebuilding;
      await done(kestrel, "check");
      expect(await broken(kestrel)).toEqual(["added", "changed-now", "kept"]);
    },
  );
});
