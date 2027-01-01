import type { OpsEnvironment } from "./areas.ts";
import type { Environment } from "./environments.ts";
import { fixedLines, fixedText, literal } from "./redact.ts";

/** The hours a replica generation may age before the replica counts as stale when `app.replicaMaxAgeHours` is not set: the default 24 h snapshot interval of the replication plus a margin. */
export const DEFAULT_REPLICA_MAX_AGE_HOURS = 26;

const HOUR_MS = 60 * 60 * 1000;

/** How old the newest replica generation of a running app is, and whether that is over the limit. */
export interface ReplicaAge {
  generation: string;
  lastFrameAt: number;
  /** The generation's age in milliseconds; negative when it is stamped after the clock that measured it. */
  ageMs: number;
  /** True when the age is over the limit. */
  stale: boolean;
  /** True when `app.replicaMaxAgeHours` sets the limit: a stale replica is then a problem, otherwise only a warning. */
  configured: boolean;
  /** What describes a stale replica: the measured age, then a line for each sign in the server's status with its cause; empty when it is not stale. */
  message: string;
}

function staleMessage({
  generation,
  lastFrameAt,
  hours,
  limit,
  configured,
  replicaPrefix,
}: {
  generation: string;
  lastFrameAt: number;
  hours: number;
  limit: number;
  configured: boolean;
  replicaPrefix: string;
}): string {
  const measured = fixedText`the newest replica generation ${literal(generation)} is ${hours} h old (last written at ${literal(new Date(lastFrameAt).toISOString())})`;
  return fixedLines([
    fixedText`${measured}${literal(configured ? `, over app.replicaMaxAgeHours (${limit})` : "")} while the app runs; the server's own status tells the cause (replication.readStatus, the health route, the system page of an admin):`,
    fixedText`  note sync-behind, lastSyncAt old or null also without a note, or no answer from the server: the sync stands still, and a start on an empty disk loses what was written since; fix the last error that the note or the log of the app names`,
    fixedText`  note write-back-failed, also beside sync-behind: snapshots pause, and the replica is complete only up to the time the note names, so a start on an empty disk loses the rest; free space on the disk of the database, or fix the reason the note names`,
    fixedText`  note snapshot-failed: the store does not take the snapshot, and the replica is complete as long as lastSyncAt goes on; do what the note names, then wait for its next attempt or call replication.snapshot`,
    fixedText`  note lock-lost, which hides these three, or a server before 7.0, which shows them without these codes, if at all: lastSyncAt and the log of the app tell whether the replica lacks something`,
    fixedText`  lastSyncAt a few minutes old and none of these notes: the app's snapshotSeconds is above ${limit} h, or app.replicaPrefix (${literal(replicaPrefix)}) is not the prefix the app writes to; only then raise app.replicaMaxAgeHours or correct app.replicaPrefix`,
    ...(configured
      ? []
      : [
          fixedText`  only a warning until app.replicaMaxAgeHours (${DEFAULT_REPLICA_MAX_AGE_HOURS} for the default snapshot interval of 24 h) is set, then a problem with exit 1`,
        ]),
  ]);
}

/**
 * Judges the age of the newest generation (`generation`, last written at `lastFrameAt`) against `now`. A running app
 * writes a snapshot into a new generation at least once per `snapshotSeconds`, so a newest generation older than the
 * limit means that its sync stands still, that its snapshots pause because the disk of the database takes no
 * write, that the store does not take them, or that the limit or the replica prefix does not fit the app. The object store alone does not tell these
 * apart, so the message names each with its sign in the server's status; only a recent `lastSyncAt` without a note
 * speaks for the limit or the prefix. Without `app.replicaMaxAgeHours` the limit is {@link DEFAULT_REPLICA_MAX_AGE_HOURS} and the finding is a warning only.
 */
export function replicaAge(
  env: Pick<OpsEnvironment, "app">,
  generation: string,
  lastFrameAt: number,
  now: number,
): ReplicaAge {
  const ageMs = now - lastFrameAt;
  const configured = env.app.replicaMaxAgeHours !== undefined;
  const limit = env.app.replicaMaxAgeHours ?? DEFAULT_REPLICA_MAX_AGE_HOURS;
  const stale = ageMs > limit * HOUR_MS;
  const hours = Math.floor(ageMs / HOUR_MS);
  const message = stale
    ? staleMessage({ generation, lastFrameAt, hours, limit, configured, replicaPrefix: env.app.replicaPrefix })
    : "";
  return { generation, lastFrameAt, ageMs, stale, configured, message };
}

/**
 * The problem of a newest verified backup (`newestAt`, null when there is none) that is older than
 * `backups.maxAgeHours`, or null when the limit is not set or the backup is young enough.
 */
export function backupAgeProblem(
  env: Pick<Environment, "backups">,
  newestAt: number | null,
  now: number,
): string | null {
  const limit = env.backups.maxAgeHours;
  if (limit === undefined) return null;
  if (newestAt === null) return fixedText`no verified backup exists; backups.maxAgeHours is ${limit}`;
  const hours = Math.floor((now - newestAt) / HOUR_MS);
  return now - newestAt > limit * HOUR_MS
    ? fixedText`the newest verified backup is ${hours} h old, over backups.maxAgeHours (${limit})`
    : null;
}
