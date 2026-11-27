import type { Environment } from "./environments.ts";
import { fixedText, literal } from "./redact.ts";

/** The hours a replica generation may age before the replica counts as stale when `app.replicaMaxAgeHours` is not set: the default 24 h snapshot interval of the replication plus a margin. */
export const DEFAULT_REPLICA_MAX_AGE_HOURS = 26;

const HOUR_MS = 60 * 60 * 1000;

/** How old the newest replica generation of a running app is, and whether that counts as the sync standing still. */
export interface ReplicaAge {
  generation: string;
  lastFrameAt: number;
  /** The generation's age in milliseconds; negative when it is stamped after the clock that measured it. */
  ageMs: number;
  /** True when the age is over the limit. */
  stale: boolean;
  /** True when `app.replicaMaxAgeHours` sets the limit: a stale replica is then a problem, otherwise only a warning. */
  configured: boolean;
  /** The sentence that describes a stale replica; empty when it is not stale. */
  message: string;
}

/**
 * Judges the age of the newest generation (`generation`, last written at `lastFrameAt`) against `now`. A running app
 * writes a snapshot into a new generation at least once per `snapshotSeconds`, so a newest generation older than the
 * limit means its sync stands still. Without `app.replicaMaxAgeHours` the limit is
 * {@link DEFAULT_REPLICA_MAX_AGE_HOURS} and the finding is a warning only.
 */
export function replicaAge(env: Pick<Environment, "app">, generation: string, lastFrameAt: number, now: number): ReplicaAge {
  const ageMs = now - lastFrameAt;
  const configured = env.app.replicaMaxAgeHours !== undefined;
  const limit = env.app.replicaMaxAgeHours ?? DEFAULT_REPLICA_MAX_AGE_HOURS;
  const stale = ageMs > limit * HOUR_MS;
  const hours = Math.floor(ageMs / HOUR_MS);
  const message = !stale
    ? ""
    : configured
      ? fixedText`the newest replica generation ${literal(generation)} is ${hours} h old, over app.replicaMaxAgeHours (${limit}) while the app runs: its sync has stopped, and a restart would rebuild the database from this state`
      : fixedText`the newest replica generation ${literal(generation)} is ${hours} h old while the app runs: its sync may have stopped, and a restart would rebuild the database from this state; set app.replicaMaxAgeHours (${DEFAULT_REPLICA_MAX_AGE_HOURS} for the default snapshot interval of 24 h) to report it as a problem`;
  return { generation, lastFrameAt, ageMs, stale, configured, message };
}

/**
 * The problem of a newest verified backup (`newestAt`, null when there is none) that is older than
 * `backups.maxAgeHours`, or null when the limit is not set or the backup is young enough.
 */
export function backupAgeProblem(env: Pick<Environment, "backups">, newestAt: number | null, now: number): string | null {
  const limit = env.backups.maxAgeHours;
  if (limit === undefined) return null;
  if (newestAt === null) return fixedText`no verified backup exists; backups.maxAgeHours is ${limit}`;
  const hours = Math.floor((now - newestAt) / HOUR_MS);
  return now - newestAt > limit * HOUR_MS ? fixedText`the newest verified backup is ${hours} h old, over backups.maxAgeHours (${limit})` : null;
}
