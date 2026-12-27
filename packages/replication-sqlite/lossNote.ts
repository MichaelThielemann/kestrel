import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { copyPrivateFile } from "@michaelthielemann/kestrel-contracts/helpers/private-file";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { instanceLockFile } from "@michaelthielemann/kestrel/instanceLock";

/** The real path of `file`: SQLite puts the `-wal` and the `-shm` of a symlinked database next to its target. */
export function databasePath(file: string): string {
  const absolute = resolve(file);
  return instanceLockFile(absolute)?.slice(0, -".instance-lock".length) ?? absolute;
}

/** Renames `from` to `to`, copying when `to` is on another file system. */
export function moveInto(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "EXDEV")) throw e;
    copyPrivateFile(from, `${to}.part`, to);
    renameSync(`${to}.part`, to);
    rmSync(from);
  }
}

/** What a process that lost files of its database leaves next to it, for a reader only: no start acts on it. */
export interface LossNote {
  /** The replica prefix of the process that wrote it. */
  prefix: string;
  /** The generation that holds, or was about to hold, what it committed; null without a snapshot. */
  generation: string | null;
  /** When the loss was found, as ISO 8601. */
  at: string;
}

const notePath = (file: string): string => `${resolve(file)}.lost`;

/** Writes the note next to `file` and syncs it to disk. */
export function writeLossNote(file: string, note: LossNote): void {
  const temporary = `${notePath(file)}.part`;
  const fd = openSync(temporary, "w");
  try {
    writeSync(fd, JSON.stringify(note));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, notePath(file));
}

export function removeLossNote(file: string): void {
  rmSync(notePath(file), { force: true });
}

function readNote(path: string): LossNote | null {
  try {
    const parsed = boundaryCast<Partial<LossNote> | null>(JSON.parse(readFileSync(path, "utf8")), "json");
    if (typeof parsed?.prefix !== "string" || typeof parsed.at !== "string") return null;
    return {
      prefix: parsed.prefix,
      at: parsed.at,
      generation: typeof parsed.generation === "string" ? parsed.generation : null,
    };
  } catch {
    return null;
  }
}

/** What a start says about the note next to `file`, or null when there is none. It never throws over its content. */
export function lossWarning(file: string, prefix: string, retentionSeconds: number): string | null {
  const path = notePath(file);
  if (!existsSync(path)) return null;
  const dismiss = `To dismiss this note, delete ${path}`;
  const note = readNote(path);
  if (note === null)
    return `replication/sqlite: ${path} is empty, damaged or unreadable, so what a process that lost files of this database left there is unknown. This start uses the database file. ${dismiss}`;
  if (note.prefix !== prefix)
    return `replication/sqlite: ${path} was written for the replica prefix ${JSON.stringify(note.prefix)}, not ${JSON.stringify(prefix)}, and says nothing about this replica. ${dismiss}`;
  const lost = `replication/sqlite: a process lost files of ${file} at ${note.at} and did not write its log back into the database; this start uses the database file.`;
  if (note.generation === null)
    return `${lost} It had no snapshot in the replica, so there is nothing later to restore. ${dismiss}`;
  return `${lost} Generation ${note.generation} under ${prefix}gen/ may hold later writes. To compare, call replication.prepareRestore with that generation: it writes ${file}.restore, which any next start, also one after a crash, puts in place of the database unless you delete it first. Applying it drops everything written since the loss. The retention of the replica removes the generation once it is older than ${Math.round(retentionSeconds / 3600)} hours and a newer one exists. ${dismiss}`;
}
