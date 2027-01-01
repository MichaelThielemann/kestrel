import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";

const INTERVALS_BEHIND = 3;
const SHORTEST_CRON_INTERVAL_MS = 60_000;
const CALLS_KEPT = 5;
const BEHIND =
  "replication/sqlite: no sync has succeeded for several sync intervals; changes since the last successful sync are lost if this disk is lost";
const CAUGHT_UP = "replication/sqlite: syncs succeed again";

/** What {@link watchSyncLag} asks the replication it serves. */
export interface SyncLagSource {
  logger: Logger;
  now(): number;
  /** The start of the process, which the lag counts from before the first sync that succeeded. */
  startedAt: number;
  lastSyncAt(): number | null;
  lastSyncError(): KestrelError | null;
  /** Whether a sync is running. */
  running(): boolean;
}

/** Notices when no sync has succeeded for several of the intervals they are called at. */
export interface SyncLag {
  /** Records that a sync was called. */
  called(): void;
  /** Writes one warning when the syncs have fallen behind and one line once one has succeeded again. */
  check(): void;
  /** The text of the note while the syncs are behind, otherwise null. */
  behind(): string | null;
}

/** Measures the lag of the syncs by the longest gap between the last calls. */
export function watchSyncLag(source: SyncLagSource): SyncLag {
  const { logger, startedAt } = source;
  const calls: number[] = [];
  let lag: { since: string; lastSyncAt: number | null } | null = null;

  const behind = (): string | null => {
    const interval = Math.max(0, ...calls.slice(1).map((at, i) => at - (calls[i] ?? 0)));
    const lastSyncAt = source.lastSyncAt();
    const since = lastSyncAt ?? startedAt;
    if (interval === 0 || source.now() - since < INTERVALS_BEHIND * Math.max(interval, SHORTEST_CRON_INTERVAL_MS))
      return null;
    const parts = [
      lastSyncAt === null
        ? `replication/sqlite: no sync has succeeded since this process started at ${new Date(since).toISOString()}`
        : `replication/sqlite: no sync has succeeded since ${new Date(since).toISOString()}`,
    ];
    if (interval >= 1000) parts.push(`syncs are called about every ${Math.round(interval / 1000)} s`);
    if (source.running()) parts.push("a sync is still running");
    const failed = source.lastSyncError();
    if (failed !== null) parts.push(`the last one failed: ${failed.message}`);
    parts.push(
      "a start on a fresh disk restores the replica as of the last successful sync and loses every change after it",
    );
    return parts.join("; ");
  };

  return {
    called() {
      calls.push(source.now());
      if (calls.length > CALLS_KEPT) calls.shift();
    },
    check() {
      const lastSyncAt = source.lastSyncAt();
      if (lag === null) {
        if (behind() === null) return;
        lag = { since: new Date(lastSyncAt ?? startedAt).toISOString(), lastSyncAt };
        const failed = source.lastSyncError();
        logWarn(logger, BEHIND, {
          since: lag.since,
          lastSyncError: failed?.message ?? null,
          ...(failed === null ? {} : errorData(failed)),
        });
        return;
      }
      if (lastSyncAt === lag.lastSyncAt || behind() !== null) return;
      logger.info(CAUGHT_UP, { since: lag.since });
      lag = null;
    },
    behind,
  };
}
