import { existsSync, writeFileSync } from "node:fs";
import { entryCountMismatch } from "../backup.ts";
import { OpsError } from "../errors.ts";
import {
  keys,
  parseJsonOrNull,
  type BlobEntry,
  type DerivedEntry,
  type Manifest,
  type SiteEntry,
  type StoredEntry,
} from "../layout.ts";
import { problemOf, readJsonl } from "../manifest.ts";
import { fixedText, literal } from "../redact.ts";
import { sha256, sha256File } from "../sqlite.ts";
import { updateKeys } from "./layout.ts";
import type { RecordedConfiguration } from "./target.ts";
import type { UpdateContext } from "./types.ts";

type CutoverContext = Pick<UpdateContext, "backups" | "location" | "workspace">;

const bringBack = (key: string): string =>
  fixedText`bring the object ${key} back, from an earlier version of it or from a copy of the backup location`;

/**
 * The database of the cutover backup `manifest` names, in a file of the run's workspace that nobody changes. The run
 * that wrote or read it before gets that file again while it hashes to the manifest; otherwise it is read from the
 * backup location and refused when it is missing or does not hash to the manifest.
 */
export async function cutoverDatabase(ctx: CutoverContext, manifest: Manifest): Promise<string> {
  if (manifest.db === null) throw new OpsError(`the cutover backup ${manifest.id} holds no database`, 1, manifest.id);
  const file = ctx.workspace.path(`${manifest.id}.db`);
  if (existsSync(file) && sha256File(file) === manifest.db.sha256) return file;
  const data = await ctx.backups.get(ctx.location + keys.db(manifest.id));
  if (data === null || sha256(data) !== manifest.db.sha256)
    throw new OpsError(
      `the database of the cutover backup ${manifest.id} is ${data === null ? "missing" : "damaged: it differs from its manifest"}`,
      1,
      keys.db(manifest.id),
      { hint: bringBack(ctx.location + keys.db(manifest.id)) },
    );
  writeFileSync(file, data);
  return file;
}

interface CutoverLists {
  blobs: BlobEntry;
  site: SiteEntry;
  derived: DerivedEntry;
  stored: StoredEntry;
}

/** The originals, delivery keys, derived keys or stored files the cutover backup `manifest` lists, no stored files for a backup of a release before 7; refused when the list is missing, cannot be parsed or differs from what the manifest counts. */
export async function cutoverEntries<K extends keyof CutoverLists>(
  ctx: Pick<UpdateContext, "backups" | "location">,
  manifest: Manifest,
  list: K,
): Promise<Array<CutoverLists[K]>> {
  if (list === "stored" && manifest.stored === undefined) return [];
  const key = ctx.location + keys[list](manifest.id);
  const read = await readJsonl<CutoverLists[K]>(ctx, key);
  const refuse = (problem: string): never => {
    throw new OpsError(`${list}.jsonl of the cutover backup ${manifest.id} is ${problem}`, 1, keys[list](manifest.id), {
      hint: bringBack(key),
    });
  };
  if (!("entries" in read)) return refuse("missing" in read ? "missing" : `damaged: ${problemOf(read) ?? ""}`);
  const { entries } = read;
  const count =
    list === "derived"
      ? Object.values(manifest.derived).reduce((sum, prefix) => sum + prefix.count, 0)
      : list === "stored"
        ? (manifest.stored?.count ?? 0)
        : manifest[list === "blobs" ? "blobs" : "site"].count;
  if (entries.length !== count) return refuse(`damaged: it ${entryCountMismatch(entries.length, count)}`);
  if (list === "site" && sha256(entries.map((entry) => entry.key).join("\n")) !== manifest.site.pathsSha256)
    return refuse("damaged: its keys do not hash to the manifest's pathsSha256");
  return entries;
}

function isRecordedConfiguration(value: unknown): value is RecordedConfiguration {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "schema") === "kestrel-ops/configuration@1" &&
    typeof Reflect.get(value, "env") === "object" &&
    typeof Reflect.get(value, "salt") === "string"
  );
}

/** The configuration of the app that run `runId` recorded before its stop; null when it recorded none, refused when it cannot be read. */
export async function recordedConfiguration(
  ctx: Pick<UpdateContext, "backups" | "location" | "envName">,
  runId: string,
): Promise<RecordedConfiguration | null> {
  const key = ctx.location + updateKeys.configuration(ctx.envName, runId);
  const data = await ctx.backups.get(key);
  if (data === null) return null;
  const value: unknown = parseJsonOrNull(data);
  if (!isRecordedConfiguration(value))
    throw new OpsError(
      fixedText`the recorded configuration of run ${literal(runId)} cannot be read: ${value === null ? literal("it is no valid JSON") : literal("it has an unknown format")}; the rollback cannot put the variables of the app back`,
      1,
      "configuration.json",
      { hint: bringBack(key) },
    );
  return value;
}
