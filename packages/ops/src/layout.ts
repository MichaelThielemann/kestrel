import { randomBytes } from "node:crypto";
import type { SiteAreas, StoredGroup } from "./areas.ts";
import type { ObjectStore } from "./store.ts";

/** The four kinds of backup, each with its own retention count. */
export const BACKUP_KINDS = ["cutover", "scheduled", "manual", "pre-restore"] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];

/** `yyyymmddThhmmssZ` in UTC, the name format of replica generations and backup ids. */
export function stamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

/** Epoch milliseconds of a `yyyymmddThhmmssZ` stamp, or NaN. */
export function unstamp(value: string): number {
  return Date.parse(value.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
}

/** Random lowercase hex of `bytes` bytes. */
export function hex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

const ENV_NAME = /^[a-z0-9][a-z0-9_]*$/;

/** True for an environment name usable in a backup id: lowercase letters, digits and underscores. */
export function isEnvName(name: string): boolean {
  return ENV_NAME.test(name);
}

/** `<env>-<yyyymmddThhmmssZ>-<kind>-<4 hex>`. */
export function backupId(env: string, at: number, kind: BackupKind, suffix = hex(2)): string {
  return `${env}-${stamp(at)}-${kind}-${suffix}`;
}

/** The parts of a backup id, or null for anything else. */
export function parseBackupId(id: string): { env: string; at: number; kind: BackupKind } | null {
  const m = /^([a-z0-9_]+)-(\d{8}T\d{6}Z)-(cutover|scheduled|manual|pre-restore)-([0-9a-f]{4})$/.exec(id);
  if (!m) return null;
  const kind = BACKUP_KINDS.find((k) => k === m[3]);
  if (kind === undefined) return null;
  return { env: m[1] ?? "", at: unstamp(m[2] ?? ""), kind };
}

/**
 * Keys of the backup location. Every key is written once and never overwritten; state changes are new keys
 * (a verification result, a pin, a journal entry), so a store whose overwrites are only eventually consistent never
 * serves a stale version of any of them.
 */
export const keys = {
  backupDir: (id: string) => `backups/${id}/`,
  manifest: (id: string) => `backups/${id}/manifest.json`,
  db: (id: string) => `backups/${id}/db.sqlite`,
  blobs: (id: string) => `backups/${id}/blobs.jsonl`,
  site: (id: string) => `backups/${id}/site.jsonl`,
  derived: (id: string) => `backups/${id}/derived.jsonl`,
  stored: (id: string) => `backups/${id}/stored.jsonl`,
  verification: (id: string, at: number) => `backups/${id}/verify/${stamp(at)}-${hex(2)}.json`,
  pin: (id: string, runId: string) => `backups/${id}/pins/${runId}.json`,
  unpin: (id: string, runId: string) => `backups/${id}/pins/${runId}.released.json`,
  object: (sourceKey: string, etag: string) => `objects/${sourceKey}@${etag}`,
  /** Copies of the files `stored.jsonl` lists. They are not under `objects/`, where a kestrel-ops before 7 removes what neither `blobs.jsonl` nor `site.jsonl` lists. */
  storedObject: (sourceKey: string, etag: string) => `stored/${sourceKey}@${etag}`,
  journal: (runId: string, seq: number, step: string, state: string) =>
    `runs/${runId}/${String(seq).padStart(6, "0")}-${step}-${state}.json`,
  lock: (runId: string, at: number, what: "start" | "beat" | "released") =>
    `locks/${runId}/${stamp(at)}-${what}-${hex(2)}.json`,
  probe: (runId: string) => `probes/${runId}-${hex(4)}`,
  recent: (day: string, n: number) => `recent/${day}/${String(n).padStart(6, "0")}.json`,
  placement: (env: string, generation: string, runId: string) => `placements/${env}/${generation}/${runId}.json`,
};

/** A {@link backupId} under which `store` holds nothing at `location` yet, since backups of one kind and second differ only in its random part. */
export async function unusedBackupId(
  store: ObjectStore,
  location: string,
  env: string,
  at: number,
  kind: BackupKind,
): Promise<string> {
  let id = backupId(env, at, kind);
  while ((await store.list(location + keys.backupDir(id))).length > 0) id = backupId(env, at, kind);
  return id;
}

/** One authoritative original as `blobs.jsonl` records it. `object` is the backup copy's key in the backup location, `objectEtag` the ETag the store gave that copy. */
export interface BlobEntry {
  key: string;
  size: number;
  etag: string;
  sha256: string | null;
  object: string;
  objectEtag: string;
}

/** One key of the public output as `site.jsonl` records it. */
export interface SiteEntry {
  key: string;
  size: number;
  etag: string;
  object: string;
  objectEtag: string;
}

/** One stored file outside the originals and the public site as `stored.jsonl` records it. */
export type StoredEntry = SiteEntry;

/** One key of a derived prefix as `derived.jsonl` records it; derived output is listed, not copied. */
export interface DerivedEntry {
  key: string;
  size: number;
  etag: string;
}

/** How a backup knows the source database was complete: `sealed` (teardown wrote a seal), `placed` (a generation a restore placed with `origin.json` and started no app from, as its journal shows, so its snapshot is the whole database), `unsealed` (no seal, e.g. a kill), `live` (taken while the app ran), `unreadable` (the stopped replica could not be read, so the backup has no database). `unsupported` and `unknown` are read from backups a release before 7 wrote without a seal: a runtime before 6, or one whose version nothing told. */
export type SealState = "sealed" | "placed" | "unsealed" | "unsupported" | "unknown" | "live" | "unreadable";

/** A file a command could not read or write, and why. */
export interface FileFailure {
  key: string;
  reason: string;
}

/** `manifest.json`, written once after every other file of the backup. */
export interface Manifest {
  schema: "kestrel-ops/backup@1";
  id: string;
  env: string;
  kind: BackupKind;
  createdAt: number;
  frozen: boolean;
  tool: { name: string; version: string };
  source: { generation: string | null; lastFrameAt: number | null; seal: SealState; sealAt: number | null };
  versions: Record<string, string>;
  /** The `siteId` of `<prefix>replica.json` when the backup was taken; absent for a replica without a readable marker. */
  siteId?: string;
  /** The Kestrel major that wrote the backed-up data, present when `versions` does not name it. */
  major?: number;
  node: string;
  lockfileSha256: string | null;
  /**
   * Salted sha256 fingerprints of the app's secret environment variables, taken like the recorded configuration of an
   * update deploy, so a restore can warn when a key differs from the backup's. Absent when the target does not read
   * the app's variables or reading them failed.
   */
  secrets?: { salt: string; fingerprints: Record<string, string> };
  /** Null for a backup taken while the replica could not be read: it holds originals and delivery keys only. */
  db: { bytes: number; sha256: string; integrity: string; rows: Record<string, number> } | null;
  /** `mismatchAtBackup` lists originals a `pre-restore` backup found not hashing to the checksum of their row, with the sha256 it found; every other kind of backup stops on such an original. */
  blobs: {
    count: number;
    bytes: number;
    missingAtBackup: string[];
    mismatchAtBackup?: Array<{ key: string; sha256: string }>;
  };
  site: { prefix: string; count: number; bytes: number; pathsSha256: string };
  derived: Record<string, { count: number; bytes: number }>;
  /** Files outside the originals, the public site and the derived prefixes, listed in `stored.jsonl`, by where they are. The backup lacks the files in `changing`, which changed each time they were copied, and, only in a `pre-restore` backup, those in `unreadable`, which could not be copied; a key there that ends with `/` stands for an area that could not be listed. `incomplete` says why the whole store could not be listed; the backup then lacks the files outside the named areas, and nothing tells which. Absent in a backup of a release before 7. */
  stored?: {
    count: number;
    bytes: number;
    groups: StoredGroup[];
    changing?: string[];
    unreadable?: FileFailure[];
    incomplete?: string;
  };
  /** The areas the backup was taken with; absent in a backup of a release before 7. */
  areas?: SiteAreas;
  target: Record<string, unknown>;
}

/** Serializes entries as JSON lines. */
export function toJsonl(entries: readonly unknown[]): Uint8Array {
  return new TextEncoder().encode(entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length > 0 ? "\n" : ""));
}

/** Parses JSON lines. */
export function fromJsonl(data: Uint8Array): unknown[] {
  return new TextDecoder()
    .decode(data)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line): unknown => JSON.parse(line));
}

/** Bytes of a JSON document. */
export function jsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value, null, 2) + "\n");
}

/** Parses the bytes of a JSON document. */
export function parseJson(data: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(data));
}

/** {@link parseJson}, or null for bytes that are no valid JSON. */
export function parseJsonOrNull(data: Uint8Array): unknown {
  try {
    return parseJson(data);
  } catch {
    return null;
  }
}
