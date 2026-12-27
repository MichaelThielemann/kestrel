import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ModuleDefinition } from "@michaelthielemann/kestrel";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { findManyOf } from "@michaelthielemann/kestrel-contracts/testing/findMany";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import {
  bootMovedSite,
  staticAnswer,
  storedRules,
  type MovedSite,
  type MovedSiteOptions,
} from "./__fixtures__/movedSite.ts";

const PROCESS = fileURLToPath(new URL("./movedProcess.fixture.ts", import.meta.url));
const MANY = 300;
const PAGES_PER_ROUND = 5;

const running: MovedSite[] = [];
afterEach(async () => {
  for (const site of running.splice(0)) await site.kestrel.stop();
});

async function booted(options: MovedSiteOptions): Promise<MovedSite> {
  const site = await bootMovedSite(options);
  running.push(site);
  return site;
}

const answers = (dir: string, expected: Record<string, unknown>) =>
  Object.fromEntries(Object.keys(expected).map((path) => [path, staticAnswer(dir, path)]));
const until = (dir: string, expected: Record<string, unknown>) =>
  expect.poll(() => answers(dir, expected), { timeout: 10_000 }).toEqual(expected);
const LONGER_THAN_EVERY_WINDOW_MS = 500;
const settled = () => new Promise((resolve) => setTimeout(resolve, LONGER_THAN_EVERY_WINDOW_MS));
const untilItStays = async (dir: string, expected: Record<string, unknown>): Promise<void> => {
  await until(dir, expected);
  await settled();
  expect(answers(dir, expected)).toEqual(expected);
};
const page = (title: string) => ({ status: 200, title: `${title} – Kestrel` });
const to = (path: string) => ({ status: 301, to: path });
const gone = { status: 404 };

describe.each([
  ["direct", false],
  ["queue", true],
] as const)("a static host with redirects.json while a render at a new address fails (%s)", (_mode, queued) => {
  async function site(failing: Set<string>): Promise<{ dir: string; site: MovedSite }> {
    const dir = tempDir("kestrel-redirect-after-");
    return { dir, site: await booted({ dir, queued, failing }) };
  }

  it("keeps the old address of a page until the new one is delivered", async () => {
    const failing = new Set(["/new"]);
    const { dir, site: running } = await site(failing);
    const id = await running.create("old");
    await until(dir, { "/old": page("old") });
    await running.run("updatePage", { id, payload: { slug: "new" } });
    await settled();
    expect(staticAnswer(dir, "/old")).toEqual(page("old"));
    expect(staticAnswer(dir, "/new")).toEqual(gone);
    expect(await running.run("renderRedirects")).toEqual([]);
    expect(await running.run("listAutoRedirects")).toMatchObject([
      { from: "/old", to: "/new", waiting: "still-answered" },
    ]);
    expect(
      (await running.kestrel.run("resolvePage", { trigger: { kind: "http", name: "test" }, params: { path: "old" } }))
        .result,
    ).toEqual({ redirect: { to: "/new", status: 301, maxAge: 3600 } });

    failing.clear();
    await running.run("publishPage", { payload: { id } });
    await until(dir, { "/old": to("/new"), "/new": page("old") });
    expect(await running.run("renderRedirects")).toMatchObject([{ from: "/old", target: "/new" }]);
    const [delivered] = await running.run<Array<Record<string, unknown>>>("listAutoRedirects");
    expect(delivered).toMatchObject({ from: "/old", to: "/new" });
    expect(Object.keys(delivered ?? {}).sort()).toEqual(["docId", "from", "locale", "seq", "to", "type"]);

    failing.add("/newest");
    await running.run("updatePage", { id, payload: { slug: "newest" } });
    await settled();
    expect(staticAnswer(dir, "/old")).toEqual(to("/new"));
    expect(await running.run("listAutoRedirects")).toMatchObject([
      { from: "/new", to: "/newest", waiting: "still-answered" },
      { from: "/old", to: "/newest", leadsTo: "/new" },
    ]);
  });

  it("redirects the subpages that are delivered and keeps the one that is not", async () => {
    const failing = new Set(["/new/b"]);
    const { dir, site: running } = await site(failing);
    const parent = await running.create("old");
    await running.create("a", { parent });
    const b = await running.create("b", { parent });
    await until(dir, { "/old": page("old"), "/old/a": page("a"), "/old/b": page("b") });
    await running.run("updatePage", { id: parent, payload: { slug: "new" } });
    await until(dir, {
      "/old": to("/new"),
      "/old/a": to("/new/a"),
      "/old/b": page("b"),
      "/new/a": page("a"),
      "/new/b": gone,
    });
    await settled();
    expect(staticAnswer(dir, "/old/b")).toEqual(page("b"));

    failing.clear();
    await running.run("publishPage", { payload: { id: b } });
    await until(dir, { "/old/b": to("/new/b"), "/new/b": page("b") });
  });

  it("leads to the address a page that moved twice is still delivered at", async () => {
    const failing = new Set(["/c2", "/c3"]);
    const { dir, site: running } = await site(failing);
    const id = await running.create("c1");
    await until(dir, { "/c1": page("c1") });
    await running.run("updatePage", { id, payload: { slug: "c2" } });
    await running.run("updatePage", { id, payload: { slug: "c3" } });
    await untilItStays(dir, { "/c1": page("c1"), "/c2": to("/c1"), "/c3": gone });

    failing.clear();
    await running.run("publishPage", { payload: { id } });
    await until(dir, { "/c1": to("/c3"), "/c2": to("/c3"), "/c3": page("c1") });
  });

  it("leads the first address to the second while the render at the third fails", async () => {
    const failing = new Set(["/c3"]);
    const { dir, site: running } = await site(failing);
    const id = await running.create("c1");
    await until(dir, { "/c1": page("c1") });
    await running.run("updatePage", { id, payload: { slug: "c2" } });
    await until(dir, { "/c1": to("/c2"), "/c2": page("c1") });
    await running.run("updatePage", { id, payload: { slug: "c3" } });
    await untilItStays(dir, { "/c1": to("/c2"), "/c2": page("c1"), "/c3": gone });

    failing.clear();
    await running.run("publishPage", { payload: { id } });
    await until(dir, { "/c1": to("/c3"), "/c2": to("/c3"), "/c3": page("c1") });
  });

  it("serves a page that moved back at its first address", async () => {
    const failing = new Set(["/d1", "/d2"]);
    const { dir, site: running } = await site(failing);
    failing.clear();
    const id = await running.create("d1");
    await until(dir, { "/d1": page("d1") });
    failing.add("/d1").add("/d2");
    await running.run("updatePage", { id, payload: { slug: "d2" } });
    await running.run("updatePage", { id, payload: { slug: "d1" } });
    await until(dir, { "/d1": page("d1"), "/d2": to("/d1") });
  });

  it("serves a new page at the address another one left, and says that the other one is no longer delivered there", async () => {
    const failing = new Set(["/e2"]);
    const { dir, site: running } = await site(failing);
    const moved = await running.create("e1", { title: "first" });
    await until(dir, { "/e1": page("first") });
    await running.run("updatePage", { id: moved, payload: { slug: "e2" } });
    await expect
      .poll(() => running.run("pageStatus", { id: moved }), { timeout: 10_000 })
      .toMatchObject([{ state: "error", path: "/e1", failedPath: "/e2" }]);
    const taken = await running.create("e1", { title: "second" });
    await until(dir, { "/e1": page("second") });
    await expect
      .poll(() => running.run("pageStatus", { id: moved }), { timeout: 10_000 })
      .toMatchObject([{ state: "error", path: null, failedPath: "/e2" }]);
    await running.run("publishPage", { payload: { id: moved } });
    expect(await running.run("pageStatus", { id: moved })).toMatchObject([
      { state: "error", path: null, failedPath: "/e2" },
    ]);
    await expect
      .poll(() => running.run("pageStatus", { id: taken }), { timeout: 10_000 })
      .toMatchObject([{ state: "live", path: "/e1" }]);

    failing.clear();
    await running.run("publishPage", { payload: { id: moved } });
    await until(dir, { "/e1": page("second"), "/e2": page("first") });
    await settled();
    expect(storedRules(dir)).toEqual([]);
    expect(staticAnswer(dir, "/e1")).toEqual(page("second"));
  });

  it("tells the languages of a page apart", async () => {
    const failing = new Set(["/en/new"]);
    const dir = tempDir("kestrel-redirect-after-");
    const running = await booted({ dir, queued, failing, locales: ["de", "en"] });
    const id = await running.create("alt");
    await running.run("updatePage", { id, locale: "en", payload: { slug: "old", title: "old", status: "published" } });
    await until(dir, { "/alt": page("alt"), "/en/old": page("old") });
    await running.run("updatePage", { id, locale: "de", payload: { slug: "neu" } });
    await running.run("updatePage", { id, locale: "en", payload: { slug: "new" } });
    await until(dir, { "/alt": to("/neu"), "/neu": page("alt"), "/en/old": page("old"), "/en/new": gone });
    await settled();
    expect(staticAnswer(dir, "/en/old")).toEqual(page("old"));

    failing.clear();
    await running.run("publishPage", { payload: { id } });
    await until(dir, { "/alt": to("/neu"), "/en/old": to("/en/new"), "/en/new": page("old") });
  });

  it("applies the rule of an editor on the old address at once", async () => {
    const failing = new Set(["/new"]);
    const { dir, site: running } = await site(failing);
    const id = await running.create("old");
    await running.create("other");
    await until(dir, { "/old": page("old"), "/other": page("other") });
    await running.run("updatePage", { id, payload: { slug: "new" } });
    await running.run("setRedirects", { payload: { rules: [{ from: "/old", to: "/other" }] } });
    expect(staticAnswer(dir, "/old")).toEqual(to("/other"));
    await settled();
    expect(storedRules(dir)).toMatchObject([{ from: "/old", target: "/other" }]);

    failing.clear();
    await running.run("publishPage", { payload: { id } });
    await until(dir, { "/new": page("old") });
    await settled();
    expect(staticAnswer(dir, "/old")).toEqual(to("/other"));
  });

  async function killedWhileMoving(at: "render" | "delivered"): Promise<{ dir: string; id: string }> {
    const dir = tempDir("kestrel-redirect-after-crash-");
    const first = await booted({ dir, queued });
    const id = await first.create("old");
    await until(dir, { "/old": page("old") });
    await settled();
    await first.kestrel.stop();
    running.splice(0);

    const child = spawn(process.execPath, ["--no-warnings", PROCESS, dir, queued ? "queue" : "direct", id, "new", at], {
      stdio: "inherit",
    });
    const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (_code, ended) => resolve(ended));
    });
    expect(signal).toBe("SIGKILL");
    return { dir, id };
  }

  it("has the redirect after a restart when the process ended between the render and the news of it", async () => {
    const { dir } = await killedWhileMoving("delivered");
    expect([staticAnswer(dir, "/old"), staticAnswer(dir, "/new")]).toEqual([gone, page("old")]);
    await booted({ dir, queued });
    await until(dir, { "/old": to("/new"), "/new": page("old") });
  }, 30_000);

  it("has the redirect after a restart when the process ended between the move and the render", async () => {
    const { dir, id } = await killedWhileMoving("render");
    expect(staticAnswer(dir, "/old")).toEqual(page("old"));

    const restarted = await booted({ dir, queued });
    await restarted.run("resumePaths");
    await restarted.run("publishPage", { payload: { id } });
    await until(dir, { "/old": to("/new"), "/new": page("old") });
  }, 30_000);

  it("writes redirects.json a few times and complete when many pages move at once", async () => {
    const dir = tempDir("kestrel-redirect-after-many-");
    const delayMs = 300;
    const many = await booted({ dir, queued, delayMs });
    const parent = await many.create("old");
    for (let i = 1; i < MANY; i++) await many.create(`p${i}`, { parent });
    await expect.poll(() => staticAnswer(dir, `/old/p${MANY - 1}`), { timeout: 120_000 }).toEqual(page(`p${MANY - 1}`));
    await settled();
    const before = many.writes();
    const movedAt = performance.now();
    await many.run("updatePage", { id: parent, payload: { slug: "new" } });
    await expect.poll(() => storedRules(dir)?.length, { timeout: 120_000, interval: 200 }).toBe(MANY);
    expect(new Set(storedRules(dir)?.map(({ from, target }) => `${from} ${target}`))).toEqual(
      new Set([`/old /new`, ...Array.from({ length: MANY - 1 }, (_, i) => `/old/p${i + 1} /new/p${i + 1}`)]),
    );
    const written = many.writes() - before;
    const windows = Math.ceil((performance.now() - movedAt) / delayMs);
    const forTheMoveItself = 2;
    expect(written).toBeLessThanOrEqual(Math.min(windows, MANY / PAGES_PER_ROUND) + forTheMoveItself);
  }, 240_000);
});

function withUnreadableStatus(broken: { now: boolean }): ModuleDefinition {
  return {
    ...persistenceModule,
    async setup(config, deps) {
      const store = boundaryCast<Persistence>(await persistenceModule.setup(config, deps), "host");
      const findMany = findManyOf(async (collection, filter, options) =>
        broken.now && collection === "delivery_publish_status"
          ? err(failure("TRANSIENT", "the disk does not answer"))
          : store.findMany(collection, filter, options),
      );
      return { ...store, findMany };
    },
  };
}

describe("the steps that answer the redirects", () => {
  it("leave redirects.json as it is and say so when the delivery cannot say where the pages are served", async () => {
    const dir = tempDir("kestrel-redirect-after-unread-");
    const broken = { now: false };
    const errors: Array<{ message: string; data?: Record<string, unknown> | undefined }> = [];
    const site = await booted({
      dir,
      queued: false,
      modules: { persistence: withUnreadableStatus(broken) },
      logger: { step: () => {}, info: () => {}, error: (message, data) => void errors.push({ message, data }) },
    });
    const id = await site.create("old");
    await site.run("updatePage", { id, payload: { slug: "new" } });
    await until(dir, { "/old": to("/new") });
    const before = storedRules(dir);
    broken.now = true;
    for (const [pipeline, payload] of [
      ["refreshRedirects", {}],
      ["setRedirects", { rules: [{ from: "/a", to: "/b" }] }],
      ["renderRedirects", {}],
    ] as const) {
      const refused = await site.attempt(pipeline, { payload });
      expect(refused.status, pipeline).toBe(503);
      expect(refused.error, pipeline).toMatch(
        /could not find out which automatic redirects lead to a delivered page, so redirects\.json is neither written nor answered: .*the disk does not answer/,
      );
    }
    expect(storedRules(dir)).toEqual(before);
    expect(errors.filter(({ data }) => typeof data?.hint === "string").length).toBeGreaterThan(0);
    broken.now = false;
    await site.run("refreshRedirects");
    expect(storedRules(dir)).toMatchObject([
      { from: "/a", target: "/b" },
      { from: "/old", target: "/new" },
    ]);
  });

  it("list every automatic redirect at once when no pipeline asks the delivery", async () => {
    const dir = tempDir("kestrel-redirect-after-unasked-");
    const site = await booted({ dir, queued: false, asking: false, failing: new Set(["/new"]) });
    const id = await site.create("old");
    await site.run("updatePage", { id, payload: { slug: "new" } });
    await until(dir, { "/old": to("/new"), "/new": gone });
    expect(site.kestrel.warnings.filter(({ code }) => code === "module-warning")).toMatchObject([
      { module: "redirects/default", check: "redirects-before-delivery" },
    ]);
  });
});
