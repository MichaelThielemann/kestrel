import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import {
  bootMovedSite,
  letTimePass,
  linksOf,
  staticAnswer,
  type MovedSite,
  type MovedSiteOptions,
} from "./__fixtures__/movedSite.ts";

const PROCESS = fileURLToPath(new URL("./movedProcess.fixture.ts", import.meta.url));

const running: MovedSite[] = [];
afterEach(async () => {
  for (const site of running.splice(0)) await site.kestrel.stop();
});

const linkTo = (...ids: string[]) => ({ body: ids.map((id) => `<a href="kestrel:pages:${id}">there</a>`).join(" ") });
const LONGER_THAN_EVERY_WINDOW_MS = 500;
const LONGER_THAN_A_CLAIM_MS = 600_000;
const settled = () => new Promise((resolve) => setTimeout(resolve, LONGER_THAN_EVERY_WINDOW_MS));

describe.each([
  ["direct", false],
  ["queue", true],
] as const)("the links of the stored files while a render at a new address fails (%s)", (_mode, queued) => {
  async function site(
    options: Partial<MovedSiteOptions> = {},
  ): Promise<{ dir: string; site: MovedSite; leads: (links: Record<string, string[]>) => Promise<void> }> {
    const dir = options.dir ?? tempDir("kestrel-links-after-");
    const booted = await bootMovedSite({ dir, queued, ...options });
    running.push(booted);
    return {
      dir,
      site: booted,
      leads: (links) =>
        expect
          .poll(() => Object.fromEntries(Object.keys(links).map((path) => [path, linksOf(dir, path)])), {
            timeout: 10_000,
          })
          .toEqual(links),
    };
  }

  it("lead to the old address until the page is delivered at the new one", async () => {
    const failing = new Set(["/new"]);
    const { dir, site: running, leads } = await site({ failing });
    const id = await running.create("old");
    await running.create("linking", linkTo(id));
    await leads({ "/linking": ["/old"] });
    await running.run("updatePage", { id, payload: { slug: "new" } });
    await settled();
    expect(linksOf(dir, "/linking")).toEqual(["/old"]);
    expect(staticAnswer(dir, "/old").status).toBe(200);
    await running.run("updatePage", { id, payload: { title: "renamed" } });
    await settled();
    expect(linksOf(dir, "/linking")).toEqual(["/old"]);

    failing.clear();
    await running.run("publishPage", { payload: { id } });
    await leads({ "/linking": ["/new"] });
    expect(staticAnswer(dir, "/new").status).toBe(200);
  });

  it("follow each subpage of a moved page on its own", async () => {
    const failing = new Set(["/new/b"]);
    const { dir, site: running, leads } = await site({ failing });
    const parent = await running.create("old");
    const a = await running.create("a", { parent });
    const b = await running.create("b", { parent });
    await running.create("to-a", linkTo(a));
    await running.create("to-b", linkTo(b));
    await leads({ "/to-a": ["/old/a"], "/to-b": ["/old/b"] });
    await running.run("updatePage", { id: parent, payload: { slug: "new" } });
    await leads({ "/to-a": ["/new/a"], "/to-b": ["/old/b"] });
    await settled();
    expect(linksOf(dir, "/to-b")).toEqual(["/old/b"]);

    failing.clear();
    await running.run("publishPage", { payload: { id: b } });
    await leads({ "/to-a": ["/new/a"], "/to-b": ["/new/b"] });
  });

  it("no longer lead to the old address once another page is delivered there", async () => {
    const { dir, site: running, leads } = await site({ failing: new Set(["/new"]) });
    const id = await running.create("old");
    await running.create("linking", linkTo(id));
    await leads({ "/linking": ["/old"] });
    await running.run("updatePage", { id, payload: { slug: "new" } });
    await settled();
    expect(linksOf(dir, "/linking")).toEqual(["/old"]);
    await running.create("old", { title: "second" });
    await leads({ "/linking": ["/new"] });
  });

  it("lead nowhere at once when the page is taken offline", async () => {
    const failing = new Set(["/new"]);
    const { site: running, leads } = await site({ failing });
    const id = await running.create("old");
    await running.create("linking", linkTo(id));
    await leads({ "/linking": ["/old"] });
    await running.run("updatePage", { id, payload: { slug: "new" } });
    await running.run("updatePage", { id, payload: { status: "draft" } });
    await leads({ "/linking": ["#"] });
  });

  it.each(["render", "linking"])(
    "lead to the new address after a restart when the process ended during the %s",
    async (at) => {
      const first = await site();
      const id = await first.site.create("old");
      await first.site.create("linking", linkTo(id));
      await first.leads({ "/linking": ["/old"] });
      await settled();
      await first.site.kestrel.stop();
      running.splice(0);

      const child = spawn(
        process.execPath,
        ["--no-warnings", PROCESS, first.dir, queued ? "queue" : "direct", id, "new", at],
        { stdio: "inherit" },
      );
      const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (_code, ended) => resolve(ended));
      });
      expect(signal).toBe("SIGKILL");
      expect(linksOf(first.dir, "/linking")).toEqual(["/old"]);

      letTimePass(first.dir, LONGER_THAN_A_CLAIM_MS);
      const { site: restarted, leads } = await site({ dir: first.dir });
      await restarted.run("resumePaths");
      await restarted.run("resumeStale");
      await leads({ "/linking": ["/new"] });
      expect(staticAnswer(first.dir, "/new").status).toBe(200);
    },
    30_000,
  );
});

describe.each([
  ["direct", { queued: false }],
  ["queue", { queued: true }],
  ["queue, rendered by events", { queued: true, render: "events" }],
] as const)("the links to a page that is published for the first time (%s)", (_mode, options) => {
  async function site(dir: string, failing: ReadonlySet<string> = new Set()): Promise<MovedSite> {
    const booted = await bootMovedSite({ dir, failing, shared: true, ...options });
    running.push(booted);
    return booted;
  }

  it("lead nowhere until the page is delivered", async () => {
    const dir = tempDir("kestrel-links-first-");
    const failing = new Set(["/new"]);
    const booted = await site(dir, failing);
    const id = await booted.create("new", { status: "draft" });
    await booted.create("linking", linkTo(id));
    await expect.poll(() => linksOf(dir, "/linking"), { timeout: 10_000 }).toEqual(["#"]);
    await booted.run("updatePage", { id, payload: { status: "published" } });
    await settled();
    await booted.run("updatePage", { id, payload: { title: "again" } });
    await settled();
    expect(linksOf(dir, "/linking")).toEqual(["#"]);

    failing.clear();
    await booted.run("publishPage", { payload: { id } });
    await expect.poll(() => linksOf(dir, "/linking"), { timeout: 10_000 }).toEqual(["/new"]);
    expect(staticAnswer(dir, "/new").status).toBe(200);
  });

  it("lead there once another process has delivered the page", async () => {
    const dir = tempDir("kestrel-links-first-");
    const failing = new Set(["/new"]);
    const saving = await site(dir, failing);
    const delivering = await site(dir, failing);
    const id = await saving.create("new", { status: "draft" });
    await saving.create("linking", linkTo(id));
    await expect.poll(() => linksOf(dir, "/linking"), { timeout: 10_000 }).toEqual(["#"]);
    await saving.run("updatePage", { id, payload: { status: "published" } });
    await settled();
    expect(linksOf(dir, "/linking")).toEqual(["#"]);

    failing.clear();
    await delivering.run("publishPage", { payload: { id } });
    await expect.poll(() => linksOf(dir, "/linking"), { timeout: 10_000 }).toEqual(["/new"]);
  });
});
