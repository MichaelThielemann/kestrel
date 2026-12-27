import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness } from "./harness.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { promote } from "./replica.ts";
import type * as Sqlite from "./sqlite.ts";
import type { Target } from "./target.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const UNCHECKED =
  "could not be checked, so it is not known whether it is damaged: PRAGMA integrity_check failed: no space left (disk full)";

vi.mock("./sqlite.ts", async (original) => ({
  ...(await original<typeof Sqlite>()),
  integrityProblem: (): Sqlite.IntegrityProblem => ({
    text: UNCHECKED,
    damaged: false,
    cause: Object.assign(new Error("disk full"), { code: "ENOSPC" }),
  }),
}));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("an integrity check that could not run", () => {
  it("lets a backup of the running app fail with the cause, without calling the database damaged or asking for a new snapshot", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("unchecked-backup")) });
    try {
      await h.app.start();
      await h.app.seed();
      const refused = await h.run(["backup", "create"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(
        /the database rebuilt from generation \S+ could not be checked, so it is not known whether it is damaged: /,
      );
      expect(refused.stderr).toContain("hint: free space on this machine, or raise its quota\n");
      expect(refused.stderr).not.toContain("replication.snapshot");
    } finally {
      await h.dispose();
    }
  });

  it("refuses a promotion with the cause", async () => {
    const dir = tempDir("kestrel-ops-unchecked-");
    dirs.push(dir);
    const database = join(dir, "site.db");
    const db = new DatabaseSync(database);
    db.exec("CREATE TABLE pages (id TEXT)");
    db.close();
    const target: Target = {
      transport: "promote",
      describe: async () => ({ kind: "test", packages: {} }),
      status: async () => ({ state: "stopped", instances: 0 }),
      stop: async () => ({ stoppedAt: 0 }),
      start: async () => undefined,
      waitReady: async () => true,
    };
    const promoting = promote({
      store: memoryStore(new MemoryBucket("unchecked-promote")),
      prefix: "database/",
      target,
      database,
      origin: { kind: "restore", source: "b1" },
      serverNow: Date.now,
      skewMs: 0,
      clock: Date.now,
      poll: { delayMs: 1, attempts: 2 },
    });
    await expect(promoting).rejects.toThrow(`refusing to promote: the database ${UNCHECKED}`);
  });
});
