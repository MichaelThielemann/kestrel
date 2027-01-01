import { extname } from "node:path";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { publicFormOf } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Runtime } from "./runtime.ts";
import type { Media, MediaError, MediaItem } from "./types.ts";
import { isReady, metadataStateOf, nextUpdatedAt, parseProvenance, sha256, unstrippableMessage } from "./helpers.ts";
import { COLLECTION, PIXELS_HINT, REMOVING, TRASHED } from "./constants.ts";
import { imageSize } from "./imageSize.ts";
import { publishedFileOf, urlNameOf } from "./publicNames.ts";
import type { MediaReason } from "./reasons.ts";

export function createReplace(rt: Runtime) {
  const { config, blobs, db, logger, now, fallbackLocale } = rt.env;

  const publishedExtensionOf = (item: Pick<MediaItem, "key">): string => extname(urlNameOf(item.key)).slice(1);

  const settleCopy = async (item: MediaItem, bytes?: { checksum: string; data: Uint8Array }): Promise<void> => {
    const settled = await rt.copies.settle(item, bytes);
    if (!isErr(settled)) return;
    const data = errorData(settled.error);
    logger.error(
      `media/default: the public copy of ${item.id} could not be brought up to date after a replacement: ${settled.error.message}`,
      { id: item.id, ...data, hint: `${data.hint ?? "remove the cause"}, then run media.syncPublic` },
    );
  };

  const settledAs = async (item: MediaItem): Promise<Result<boolean, MediaError>> => {
    const stored = await blobs.get(item.key);
    if (isErr(stored)) return stored;
    if (stored.value === null || sha256(stored.value) !== item.checksum) return ok(false);
    const settled = await rt.copies.settle(item);
    if (isErr(settled)) return settled;
    const after = await rt.rows.readyRow(item.id);
    if (isErr(after)) return after;
    return ok(after.value?.checksum === item.checksum && (after.value.replaceClaim ?? null) === null);
  };

  const whyLost = async (id: string): Promise<MediaError> => {
    const found = await db.findOne<MediaItem>(COLLECTION, { id });
    if (isErr(found)) return found.error;
    const status = found.value?.status;
    const [reason, what, hint]: [MediaReason, string, string] =
      status === undefined || status === REMOVING
        ? ["deleted", "was deleted", "upload the file as a new item"]
        : status === TRASHED
          ? ["trashed", "was moved to the trash", "restore the item, then replace its file again"]
          : found.value !== null && rt.rows.claimed(found.value)
            ? [
                "replace-in-progress",
                "was taken over by another replacement",
                "look which file the item holds then, and replace it again if it is not the wanted one",
              ]
            : ["stale", "changed", "replace the file again"];
    return failure(
      "CONFLICT",
      `media/default: ${id} ${what} while its file was replaced, so the replacement was not recorded`,
      {
        details: { reason },
        hint,
      },
    );
  };

  const replace: Media["replace"] = async (id, file, provenance, svgSanitized = false) => {
    if (config.replaceOriginals !== true)
      return err(
        failure("CONFLICT", "media/default: replacing the file of an item is switched off, so nothing was replaced", {
          details: { reason: "replace-disabled" },
          hint: "set replaceOriginals to true to allow it; a replacement overwrites the stored original for good",
        }),
      );
    const row = await rt.rows.readyRow(id);
    if (isErr(row)) return row;
    if (row.value === null) return ok(null);
    const item = rt.rows.resolveWith(row.value, fallbackLocale);
    const prepared = rt.uploads.prepareUpload(file, item.folder, svgSanitized);
    if (isErr(prepared)) return prepared;
    const { contentType, essence, data, checksum, sent, stripped, stripping, sanitized } = prepared.value;
    const expected = publishedFileOf(item).contentType;
    if (essence !== item.contentType || publicFormOf(contentType, sanitized).extension !== publishedExtensionOf(item)) {
      return err(
        failure(
          "UNSUPPORTED",
          `media/default: the new file would not be published as ${expected} like ${item.filename}, so nothing was replaced`,
          { details: { reason: "type-mismatch", expected }, hint: "upload it as a new item" },
        ),
      );
    }
    const sameFile =
      (item.checksum !== null && [checksum, sent].includes(item.checksum)) || item.sourceChecksum === sent;
    if (sameFile && (item.replaceClaim ?? null) === null) {
      const current = await settledAs(item);
      if (isErr(current)) return current;
      if (current.value) return ok({ item, replaced: false });
    }
    if (stripping && config.unstrippableImages !== "store") {
      const refusal = unstrippableMessage(file.filename, stripped, essence, file.data);
      if (refusal !== null)
        return err(failure("UNSUPPORTED", refusal.message, { details: refusal.details, hint: refusal.hint }));
    }
    const size = essence.startsWith("image/") ? imageSize(data) : null;
    if (config.maxPixels !== undefined && size !== null && size.width * size.height > config.maxPixels) {
      const { width, height } = size;
      return err(
        failure(
          "VALIDATION",
          `media/default: the new file has ${width} x ${height} pixels, more than the ${config.maxPixels} allowed, so nothing was replaced`,
          { details: { reason: "too-many-pixels", width, height, maxPixels: config.maxPixels }, hint: PIXELS_HINT },
        ),
      );
    }
    const parsedProvenance = parseProvenance(provenance);
    if (isErr(parsedProvenance)) return parsedProvenance;
    const stored = row.value;
    const taken = await rt.claims.claim(stored);
    if (isErr(taken)) return taken;
    const claim = taken.value;
    if (claim === null)
      return err(
        failure("CONFLICT", `media/default: ${id} is being replaced or has just changed, so this file was not stored`, {
          details: { reason: "replace-in-progress" },
        }),
      );
    let written: { previous: Uint8Array | null } | null = null;
    const giveUp = async <T>(outcome: T): Promise<T> => {
      await claim.giveUp(written);
      await settleCopy(stored);
      return outcome;
    };
    const lost = async (): Promise<Result<never, MediaError>> => {
      await giveUp(undefined);
      return err(await whyLost(id));
    };
    const patch = {
      size: data.byteLength,
      checksum,
      sourceChecksum: sent === checksum ? null : sent,
      width: size?.width ?? null,
      height: size?.height ?? null,
      metadataState: metadataStateOf(stripping, stripped, essence, file.data),
      provenance: parsedProvenance.value,
      updatedAt: nextUpdatedAt(now(), stored.updatedAt),
      replaced: true,
    };
    try {
      const previous = await blobs.get(item.key);
      if (isErr(previous)) return await giveUp(previous);
      const before = await claim.hold();
      if (isErr(before)) return await giveUp(before);
      if (before.value === null || !isReady(before.value)) return await lost();
      written = { previous: previous.value };
      const put = await blobs.put(item.key, data, { contentType });
      if (isErr(put)) return await giveUp(put);
      if (config.publicCopy !== undefined) {
        const still = await claim.hold();
        if (isErr(still)) return await giveUp(still);
        if (still.value === null || !isReady(still.value)) return await lost();
        const published = { id, key: item.key, contentType, svgSanitized: sanitized };
        const copied = await blobs.put(rt.copies.keyOf(item), data, {
          contentType: rt.locations.publishedTypeOf(published),
        });
        if (isErr(copied)) return await giveUp(copied);
      }
      const done = await claim.record(patch);
      if (isErr(done)) return await giveUp(done);
      if (done.value === 0) return await lost();
    } catch (cause) {
      await giveUp(undefined);
      throw cause;
    }
    await settleCopy(stored, { checksum, data });
    return ok({
      item: rt.rows.resolveWith({ ...stored, ...patch, replaceClaim: null, replaceUntil: null }, fallbackLocale),
      replaced: true,
    });
  };

  return { replace };
}
