import { randomUUID } from "node:crypto";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import {
  canonicalMediaType,
  mediaTypeAllowed,
  mediaTypeEssence,
  verifiedMediaType,
} from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";
import type { Media, MediaError, MediaItem, MoveFailures, PreparedUpload, Upload, UploadedFile } from "./types.ts";
import { COLLECTION, PIXELS_HINT, READY, REMOVING, SVG } from "./constants.ts";
import {
  isReady,
  keyFor,
  metadataStateOf,
  nextUpdatedAt,
  parseProvenance,
  safeFolder,
  sha256,
  unstrippableMessage,
} from "./helpers.ts";
import { writtenUnder } from "./claims.ts";
import type { MediaReason } from "./reasons.ts";
import { imageSize } from "./imageSize.ts";
import { namedFolder } from "./limits.ts";
import { stripImageMetadata } from "./stripMetadata.ts";
import { correctFileName, correctUploadName, nameFor, safeName } from "./names.ts";
import { isShortened } from "./uploadedNames.ts";

export function createUploads(rt: Runtime) {
  const { config, blobs, db, logger, now, fallbackLocale } = rt.env;

  const beingReplaced = (id: string) =>
    err(
      failure(
        "CONFLICT",
        `media/default: ${id} is being replaced or has just changed, so its metadata was not removed`,
        { details: { reason: "replace-in-progress" } },
      ),
    );

  const stripOne = async (
    item: MediaItem,
  ): Promise<Result<{ copyError: MediaError | null; changed: boolean }, MediaError>> => {
    if (rt.rows.claimed(item)) return beingReplaced(item.id);
    const blob = await blobs.get(item.key);
    if (isErr(blob)) return blob;
    if (blob.value === null)
      return err(
        failure(
          "NOT_FOUND",
          `media/default: the original of ${item.id} is missing, so its metadata cannot be removed`,
          {
            details: { reason: "missing" },
            hint: "put the file back from a copy of the blob store; media.reconcile lists its key under rowsWithoutBlob",
          },
        ),
      );
    const current = sha256(blob.value);
    const stripped = stripImageMetadata(blob.value);
    const cleaned = stripped.kind === "unsupported" || stripped.kind === "malformed" ? null : sha256(stripped.data);
    const pixels = imageSize(blob.value);
    const unknownOr = (noted: number | null | undefined, read: number | undefined): boolean =>
      (noted ?? null) === null || noted === read;
    const cleanedBefore =
      current === cleaned &&
      (item.replaceClaim ?? null) === null &&
      item.replaced !== true &&
      unknownOr(item.width, pixels?.width) &&
      unknownOr(item.height, pixels?.height);
    const recorded = [item.checksum, item.sourceChecksum].filter((checksum) => typeof checksum === "string");
    if (recorded.length > 0 && !recorded.includes(current) && !writtenUnder(item, current) && !cleanedBefore)
      return err(
        failure(
          "CONFLICT",
          `media/default: the stored original of ${item.id} is not the one its row records, so its metadata was not removed`,
          {
            details: { reason: "not-as-recorded" satisfies MediaReason },
            hint: `send the right file with media.replace (replaceOriginals), or put the original with the checksum ${recorded.join(" or ")} back at ${item.key}`,
          },
        ),
      );
    if (stripped.kind === "unsupported")
      return err(
        failure(
          "UNSUPPORTED",
          `media/default: ${item.id} is not a JPEG, PNG, WebP or GIF file, so its metadata cannot be removed`,
          { details: { reason: "unreadable" } },
        ),
      );
    if (stripped.kind === "malformed" || cleaned === null)
      return err(
        failure(
          "UNSUPPORTED",
          `media/default: ${item.id} could not be read to its end, so its metadata cannot be removed`,
          { details: { reason: "unreadable" } },
        ),
      );
    if (current === cleaned && item.checksum === cleaned && item.size === stripped.data.byteLength) {
      if (item.metadataState === "cleaned" || item.metadataState === "clean")
        return ok({ copyError: null, changed: false });
      const marked = await rt.rows.updateUnclaimed(
        { id: item.id, ...READY, key: item.key, checksum: cleaned },
        { metadataState: "clean" },
      );
      return isErr(marked) ? marked : ok({ copyError: null, changed: false });
    }
    const held = await rt.claims.claim(item, cleaned);
    if (isErr(held)) return held;
    if (held.value === null) return beingReplaced(item.id);
    const claim = held.value;
    const rewrite = async (): Promise<Result<void, MediaError>> => {
      let written: { previous: Uint8Array | null } | null = null;
      const giveUp = async <T>(outcome: T): Promise<T> => {
        await claim.giveUp(written);
        return outcome;
      };
      try {
        if (current !== cleaned) {
          const again = await blobs.get(item.key);
          if (isErr(again)) return await giveUp(again);
          const still = await claim.hold();
          if (isErr(still)) return await giveUp(still);
          if (still.value === null || !isReady(still.value) || again.value === null || sha256(again.value) !== current)
            return await giveUp(beingReplaced(item.id));
          written = { previous: again.value };
          const rewritten = await blobs.put(item.key, stripped.data, { contentType: item.contentType });
          if (isErr(rewritten)) return await giveUp(rewritten);
        }
        const origin = item.sourceChecksum ?? item.checksum ?? current;
        const done = await claim.record({
          size: stripped.data.byteLength,
          checksum: cleaned,
          sourceChecksum: origin === cleaned ? null : origin,
          updatedAt: nextUpdatedAt(now(), item.updatedAt),
          metadataState: "cleaned",
        });
        if (isErr(done)) return await giveUp(done);
        if (done.value > 0) return ok();
        return await giveUp(
          err(
            failure(
              "CONFLICT",
              `media/default: ${item.id} changed while its metadata was removed, so the outcome was not recorded`,
              { details: { reason: "stale" }, hint: "run media.stripStored again" },
            ),
          ),
        );
      } catch (cause) {
        await giveUp(undefined);
        throw cause;
      }
    };
    const rewritten = await rewrite();
    const copied = await rt.copies.settle(item);
    if (!isErr(rewritten)) return ok({ copyError: isErr(copied) ? copied.error : null, changed: true });
    if (isErr(copied))
      logger.error(
        `media/default: the public copy of ${item.id} could not be brought up to date: ${copied.error.message}`,
        { id: item.id, ...errorData(copied.error), hint: "run media.syncPublic once the store answers again" },
      );
    return rewritten;
  };

  const noteFailure = (outcome: MoveFailures, list: keyof MoveFailures, id: string, error: MediaError): void => {
    (outcome[list] ??= []).push({ id, message: error.message });
    logger.error(
      `media/default: ${list === "failed" ? "could not move" : "could not update the public copy of"} ${id}: ${error.message}`,
      { id, ...errorData(error) },
    );
  };

  const prepareUpload = (
    file: UploadedFile,
    folder: string,
    svgSanitized: boolean,
    taken?: string,
  ): Result<PreparedUpload, MediaError> => {
    const verified = verifiedMediaType(file.contentType, file.data);
    const contentType = canonicalMediaType(verified);
    const essence = contentType === null ? null : mediaTypeEssence(contentType);
    if (
      contentType === null ||
      essence === null ||
      !mediaTypeAllowed(config.allowedTypes, config.deniedTypes, essence)
    ) {
      const declared = verified === file.contentType ? "" : ` (declared as ${JSON.stringify(file.contentType)})`;
      return err(failure("UNSUPPORTED", `media/default: type ${JSON.stringify(verified)}${declared} is not allowed`));
    }
    if (file.data.byteLength > config.maxBytes)
      return err(failure("PAYLOAD_TOO_LARGE", `media/default: file exceeds ${config.maxBytes} bytes`));
    const folderPath = safeFolder(folder);
    if (isErr(folderPath)) return folderPath;
    const sanitized = svgSanitized && essence === SVG;
    const name = nameFor(file.filename, contentType, sanitized);
    const stripped = stripImageMetadata(file.data);
    const stripping = config.stripImageMetadata !== false;
    const data = stripping && stripped.kind === "stripped" ? stripped.data : file.data;
    const checksum = sha256(data);
    const sent = data === file.data ? checksum : sha256(file.data);
    const filename = taken === undefined ? name : safeName(taken);
    const shortened = isShortened(
      taken === undefined ? correctUploadName(file.filename, contentType, sanitized) : correctFileName(taken),
    );
    return ok({
      file,
      contentType,
      essence,
      folder: folderPath.value,
      name,
      filename,
      shortened,
      location: keyFor(folderPath.value, filename),
      stripped,
      stripping,
      sanitized,
      data,
      checksum,
      sent,
    });
  };

  const sameBytes = (item: MediaItem, prepared: PreparedUpload): boolean =>
    (item.checksum !== null && [prepared.checksum, prepared.sent].includes(item.checksum)) ||
    item.sourceChecksum === prepared.sent;

  const stillUploading = (item: MediaItem): boolean =>
    item.status === "uploading" && now() - item.updatedAt < config.uploadStaleAfterMs;

  const uploadUnderWay = (id: string): MediaError =>
    failure("TRANSIENT", `media/default: ${id} is still being uploaded`);

  const beingDeleted = (id: string): MediaError =>
    failure("TRANSIENT", `media/default: the files of an earlier item or upload with the id ${id} are being deleted`, {
      details: { reason: "delete-in-progress" },
      hint: "upload the file again once the delete is done",
    });

  const idTaken = (id: string): MediaError =>
    failure("CONFLICT", `media/default: ${id} already exists`, {
      details: { collection: COLLECTION, reason: "exists" },
    });

  const finishDelete = async (id: string): Promise<Result<void, MediaError>> => {
    const row = await db.findOne<MediaItem>(COLLECTION, { id });
    if (isErr(row)) return row;
    if (row.value?.status !== REMOVING && row.value?.status !== "failed") return ok();
    if (rt.rows.claimed(row.value)) return err(beingDeleted(id));
    if (row.value.status !== REMOVING) return ok();
    const deleted = await rt.holds.deleteAsRead(row.value);
    if (isErr(deleted)) return deleted;
    return deleted.value ? ok() : err(beingDeleted(id));
  };

  const undoUpload = async (id: string, key: string, name: string, startedAt: number): Promise<void> => {
    const keys = [...(config.publicCopy === undefined ? [] : [rt.locations.copyKey(id, name)]), key];
    const withdrawn = await rt.holds.withdraw(id, keys, now() - startedAt >= config.uploadStaleAfterMs);
    if (isErr(withdrawn))
      logger.error(`media/default: could not remove the files of the abandoned upload ${id}`, {
        id,
        key,
        ...errorData(withdrawn.error),
        hint: "run media.reconcileDelete and media.syncPublic once the store answers again",
      });
  };

  const storeUpload = async (
    prepared: PreparedUpload,
    provenance: unknown,
    givenId: string | undefined,
  ): Promise<Result<Upload, MediaError>> => {
    const {
      file,
      contentType,
      essence,
      name,
      filename,
      shortened,
      location,
      stripped,
      stripping,
      sanitized,
      data,
      checksum,
      sent,
    } = prepared;
    const released = await rt.locations.releaseFailed(location, givenId);
    if (isErr(released)) return released;
    if (givenId !== undefined) {
      const finished = await finishDelete(givenId);
      if (isErr(finished)) return finished;
      const byId = await db.findOne<Document>(COLLECTION, { id: givenId });
      if (isErr(byId)) return byId;
      if (byId.value !== null) {
        const item = rt.rows.resolveWith(byId.value, fallbackLocale);
        if (stillUploading(item)) return err(uploadUnderWay(givenId));
        return isReady(item) && item.location === location && sameBytes(item, prepared)
          ? ok({ item, created: false })
          : err(idTaken(givenId));
      }
    }
    const existing = await rt.locations.existingFor(prepared);
    if (isErr(existing)) return existing;
    if (existing.value !== null)
      return givenId === undefined
        ? ok({ item: existing.value, created: false })
        : err(rt.locations.locationConflict(location, shortened));
    if (stripping && config.unstrippableImages !== "store") {
      const refusal = unstrippableMessage(file.filename, stripped, essence, file.data);
      if (refusal !== null)
        return err(failure("UNSUPPORTED", refusal.message, { details: refusal.details, hint: refusal.hint }));
    }
    const size = essence.startsWith("image/") ? imageSize(data) : null;
    if (
      givenId === undefined &&
      config.maxPixels !== undefined &&
      size !== null &&
      size.width * size.height > config.maxPixels
    ) {
      const { width, height } = size;
      return err(
        failure(
          "VALIDATION",
          `media/default: ${name} has ${width} x ${height} pixels, more than the ${config.maxPixels} allowed, so it was not stored`,
          { details: { reason: "too-many-pixels", width, height, maxPixels: config.maxPixels }, hint: PIXELS_HINT },
        ),
      );
    }
    const parsedProvenance = parseProvenance(provenance);
    if (isErr(parsedProvenance)) return parsedProvenance;
    const id = givenId ?? randomUUID();
    const key = rt.locations.idKey(id, name);
    const at = now();
    const own = randomUUID();
    const folderReady = await rt.locations.ensureFolder(prepared.folder);
    if (isErr(folderReady)) return folderReady;
    const metadataState = metadataStateOf(stripping, stripped, essence, file.data);
    const created = await db.createOne<Document>(COLLECTION, {
      id,
      filename,
      folder: prepared.folder,
      location,
      contentType,
      size: data.byteLength,
      key,
      checksum,
      sourceChecksum: sent === checksum ? null : sent,
      status: "uploading",
      createdAt: at,
      updatedAt: at,
      provenance: parsedProvenance.value,
      width: size?.width ?? null,
      height: size?.height ?? null,
      alt: {},
      title: {},
      description: {},
      textOrigin: {},
      svgSanitized: sanitized,
      metadataState,
      replaceClaim: own,
    });
    if (isErr(created))
      return created.error.code !== "CONFLICT"
        ? created
        : givenId !== undefined && created.error.details?.field !== "location"
          ? err(idTaken(givenId))
          : err(rt.locations.locationConflict(location, shortened));
    const giveUp = async (): Promise<void> => {
      const marked = await db.updateMany<Document>(
        COLLECTION,
        { id, status: "uploading", replaceClaim: own },
        { status: "failed", updatedAt: now(), replaceClaim: null },
      );
      if (isErr(marked))
        logger.error(`media/default: could not mark ${id} as failed`, { id, key, ...errorData(marked.error) });
      await undoUpload(id, key, name, at);
    };
    const stored = await blobs.put(key, data, { contentType });
    if (isErr(stored)) {
      await giveUp();
      return stored;
    }
    if (config.publicCopy !== undefined) {
      const copied = await blobs.put(rt.locations.copyKey(id, name), data, {
        contentType: rt.locations.publishedTypeOf({ id, key, contentType, svgSanitized: sanitized }),
      });
      if (isErr(copied)) {
        await giveUp();
        return copied;
      }
    }
    const readyAt = now();
    const ready = await db.updateMany<Document>(
      COLLECTION,
      { id, status: "uploading", replaceClaim: own },
      { status: "ready", updatedAt: readyAt, replaceClaim: null },
    );
    if (isErr(ready)) return ready;
    if (ready.value === 0) {
      await undoUpload(id, key, name, at);
      return err(
        failure(
          "TRANSIENT",
          `media/default: storing ${name} took longer than ${config.uploadStaleAfterMs} ms, so the upload was given up and the file is not in the library`,
          { hint: "find out why the blob store is slow, or raise uploadStaleAfterMs" },
        ),
      );
    }
    if (stripping && stripped.kind === "malformed")
      logWarn(
        logger,
        `media/default: ${name} could not be read to its end, so it is stored as sent, with any metadata it holds, such as the place it was taken`,
        {
          id,
          name,
          hint: 'save or export it again as JPEG, PNG, WebP or GIF and upload that; with unstrippableImages "reject" such a file is refused',
        },
      );
    const item = rt.rows.resolveWith(
      { ...created.value, status: "ready", updatedAt: readyAt, replaceClaim: null },
      fallbackLocale,
    );
    if (givenId !== undefined) {
      const settled = await rt.copies.settle(item, { checksum, data });
      if (isErr(settled))
        logger.error(`media/default: could not check the public copy of ${id} after its import`, {
          id,
          ...errorData(settled.error),
          hint: "run media.syncPublic once the store answers again",
        });
    }
    return ok({ item, created: true });
  };

  const prepareNew = async (
    file: UploadedFile,
    folder: string,
    svgSanitized: boolean,
    taken?: string,
  ): Promise<Result<PreparedUpload, MediaError>> => {
    const path = await namedFolder(rt, folder, "folder");
    return isErr(path) ? path : prepareUpload(file, path.value, svgSanitized, taken);
  };

  const upload: Media["upload"] = async (file, folder = "", provenance, svgSanitized = false) => {
    const prepared = await prepareNew(file, folder, svgSanitized);
    return isErr(prepared) ? prepared : storeUpload(prepared.value, provenance, undefined);
  };

  const uploadWithId: Media["uploadWithId"] = async (
    id,
    file,
    folder = "",
    provenance,
    svgSanitized = false,
    filename,
  ) => {
    if (!isGeneratedId(id))
      return err(failure("VALIDATION", "media/default: an item id taken from outside must be a lower-case UUID"));
    const prepared = await prepareNew(file, folder, svgSanitized, filename);
    return isErr(prepared) ? prepared : storeUpload(prepared.value, provenance, id);
  };

  const planImport: Media["planImport"] = async (id, file, folder = "", provenance, svgSanitized = false, filename) => {
    if (!isGeneratedId(id))
      return err(failure("VALIDATION", "media/default: an item id taken from outside must be a lower-case UUID"));
    const prepared = await prepareNew(file, folder, svgSanitized, filename);
    if (isErr(prepared)) return prepared;
    const parsedProvenance = parseProvenance(provenance);
    if (isErr(parsedProvenance)) return parsedProvenance;
    const byId = await db.findOne<Document>(COLLECTION, { id });
    if (isErr(byId)) return byId;
    if (byId.value !== null) {
      const item = rt.rows.resolveWith(byId.value, fallbackLocale);
      if (stillUploading(item)) return err(uploadUnderWay(id));
      return ok(
        isReady(item) && item.location === prepared.value.location && sameBytes(item, prepared.value)
          ? { status: "unchanged", existingId: id }
          : { status: "conflict", existingId: id, reason: "exists" },
      );
    }
    const atLocation = await db.findOne<Document>(COLLECTION, { location: prepared.value.location });
    if (isErr(atLocation)) return atLocation;
    if (atLocation.value === null) return ok({ status: "new" });
    const item = rt.rows.resolveWith(atLocation.value, fallbackLocale);
    if (!isReady(item)) return ok({ status: "new" });
    return ok(
      sameBytes(item, prepared.value)
        ? { status: "unchanged", existingId: item.id, reason: "same-file" }
        : { status: "conflict", existingId: item.id, reason: "location" },
    );
  };

  const logLeftOut: Media["logLeftOut"] = (filename, error, { runId, requestId }) =>
    logWarn(logger, "media/default: a file was left out of an upload of several", {
      filename: safeName(filename),
      runId,
      ...(requestId === undefined ? {} : { requestId }),
      ...errorData(error),
    });

  return { stripOne, noteFailure, logLeftOut, prepareUpload, upload, uploadWithId, planImport };
}
