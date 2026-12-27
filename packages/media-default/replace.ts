import { extname } from "node:path";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { publicFormOf } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { err, failure, isErr, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Runtime } from "./runtime.ts";
import type { Media, MediaItem } from "./types.ts";
import { metadataStateOf, nextUpdatedAt, parseProvenance, unstrippableMessage } from "./helpers.ts";
import { PIXELS_HINT } from "./constants.ts";
import { imageSize } from "./imageSize.ts";
import { publishedFileOf, urlNameOf } from "./publicNames.ts";

export function createReplace(rt: Runtime) {
  const { config, blobs, logger, now, fallbackLocale } = rt.env;

  const publishedExtensionOf = (item: Pick<MediaItem, "key">): string => extname(urlNameOf(item.key)).slice(1);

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
    if ((item.checksum !== null && [checksum, sent].includes(item.checksum)) || item.sourceChecksum === sent)
      return ok({ item, replaced: false });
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
    const taken = await rt.rows.claim(stored);
    if (isErr(taken)) return taken;
    const claim = taken.value;
    if (claim === null)
      return err(
        failure("CONFLICT", `media/default: ${id} is being replaced or has just changed, so this file was not stored`, {
          details: { reason: "replace-in-progress" },
        }),
      );
    const targets = [{ key: item.key, type: contentType, previousType: item.contentType }];
    if (config.publicCopy !== undefined) {
      const copyKey = rt.locations.copyKey(id, publishedFileOf(item).name);
      targets.push({
        key: copyKey,
        type: rt.locations.publishedTypeOf({ id, key: item.key, contentType, svgSanitized: sanitized }),
        previousType: rt.locations.publishedTypeOf(item),
      });
    }
    const written: Array<{ key: string; previous: Uint8Array | null; previousType: string }> = [];
    const rollBack = async <T>(outcome: T): Promise<T> => {
      if (!(await claim.owns())) return outcome;
      for (const { key, previous, previousType } of written.reverse()) {
        const restored =
          previous === null ? await blobs.remove(key) : await blobs.put(key, previous, { contentType: previousType });
        if (isErr(restored))
          logger.error(`media/default: could not restore ${key} after a failed replacement of ${id}`, {
            id,
            key,
            ...errorData(restored.error),
          });
      }
      return outcome;
    };
    let recorded = false;
    try {
      for (const { key, type, previousType } of targets) {
        if (!(await claim.owns()))
          return err(
            failure(
              "CONFLICT",
              `media/default: the claim on ${id} was lost while its file was replaced, so the replacement stopped before it was recorded`,
              { details: { reason: "replace-in-progress" } },
            ),
          );
        const previous = await blobs.get(key);
        if (isErr(previous)) return await rollBack(previous);
        written.push({ key, previous: previous.value, previousType });
        const put = await blobs.put(key, data, { contentType: type });
        if (isErr(put)) return await rollBack(put);
      }
      const patch = {
        size: data.byteLength,
        checksum,
        sourceChecksum: sent === checksum ? null : sent,
        width: size?.width ?? null,
        height: size?.height ?? null,
        metadataState: metadataStateOf(stripping, stripped, essence, file.data),
        provenance: parsedProvenance.value,
        updatedAt: nextUpdatedAt(now(), stored.updatedAt),
      };
      const done = await claim.record(patch);
      if (isErr(done)) return await rollBack(done);
      if (done.value === 0)
        return await rollBack(
          err(
            failure(
              "CONFLICT",
              `media/default: ${id} changed while its file was replaced, so the replacement was not recorded`,
              { details: { reason: "stale" } },
            ),
          ),
        );
      recorded = true;
      return ok({
        item: rt.rows.resolveWith({ ...row.value, ...patch, replaceClaim: null, replaceUntil: null }, fallbackLocale),
        replaced: true,
      });
    } finally {
      if (!recorded) await claim.release();
    }
  };

  return { replace };
}
