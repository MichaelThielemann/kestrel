import type { OpsContext } from "./context.ts";
import { OpsError } from "./errors.ts";
import { keys, type BlobEntry, type SiteEntry } from "./layout.ts";
import { fixedText } from "./redact.ts";
import { sha256 } from "./sqlite.ts";
import { ObjectMissing, PreconditionFailed, transfer, type ObjectInfo } from "./store.ts";

const COPY_ATTEMPTS = 3;

/** The code of the {@link OpsError} for a file that something writes faster than it can be copied. */
export const KEPT_CHANGING = "file-kept-changing";

/** A file of the app's store with its copy in the backup location. */
export type CopiedEntry = { key: string; size: number; etag: string; object: string; objectEtag: string };

/** How {@link copyInto} checks and names a copy. */
export interface CopyInto {
  /** The key of the copy in the backup location; by default below `objects/`. */
  objectOf?: (key: string, etag: string) => string;
  /** The sha256 the row of an original names. */
  checksum?: string | null;
  /** Takes the sha256 of a file that does not hash to `checksum`; without it such a file ends the copy with an error. */
  mismatch?: ((found: string) => void) | undefined;
}

/** Copies the file `info` of the app's store into the backup location, unless `existing` lists that version already; null when the file is gone. */
export async function copyInto(
  ctx: OpsContext,
  info: ObjectInfo,
  existing: Map<string, ObjectInfo>,
  { objectOf = keys.object, checksum = null, mismatch }: CopyInto = {},
): Promise<{ entry: CopiedEntry; copied: boolean } | null> {
  let current: ObjectInfo | null = info;
  for (let attempt = 0; attempt < COPY_ATTEMPTS && current !== null; attempt++) {
    const source: ObjectInfo = current;
    const objectKey = objectOf(source.key, source.etag);
    const object = ctx.location + objectKey;
    const entry = (objectEtag: string): CopiedEntry => ({
      key: source.key,
      size: source.size,
      etag: source.etag,
      object: objectKey,
      objectEtag,
    });
    const known = existing.get(object) ?? (await ctx.backups.head(object));
    if (known && known.size === source.size) return { entry: entry(known.etag), copied: false };
    if (known)
      throw new OpsError(
        `${objectKey} holds ${known.size} bytes where ${source.key} has ${source.size}: the backup copy is damaged, every backup that lists it is incomplete, and a key of the backup location is never overwritten`,
        1,
        objectKey,
        {
          hint: fixedText`remove that object, which the next backup copies again, then run backup verify for the backups that list it`,
        },
      );
    let streamed: Uint8Array | null;
    try {
      streamed = await transfer(ctx.app, source.key, ctx.backups, object, source.etag);
    } catch (cause) {
      if (cause instanceof ObjectMissing) return null;
      if (!(cause instanceof PreconditionFailed)) throw cause;
      current = await ctx.app.head(source.key);
      continue;
    }
    const written = await ctx.backups.head(object);
    const now =
      written !== null && written.size === source.size && streamed === null && written.etag !== source.etag
        ? await ctx.app.head(source.key)
        : source;
    if (written !== null && written.size === source.size && now !== null && now.etag === source.etag) {
      if (streamed !== null && checksum !== null && sha256(streamed) !== checksum) {
        if (mismatch === undefined)
          throw new OpsError(
            `original ${source.key} does not hash to the checksum of its media row: the file in the store is damaged or was replaced from outside`,
            1,
            source.key,
            { hint: fixedText`put back the file of an earlier backup, or upload it again in place of this one` },
          );
        mismatch(sha256(streamed));
      }
      existing.set(object, written);
      return { entry: entry(written.etag), copied: true };
    }
    await ctx.backups.delete(object);
    current = now === source ? await ctx.app.head(source.key) : now;
  }
  if (current === null) return null;
  throw new OpsError(`${info.key} kept changing while it was copied, ${COPY_ATTEMPTS} times in a row`, 1, info.key, {
    code: KEPT_CHANGING,
    hint: fixedText`run the command again once nothing writes that key`,
  });
}

/** True when the file `info` of the app's store has the ETag of `entry` or of its copy. */
export const isVersionOf = (info: ObjectInfo | null | undefined, entry: BlobEntry | SiteEntry): boolean =>
  info !== null &&
  info !== undefined &&
  info.size === entry.size &&
  (info.etag === entry.etag || info.etag === entry.objectEtag);

/** True when the file `info` of the app's store holds the bytes of `entry`; it is read when the ETag does not tell. */
export async function holdsVersion(
  ctx: OpsContext,
  info: ObjectInfo | null | undefined,
  entry: BlobEntry | SiteEntry,
): Promise<boolean> {
  if (info === null || info === undefined || info.size !== entry.size) return false;
  if (isVersionOf(info, entry)) return true;
  const live = await ctx.app.get(entry.key);
  if (live === null) return false;
  const recorded = "sha256" in entry ? entry.sha256 : null;
  if (recorded !== null) return sha256(live) === recorded;
  const copy = await ctx.backups.get(ctx.location + entry.object);
  return copy !== null && sha256(live) === sha256(copy);
}
