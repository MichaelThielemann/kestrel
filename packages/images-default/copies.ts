import type { MediaFile } from "@michaelthielemann/kestrel-contracts/media";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import { fileOf, publicTreeOf, publicTypeOf, sha256 } from "./helpers.ts";
import type { Content, CopyOutcome, Lease, Original, Retired, Variant } from "./types.ts";
import { RETIRED, VARIANTS } from "./collections.ts";
import { contentTypeOf } from "./generate.ts";

export function createCopies(rt: Runtime) {
  const { config, blobs, db, library, now } = rt.env;

  function publicTree(): string {
    return publicTreeOf(config);
  }

  function copyKey(mediaId: string, file: string): string {
    return `${publicTree()}${mediaId}/variants/${file}`;
  }

  function variantKey(mediaId: string, size: string, ext: string): string {
    return `${config.prefix}${mediaId}/${size}.${ext}`;
  }

  async function putCopy(
    mediaId: string,
    file: string,
    data: Uint8Array,
    contentType: string,
  ): Promise<Result<boolean, KestrelError>> {
    const key = copyKey(mediaId, file);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const hidden = await rt.store.isHidden(mediaId);
      if (isErr(hidden)) return hidden;
      if (hidden.value) return ok(false);
      const put = await blobs.put(key, data, { contentType });
      if (isErr(put)) return put;
      const hiddenMeanwhile = await rt.store.isHidden(mediaId);
      if (isErr(hiddenMeanwhile)) return hiddenMeanwhile;
      if (!hiddenMeanwhile.value) return ok(true);
      const withdrawn = await blobs.remove(key);
      if (isErr(withdrawn)) return withdrawn;
    }
    return err(
      failure(
        "TRANSIENT",
        `images: media/${mediaId} was hidden during each of 3 attempts to write its copy ${file}, so the copy was removed`,
      ),
    );
  }

  async function removeAllCopies(mediaId: string): Promise<Result<number, KestrelError>> {
    if (config.publicCopy === undefined) return ok(0);
    const listed = await blobs.list(`${publicTree()}${mediaId}/variants/`);
    if (isErr(listed)) return listed;
    for (const info of listed.value) {
      const removed = await blobs.remove(info.key);
      if (isErr(removed)) return removed;
    }
    return ok(listed.value.length);
  }

  async function heldSizes(mediaId: string): Promise<Result<(row: Variant) => boolean, KestrelError>> {
    const rendered = await blobs.list(`${config.prefix}${mediaId}/`);
    if (isErr(rendered)) return rendered;
    const sizes = new Map(rendered.value.map(({ key, size }) => [key, size]));
    const hidden = config.publicCopy === undefined ? ok(true) : await rt.store.isHidden(mediaId);
    if (isErr(hidden)) return hidden;
    if (hidden.value) return ok((row) => sizes.get(row.key) === row.bytes);
    const copied = await blobs.list(`${publicTree()}${mediaId}/variants/`);
    if (isErr(copied)) return copied;
    for (const { key, size } of copied.value) sizes.set(key, size);
    return ok((row) => sizes.get(row.key) === row.bytes && sizes.get(copyKey(mediaId, fileOf(row))) === row.bytes);
  }

  async function loadOriginal(mediaId: string): Promise<Result<Original | null, KestrelError>> {
    const loaded = await library.load(mediaId);
    if (isErr(loaded)) return loaded;
    if (loaded.value === null) return ok(null);
    const { data, file } = loaded.value;
    return ok({ data, publishedType: file.publishedType, hash: sha256(data) });
  }

  async function contentFor(item: MediaFile, row: Variant | null): Promise<Result<Content | null, KestrelError>> {
    if (row !== null && row.state !== "planned" && row.bytes > 0) {
      const rendered = await blobs.get(row.key);
      if (isErr(rendered)) return rendered;
      if (rendered.value !== null)
        return ok({ data: rendered.value, contentType: publicTypeOf(contentTypeOf(row.format)), rendered: true });
    }
    const original = await loadOriginal(item.id);
    if (isErr(original)) return original;
    if (original.value === null) return ok(null);
    return ok({ data: original.value.data, contentType: original.value.publishedType, rendered: false });
  }

  async function keepCopyOwned(lease: Lease, file: string, wroteRow: boolean): Promise<Result<boolean, KestrelError>> {
    const mediaId = lease.mediaId;
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    const owner = await rt.store.ownerOf(mediaId, file);
    if (isErr(owner)) return owner;
    if (media.value !== null && owner.value.row !== null) return ok(true);
    if (media.value !== null && owner.value.retired !== null) {
      if (!wroteRow) return ok(true);
      const original = await contentFor(media.value, null);
      if (isErr(original) || original.value === null) return isErr(original) ? original : ok(true);
      const put = await rt.leases.putCopyHeld(lease, file, original.value.data, original.value.contentType);
      return isErr(put) ? put : ok(put.value === true);
    }
    const undone = await blobs.remove(copyKey(mediaId, file));
    return isErr(undone) ? undone : ok(false);
  }

  async function writeRowCopy(
    lease: Lease,
    item: MediaFile,
    row: Variant,
    heldSize?: number,
  ): Promise<Result<CopyOutcome, KestrelError>> {
    const content = await contentFor(item, row);
    if (isErr(content) || content.value === null) return isErr(content) ? content : ok("missing");
    const heldOther = heldSize !== undefined && heldSize !== content.value.data.byteLength;
    const put = await rt.leases.putCopyHeld(lease, fileOf(row), content.value.data, content.value.contentType);
    if (isErr(put) || put.value !== true) return isErr(put) ? put : ok("skipped");
    const kept = await keepCopyOwned(lease, fileOf(row), true);
    if (isErr(kept) || !kept.value) return isErr(kept) ? kept : ok("skipped");
    if (!heldOther) return ok("written");
    const renewed = await rt.leases.updateAsRead(row, { renders: Math.max((row.renders ?? 0) + 1, 2) });
    if (isErr(renewed)) return renewed;
    if (renewed.value !== null) rt.store.raiseVariantsChanged([item.id]);
    return ok("written");
  }

  async function requeueUnrecorded(lease: Lease, rowId: string): Promise<Result<boolean, KestrelError>> {
    const found = await db.findOne<Variant>(VARIANTS, { id: rowId });
    if (isErr(found) || found.value === null) return isErr(found) ? found : ok(false);
    const row = found.value;
    if (row.state === "planned" || row.bytes === 0) return ok(false);
    const held = await blobs.get(row.key);
    if (isErr(held)) return held;
    if (held.value !== null && held.value.byteLength === row.bytes) return ok(false);
    const requeued = await rt.leases.updateAsRead(row, {
      state: "pending",
      attempts: 0,
      error: null,
      errorCode: null,
      renders: (row.renders ?? 0) + 1,
      updatedAt: now(),
    });
    if (isErr(requeued)) return requeued;
    if (requeued.value !== null) rt.store.raiseVariantsChanged([lease.mediaId]);
    return ok(requeued.value !== null);
  }

  async function removeRetiredRender(mediaId: string, file: string): Promise<Result<void, KestrelError>> {
    const owner = await rt.store.ownerOf(mediaId, file);
    if (isErr(owner)) return owner;
    if (owner.value.row !== null || owner.value.retired === null) return ok(undefined);
    return blobs.remove(`${config.prefix}${mediaId}/${file}`);
  }

  async function writeOwnedCopy(
    lease: Lease,
    media: MediaFile,
    file: string,
    heldSize?: number,
  ): Promise<Result<CopyOutcome, KestrelError>> {
    const owner = await rt.store.ownerOf(media.id, file);
    if (isErr(owner)) return owner;
    if (owner.value.row !== null) return writeRowCopy(lease, media, owner.value.row, heldSize);
    if (owner.value.retired === null) return ok("skipped");
    const original = await contentFor(media, null);
    if (isErr(original) || original.value === null) return isErr(original) ? original : ok("missing");
    const put = await rt.leases.putCopyHeld(lease, file, original.value.data, original.value.contentType);
    if (isErr(put) || put.value !== true) return isErr(put) ? put : ok("skipped");
    const kept = await keepCopyOwned(lease, file, false);
    return isErr(kept) ? kept : ok(kept.value ? "written" : "skipped");
  }

  async function removeForeignCopy(lease: Lease, key: string, file: string): Promise<Result<boolean, KestrelError>> {
    const mediaId = lease.mediaId;
    const hidden = await rt.store.isHidden(mediaId);
    if (isErr(hidden)) return hidden;
    if (hidden.value) {
      const dropped = await blobs.remove(key);
      return isErr(dropped) ? dropped : ok(true);
    }
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    if (media.value !== null) {
      const owner = await rt.store.ownerOf(mediaId, file);
      if (isErr(owner)) return owner;
      if (owner.value.row !== null || owner.value.retired !== null) return ok(false);
    }
    const dropped = await blobs.remove(key);
    if (isErr(dropped)) return dropped;
    const after = await rt.store.readMedia(mediaId);
    if (isErr(after)) return after;
    if (after.value === null) return ok(true);
    const restored = await writeOwnedCopy(lease, after.value, file);
    if (isErr(restored)) return restored;
    return ok(restored.value !== "written");
  }

  async function writeCopiesOf(mediaId: string, lease: Lease): Promise<Result<void, KestrelError>> {
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    if (media.value === null) return ok(undefined);
    const item = media.value;
    const stored = await rt.store.rowsOfItem(mediaId);
    if (isErr(stored)) return stored;
    const written = new Set<string>();
    for (const row of stored.value.values()) {
      if (row.state === "planned") continue;
      const kept = await writeRowCopy(lease, item, row);
      if (isErr(kept)) return kept;
      written.add(fileOf(row));
    }
    return rt.store.eachRow<Retired>(RETIRED, { mediaId }, async (row) => {
      if (written.has(row.file)) return ok(undefined);
      const kept = await writeOwnedCopy(lease, item, row.file);
      return isErr(kept) ? kept : ok(undefined);
    });
  }

  return {
    publicTree,
    copyKey,
    variantKey,
    putCopy,
    removeAllCopies,
    loadOriginal,
    heldSizes,
    contentFor,
    requeueUnrecorded,
    removeRetiredRender,
    writeOwnedCopy,
    removeForeignCopy,
    writeCopiesOf,
  };
}
