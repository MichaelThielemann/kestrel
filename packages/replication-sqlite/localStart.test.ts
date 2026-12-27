import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { preparedRestoreFiles } from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createLocalReplication } from "./localStart.ts";

const databaseFile = (): string => join(tempDir("kestrel-replication-local-"), "data.db");

describe("the replication of a local start", () => {
  it("refuses every call that would reach the replica, with the reason and a hint", async () => {
    const replication = createLocalReplication({ file: databaseFile() });
    for (const refused of [
      await replication.sync(),
      await replication.snapshot(),
      await replication.points(),
      await replication.prepareRestore({}),
    ]) {
      expect(refused).toMatchObject({
        ok: false,
        error: {
          code: "TRANSIENT",
          status: 503,
          retryable: false,
          details: { reason: "local-start" },
          hint: "start the deployed app without KESTREL_LOCAL_START",
        },
      });
    }
  });

  it("does not know which generation a start would take, since it does not read the replica", async () => {
    expect(await createLocalReplication({ file: databaseFile() }).newerGeneration()).toEqual({
      replicaChecked: false,
      reason: "local-start",
    });
  });

  it("has nothing to seal", async () => {
    expect(await createLocalReplication({ file: databaseFile() }).seal()).toMatchObject({ ok: true, value: null });
  });

  it("answers its status without a generation or a sync, with the size of the log and a restore that waits on the disk", async () => {
    const file = databaseFile();
    const replication = createLocalReplication({ file });
    expect(await replication.status()).toEqual({
      generation: null,
      lineage: 0,
      shippedFrames: 0,
      lastSyncAt: null,
      lastSnapshotAt: null,
      lastCheckpointAt: null,
      walBytes: 0,
      segmentsSinceSnapshot: 0,
      pendingRestore: null,
    });

    const { prepared } = preparedRestoreFiles(file, "replication");
    writeFileSync(`${file}-wal`, "12345");
    writeFileSync(prepared, "");
    expect(await replication.status()).toMatchObject({ walBytes: 5, pendingRestore: prepared });
  });

  it("is healthy and says in its note that nothing is replicated", () => {
    const replication = createLocalReplication({ file: databaseFile() });
    const [note, ...others] = replication.notes();
    expect(others).toEqual([]);
    expect(note?.code).toBe("local-start");
    expect(note?.text).toContain("neither restored from the replica nor replicated into it");
    expect(replication.health()).toEqual({ ok: true, note: note?.text });
  });
});
