import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { keys, parseJson } from "./layout.ts";
import { MemoryBucket } from "./memoryStore.ts";
import type { Target } from "./target.ts";
import {
  allRows,
  copyFixtureDatabase,
  FIXTURE_LOCATION,
  FIXTURE_REPLICA,
  fixtureProject,
  loadFixtureBlobs,
  PREVIOUS_RELEASE,
  previousRelease,
} from "./upgradeFixture.fixture.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

function stoppedTarget(packages: Record<string, string>): () => Target {
  return () => ({
    transport: "promote",
    describe: async () => ({ kind: "fixture", packages }),
    status: async () => ({ state: "stopped", instances: 0 }),
    stop: async () => ({ stoppedAt: Date.now() }),
    start: async () => {
      throw new Error("the fixture target never starts");
    },
    waitReady: async () => false,
  });
}

type BackupManifest = {
  source: { seal: string };
  major?: number;
  versions: Record<string, string>;
  db: { integrity: string; rows: Record<string, number> };
  blobs: { count: number; missingAtBackup: string[] };
};

describe("a replica and blobs written by the published 6.0.1 packages", () => {
  let bucket: MemoryBucket;
  let work: string;

  beforeEach(() => {
    bucket = new MemoryBucket("fixture-6.0.1");
    loadFixtureBlobs(bucket, PREVIOUS_RELEASE);
    work = tempDir("kestrel-ops-fixture-rows-");
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it("holds a seal that names no Kestrel version, and a frozen backup reads it as sealed without a question", async () => {
    expect(previousRelease.version).toBe("6.0.1");
    const seals = [...bucket.objects.keys()].filter(
      (key) => key.startsWith(`${FIXTURE_REPLICA}gen/`) && key.endsWith("/sealed.json"),
    );
    expect(seals).toHaveLength(1);
    expect(parseJson(bucket.objects.get(seals[0] ?? "")?.data ?? new Uint8Array())).not.toHaveProperty(
      "kestrelVersion",
    );
    const project = fixtureProject(bucket, stoppedTarget(previousRelease.packages), previousRelease);
    try {
      const backup = await project.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code, backup.stderr).toBe(0);
      expect(backup.stderr).not.toContain("unsealed");
      expect(boundaryCast<BackupManifest>(backup.json.manifest, "json").source.seal).toBe("sealed");
    } finally {
      project.dispose();
    }
  });

  it("records major 6 for that seal when neither the project nor the target names a Kestrel version", async () => {
    const project = fixtureProject(bucket, stoppedTarget({}), previousRelease);
    try {
      const backup = await project.run(["backup", "create", "--freeze", "--json"], {
        project: { versions: {}, lockfileSha256: null },
      });
      expect(backup.code, backup.stderr).toBe(0);
      const manifest = boundaryCast<BackupManifest>(backup.json.manifest, "json");
      expect(manifest.versions).not.toHaveProperty("@michaelthielemann/kestrel");
      expect(manifest.major).toBe(6);
    } finally {
      project.dispose();
    }
  });

  it("backs up the database rebuilt from the replica row for row, every original that exists and the export, and the backup verifies", async () => {
    const project = fixtureProject(bucket, stoppedTarget(previousRelease.packages), previousRelease);
    try {
      const backup = await project.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      const missing = Object.values(previousRelease.media).find(
        (item) => item.id === previousRelease.missingOriginal,
      )?.key;
      expect(missing).toBeDefined();
      expect(backup.stderr).toContain(`original ${missing} is referenced by a media row but missing in the store`);
      const manifest = boundaryCast<BackupManifest>(backup.json.manifest, "json");
      expect(manifest.db.integrity).toBe("ok");
      expect(manifest.db.rows).toEqual(previousRelease.collections);
      expect(manifest.blobs).toMatchObject({
        count: Object.keys(previousRelease.media).length - 1,
        missingAtBackup: [missing],
      });

      const backedUp = join(work, "backup.db");
      writeFileSync(
        backedUp,
        bucket.objects.get(FIXTURE_LOCATION + keys.db(String(backup.json.id)))?.data ?? new Uint8Array(),
      );
      const original = join(work, "fixture.db");
      copyFixtureDatabase(original, PREVIOUS_RELEASE);
      expect(allRows(backedUp)).toEqual(allRows(original));

      const verified = await project.run(["backup", "verify", String(backup.json.id), "--json"]);
      expect(verified.stderr).toBe("");
      expect(verified.code).toBe(0);
      expect(verified.json).toMatchObject({ ok: true });
    } finally {
      project.dispose();
    }
  });
});
