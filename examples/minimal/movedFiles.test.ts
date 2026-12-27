import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { bootMovedSite, staticAnswer, type MovedSite, type MovedSiteOptions } from "./__fixtures__/movedSite.ts";

const running: MovedSite[] = [];
afterEach(async () => {
  for (const site of running.splice(0)) await site.kestrel.stop();
});

const KEPT = 3;
const file = (dir: string, path: string) => existsSync(join(dir, "blobs", path, "index.html"));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function boot(queued: boolean, seconds: number | "default" = KEPT, more: Partial<MovedSiteOptions> = {}) {
  const dir = more.dir ?? tempDir("kestrel-moved-files-");
  const delivery = {
    ...(seconds === "default" ? {} : { movedFilesSeconds: seconds }),
    sitemap: true,
    siteUrl: "https://example.org",
    llms: { full: true },
    search: { enabled: true },
  };
  const site = await bootMovedSite({ queued, delivery, ...more, dir });
  running.push(site);
  return { dir, site };
}

const sitemap = (dir: string) =>
  existsSync(join(dir, "blobs", "sitemap.xml")) ? readFileSync(join(dir, "blobs", "sitemap.xml"), "utf8") : "";

async function moved(site: MovedSite, dir: string, from = "old", to = "new") {
  const id = await site.create(from);
  await expect.poll(() => file(dir, `/${from}`)).toBe(true);
  await site.run("updatePage", { id, payload: { slug: to } });
  await expect.poll(() => file(dir, `/${to}`)).toBe(true);
  return id;
}

describe.each([
  ["direct", false],
  ["queue", true],
])("the file a moved page leaves (%s)", (_mode, queued) => {
  it("stays for a while, out of the sitemap, and is then deleted", { timeout: 30_000 }, async () => {
    const { dir, site } = await boot(queued);
    await moved(site, dir);
    await expect.poll(() => sitemap(dir).includes("/new<"), { timeout: 2_500 }).toBe(true);
    expect(sitemap(dir)).not.toContain("/old<");
    const searched = () =>
      existsSync(join(dir, "blobs", "_search"))
        ? readdirSync(join(dir, "blobs", "_search")).map((name) => `_search/${name}`)
        : [];
    const exported = () =>
      ["llms.txt", "llms-full.txt", ...searched()].map((name) =>
        existsSync(join(dir, "blobs", name)) ? readFileSync(join(dir, "blobs", name), "utf8") : "",
      );
    await expect
      .poll(() => searched().length > 0 && exported().every((text) => text.includes("/new")), { timeout: 2_500 })
      .toBe(true);
    for (const text of exported()) expect(text).not.toContain("/old");
    expect(file(dir, "/old")).toBe(true);
    await expect.poll(() => staticAnswer(dir, "/old")).toEqual({ status: 301, to: "/new" });
    await expect.poll(() => file(dir, "/old"), { timeout: 10_000 }).toBe(false);
    expect(file(dir, "/new")).toBe(true);
  });

  it.each([
    ["is withdrawn", "updatePage", { status: "draft" }],
    ["is deleted", "deletePage", undefined],
  ])("is deleted at once when the page %s, with the files the page leaves then", async (_what, pipeline, payload) => {
    const { dir, site } = await boot(queued, 600);
    const id = await moved(site, dir);
    expect(file(dir, "/old")).toBe(true);
    await site.run(pipeline, { id, ...(payload === undefined ? {} : { payload }) });
    await expect.poll(() => [file(dir, "/old"), file(dir, "/new")]).toEqual([false, false]);
  });
});

describe("the file a moved page leaves", () => {
  it("is deleted when the page is withdrawn, also when the file was altered in the storage", async () => {
    const { dir, site } = await boot(false, 600);
    const id = await moved(site, dir);
    writeFileSync(join(dir, "blobs", "old", "index.html"), "<p>altered by the host</p>");
    await site.run("updatePage", { id, payload: { status: "draft" } });
    await expect.poll(() => [file(dir, "/old"), file(dir, "/new")]).toEqual([false, false]);
  });

  it("is kept 120 seconds by default and not at all with 0", async () => {
    const kept = await boot(false, "default");
    await moved(kept.site, kept.dir);
    await pause(1_500);
    expect(file(kept.dir, "/old")).toBe(true);

    const gone = await boot(false, 0);
    await moved(gone.site, gone.dir);
    await expect.poll(() => file(gone.dir, "/old")).toBe(false);
  });

  it(
    "is deleted by the process that starts after the one that moved the page stopped",
    { timeout: 30_000 },
    async () => {
      const { dir, site } = await boot(false);
      await moved(site, dir);
      await site.kestrel.stop();
      running.splice(running.indexOf(site), 1);
      expect(file(dir, "/old")).toBe(true);
      await boot(false, KEPT, { dir });
      await expect.poll(() => file(dir, "/old"), { timeout: 10_000 }).toBe(false);
    },
  );

  it("is not deleted once another page is delivered there", { timeout: 30_000 }, async () => {
    const { dir, site } = await boot(false);
    await moved(site, dir);
    await site.create("old", { title: "successor" });
    await expect.poll(() => staticAnswer(dir, "/old").title ?? "").toContain("successor");
    await pause((KEPT + 1.5) * 1000);
    expect([staticAnswer(dir, "/old").title, file(dir, "/new")]).toEqual(["successor – Kestrel", true]);
  });

  it("is deleted in the end when the page moves on and back within the time", { timeout: 30_000 }, async () => {
    const { dir, site } = await boot(false);
    const id = await moved(site, dir, "a", "b");
    await site.run("updatePage", { id, payload: { slug: "a" } });
    await expect.poll(() => staticAnswer(dir, "/a").title).toBeDefined();
    await pause((KEPT + 1.5) * 1000);
    expect([file(dir, "/a"), file(dir, "/b")]).toEqual([true, false]);
  });
});

describe("a page that links to the moved one, while the old file is kept", () => {
  async function linked() {
    const { dir, site } = await boot(false);
    const target = await site.create("a");
    await site.create("linking", { title: `kestrel:pages:${target}` });
    const link = () => staticAnswer(dir, "/linking").title;
    await expect.poll(link).toBe("/a – Kestrel");
    await site.run("updatePage", { id: target, payload: { slug: "b" } });
    await expect.poll(link).toBe("/b – Kestrel");
    expect(file(dir, "/a")).toBe(true);
    return { dir, site, target, link };
  }

  it("follows it back within the time, and the kept file is the page again", { timeout: 30_000 }, async () => {
    const { dir, site, target, link } = await linked();
    await site.run("updatePage", { id: target, payload: { slug: "a" } });
    await expect.poll(link).toBe("/a – Kestrel");
    expect(file(dir, "/b")).toBe(true);
    await pause((KEPT + 1.5) * 1000);
    expect([link(), file(dir, "/a"), file(dir, "/b")]).toEqual(["/a – Kestrel", true, false]);
  });

  it(
    "keeps naming its new address when another page takes the old one within the time",
    { timeout: 30_000 },
    async () => {
      const { dir, site, link } = await linked();
      await site.create("a", { title: "successor" });
      await expect.poll(() => staticAnswer(dir, "/a").title).toBe("successor – Kestrel");
      await pause((KEPT + 1.5) * 1000);
      expect([link(), staticAnswer(dir, "/a").title, file(dir, "/b")]).toEqual([
        "/b – Kestrel",
        "successor – Kestrel",
        true,
      ]);
    },
  );
});
