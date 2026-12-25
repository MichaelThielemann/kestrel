import { storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { amountOf, AreaMap, describeGroups, joined, movedAreas, type SiteAreas, type StoredGroup } from "./areas.ts";
import type { OpsContext } from "./context.ts";
import { copyInto, holdsVersion, KEPT_CHANGING } from "./copies.ts";
import { messageOf, OpsError } from "./errors.ts";
import { keys, parseBackupId, type Manifest, type SiteEntry, type StoredEntry } from "./layout.ts";
import { OTHER_BACKUP_HINT, problemOf, readJsonl, readManifest } from "./manifest.ts";
import { fixedText, literal } from "./redact.ts";
import { listMap, stableList, transfer, type ObjectInfo } from "./store.ts";

const SHOWN = 5;

const some = (named: readonly string[]): string => fixedText`${named.slice(0, SHOWN).join(", ")}${literal(named.length > SHOWN ? ", …" : "")}`;

/** Every file of the app's store, and whether the listing is complete: credentials that may list only parts of the store see the areas the environment and the modules name. */
export interface StoreListing {
  files: ObjectInfo[];
  complete: boolean;
}

/** Lists the app's store. */
export async function listStore(ctx: Pick<OpsContext, "app" | "env">): Promise<StoreListing> {
  try {
    return { files: await ctx.app.list(""), complete: true };
  } catch (cause) {
    if (storageReasonOf(cause) !== "storage-access-denied") throw cause;
  }
  const { areas } = ctx.env.app;
  const prefixes = [areas.originals, areas.delivery, ...areas.furtherDelivery, ...areas.derived, ...areas.stored.map((area) => area.prefix)];
  const files = new Map<string, ObjectInfo>();
  for (const prefix of prefixes) if (prefix !== null) for (const info of await ctx.app.list(prefix)) files.set(info.key, info);
  return { files: [...files.values()], complete: false };
}

/** What a listing that is not complete leaves unknown. */
export const PARTIAL_LISTING = fixedText`the credentials of the environment may not list the whole store, so files outside the areas the environment and the modules name are unknown, and no backup holds them`;

/** The fix for {@link PARTIAL_LISTING}. */
export const PARTIAL_LISTING_HINT = fixedText`give the access key of storage.credentials the right to list the bucket under storage.prefix`;

/** The files of the public site, as {@link stableList} lists them: those under the delivery areas that no other area holds. */
export async function deliveryFiles(ctx: Pick<OpsContext, "app" | "env" | "poll">): Promise<ObjectInfo[]> {
  const files: ObjectInfo[] = [];
  for (const prefix of [ctx.env.app.deliveryPrefix, ...ctx.env.app.areas.furtherDelivery]) files.push(...(await stableList(ctx.app, prefix, ctx.poll)));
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
    const copy = role === "originals" || role === "delivery" ? await copyInto(ctx, info, objects) : role === "stored" ? await copyStored(ctx, info, stored) : null;
    if (copy !== null && copy !== "changing" && copy.copied) copied += 1;
  }
  return copied;
}

async function copyStored(ctx: OpsContext, info: ObjectInfo, existing: Map<string, ObjectInfo>): Promise<{ entry: StoredEntry; copied: boolean } | "changing" | null> {
  try {
    return await copyInto(ctx, info, existing, { objectOf: keys.storedObject });
  } catch (cause) {
    if (cause instanceof OpsError && cause.code === KEPT_CHANGING) return "changing";
    throw cause;
  }
}

/** Copies the stored files of `listing` into the backup location, except those the backup holds as originals (`held`), and says where they are, with a warning about files in no area. */
export async function backUpStored(ctx: OpsContext, listing: StoreListing, held: ReadonlySet<string>): Promise<{ entries: StoredEntry[]; section: NonNullable<Manifest["stored"]> }> {
  const areas = AreaMap.of(ctx.env);
  const existing = await listMap(ctx.backups, `${ctx.location}stored/`);
  const entries: StoredEntry[] = [];
  const changing: string[] = [];
  for (const info of areas.only("stored", listing.files)) {
    if (held.has(info.key)) continue;
    const copy = await copyStored(ctx, info, existing);
    if (copy === "changing") changing.push(info.key);
    else if (copy !== null) entries.push(copy.entry);
  }
  const groups = areas.storedGroups(entries);
  const unnamed = groups.filter((group) => group.module === null);
  if (unnamed.length > 0) ctx.out.warn(unnamedFiles(unnamed), { hint: UNNAMED_HINT });
  if (changing.length > 0) ctx.out.warn(fixedText`${changing.length} stored file(s) changed each time they were copied, so the backup lacks them: ${some(changing)}`, { hint: fixedText`when another system writes there, add the prefix to app.foreignPrefixes of the environment` });
  if (!listing.complete) ctx.out.warn(PARTIAL_LISTING, { hint: PARTIAL_LISTING_HINT });
  return { entries, section: { count: entries.length, bytes: entries.reduce((n, entry) => n + entry.size, 0), groups, ...(changing.length > 0 ? { changing } : {}) } };
}

/** The fix for {@link unnamedFiles}. */
export const UNNAMED_HINT = fixedText`name their area in blobAreas of the project; when another system writes there, add the prefix to app.foreignPrefixes of the environment`;

/** Says how many files lie in no area, and what happens to them. */
export function unnamedFiles(groups: readonly StoredGroup[]): string {
  return fixedText`${amountOf(groups)} are in no area that the environment or a module names: ${describeGroups(groups)}; they count as stored content: a backup holds them, and no command deletes them`;
}

/** The files a backup lists in `stored.jsonl`; none for a backup of a release before 7, which has no such list. */
export async function storedEntries(ctx: Pick<OpsContext, "backups" | "location">, manifest: Manifest): Promise<StoredEntry[]> {
  if (manifest.stored === undefined) return [];
  const list = await readJsonl<StoredEntry>(ctx, ctx.location + keys.stored(manifest.id));
  if ("entries" in list) return list.entries;
  throw new OpsError(`backup ${manifest.id}: stored.jsonl is ${problemOf(list) ?? "missing"}`, 1, "stored.jsonl", { hint: OTHER_BACKUP_HINT });
}

/** The files of a backup besides the originals its database references, by what they are to this environment. */
export interface BackedUpFiles {
  /** Files of the public site, which a restore puts back exactly. */
  site: SiteEntry[];
  /** Other files, which a restore puts back and never deletes. */
  stored: StoredEntry[];
  /** True for a file of the public site that a restore may delete when the backup lacks it: one in a delivery area both now and when the backup was taken. */
  removable: (key: string) => boolean;
}

/** Sorts the files `site` and `stored` of backup `manifest` by the areas of the environment, and leaves out those in areas a restore does not write, naming them. */
export function sortBackedUp(ctx: Pick<OpsContext, "env" | "out">, manifest: Manifest, site: readonly SiteEntry[], stored: readonly StoredEntry[]): BackedUpFiles {
  const now = AreaMap.of(ctx.env);
  const then = new AreaMap(manifest.areas ?? { ...NOWHERE, delivery: manifest.site.prefix }, null);
  const files: BackedUpFiles = { site: [], stored: [], removable: (key) => now.roleOf(key) === "delivery" && then.roleOf(key) === "delivery" };
  const left: string[] = [];
  for (const entry of [...site, ...stored]) {
    const role = now.roleOf(entry.key);
    if (role === "delivery" && then.roleOf(entry.key) === "delivery") files.site.push(entry);
    else if (role === "delivery" || role === "originals" || role === "stored") files.stored.push(entry);
    else left.push(entry.key);
  }
  if (left.length > 0) ctx.out.warn(fixedText`${left.length} file(s) of backup ${literal(manifest.id)} are not put back, since the areas of today keep the replica, files the app writes again or files of another system there: ${some(left)}`);
  return files;
}

const NOWHERE: SiteAreas = { replica: null, originals: null, delivery: null, furtherDelivery: [], derived: [], transient: [], stored: [], foreign: [] };

/** What {@link restoreStored} did: the keys it put back, and the keys whose file differs from the backup and stays. */
export interface StoredRestore {
  written: string[];
  kept: string[];
}

/** The versions of the files backup `id` holds besides the originals, as ETags by key. */
export async function heldVersions(ctx: Pick<OpsContext, "backups" | "location">, id: string): Promise<Map<string, string>> {
  const manifest = await readManifest(ctx, id);
  const site = await readJsonl<SiteEntry>(ctx, ctx.location + keys.site(id));
  return new Map([...("entries" in site ? site.entries : []), ...(manifest === null ? [] : await storedEntries(ctx, manifest))].map((entry) => [entry.key, entry.etag]));
}

/**
 * Puts back every file of `entries` that is missing, and replaces one that differs only when `replaces` allows it for
 * the version in the store, since a version no backup holds would be lost. Never deletes a file. In a dry run it only
 * names the files.
 */
export async function restoreStored(ctx: OpsContext, entries: readonly StoredEntry[], options: { replaces: (current: ObjectInfo) => boolean; dryRun?: boolean; beforeWrite?: () => void }): Promise<StoredRestore> {
  const result: StoredRestore = { written: [], kept: [] };
  const live = entries.length === 0 ? new Map<string, ObjectInfo>() : new Map((await listStore(ctx)).files.map((info) => [info.key, info]));
  for (const entry of entries) {
    const current = live.get(entry.key) ?? (await ctx.app.head(entry.key));
    if (await holdsVersion(ctx, current, entry)) continue;
    if (current !== null && !options.replaces(current)) {
      result.kept.push(entry.key);
      continue;
    }
    result.written.push(entry.key);
    if (options.dryRun === true) continue;
    options.beforeWrite?.();
    await transfer(ctx.backups, ctx.location + entry.object, ctx.app, entry.key, undefined, { replace: true });
  }
  return result;
}

/** Says which stored files differ from backup `id` and stay as they are. */
export function warnKept(ctx: Pick<OpsContext, "out">, id: string, kept: readonly string[]): void {
  if (kept.length > 0) ctx.out.warn(fixedText`${kept.length} stored file(s) changed since backup ${literal(id)} and stay as they are, since no backup holds their present version: ${some(kept)}`, { hint: fixedText`compare them with the copies stored.jsonl of the backup names` });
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
  if (moved.length > 0) ctx.out.warn(fixedText`since backup ${literal(manifest.id)} the places of the files changed: ${joined(moved, "; ")}`, { hint: fixedText`check that the project here is the release that runs; files under the earlier prefix count as stored content` });
}
