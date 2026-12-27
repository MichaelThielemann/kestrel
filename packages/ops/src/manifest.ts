import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { OpsContext } from "./context.ts";
import { messageOf, OpsError } from "./errors.ts";
import { fromJsonl, keys, parseJson, type Manifest, type SiteEntry } from "./layout.ts";
import { fixedText } from "./redact.ts";

function isManifest(value: unknown): value is Manifest {
  return typeof value === "object" && value !== null && Reflect.get(value, "schema") === "kestrel-ops/backup@1";
}

/** The fix for a backup that cannot be used. */
export const OTHER_BACKUP_HINT = fixedText`choose another backup of kestrel backup list`;

/** Reads a backup's manifest; null when it has none (an incomplete backup). */
export async function readManifest(
  ctx: Pick<OpsContext, "backups" | "location">,
  id: string,
): Promise<Manifest | null> {
  const data = await ctx.backups.get(ctx.location + keys.manifest(id));
  if (data === null) return null;
  let value: unknown;
  try {
    value = parseJson(data);
  } catch (cause) {
    throw new OpsError(
      `backup ${id}: manifest.json is no valid JSON, so the backup cannot be read: ${messageOf(cause)}`,
      1,
      "manifest.json",
      { cause, hint: OTHER_BACKUP_HINT },
    );
  }
  if (!isManifest(value))
    throw new OpsError(
      `backup ${id}: manifest.json has an unknown format, so this kestrel-ops cannot read the backup`,
      1,
      "manifest.json",
      { hint: fixedText`use the kestrel-ops release that wrote it, or another backup` },
    );
  return value;
}

/** The entries of a JSON lines file of a backup, or why there are none. */
export type JsonLines<T> = { entries: T[] } | { missing: true } | { unreadable: string };

/** Reads a JSON lines file of the backup location. */
export async function readJsonl<T>(ctx: Pick<OpsContext, "backups">, key: string): Promise<JsonLines<T>> {
  const data = await ctx.backups.get(key);
  if (data === null) return { missing: true };
  try {
    return { entries: boundaryCast<T[]>(fromJsonl(data), "json") };
  } catch (cause) {
    return { unreadable: `no valid JSON lines: ${messageOf(cause)}` };
  }
}

/** The keys a backup's `site.jsonl` lists; null when it is missing or cannot be parsed. */
export async function siteKeys(ctx: Pick<OpsContext, "backups" | "location">, id: string): Promise<string[] | null> {
  const list = await readJsonl<SiteEntry>(ctx, ctx.location + keys.site(id));
  return "entries" in list ? list.entries.map((entry) => entry.key) : null;
}

/** What is wrong with a list of a backup; null when it was read. */
export const problemOf = (list: JsonLines<unknown>): string | null =>
  "missing" in list ? "missing" : "unreadable" in list ? list.unreadable : null;
