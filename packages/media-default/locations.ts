import { mediaTypeEssence, NEUTRAL_TYPE } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";
import type { MediaError, MediaItem, PreparedUpload } from "./types.ts";
import { COLLECTION, FOLDERS, REMOVING, SVG, UPDATE_ATTEMPTS } from "./constants.ts";
import { isReady } from "./helpers.ts";
import { copyKeyOf, publishedFileOf, urlNameOf } from "./publicNames.ts";
import type { MediaReason } from "./reasons.ts";

export function createLocations(rt: Runtime) {
  const { config, db, logger, now, fallbackLocale } = rt.env;

  const idKey = (id: string, name: string): string => `${config.prefix}${id}/${name}`;

  const copyKey = (id: string, name: string): string => copyKeyOf(config, id, name);

  const publishedTypeOf = (
    item: Pick<MediaItem, "id" | "key" | "contentType"> & { svgSanitized?: boolean | null },
  ): string => {
    if (item.svgSanitized !== true && mediaTypeEssence(item.contentType) === SVG)
      logWarn(
        logger,
        `media/default: SVG ${item.id} did not pass sanitize.svg before it was stored, so its public copy is written as ${NEUTRAL_TYPE}`,
        { id: item.id, hint: "run sanitize.svg before the upload step, then upload the file as a new item" },
      );
    return publishedFileOf(item).contentType;
  };

  const locationTaken = async (location: string, exceptId?: string): Promise<Result<boolean, MediaError>> => {
    const row = await db.findOne<MediaItem>(COLLECTION, { location });
    if (isErr(row)) return row;
    if (row.value === null || row.value.id === exceptId) return ok(false);
    if (row.value.status !== REMOVING) return ok(true);
    const finished = await rt.removal.removeItem(row.value.id);
    return isErr(finished) ? finished : ok(false);
  };

  const locationConflict = (location: string, shortened = false): MediaError => {
    const details = {
      reason: "name-taken" satisfies MediaReason,
      collection: COLLECTION,
      field: "location",
      filename: urlNameOf(location),
    };
    if (!shortened)
      return failure("CONFLICT", `media/default: ${location} already exists`, {
        details,
        hint: "rename one of the two files, or choose another folder",
      });
    return failure(
      "CONFLICT",
      `media/default: ${location} already exists, and the name that was sent is shortened to it`,
      { details: { ...details, shortened }, hint: "give the file a shorter name of its own, or choose another folder" },
    );
  };

  const assertFreeLocation = async (
    location: string,
    exceptId?: string,
    shortened = false,
  ): Promise<Result<void, MediaError>> => {
    const taken = await locationTaken(location, exceptId);
    if (isErr(taken)) return taken;
    return taken.value ? err(locationConflict(location, shortened)) : ok();
  };

  const existingFor = async ({
    location,
    checksum,
    sent,
    shortened,
  }: PreparedUpload): Promise<Result<MediaItem | null, MediaError>> => {
    const row = await db.findOne<Document>(COLLECTION, { location });
    if (isErr(row)) return row;
    if (row.value === null) return ok(null);
    const item = rt.rows.resolveWith(row.value, fallbackLocale);
    return isReady(item) &&
      ((item.checksum !== null && [checksum, sent].includes(item.checksum)) || item.sourceChecksum === sent)
      ? ok(item)
      : err(locationConflict(location, shortened));
  };

  const releaseFailed = async (
    location: string,
    givenId?: string,
    attempts = UPDATE_ATTEMPTS,
  ): Promise<Result<void, MediaError>> => {
    const row = await db.findOne<MediaItem>(COLLECTION, { location });
    if (isErr(row)) return row;
    if (row.value === null) return ok();
    const item = row.value;
    if (item.status === REMOVING) {
      if (!rt.rows.claimed(item)) {
        const finished = await rt.holds.deleteAsRead(item);
        return isErr(finished) ? finished : ok();
      }
      const freed = await db.updateMany<Document>(
        COLLECTION,
        { id: item.id, status: REMOVING, location },
        { location: null },
      );
      return isErr(freed) ? freed : ok();
    }
    const abandoned = item.status === "uploading" && now() - item.updatedAt >= config.uploadStaleAfterMs;
    if (!abandoned && item.status !== "failed") return ok();
    if (item.id === givenId && rt.rows.claimed(item)) return ok();
    const deleted = await rt.holds.deleteAsRead(item);
    if (isErr(deleted)) return deleted;
    return deleted.value || attempts <= 1 ? ok() : releaseFailed(location, givenId, attempts - 1);
  };

  const ensureFolder = async (path: string): Promise<Result<void, MediaError>> => {
    if (path === "") return ok();
    const existing = await db.findOne(FOLDERS, { path });
    if (isErr(existing)) return existing;
    if (existing.value !== null) return ok();
    const created = await db.createOne(FOLDERS, { path, createdAt: now() });
    return isErr(created) ? created : ok();
  };

  return {
    idKey,
    copyKey,
    publishedTypeOf,
    locationTaken,
    locationConflict,
    assertFreeLocation,
    existingFor,
    releaseFailed,
    ensureFolder,
  };
}
