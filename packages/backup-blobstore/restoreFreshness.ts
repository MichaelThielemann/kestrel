import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import {
  fileBirthMs,
  freshnessOf,
  restoredThisBoot,
} from "@michaelthielemann/kestrel-contracts/helpers/restore-sidecar";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { isErr } from "@michaelthielemann/kestrel/result";
import { bootError } from "./failures.ts";
import { isBackupOf, type Config } from "./impl.ts";

async function hasBackup(blobs: Blobstore, key: string): Promise<boolean> {
  const list = await blobs.list(key);
  if (isErr(list)) throw bootError(list.error);
  return list.value.some((blob) => isBackupOf(key, blob.key));
}

function freshRestoreError(file: string): string {
  return `the file ${file} was created during this start-up while the backup holds a restore point, so restore-on-start was about to be skipped over an intact backup. Something else in this process created it before this module ran, so it does not hold the backup. To start from the backup, stop the app, download it from the blobstore to ${file}, with no ${file}-wal or ${file}-shm beside it, and start again; ${file}.restore-pending and ${file}.restore-marker are left untouched. If replication-sqlite is listed before this module and its replica was empty, it created this file: stop the app, move ${file}, ${file}-wal and ${file}-shm away, list backup-blobstore before replication-sqlite for one start, let a sync fill the replica, then list replication-sqlite first again. Do not just start again, since that start runs on the empty file. On an ephemeral disk restore the deployed app with kestrel restore of kestrel-ops instead. Set restoreOnStart: false to start from the local file.`;
}

/**
 * Called from `setup()` when `restoreOnStart` is set, the file already exists and no pending
 * restore was just applied in this same `setup()` call, so the restore that would otherwise run
 * is about to be skipped. A file the `restoreSidecar` shows this same boot already restored — by
 * this module's own automatic restore, or by another module configured on the same file — is
 * skipped without further checks. Otherwise freshness is judged locally first, against
 * `bootStartedAt` (the start of this boot, not of the process): an old file never needs a
 * blobstore call at all. Only a file that looks fresh asks the blobstore whether a restore point
 * exists — there is no row-count fallback here, since the backed-up file is not necessarily
 * SQLite, so an unavailable birth time is only logged. A blobstore failure for a fresh file fails
 * the boot, since the file is already a plausible loss and the check could not rule it out.
 */
export async function checkSkippedRestore(
  config: Config,
  blobs: Blobstore,
  logger: Logger,
  bootStartedAt: number,
  readBirth: (file: string) => number = fileBirthMs,
): Promise<void> {
  if (restoredThisBoot(config.file, bootStartedAt)) {
    logger.info("backup/blobstore: restore-on-start skipped", {
      file: config.file,
      reason: "file restored earlier in this boot",
    });
    return;
  }
  const freshness = freshnessOf(readBirth(config.file), bootStartedAt);
  if (freshness === "old") {
    logger.info("backup/blobstore: restore-on-start skipped", {
      file: config.file,
      reason: "file present, older than this process",
    });
    return;
  }
  if (freshness === "unknown") {
    logger.info("backup/blobstore: restore-on-start skipped", {
      file: config.file,
      reason: "file present, birth time unavailable on this file system; the order is not checked here",
    });
    return;
  }
  let hasPoint: boolean;
  try {
    hasPoint = await hasBackup(blobs, config.key);
  } catch (err) {
    throw new Error(
      `backup/blobstore: could not check whether a restore point exists for ${config.file} before judging the skipped restore over it: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!hasPoint) {
    logger.info("backup/blobstore: restore-on-start skipped", {
      file: config.file,
      reason: "file present, no restore point",
    });
    return;
  }
  throw new Error(freshRestoreError(config.file));
}
