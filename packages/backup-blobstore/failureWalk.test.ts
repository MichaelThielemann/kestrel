import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import {
  describeFindings,
  walkFailures,
  type WalkReport,
} from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { StoreFaults } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createBackupBlobstore, type Config } from "./impl.ts";

const KEY = "backups/db";
const HOUR = 3_600_000;
const LATEST = "the latest state";
const OLDER = "a start on an empty disk restores an older state";

async function site(faults: StoreFaults, versions: number) {
  const dir = tempDir("backup-walk-");
  const source = join(dir, "snapshot.db");
  const blobs = createFakeBlobstore();
  const clock = { at: Date.UTC(2026, 0, 1) };
  const now = () => clock.at;
  const config: Config = { file: join(dir, "live.db"), source, key: KEY, restoreOnStart: true, versions };
  const running = createBackupBlobstore(config, faults.blobstore(blobs), now);
  const restarted = createBackupBlobstore(config, blobs, now);
  const write = (state: string) => writeFileSync(source, state);
  for (let n = 1; n <= versions + 1; n++) {
    write(`state ${n}`);
    expectOk(await restarted.backup());
    clock.at += HOUR;
  }
  write(LATEST);
  const startOnEmptyDisk = async (): Promise<string[]> => {
    const file = join(dir, "fresh.db");
    try {
      const { restored } = await createBackupBlobstore({ ...config, file }, blobs, now).restoreWhenMissing();
      if (!restored) return ["a start on an empty disk finds no backup"];
      return readFileSync(file, "utf8") === LATEST ? [] : [OLDER];
    } catch (cause) {
      return [`a start on an empty disk is refused: ${cause instanceof Error ? cause.message : String(cause)}`];
    } finally {
      rmSync(file, { force: true });
    }
  };
  return { s: { isCovered: false, early: [] as string[] }, blobs, clock, running, restarted, startOnEmptyDisk };
}

const LEFT_CHECKSUM = "a checksum without its version is left";

function walkBackup(versions: number): Promise<WalkReport> {
  return walkFailures({
    setUp: (faults) => site(faults, versions),
    operation: async ({ s, running }) => {
      const answer = await running.backup();
      s.isCovered = answer.ok;
      return answer;
    },
    repair: async ({ s, clock, restarted, startOnEmptyDisk }) => {
      if (versions > 0) s.early = (await startOnEmptyDisk()).filter((problem) => problem !== OLDER);
      clock.at += HOUR;
      expectOk(await restarted.backup());
      s.isCovered = true;
    },
    problems: async ({ s, blobs, restarted, startOnEmptyDisk }) => {
      const kept = expectOk(await restarted.versions()).map((key) => key.slice(`${KEY}.`.length));
      const sums = expectOk(await blobs.list(`${KEY}-sha256.`)).map(({ key }) => key.slice(`${KEY}-sha256.`.length));
      return [
        ...s.early,
        ...(s.isCovered ? await startOnEmptyDisk() : []),
        ...(kept.length > versions ? [`${kept.length} versions are kept`] : []),
        ...(kept.every((version) => sums.includes(version)) ? [] : ["a version has no checksum"]),
        ...(sums.every((version) => kept.includes(version)) ? [] : [LEFT_CHECKSUM]),
      ];
    },
  });
}

describe("backup/blobstore: each call to the blob store fails once in a backup", () => {
  const withVersions = walkBackup(2);

  it("leaves a backup that a start on an empty disk takes, and no version beyond the kept ones", async () => {
    const { findings } = await withVersions;
    expect(describeFindings(findings.filter(({ problem }) => problem !== LEFT_CHECKSUM))).toEqual([]);
  });

  it.fails("leaves no checksum of a version that was not written", async () => {
    const { findings } = await withVersions;
    expect(describeFindings(findings.filter(({ problem }) => problem === LEFT_CHECKSUM))).toEqual([]);
  });

  it("leaves a backup that a start on an empty disk takes after the next backup, without versions", async () => {
    expect(describeFindings((await walkBackup(0)).findings)).toEqual([]);
  });
});
