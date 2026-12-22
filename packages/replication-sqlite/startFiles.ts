import { closeSync, copyFileSync, existsSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { instanceLockFile } from "@michaelthielemann/kestrel/instanceLock";
import type { Logger } from "@michaelthielemann/kestrel/logger";

const LOGS = ["-wal", "-shm"];
const KEPT = 3;
const HEADER = "SQLite format 3\u0000";

/** The real path of `file`: SQLite puts the `-wal` and the `-shm` of a symlinked database next to its target. */
export function databasePath(file: string): string {
  const absolute = resolve(file);
  return instanceLockFile(absolute)?.slice(0, -".instance-lock".length) ?? absolute;
}

/** What a process that lost files of its database leaves next to it for the next start. */
export interface LossMarker {
  /** The replica prefix of the process that wrote it. */
  prefix: string;
  /** The generation that holds, or is about to hold, what it committed; null without a snapshot. */
  generation: string | null;
}

/** The file that holds the {@link LossMarker} of `file`. */
export function lossMarker(file: string): string {
  return `${resolve(file)}.lost`;
}

export function writeLossMarker(file: string, marker: LossMarker): void {
  const temporary = `${lossMarker(file)}.part`;
  writeFileSync(temporary, JSON.stringify(marker));
  renameSync(temporary, lossMarker(file));
}

export function readLossMarker(file: string): LossMarker | null {
  if (!existsSync(lossMarker(file))) return null;
  const parsed = boundaryCast<Partial<LossMarker>>(JSON.parse(readFileSync(lossMarker(file), "utf8")), "json");
  return { prefix: String(parsed.prefix), generation: typeof parsed.generation === "string" ? parsed.generation : null };
}

export function removeLossMarker(file: string): void {
  rmSync(lossMarker(file), { force: true });
}

/** A name next to `target`, with the present time, to set a file aside under; {@link pruneAside} bounds each `kind`. */
export function asideName(target: string, kind: "previous" | "detached"): string {
  return `${target}.${kind}-${new Date().toISOString().replace(/[-:.]/g, "")}`;
}

/** Removes all but the newest three sets of `kind` next to `target`, each a file with its logs. */
export function pruneAside(target: string, kind: "previous" | "detached", logger: Logger): void {
  const prefix = `${basename(target)}.${kind}-`;
  const names = readdirSync(dirname(target)).filter((name) => name.startsWith(prefix) && /^\d{8}T\d{9}Z(-wal|-shm)?$/.test(name.slice(prefix.length)));
  const stampOf = (name: string): string => name.slice(prefix.length, prefix.length + 19);
  const old = new Set([...new Set(names.map(stampOf))].sort().slice(0, -KEPT));
  for (const name of names.filter((candidate) => old.has(stampOf(candidate)))) {
    rmSync(join(dirname(target), name), { force: true });
    logger.info("replication/sqlite: removed an old file set aside earlier", { file: join(dirname(target), name) });
  }
}

/** Renames `from` to `to`, copying when `to` is on another file system. */
export function moveInto(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "EXDEV")) throw e;
    copyFileSync(from, `${to}.part`);
    renameSync(`${to}.part`, to);
    rmSync(from);
  }
}

/** Moves the database at `target` and its logs out of the way, under one name, before another takes its place. */
export function setAside(target: string, logger: Logger): void {
  const kind = existsSync(target) ? "previous" : "detached";
  const aside = asideName(target, kind);
  for (const suffix of ["", ...LOGS]) if (existsSync(target + suffix)) renameSync(target + suffix, aside + suffix);
  if (kind === "previous") logger.info("replication/sqlite: kept the database file that the restore replaces", { file: target, kept: aside });
  pruneAside(target, kind, logger);
}

/** Why `file` must not take the place of a database, or null when it is one that passes `quick_check`. */
export function damageOf(file: string): string | null {
  const header = new Uint8Array(HEADER.length);
  const fd = openSync(file, "r");
  try {
    if (readSync(fd, header, 0, header.byteLength, 0) !== header.byteLength || new TextDecoder().decode(header) !== HEADER) return "it is no SQLite database";
  } finally {
    closeSync(fd);
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const verdict = boundaryCast<{ quick_check: string }>(db.prepare("PRAGMA quick_check").get(), "host").quick_check;
    return verdict === "ok" ? null : verdict;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  } finally {
    db?.close();
    for (const suffix of LOGS) rmSync(file + suffix, { force: true });
  }
}
