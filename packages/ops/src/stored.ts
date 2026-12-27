import { storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import {
  amountOf,
  AreaMap,
  describeGroups,
  joined,
  movedAreas,
  prefixesOf,
  type SiteAreas,
  type StoredGroup,
} from "./areas.ts";
import type { OpsContext } from "./context.ts";
import { copyInto, holdsVersion, KEPT_CHANGING } from "./copies.ts";
import { messageOf, OpsError } from "./errors.ts";
import { Interrupted } from "./interrupt.ts";
import { keys, parseBackupId, type FileFailure, type Manifest, type SiteEntry, type StoredEntry } from "./layout.ts";
import { OTHER_BACKUP_HINT, problemOf, readJsonl, readManifest } from "./manifest.ts";
import { fixedText, literal } from "./redact.ts";
import { listMap, stableList, transfer, type ObjectInfo } from "./store.ts";

const SHOWN = 5;

/** The first keys of `named`, for a line of output. */
export const firstOf = (named: readonly string[]): string =>
  fixedText`${named.slice(0, SHOWN).join(", ")}${literal(named.length > SHOWN ? ", …" : "")}`;

/** The first of `failures` with their reasons, for a line of output. */
export const describeFailures = (failures: readonly FileFailure[]): string =>
  fixedText`${joined(
    failures.slice(0, SHOWN).map(({ key, reason }) => fixedText`${key} (${reason})`),
    "; ",
  )}${literal(failures.length > SHOWN ? "; …" : "")}`;

async function unlessFailed(failures: FileFailure[], key: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    failures.push({ key, reason: messageOf(cause) });
  }
}

/** Every file of the app's store, or, when it could not be listed as a whole, those of the areas the environment and the modules name. */
export interface StoreListing {
  files: ObjectInfo[];
  /** Why the listing holds only the named areas, `denied` when the credentials may not list more; null when it holds every file. */
  incomplete: { denied: boolean; reason: string } | null;
  /** Areas of files no command deletes that could not be listed on their own either. */
  unlisted: FileFailure[];
}

/** Lists the app's store. With `tolerant`, for a way back that must not depend on files it leaves alone, any failure to list the whole store leads to its areas, and only the originals and the public site have to be listed. */
export async function listStore(ctx: Pick<OpsContext, "app" | "env">, tolerant = false): Promise<StoreListing> {
  let problem: string;
  let denied: boolean;
  try {
    return { files: await ctx.app.list(""), incomplete: null, unlisted: [] };
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    denied = storageReasonOf(cause) === "storage-access-denied";
    if (!denied && !tolerant) throw cause;
    problem = messageOf(cause);
  }
  const { areas } = ctx.env.app;
  const files = new Map<string, ObjectInfo>();
  const unlisted: FileFailure[] = [];
  const add = async (prefix: string): Promise<void> => {
    for (const info of await ctx.app.list(prefix)) files.set(info.key, info);
  };
  for (const prefix of [areas.originals, areas.delivery, ...prefixesOf(areas.furtherDelivery)])
    if (prefix !== null) await add(prefix);
  for (const prefix of prefixesOf([...areas.derived, ...areas.stored]))
    await (tolerant ? unlessFailed(unlisted, prefix, () => add(prefix)) : add(prefix));
  return { files: [...files.values()], incomplete: { denied, reason: problem }, unlisted };
}

/** What a listing that is not complete leaves unknown. */
export const PARTIAL_LISTING = fixedText`the credentials of the environment may not list the whole store, so files outside the areas the environment and the modules name are unknown, and no backup holds them`;

/** The fix for {@link PARTIAL_LISTING}. */
export const PARTIAL_LISTING_HINT = fixedText`give the access key of storage.credentials the right to list the bucket under storage.prefix`;

/** The files of the public site, as {@link stableList} lists them: those under the delivery areas that no other area holds. */
export async function deliveryFiles(ctx: Pick<OpsContext, "app" | "env" | "poll">): Promise<ObjectInfo[]> {
  const files: ObjectInfo[] = [];
  for (const prefix of [ctx.env.app.deliveryPrefix, ...prefixesOf(ctx.env.app.areas.furtherDelivery)])
    files.push(...(await stableList(ctx.app, prefix, ctx.poll)));
  return AreaMap.of(ctx.env).only("delivery", files);
}

/** Copies the originals, the public site and the stored files into the backup location, skipping what is already there; run before a stop to keep the frozen phase short. Resolves to how many it copied. */
export async function precopy(ctx: OpsContext): Promise<number> {
  const areas = AreaMap.of(ctx.env);
  const objects = await listMap(ctx.backups, `${ctx.location}objects/`);
  const stored = await listMap(ctx.backups, `${ctx.location}stored/`);
  let copied = 0;
  for (const info of (await listStore(ctx)).files) {
    const role = areas.roleOf(info.key);
    const copy =
      role === "originals" || role === "delivery"
        ? await copyInto(ctx, info, objects)
        : role === "stored"
          ? await orNoBackup(info.key, () => copyStored(ctx, info, stored))
          : null;
    if (copy !== null && copy !== "changing" && copy.copied) copied += 1;
  }
  return copied;
}

async function copyStored(
  ctx: OpsContext,
  info: ObjectInfo,
  existing: Map<string, ObjectInfo>,
): Promise<{ entry: StoredEntry; copied: boolean } | "changing" | null> {
  try {
    return await copyInto(ctx, info, existing, { objectOf: keys.storedObject });
  } catch (cause) {
    if (cause instanceof OpsError && cause.code === KEPT_CHANGING) return "changing";
    throw cause;
  }
}

async function orNoBackup<T>(key: string, copy: () => Promise<T>): Promise<T> {
  try {
    return await copy();
  } catch (cause) {
    if (cause instanceof OpsError || cause instanceof Interrupted) throw cause;
    throw new OpsError(
      fixedText`the stored file ${key} could not be copied, so there is no backup: ${messageOf(cause)}`,
      1,
      key,
      { code: "stored-file-uncopied", cause, hint: UNCOPIED_HINT },
    );
  }
}

const UNCOPIED_HINT = fixedText`give the access key of the environment the right to read the file; when another system writes there, add the prefix to app.foreignPrefixes of the environment`;

/**
 * Copies the stored files of `listing` into the backup location, except those the backup holds as originals (`held`),
 * and says where they are, with a warning about files in no area. A file that cannot be copied ends the backup, or, with
 * `tolerant`, is named in a warning and in `unreadable` of the section.
 */
export async function backUpStored(
  ctx: OpsContext,
  listing: StoreListing,
  held: ReadonlySet<string>,
  tolerant = false,
): Promise<{ entries: StoredEntry[]; section: NonNullable<Manifest["stored"]> }> {
  const areas = AreaMap.of(ctx.env);
  const existing = await listMap(ctx.backups, `${ctx.location}stored/`);
  const entries: StoredEntry[] = [];
  const changing: string[] = [];
  const unreadable = [...listing.unlisted];
  for (const info of areas.only("stored", listing.files)) {
    if (held.has(info.key)) continue;
    const add = async (): Promise<void> => {
      const copy = await copyStored(ctx, info, existing);
      if (copy === "changing") changing.push(info.key);
      else if (copy !== null) entries.push(copy.entry);
    };
    await (tolerant ? unlessFailed(unreadable, info.key, add) : orNoBackup(info.key, add));
  }
  const groups = areas.storedGroups(entries);
  const unnamed = groups.filter((group) => group.module === null);
  if (unnamed.length > 0) ctx.out.warn(unnamedFiles(unnamed), { hint: UNNAMED_HINT });
  if (changing.length > 0)
    ctx.out.warn(
      fixedText`${changing.length} stored file(s) changed each time they were copied, so the backup lacks them: ${firstOf(changing)}`,
      { hint: fixedText`when another system writes there, add the prefix to app.foreignPrefixes of the environment` },
    );
  if (unreadable.length > 0)
    ctx.out.warn(
      fixedText`${unreadable.length} stored file(s) could not be copied, so the backup lacks them: ${describeFailures(unreadable)}`,
      { hint: UNCOPIED_HINT },
    );
  const { incomplete } = listing;
  if (incomplete?.denied === true) ctx.out.warn(PARTIAL_LISTING, { hint: PARTIAL_LISTING_HINT });
  else if (incomplete !== null) ctx.out.warn(unlistedStore(incomplete.reason));
  return {
    entries,
    section: {
      count: entries.length,
      bytes: entries.reduce((n, entry) => n + entry.size, 0),
      groups,
      ...(changing.length > 0 ? { changing } : {}),
      ...(unreadable.length > 0 ? { unreadable } : {}),
      ...(incomplete === null ? {} : { incomplete: incomplete.reason }),
    },
  };
}

const unlistedStore = (reason: string): string =>
  fixedText`the whole store could not be listed, so files outside the areas the environment and the modules name are unknown, and the backup lacks them: ${reason}`;

const UNNAMED = "stored.jsonl";

/** What a backup is known to lack: `element` is the key of a stored file, or `stored.jsonl` for files nobody could name, and `message` the reason. */
export interface Lack {
  element: string;
  message: string;
}

/** What backup `manifest` is known to lack among the stored files. */
export function lackingStored({ stored }: Pick<Manifest, "stored">): Lack[] {
  if (stored === undefined) return [];
  return [
    ...(stored.incomplete === undefined ? [] : [{ element: UNNAMED, message: unlistedStore(stored.incomplete) }]),
    ...(stored.unreadable ?? []).map(({ key, reason }) => ({
      element: key,
      message: fixedText`it could not be copied and is not in the backup: ${reason}`,
    })),
    ...(stored.changing ?? []).map((key) => ({
      element: key,
      message: "it changed each time it was copied and is not in the backup",
    })),
  ];
}

/** Warns that `what`, such as `the restore`, does not bring back the stored files backup `manifest` lacks. */
export function warnLacking(
  ctx: Pick<OpsContext, "out">,
  manifest: Pick<Manifest, "id" | "stored">,
  what: string,
): void {
  const lacks = lackingStored(manifest);
  const named = lacks.filter(({ element }) => element !== UNNAMED).map(({ element }) => element);
  const hint = fixedText`backup verify ${literal(manifest.id)} names each with its reason; when one of them is gone from the store, look for it in another backup`;
  if (named.length > 0)
    ctx.out.warn(
      fixedText`backup ${literal(manifest.id)} lacks ${named.length} stored file(s), so ${literal(what)} does not bring them back: ${firstOf(named)}`,
      { hint },
    );
  if (named.length < lacks.length)
    ctx.out.warn(
      fixedText`the whole store could not be listed when backup ${literal(manifest.id)} was taken, so the files it lacks outside the areas of that time are unknown, and ${literal(what)} does not bring them back`,
      { hint },
    );
}

/** What backup `manifest` lacks as a journal record names it; empty when it is not known to lack anything. */
export function lackingRecord(manifest: Pick<Manifest, "stored">): { lacks?: Lack[] } {
  const lacks = lackingStored(manifest);
  return lacks.length === 0 ? {} : { lacks };
}

/** The fix for {@link unnamedFiles}. */
export const UNNAMED_HINT = fixedText`name their area in blobAreas of the project; when another system writes there, add the prefix to app.foreignPrefixes of the environment`;

/** Says how many files lie in no area, and what happens to them. */
export function unnamedFiles(groups: readonly StoredGroup[]): string {
  return fixedText`${amountOf(groups)} are in no area that the environment or a module names: ${describeGroups(groups)}; they count as stored content: a backup holds them, and no command deletes them`;
}

/** The files a backup lists in `stored.jsonl`; none for a backup of a release before 7, which has no such list. */
export async function storedEntries(
  ctx: Pick<OpsContext, "backups" | "location">,
  manifest: Manifest,
): Promise<StoredEntry[]> {
  if (manifest.stored === undefined) return [];
  const list = await readJsonl<StoredEntry>(ctx, ctx.location + keys.stored(manifest.id));
  if ("entries" in list) return list.entries;
  throw new OpsError(`backup ${manifest.id}: stored.jsonl is ${problemOf(list) ?? "missing"}`, 1, "stored.jsonl", {
    hint: OTHER_BACKUP_HINT,
  });
}

/** The files of a backup besides the originals its database references, by what they are to this environment. */
export interface BackedUpFiles {
  /** Files of the public site, which a restore puts back exactly. */
  site: SiteEntry[];
  /** Other files, which a restore puts back and never deletes. */
  stored: StoredEntry[];
  /** Keys of files a restore does not put back, since the areas of the environment keep something else there. */
  left: string[];
  /** True for a file of the public site that a restore may delete when the backup lacks it: one in a delivery area both now and when the backup was taken. */
  removable: (key: string) => boolean;
}

/**
 * Sorts the files `site` and `stored` of backup `manifest` by the areas of the environment, and leaves out those in areas
 * a restore does not write, naming them. With `keepStored`, for a rollback, which undoes what one release did, every file
 * of `stored` stays one to put back, whatever the environment names by now.
 */
export function sortBackedUp(
  ctx: Pick<OpsContext, "env" | "out">,
  manifest: Manifest,
  site: readonly SiteEntry[],
  stored: readonly StoredEntry[],
  keepStored = false,
): BackedUpFiles {
  const now = AreaMap.of(ctx.env);
  const then = new AreaMap(manifest.areas ?? { ...NOWHERE, delivery: manifest.site.prefix }, null);
  const files: BackedUpFiles = {
    site: [],
    stored: keepStored ? [...stored] : [],
    left: [],
    removable: (key) => now.roleOf(key) === "delivery" && then.roleOf(key) === "delivery",
  };
  for (const entry of keepStored ? site : [...site, ...stored]) {
    const role = now.roleOf(entry.key);
    if (role === "delivery" && then.roleOf(entry.key) === "delivery") files.site.push(entry);
    else if (role === "delivery" || role === "originals" || role === "stored") files.stored.push(entry);
    else files.left.push(entry.key);
  }
  if (files.left.length > 0)
    ctx.out.warn(
      fixedText`${files.left.length} file(s) of backup ${literal(manifest.id)} are not put back, since the areas of today keep the replica, files the app writes again or files of another system there: ${firstOf(files.left)}`,
    );
  return files;
}

/** The files `stored.jsonl` lists by `read`, for a step after the stop that must not end over them: when they cannot be read, none, and `failed` names the list `key` with the reason. */
export async function readableEntries(
  key: string,
  read: () => Promise<StoredEntry[]>,
): Promise<{ entries: StoredEntry[]; failed: FileFailure[] }> {
  const failed: FileFailure[] = [];
  let entries: StoredEntry[] = [];
  await unlessFailed(failed, key, async () => {
    entries = await read();
  });
  return { entries, failed };
}

const NOWHERE: SiteAreas = {
  replica: null,
  originals: null,
  delivery: null,
  furtherDelivery: [],
  derived: [],
  transient: [],
  stored: [],
  foreign: [],
};

/** What {@link restoreStored} did: the keys it put back, the keys whose file differs from the backup and stays, the files it could neither compare nor put back, and the keys the areas of the environment left out ({@link sortBackedUp}). */
export interface StoredRestore {
  written: string[];
  kept: string[];
  failed: FileFailure[];
  left: string[];
}

/** The versions of the files the `pre-restore` backup `id` holds besides the originals, as ETags by key; none, with a warning, when its lists cannot be read, since the app is stopped by then. */
export async function heldVersions(
  ctx: Pick<OpsContext, "backups" | "location" | "out">,
  id: string,
): Promise<Map<string, string>> {
  try {
    const manifest = await readManifest(ctx, id);
    const site = await readJsonl<SiteEntry>(ctx, ctx.location + keys.site(id));
    return new Map(
      [
        ...("entries" in site ? site.entries : []),
        ...(manifest === null ? [] : await storedEntries(ctx, manifest)),
      ].map((entry) => [entry.key, entry.etag]),
    );
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    ctx.out.warn(
      fixedText`the lists of the pre-restore backup ${literal(id)} could not be read again, so no stored file that changed since is replaced: ${messageOf(cause)}`,
    );
    return new Map();
  }
}

/**
 * Puts back every file of `stored` that is missing, and replaces one that differs only when `replaces` allows it for
 * the version in the store, since a version no backup holds would be lost. Never deletes a file. A file it cannot
 * compare or write is `failed` and does not end the restore, since the app is stopped meanwhile. In a dry run it only
 * names the files.
 */
export async function restoreStored(
  ctx: OpsContext,
  { stored: entries, left }: Pick<BackedUpFiles, "stored" | "left">,
  options: { replaces: (current: ObjectInfo) => boolean; dryRun?: boolean; beforeWrite?: () => void },
): Promise<StoredRestore> {
  const result: StoredRestore = { written: [], kept: [], failed: [], left };
  const live = new Map<string, ObjectInfo>();
  const unlisted: FileFailure[] = [];
  if (entries.length > 0)
    await unlessFailed(unlisted, "", async () =>
      (await listStore(ctx, true)).files.forEach((info) => live.set(info.key, info)),
    );
  for (const entry of entries) {
    await unlessFailed(result.failed, entry.key, async () => {
      const current = live.get(entry.key) ?? (await ctx.app.head(entry.key));
      if (await holdsVersion(ctx, current, entry)) return;
      if (current !== null && !options.replaces(current)) {
        result.kept.push(entry.key);
        return;
      }
      if (options.dryRun !== true) {
        options.beforeWrite?.();
        await transfer(ctx.backups, ctx.location + entry.object, ctx.app, entry.key, undefined, { replace: true });
      }
      result.written.push(entry.key);
    });
  }
  return result;
}

/** Says which files of backup `id` {@link restoreStored} could neither compare nor put back. */
export function warnFailed(ctx: Pick<OpsContext, "out">, id: string, failed: readonly FileFailure[]): void {
  if (failed.length > 0)
    ctx.out.warn(
      fixedText`${failed.length} stored file(s) could not be compared or put back: ${describeFailures(failed)}`,
      {
        hint: fixedText`once the cause is gone, put back what is missing from the copies stored.jsonl of backup ${literal(id)} names`,
      },
    );
}

/** Says which stored files differ from backup `id` and stay as they are, and `why`. */
export function warnKept(ctx: Pick<OpsContext, "out">, id: string, kept: readonly string[], why: string): void {
  if (kept.length > 0)
    ctx.out.warn(
      fixedText`${kept.length} stored file(s) changed since backup ${literal(id)} and stay as they are, since ${literal(why)}: ${firstOf(kept)}`,
      { hint: fixedText`compare them with the copies stored.jsonl of the backup names` },
    );
}

async function newestManifest(ctx: Pick<OpsContext, "backups" | "location" | "envName">): Promise<Manifest | null> {
  const found = new Map<string, number>();
  for (const info of await ctx.backups.list(`${ctx.location}backups/`)) {
    const id = /^backups\/([^/]+)\/manifest\.json$/.exec(info.key.slice(ctx.location.length))?.[1];
    const parsed = id === undefined ? null : parseBackupId(id);
    if (id !== undefined && parsed?.env === ctx.envName) found.set(id, parsed.at);
  }
  const newest = [...found].sort((a, b) => a[1] - b[1]).at(-1)?.[0];
  return newest === undefined ? null : readManifest(ctx, newest);
}

/** Warns when the areas of the environment are not those of its newest backup: the project here may be of another release than the running app. */
export async function warnMovedAreas(ctx: OpsContext): Promise<void> {
  const manifest = await newestManifest(ctx).catch((cause: unknown) => {
    if (!(cause instanceof OpsError)) throw cause;
    ctx.out.warn(fixedText`the areas of the newest backup cannot be compared: ${messageOf(cause)}`);
    return null;
  });
  if (manifest === null) return;
  const now = ctx.env.app.areas;
  const before: SiteAreas = manifest.areas ?? { ...now, delivery: manifest.site.prefix };
  const moved = movedAreas(before, now);
  if (moved.length > 0)
    ctx.out.warn(
      fixedText`since backup ${literal(manifest.id)} the places of the files changed: ${joined(moved, "; ")}`,
      {
        hint: fixedText`check that the project here is the release that runs; files under the earlier prefix count as stored content`,
      },
    );
}
