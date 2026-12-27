import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { bootRedirectSite, type RedirectSite } from "./__fixtures__/redirectSite.ts";
import type { RefreshDeath } from "./redirectProcess.fixture.ts";

const PROCESS = fileURLToPath(new URL("./redirectProcess.fixture.ts", import.meta.url));
const PAGES = 100;

function redirects(dir: string): Array<[string, string]> | null {
  const file = join(dir, "blobs", "redirects.json");
  if (!existsSync(file)) return null;
  return boundaryCast<Array<{ from: string; target: string }>>(JSON.parse(readFileSync(file, "utf8")), "json").map(
    ({ from, target }) => [from, target],
  );
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting until ${what}`);
}

async function idle(site: RedirectSite): Promise<void> {
  if (!site.kestrel.describe().modules.some(({ name }) => name === "events/queue")) return;
  await until(async () => {
    const { pending, running } = boundaryCast<{ pending: number; running: number }>(
      await site.run("queueStatus"),
      "json",
    );
    return pending + running === 0;
  }, "the queue is empty");
}

const create = async (site: RedirectSite, slug: string): Promise<string> =>
  boundaryCast<{ id: string }>(await site.run("createPage", { payload: { slug, title: slug } }), "json").id;

describe("redirects.json after moved pages, with the queue", () => {
  it("is written a few times and complete at the end when many pages move at once", async () => {
    const dir = tempDir("kestrel-redirect-burst-");
    const site = await bootRedirectSite({ dir, queued: true, delayMs: 1000 });
    try {
      const ids: string[] = [];
      for (let i = 0; i < PAGES; i++) ids.push(await create(site, `old-${i}`));
      await until(() => redirects(dir) !== null, "the first export is written");
      await idle(site);
      expect(redirects(dir)).toEqual([]);
      expect(site.exports).toHaveLength(1);

      for (const [i, id] of ids.entries()) await site.run("updatePage", { id, payload: { slug: `new-${i}` } });
      await until(() => redirects(dir)?.length === PAGES, "every redirect is written");
      await idle(site);
      expect(new Map(redirects(dir))).toEqual(new Map(ids.map((_, i) => [`/old-${i}`, `/new-${i}`])));
      expect(site.started("refreshRedirects")).toBeLessThan(PAGES / 4);
      expect(site.started("hearRecorded")).toBe(site.exports.length);
    } finally {
      await site.kestrel.stop();
    }
  }, 90_000);
});

describe("redirects.json after a process that ended with a moved page", () => {
  const cases: Array<["queue" | "memory", RefreshDeath]> = [
    ["queue", "recorded"],
    ["queue", "requested"],
    ["queue", "checked"],
    ["queue", "announced"],
    ["memory", "recorded"],
    ["memory", "checked"],
    ["memory", "announced"],
  ];

  it.each(cases)(
    "follows after the restart, and the change is announced (%s, ended once %s)",
    async (mode, death) => {
      const dir = tempDir("kestrel-redirect-crash-");
      const queued = mode === "queue";
      const first = await bootRedirectSite({ dir, queued });
      const id = await create(first, "old");
      await until(() => redirects(dir) !== null, "the first export is written");
      await idle(first);
      await first.kestrel.stop();
      expect(redirects(dir)).toEqual([]);

      const child = spawn(process.execPath, ["--no-warnings", PROCESS, dir, mode, death, id], { stdio: "inherit" });
      const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (_code, ended) => resolve(ended));
      });
      expect(signal).toBe("SIGKILL");
      expect(redirects(dir)).toEqual([]);

      const restarted = await bootRedirectSite({ dir, queued });
      try {
        if (!queued) await restarted.run("refreshRedirects");
        await until(() => redirects(dir)?.length === 1, "the redirect is written");
        await idle(restarted);
        expect(redirects(dir)).toEqual([["/old", "/new"]]);
        expect(restarted.started("hearRecorded")).toBeGreaterThan(0);
      } finally {
        await restarted.kestrel.stop();
      }
    },
    60_000,
  );
});
