import { randomUUID } from "node:crypto";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { copyKeyOf } from "./compress.ts";
import { readHashed } from "./encoding.ts";
import {
  isCertain,
  isUnchanged,
  isUnderWay,
  type OwnedFileRecord,
  type OwnedFilesConfig,
  type OwnedFilesDeps,
  type OwnedFileVersion,
} from "./ownedfiles.ts";

const AGAIN_MS = 10 * 60_000;
const EVERY_MS = 24 * 3_600_000;

/** Which stored files are compared with their records, and whose content they may hold. */
export interface ComparedFiles {
  /** Whether the configuration has an export write the file. */
  isWritten: (name: string) => boolean;
  /** Whether a content is one an export of this module writes under this name, for a file that is not written and holds nothing a record or a lapsed write names. */
  isOwn: (name: string, body: Uint8Array) => boolean;
  /** The names to look under besides the recorded ones; only names this module can write, because each file is read into memory. */
  names: () => Promise<Result<Iterable<string>, KestrelError>>;
  /** Whether the first export after a start stores every written file again, so that the first comparison leaves them out. */
  writtenAtStart: boolean;
}

/** What a comparison came to. */
export interface FileComparison {
  /** Whether a file held something its record does not name. It is in the record since, so the record of a written file no longer tells what the file holds, and one that is not written can be removed. */
  found: boolean;
  /** The files the store did not answer for; the next comparison reads them again. */
  unread: Array<{ key: string; error: KestrelError }>;
}

/** The names of the files below `directory` that start with `start`, each once with its gzip copy. */
export async function storedNames(
  blobs: Blobstore,
  directory: string,
  start = "",
): Promise<Result<Set<string>, KestrelError>> {
  const listed = await blobs.list(`${directory}${start}`);
  if (isErr(listed)) return listed;
  const copy = copyKeyOf("");
  return ok(
    new Set(listed.value.map(({ key }) => key.slice(directory.length, key.endsWith(copy) ? -copy.length : undefined))),
  );
}

/** Compares the stored files with their records in the first pass of a process, in one at least ten minutes later and then once a day, because a write that outlasted its claim, or one of a release that keeps no records, is in none. In between it reads only what the store did not answer for and what was being written. */
export function createFileComparison(
  config: OwnedFilesConfig,
  deps: Pick<OwnedFilesDeps, "blobs" | "records" | "now" | "stopping">,
  files: ComparedFiles,
): () => Promise<Result<FileComparison, KestrelError>> {
  const { blobs, records } = deps;
  const open = new Set<string>();
  let rounds = 0;
  let beganAt = 0;

  const isDue = (): boolean => rounds === 0 || Math.abs(deps.now() - beganAt) >= (rounds === 1 ? AGAIN_MS : EVERY_MS);

  const strangeIn = async (
    name: string,
    record: OwnedFileRecord,
    lapsed: OwnedFileRecord,
  ): Promise<Result<OwnedFileVersion[], KestrelError>> => {
    const key = `${config.directory}${name}`;
    const written = files.isWritten(name);
    const file = await readHashed(blobs, key, false);
    if (isErr(file)) return file;
    const copy = config.precompress || !written ? await readHashed(blobs, copyKeyOf(key), true) : ok(null);
    if (isErr(copy)) return copy;
    const stored = [file.value, copy.value].filter((read) => read !== null);
    const named = (versions: OwnedFileRecord, hash: string): boolean =>
      versions.some((version) => version.hash === hash);
    const hashes = new Set(
      stored
        .filter(({ hash, body }) => !named(record, hash) && (written || named(lapsed, hash) || files.isOwn(name, body)))
        .map(({ hash }) => hash),
    );
    const complete =
      stored.length === (config.precompress ? 2 : 1) && new Set(stored.map(({ hash }) => hash)).size === 1;
    if (hashes.size === 0 && written && isCertain(record) && !complete) hashes.add("");
    return ok([...hashes].map((hash) => ({ hash, owners: "", write: randomUUID() })));
  };

  return async () => {
    const outcome: FileComparison = { found: false, unread: [] };
    const due = isDue();
    if (!due && open.size === 0) return ok(outcome);
    const recorded = await records.all();
    if (isErr(recorded)) return recorded;
    const lapsed = await records.lapsed.all();
    if (isErr(lapsed)) return lapsed;
    if (due) {
      const names = await files.names();
      if (isErr(names)) return names;
      for (const name of [...recorded.value.keys(), ...lapsed.value.keys(), ...names.value])
        if (rounds > 0 || !files.writtenAtStart || !files.isWritten(name)) open.add(name);
      rounds += 1;
      beganAt = deps.now();
    }
    for (const name of [...open]) {
      if (deps.stopping()) return ok(outcome);
      const record = recorded.value.get(name) ?? [];
      if (record.some((version) => isUnderWay(version, deps.now(), config.claimTtlMs))) continue;
      const strange = await strangeIn(name, record, lapsed.value.get(name) ?? []);
      if (isErr(strange)) {
        outcome.unread.push({ key: `${config.directory}${name}`, error: strange.error });
        continue;
      }
      let settled = true;
      if (strange.value.length > 0) {
        const noted = await records.update(name, (now) => {
          settled = isUnchanged(record, now);
          return settled ? [...now, ...strange.value] : now;
        });
        if (isErr(noted)) return noted;
        outcome.found ||= settled;
      }
      if (settled) open.delete(name);
    }
    return ok(outcome);
  };
}
