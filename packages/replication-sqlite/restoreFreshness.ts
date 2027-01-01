import { DatabaseSync } from "node:sqlite";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import {
  fileBirthMs,
  freshnessOf,
  readRestoreSidecar,
  restoredThisBoot,
} from "@michaelthielemann/kestrel-contracts/helpers/restore-sidecar";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { isKestrelError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { isErr } from "@michaelthielemann/kestrel/result";
import { asFailure, bootError } from "./causes.ts";
import type { Config, PlacedRestore } from "./impl.ts";
import { listReplica } from "./listing.ts";
import { newestGeneration } from "./newerGeneration.ts";
import type { ReplicaUncheckedNote, ReplicaUnusedNote } from "./noteCodes.ts";

function holdsNoRows(file: string): boolean {
  const db = new DatabaseSync(file);
  try {
    const tables = boundaryCast<Array<{ name: string }>>(
      db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all(),
      "host",
    );
    return tables.every(
      ({ name }) => db.prepare(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`).get() === undefined,
    );
  } finally {
    db.close();
  }
}

async function newestInReplica(blobs: Blobstore, prefix: string): Promise<string | null> {
  const listed = await listReplica(blobs, prefix);
  if (isErr(listed)) throw bootError(listed.error);
  return newestGeneration(listed.value.points);
}

/** The reported restore from a placed generation that the `restoreSidecar` of `file` records as not acknowledged yet, or null. */
export function unacknowledgedRestore(file: string): PlacedRestore | null {
  const record = readRestoreSidecar(file);
  const placed = record.placed;
  if (
    record.reported !== true ||
    typeof record.restoredAtBootStartedAt !== "number" ||
    typeof placed !== "object" ||
    placed === null
  )
    return null;
  if (
    typeof placed.generation !== "string" ||
    typeof placed.origin !== "string" ||
    (placed.nonce !== null && typeof placed.nonce !== "string")
  )
    return null;
  return {
    applied: { generation: placed.generation, nonce: placed.nonce, restoredAt: record.restoredAtBootStartedAt },
    origin: placed.origin,
  };
}

function freshRestoreError(file: string, note?: string): string {
  const clause = note ? ` (${note})` : "";
  return `the database file ${file} was created during this start-up${clause} while the replica holds a restore point, so restore-on-start was about to be skipped over an intact replica. Another module opened the database before this one: list replication-sqlite before the persistence module in kestrel.config.modules. Move ${file} (and ${file}-wal, ${file}-shm) aside and start again — an ephemeral disk clears them for you on the next restart, a persistent volume does not, so move them by hand there. Set restoreOnStart: false to start from the local file instead.`;
}

/**
 * Called from `setup()` when `restoreOnStart` is set, the file already exists and was not just
 * restored from a pending marker in this same `setup()` call, so the restore that would otherwise
 * run is about to be skipped. A file the `restoreSidecar` shows this same boot already restored —
 * by this module's own automatic restore, or by another module configured on the same file — is
 * skipped without further checks. Otherwise freshness is judged locally first, against
 * `bootStartedAt` (the start of this boot, not of the process): an old file never needs a blobstore
 * call at all. Only a file that looks fresh (or whose birth time this file system cannot report and
 * none of whose tables holds a row) asks the blobstore whether a restore point exists; a failure of
 * that one call fails the boot, since the file is already known to be a plausible loss and the
 * check could not rule it out. A file the blobstore has no restore point for, or one that predates
 * this boot, is safe and only logged.
 */
export async function checkSkippedRestore(
  config: Config,
  blobs: Blobstore,
  logger: Logger,
  bootStartedAt: number,
  readBirth: (file: string) => number = fileBirthMs,
): Promise<void> {
  if (restoredThisBoot(config.file, bootStartedAt)) {
    logger.info("replication/sqlite: restore-on-start skipped", {
      file: config.file,
      reason: "file restored earlier in this boot",
    });
    return;
  }
  const freshness = freshnessOf(readBirth(config.file), bootStartedAt);
  if (freshness === "old") {
    logger.info("replication/sqlite: restore-on-start skipped", {
      file: config.file,
      reason: "file present, older than this process",
    });
    return;
  }
  let judgedByRows = false;
  if (freshness === "unknown") {
    if (!holdsNoRows(config.file)) {
      logger.info("replication/sqlite: restore-on-start skipped", {
        file: config.file,
        reason: "file present, birth time unavailable on this file system; judged by whether any table holds a row",
      });
      return;
    }
    judgedByRows = true;
  }
  let hasPoint: boolean;
  try {
    hasPoint = (await newestInReplica(blobs, config.prefix)) !== null;
  } catch (err) {
    throw new Error(
      `replication/sqlite: could not check whether a restore point exists for ${config.file} before judging the skipped restore over it: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!hasPoint) {
    logger.info("replication/sqlite: restore-on-start skipped", {
      file: config.file,
      reason: "file present, no restore point",
    });
    return;
  }
  throw new Error(
    freshRestoreError(
      config.file,
      judgedByRows ? "birth time unavailable on this file system; judged by whether any table holds a row" : undefined,
    ),
  );
}

/**
 * What the start at `now` notes when `backup-blobstore`, set up before, filled the missing file from a
 * backup of the time `backedUpAt` while the replica holds data; null when the replica holds none.
 * `failed` is why the replica could not be checked, for the log.
 */
export async function unusedReplicaNote(
  config: Config,
  blobs: Blobstore,
  backedUpAt: string | null,
  now: number,
): Promise<{ note: ReplicaUnusedNote | ReplicaUncheckedNote; failed?: KestrelError } | null> {
  const time = Date.parse(backedUpAt ?? "");
  const facts = { code: "replica-unused", dataAt: Number.isNaN(time) ? null : time } as const;
  const text = (replica: string): string =>
    `replication/sqlite: the database file ${config.file} was missing and was restored from the backup, which holds the data of ${backedUpAt ?? "a time the store does not record"}; ${replica}. List replication-sqlite before backup-blobstore in kestrel.config.modules. This note goes away with the next start`;
  let generation: string | null;
  try {
    generation = await newestInReplica(blobs, config.prefix);
  } catch (cause) {
    const failed = asFailure(
      "the replica could not be listed",
      cause instanceof Error && isKestrelError(cause.cause) ? cause.cause : cause,
    );
    return {
      note: {
        ...facts,
        replicaChecked: false,
        text: text(
          `the replica could not be checked (${failed.message}) and the replica was not used, because backup-blobstore is set up before this module`,
        ),
      },
      failed,
    };
  }
  if (generation === null) return null;
  const keptUntil = now + config.retentionSeconds * 1000;
  const replica = `the replica holds data and the replica was not used, because backup-blobstore is set up before this module. To get that data back, run kestrel restore --generation ${generation} of kestrel-ops, or call replication.prepareRestore with that generation and restart on this disk; retention keeps it at least until ${new Date(keptUntil).toISOString()}`;
  return { note: { ...facts, replicaChecked: true, generation, keptUntil, text: text(replica) } };
}
