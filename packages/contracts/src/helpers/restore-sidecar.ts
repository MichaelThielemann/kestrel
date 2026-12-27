import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";

/** The birth and change time of a file, in nanoseconds since the epoch. */
export interface FileTimes {
  birthtimeNs: bigint;
  ctimeNs: bigint;
}

/**
 * What the sidecar of `restoreSidecar` holds. `placed` names the generation of a restore from a
 * generation placed with `origin.json` that no `applied.json` acknowledges yet; it is only written
 * together with `reported`.
 */
export interface RestoreSidecarContent {
  restoredAtBootStartedAt: number;
  reported?: true;
  placed?: PlacedSidecar;
}

/** The generation a reported restore came from, as the sidecar records it. */
export interface PlacedSidecar {
  generation: string;
  nonce: string | null;
  origin: string;
}

function readFileTimes(file: string): FileTimes {
  const stats = statSync(file, { bigint: true });
  return { birthtimeNs: stats.birthtimeNs, ctimeNs: stats.ctimeNs };
}

/**
 * The birth time of `file` in epoch ms. `0` means unavailable: either the file system reports no
 * birth time at all, or it reports one equal to the change time at nanosecond precision, the
 * signature of a file system (network, FUSE) that fills the birth time in from the change time
 * because it has none of its own.
 */
export function fileBirthMs(file: string, readTimes: (file: string) => FileTimes = readFileTimes): number {
  const { birthtimeNs, ctimeNs } = readTimes(file);
  if (birthtimeNs === ctimeNs) return 0;
  return Number(birthtimeNs / 1_000_000n);
}

/** Whether a file was created at or after the start of a boot, or whether that cannot be told. */
export type Freshness = "fresh" | "old" | "unknown";

/** Compares a birth time against the start of this boot, both epoch ms. A birth time that is missing (`<= 0`) or later than now is `"unknown"`, never mistaken for fresh. */
export function freshnessOf(birthMs: number, bootStartedAt: number): Freshness {
  if (birthMs <= 0 || birthMs > Date.now()) return "unknown";
  return birthMs >= bootStartedAt ? "fresh" : "old";
}

/**
 * The sidecar a restoring module leaves next to the database file, naming the boot that restored it:
 * `{ "restoredAtBootStartedAt": <epoch ms>, "reported"?: true, "placed"?: { "generation", "nonce", "origin" } }`,
 * with `reported` for a restore whose file can be older than what was delivered from the database
 * before it, and `placed` for a reported restore from a generation placed with `origin.json` that no
 * `applied.json` acknowledges yet. Read by any module configured on the same file
 * (`replication-sqlite`, `backup-blobstore`) to recognize a file the other one already restored in
 * this boot, and by `reportedRestoreAt`, without either module naming the other. One fixed name,
 * overwritten by every restore.
 */
export function restoreSidecar(file: string): string {
  return `${file}.restored-at`;
}

/**
 * Writes the `restoreSidecar` atomically and durably (temporary file, fsync, rename); `reported` when
 * `reportedRestoreAt` should answer this restore, `placed` (kept only with `reported`) for a restore
 * from a placed generation.
 */
export function markRestoredThisBoot(
  file: string,
  bootStartedAt: number,
  reported = false,
  placed?: PlacedSidecar,
): void {
  const content: RestoreSidecarContent = reported
    ? { restoredAtBootStartedAt: bootStartedAt, reported }
    : { restoredAtBootStartedAt: bootStartedAt };
  if (reported && placed)
    content.placed = { generation: placed.generation, nonce: placed.nonce, origin: placed.origin };
  const sidecar = restoreSidecar(file);
  const temporary = `${sidecar}.tmp`;
  const fd = openSync(temporary, "w");
  try {
    writeSync(fd, JSON.stringify(content));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, sidecar);
}

/** The content of the `restoreSidecar` of `file`, field by field as it was written; `{}` when there is none or it is not JSON. The fields are not validated. */
export function readRestoreSidecar(file: string): Partial<RestoreSidecarContent> {
  const sidecar = restoreSidecar(file);
  if (!existsSync(sidecar)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(sidecar, "utf8"));
    return boundaryCast<Partial<RestoreSidecarContent>>(parsed, "host");
  } catch {
    return {};
  }
}

/** Whether the `restoreSidecar` of `file` names the boot that started at `bootStartedAt`. */
export function restoredThisBoot(file: string, bootStartedAt: number): boolean {
  return readRestoreSidecar(file).restoredAtBootStartedAt === bootStartedAt;
}

/** The start (epoch ms) of the boot that wrote the latest reported restore of `file`, as its `restoreSidecar` records it; `null` when the sidecar records none. */
export function reportedRestoreAt(file: string): number | null {
  const record = readRestoreSidecar(file);
  return record.reported === true && typeof record.restoredAtBootStartedAt === "number"
    ? record.restoredAtBootStartedAt
    : null;
}
