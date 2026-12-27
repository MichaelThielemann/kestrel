import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ModuleDefinition } from "@michaelthielemann/kestrel";
import siteModule from "@michaelthielemann/kestrel-site-default";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createBuildLock } from "../../packages/site-default/buildLock.ts";
import { META, META_SCHEMA } from "../../packages/site-default/table.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { bootMovedSite, staticAnswer, type MovedSite } from "./__fixtures__/movedSite.ts";

const PROCESS = fileURLToPath(new URL("./sharedProcess.fixture.ts", import.meta.url));
const PAGES = 100;

const running: MovedSite[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const site of running.splice(0)) await site.kestrel.stop();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null) continue;
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.send("stop");
    await ended;
  }
});

type Ask = (
  pipeline: string,
  input: { id?: string; payload?: Record<string, unknown> },
) => Promise<{ status: number; error?: string | undefined }>;

async function otherProcess(dir: string, mode: string): Promise<Ask> {
  const child = spawn(process.execPath, ["--no-warnings", PROCESS, dir, mode], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  children.push(child);
  const open = new Map<number, (answer: { status: number; error?: string }) => void>();
  let next = 0;
  await new Promise<void>((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`the second process ended with ${code}`)));
    child.on("message", (message: "ready" | { id: number; status: number; error?: string }) => {
      if (message === "ready") resolve();
      else open.get(message.id)?.(message);
    });
  });
  return (pipeline, input) =>
    new Promise((resolve) => {
      const id = next++;
      open.set(id, resolve);
      child.send({ id, pipeline, input });
    });
}

async function saved(
  ask: Ask,
  pipeline: string,
  input: { id: string; payload: Record<string, unknown> },
): Promise<void> {
  let answer = await ask(pipeline, input);
  for (let tries = 0; answer.status === 503 && tries < 80; tries++) {
    await pause(25);
    answer = await ask(pipeline, input);
  }
  if (answer.status !== 200) throw new Error(`${pipeline} answered ${answer.status}: ${answer.error}`);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const file = (dir: string, path: string): boolean => existsSync(join(dir, "blobs", path, "index.html"));

describe.each([
  ["direct", false],
  ["queue", true],
] as const)("two processes on one database (%s)", (mode, queued) => {
  it(`keeps every page delivered while both rename ${PAGES} of them`, { timeout: 120_000 }, async () => {
    const dir = tempDir("kestrel-two-processes-");
    const site = await bootMovedSite({ dir, queued, shared: true });
    running.push(site);
    const ids: string[] = [];
    for (let i = 0; i < PAGES; i++) ids.push(await site.create(`p${i}`));
    const parent = await site.create("section");
    await site.create("below", { parent });
    await expect
      .poll(() => [...ids.map((_, i) => `/p${i}`), "/section/below"].filter((path) => !file(dir, path)), {
        timeout: 30_000,
      })
      .toEqual([]);
    const here: Ask = async (pipeline, input) => site.attempt(pipeline, input);
    const there = await otherProcess(dir, mode);

    await Promise.all(
      [here, there].map(async (ask, at) => {
        for (let i = at; i < PAGES; i += 2) {
          await saved(ask, "updatePage", { id: ids[i] ?? "", payload: { slug: `q${i}` } });
          await pause((i % 7) * 10);
        }
      }),
    );
    await saved(here, "updatePage", { id: parent, payload: { slug: "chapter" } });

    const wrong = () => [
      ...ids.flatMap((_, i) => [
        ...(file(dir, `/q${i}`) ? [] : [`/q${i} has no file`]),
        ...(file(dir, `/p${i}`) ? [`/p${i} is still delivered`] : []),
      ]),
      ...(file(dir, "/chapter/below") ? [] : ["/chapter/below has no file"]),
    ];
    await expect.poll(wrong, { timeout: 30_000, interval: 250 }).toEqual([]);
    await pause(1_000);
    expect(wrong()).toEqual([]);
  });
});

function interrupted(
  meanwhile: () => Promise<void>,
  unaddressed: () => boolean = () => false,
  due?: () => boolean,
): ModuleDefinition {
  let pending = true;
  const isDue = due ?? (() => pending && !(pending = false));
  return {
    ...siteModule,
    async setup(config, deps) {
      const site = boundaryCast<Site & { pathsCurrent?: () => Promise<unknown> }>(
        await siteModule.setup(boundaryCast(config, "host"), deps),
        "host",
      );
      const { pathsCurrent } = site;
      const first = async (): Promise<void> => {
        if (isDue()) await meanwhile();
      };
      const resolveLinks: Site["resolveLinks"] = async (type, document, options) => {
        if (pathsCurrent === undefined) await first();
        return site.resolveLinks(type, document, options);
      };
      return {
        ...site,
        ...(pathsCurrent === undefined ? {} : { pathsCurrent: async () => (await first(), pathsCurrent()) }),
        resolveLinks,
        pathOf: (...args: Parameters<Site["pathOf"]>) => (unaddressed() ? null : site.pathOf(...args)),
      };
    },
  };
}

describe("a render of one process that another one saves into", () => {
  async function pair(meanwhile: (saving: MovedSite, id: string) => Promise<void>, unaddressed?: () => boolean) {
    const dir = tempDir("kestrel-two-processes-");
    const saving = await bootMovedSite({ dir, queued: false, shared: true });
    running.push(saving);
    const id = await saving.create("old");
    await expect.poll(() => file(dir, "/old")).toBe(true);
    const publishing = await bootMovedSite({
      dir,
      queued: false,
      shared: true,
      modules: { site: interrupted(() => meanwhile(saving, id), unaddressed) },
    });
    running.push(publishing);
    return { dir, id, publishing };
  }

  it("removes no file of a page that has an address again by the time it is stored", async () => {
    const { dir, id, publishing } = await pair(
      async (saving, page) => void (await saving.run("saveOnly", { id: page, payload: { slug: "new" } })),
    );
    await publishing.run("updatePage", { id, payload: { title: "again" } });
    expect([file(dir, "/old"), file(dir, "/new")]).not.toEqual([false, false]);
    await expect.poll(() => [file(dir, "/old"), file(dir, "/new")], { timeout: 10_000 }).toEqual([false, true]);
  });

  it("takes a page that has no address offline", async () => {
    let gone = false;
    const { dir, id, publishing } = await pair(
      async () => {},
      () => gone,
    );
    gone = true;
    await publishing.run("updatePage", { id, payload: { title: "again" } });
    expect(file(dir, "/old")).toBe(false);
  });
});

describe("while another process replaces the stored paths", () => {
  async function locked() {
    const dir = tempDir("kestrel-two-processes-");
    const other = createPersistenceSqlite({ file: join(dir, "site.db") });
    await other.ensureCollection(META, META_SCHEMA);
    const rebuild = createBuildLock(other);
    let armed = false;
    let taken = false;
    const take = async () => {
      await rebuild.acquire(() => {});
      taken = true;
    };
    const site = await bootMovedSite({
      dir,
      queued: false,
      shared: true,
      retrySeconds: 1,
      modules: {
        site: interrupted(
          take,
          () => false,
          () => armed && !(armed = false),
        ),
      },
    });
    running.push(site);
    return { dir, site, other, rebuild, take, arm: () => void (armed = true), taken: () => taken };
  }
  const title = (dir: string, path: string) => staticAnswer(dir, path).title;

  it("delivers nothing and tries again once the paths are stored", async () => {
    const { dir, site, other, rebuild, arm, taken } = await locked();
    const target = await site.create("target");
    await site.create("linking", { title: `kestrel:pages:${target}` });
    const linked = () => title(dir, "/linking");
    await expect.poll(linked).toBe("/target – Kestrel");

    arm();
    await site.run("updatePage", { id: target, payload: { slug: "renamed" } });
    await expect.poll(taken).toBe(true);
    const refused = await site.attempt("publishAllPages");
    expect([refused.status, refused.error]).toEqual([
      503,
      expect.stringContaining("the stored paths are being replaced"),
    ]);
    await pause(1_500);
    expect([linked(), file(dir, "/target"), file(dir, "/renamed")]).toEqual(["/target – Kestrel", true, false]);

    await rebuild.release();
    await expect
      .poll(() => [linked(), file(dir, "/target"), file(dir, "/renamed")], { timeout: 15_000 })
      .toEqual(["/renamed – Kestrel", false, true]);
    other.close();
  });

  it.each([
    [
      "an edit of a delivered page",
      "edited",
      async (site: MovedSite) => ({ id: await site.create("edited"), write: "updatePage" }),
    ],
    ["a page that was never delivered", "fresh", async () => ({ id: undefined, write: "createPage" })],
  ])("delivers %s afterwards, which the publish of its save could not", async (_what, slug, prepared) => {
    const { dir, site, other, rebuild, arm, taken } = await locked();
    const { id, write } = await prepared(site);
    if (id !== undefined) await expect.poll(() => title(dir, `/${slug}`)).toBe(`${slug} – Kestrel`);

    arm();
    await site.attempt(write, {
      ...(id === undefined ? {} : { id }),
      payload: { slug, title: "after", status: "published" },
    });
    await expect.poll(taken).toBe(true);
    await pause(300);
    expect(title(dir, `/${slug}`)).not.toBe("after – Kestrel");

    await rebuild.release();
    await expect.poll(() => title(dir, `/${slug}`), { timeout: 15_000 }).toBe("after – Kestrel");
    other.close();
  });

  it(
    "counts no attempt against a page while it only waits, so it is delivered after any length of wait",
    { timeout: 60_000 },
    async () => {
      const { dir, site, other, rebuild, arm, taken } = await locked();
      const id = await site.create("patient");
      await expect.poll(() => title(dir, "/patient")).toBe("patient – Kestrel");

      arm();
      await site.attempt("updatePage", { id, payload: { title: "after" } });
      await expect.poll(taken).toBe(true);
      await expect
        .poll(async () => JSON.stringify(await site.run("pageStatus", { id })), { timeout: 5_000 })
        .toContain("paths-replaced");
      await pause(8_000);
      const status = JSON.stringify(await site.run("pageStatus", { id }));
      expect(status).toContain("the render goes on by itself");

      await rebuild.release();
      await expect.poll(() => title(dir, "/patient"), { timeout: 15_000 }).toBe("after – Kestrel");
      other.close();
    },
  );

  it("answers a read of a page with the links it has", async () => {
    const { site, other, rebuild, take } = await locked();
    const target = await site.create("target");
    await site.create("linking", { title: `kestrel:pages:${target}` });
    await take();
    const read = await site.kestrel.run("readLinked", {
      trigger: { kind: "http", name: "test" },
      params: { path: "linking" },
    });
    expect([read.status, read.result]).toMatchObject([200, { title: "/target" }]);
    await rebuild.release();
    other.close();
  });

  it("delivers again when a process that starts takes over from one that died with the lock", async () => {
    const { dir, site, other, take } = await locked();
    await site.create("kept");
    await expect.poll(() => title(dir, "/kept")).toBe("kept – Kestrel");
    await take();
    other.close();

    const refused = await site.attempt("publishAllPages");
    expect(refused.status).toBe(503);
    await pause(6_000);
    expect((await site.attempt("publishAllPages")).status).toBe(503);
    expect(
      (await site.kestrel.run("readLinked", { trigger: { kind: "http", name: "test" }, params: { path: "kept" } }))
        .status,
    ).toBe(200);

    running.push(await bootMovedSite({ dir, queued: false, shared: true }));
    await expect.poll(async () => (await site.attempt("publishAllPages")).status, { timeout: 15_000 }).toBe(200);
    expect(title(dir, "/kept")).toBe("kept – Kestrel");
  });
});
