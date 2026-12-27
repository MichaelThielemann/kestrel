import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { localBootCheck } from "./databaseBoot.ts";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const source = (...parts: string[]): string => JSON.stringify(pathToFileURL(join(PACKAGES, ...parts)).href);

const releaseOnStore = (
  root: string,
  option = ", localStart: localStartRequested()",
): string => `import { boot, localStartRequested, writeBootReport } from ${source("core", "src", "index.ts")};
import blobstore from ${source("blobstore-filesystem", "module.ts")};
import replication from ${source("replication-sqlite", "module.ts")};
import persistence from ${source("persistence-sqlite", "module.ts")};
import { createServer } from "node:http";
const file = process.env.DB;
const config = { modules: [{ use: "blobstore", config: { root: ${JSON.stringify(root)} } }, { use: "replication", config: { file, siteId: "local-start" } }, { use: "persistence", config: { file } }], triggers: [], http: null };
const kestrel = await boot({ config, modules: { blobstore, replication, persistence }, pipelines: []${option} });
writeBootReport(kestrel);
await kestrel.start();
process.once("SIGTERM", () => void kestrel.stop().then(() => process.exit(0)));
createServer((req, res) => { res.statusCode = req.url === "/ready" ? 200 : 404; res.end(); }).listen(Number(process.env.PORT), "127.0.0.1");
`;

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

async function release(marker: string | null, option?: string) {
  const h = createUpdateHarness({
    update: {
      localBoot: {
        command: ["node", "server.mjs"],
        dir: ".",
        env: { DB: "{database}", PORT: "{port}" },
        readyPath: "/ready",
        timeoutSeconds: 30,
      },
    },
  });
  harnesses.push(h);
  mkdirSync(h.releaseDir, { recursive: true });
  const store = join(h.releaseDir, "..", "deployed-store");
  mkdirSync(join(store, "replica"), { recursive: true });
  const markerFile = join(store, "replica", "replica.json");
  if (marker !== null) writeFileSync(markerFile, marker);
  writeFileSync(join(h.releaseDir, "server.mjs"), releaseOnStore(store, option));
  const ctx = await h.context({});
  const database = ctx.workspace.path("source.db");
  const db = new DatabaseSync(database);
  db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
  db.close();
  return { store, markerFile, check: () => localBootCheck(() => ctx)(database) };
}

describe(
  "the local start of a release whose configuration names the store of the deployed app",
  { timeout: 60_000 },
  () => {
    it.each([
      ["holds no marker of a site", null],
      ["belongs to the deployed site", '{"siteId":"deployed-site"}'],
    ])("checks the copy and leaves the store as it is when it %s", async (_state, marker) => {
      const { store, markerFile, check } = await release(marker);
      expect(await check()).toMatchObject({ problems: [], refusal: null });
      expect(readdirSync(store, { recursive: true })).toEqual(
        marker === null ? ["replica"] : ["replica", join("replica", "replica.json")],
      );
      expect(existsSync(markerFile) ? readFileSync(markerFile, "utf8") : null).toBe(marker);
    });

    it("refuses the release whose host does not pass localStart to boot()", async () => {
      const { check } = await release(null, "");
      const { problems, refusal } = await check();
      expect(problems).toEqual([]);
      expect(refusal).toContain("its host does not pass localStart to boot()");
    });
  },
);
