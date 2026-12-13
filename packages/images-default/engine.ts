import { mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, extname, relative, resolve as resolvePath, sep } from "node:path";
import type { MediaFile } from "@michaelthielemann/kestrel-contracts/media";
import { contentMatchesMediaType } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import type { Filter } from "@michaelthielemann/kestrel-contracts/persistence";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import { cropOf, errorMessage, EVENT_CHUNK, FAILURE_SAMPLE, fileOf, NEW_ITEM_WINDOW_MS, NO_ATTEMPTS_LEFT, PAGE, parseSize, PLACEMENT_CONCURRENCY, pool, publicTreeOf, publicTypeOf, RENDERABLE, renderedCropOf, REPAIR_SAMPLE, sameRect, sizeNameOf, slotOf, takeTurns, TIMED_OUT, trashVersionOf, UNDECODABLE, versionToken } from "./helpers.ts";
import type { Content, CopyOutcome, FramingRow, Hidden, Images, ImagesStatus, ItemLease, Job, Lease, NewVariant, Original, Pruned, RenderSignals, Retired, Variant, VariantState } from "./types.ts";
import { FRAMING, HIDDEN, ITEMS, JOBS, PRUNED, RETIRED, VARIANTS } from "./collections.ts";
import { effectiveCrop, formatCrop, type Framing, parseCrop, parseFraming, type PixelCrop } from "./framing.ts";
import { contentTypeOf, eligible, ELIGIBLE, type Planned, type Rendered } from "./generate.ts";
import { orientedOriginalDimensions, plannedDimensions, plannedExt, plannedFormat } from "./plan.ts";
import { mergeSizes, type Size, spec } from "./sizes.ts";

export function createEngine(rt: Runtime) {
  const { config, blobs, db, logger, library, renderImage, now, baseSizes, baseSource, maxAttempts } = rt.env;
  const { state } = rt;

  const { placingQueue, calls, itemTails, detections, waitingRenders, removing } = state;

  function publicTree(): string {
    return publicTreeOf(config);
  }

  function copyKey(mediaId: string, file: string): string {
    return `${publicTree()}${mediaId}/variants/${file}`;
  }

  function variantKey(mediaId: string, size: string, ext: string): string {
    return `${config.prefix}${mediaId}/${size}.${ext}`;
  }

  async function putCopy(mediaId: string, file: string, data: Uint8Array, contentType: string): Promise<Result<boolean, KestrelError>> {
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
    return err(failure("TRANSIENT", `images: media/${mediaId} was hidden and shown while its copy ${file} was written – write it again`));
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

  async function loadOriginal(mediaId: string): Promise<Result<Original | null, KestrelError>> {
    const loaded = await library.load(mediaId);
    if (isErr(loaded)) return loaded;
    return ok(loaded.value === null ? null : { data: loaded.value.data, publishedType: loaded.value.file.publishedType });
  }

  async function contentFor(item: MediaFile, row: Variant | null): Promise<Result<Content | null, KestrelError>> {
    if (row !== null && row.state !== "planned" && row.bytes > 0) {
      const rendered = await blobs.get(row.key);
      if (isErr(rendered)) return rendered;
      if (rendered.value !== null) return ok({ data: rendered.value, contentType: publicTypeOf(contentTypeOf(row.format)), rendered: true });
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

  async function writeRowCopy(lease: Lease, item: MediaFile, row: Variant, heldSize?: number): Promise<Result<CopyOutcome, KestrelError>> {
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
    const requeued = await rt.leases.updateAsRead(row, { state: "pending", attempts: 0, error: null, renders: (row.renders ?? 0) + 1, updatedAt: now() });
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

  async function writeOwnedCopy(lease: Lease, media: MediaFile, file: string, heldSize?: number): Promise<Result<CopyOutcome, KestrelError>> {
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

  async function settleWrites<T>(mediaId: string, outcome: Result<T, KestrelError>, whenGone: T): Promise<Result<T, KestrelError>> {
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return isErr(outcome) ? outcome : media;
    if (media.value !== null) return outcome;
    const removed = await removeVariants(mediaId);
    if (isErr(removed)) return removed;
    return ok(whenGone);
  }

  function generate(mediaId: string): Promise<Result<Variant[], KestrelError>> {
    const waiting = waitingRenders.get(mediaId);
    if (waiting) return waiting;
    const promise = rt.leases.withItem(
      mediaId,
      (lease) => {
        waitingRenders.delete(mediaId);
        return generateOnce(mediaId, lease);
      },
      () => {
        waitingRenders.delete(mediaId);
        return rt.store.currentVariants(mediaId);
      },
    );
    waitingRenders.set(mediaId, promise);
    const forget = (): void => {
      if (waitingRenders.get(mediaId) === promise) waitingRenders.delete(mediaId);
    };
    promise.then(forget, forget);
    return promise;
  }

  function planOne(mediaId: string): Promise<Result<{ changed: boolean }, KestrelError>> {
    return rt.leases.withItem(mediaId, (lease) => planItem(mediaId, lease), async () => ok({ changed: false }), { serveLater: true });
  }

  async function renderWithin(original: Uint8Array, contentType: string, size: Size, planned: Planned): Promise<Result<Rendered, KestrelError>> {
    if (!contentMatchesMediaType(original, contentType)) return err(failure("VALIDATION", `the original's content does not match its media type ${contentType}`));
    const timedOut = (): Result<Rendered, KestrelError> => err(failure("TRANSIENT", `${TIMED_OUT} after ${config.renderTimeoutMs}ms`));
    const settled = renderImage(original, size, planned, { timeoutSeconds: Math.max(1, Math.ceil(config.renderTimeoutMs / 1000)), limitInputPixels: config.limitInputPixels }).then(
      (rendered) => ({ rendered }),
      (cause: unknown) => ({ cause }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), config.renderTimeoutMs);
    });
    try {
      const outcome = await Promise.race([settled, expiry]);
      if (outcome === "timeout") return timedOut();
      if ("cause" in outcome && outcome.cause instanceof Error && outcome.cause.message.startsWith("timeout")) return timedOut();
      if ("cause" in outcome) return err(failure("VALIDATION", errorMessage(outcome.cause), { cause: outcome.cause }));
      if (outcome.rendered.data.byteLength === 0) return err(failure("VALIDATION", "the render produced no bytes"));
      return ok(outcome.rendered);
    } finally {
      clearTimeout(timer);
    }
  }

  async function originalDimensions(item: MediaFile): Promise<Result<{ decodable: boolean; ow: number; oh: number; original: Original } | null, KestrelError>> {
    const original = await loadOriginal(item.id);
    if (isErr(original)) return original;
    if (original.value === null) return ok(null);
    const oriented = contentMatchesMediaType(original.value.data, item.contentType) ? await orientedOriginalDimensions(original.value.data, config.limitInputPixels) : null;
    return ok(oriented ? { decodable: true, ow: oriented.width, oh: oriented.height, original: original.value } : { decodable: false, ow: 0, oh: 0, original: original.value });
  }

  async function missingOriginal(item: MediaFile): Promise<Result<void, KestrelError>> {
    const again = await rt.store.readMedia(item.id);
    if (isErr(again)) return again;
    if (again.value === null) return ok(undefined);
    return err(failure("INTERNAL", `images: the stored bytes of media/${item.id} are missing`));
  }

  function plannedCrop(size: Size, decodable: boolean, ow: number, oh: number, framing: Framing | null): PixelCrop | null {
    return decodable && framing !== null ? effectiveCrop(framing, size, ow, oh) : null;
  }

  function newRow(item: MediaFile, size: Size, decodable: boolean, ow: number, oh: number, framing: Framing | null, renders = 0): NewVariant {
    const crop = plannedCrop(size, decodable, ow, oh, framing);
    const planned = decodable ? plannedDimensions(size, ow, oh, crop) : { width: item.width ?? 0, height: item.height ?? 0 };
    return {
      mediaId: item.id,
      size: size.name,
      slot: slotOf(item.id, size.name),
      spec: spec(size),
      width: planned.width,
      height: planned.height,
      format: plannedFormat(size, item.contentType),
      key: variantKey(item.id, size.name, plannedExt(size, item.contentType)),
      bytes: 0,
      state: "planned",
      error: decodable ? null : UNDECODABLE,
      attempts: 0,
      updatedAt: now(),
      crop: formatCrop(crop),
      renderedCrop: "",
      renders,
      originalWidth: decodable ? ow : 0,
      originalHeight: decodable ? oh : 0,
    };
  }

  async function heldBytes(mediaId: string, file: string): Promise<Result<boolean, KestrelError>> {
    const slot = slotOf(mediaId, file);
    const retired = await db.findOne<Retired>(RETIRED, { slot });
    if (isErr(retired)) return retired;
    if (retired.value !== null) return ok(true);
    const pruned = await db.findOne<Pruned>(PRUNED, { slot });
    return isErr(pruned) ? pruned : ok(pruned.value !== null);
  }

  async function newRows(item: MediaFile, sizes: Size[], decodable: boolean, ow: number, oh: number, framing: Framing | null): Promise<Result<NewVariant[], KestrelError>> {
    const rows: NewVariant[] = [];
    for (const size of sizes) {
      const row = newRow(item, size, decodable, ow, oh, framing);
      const held = await heldBytes(item.id, fileOf(row));
      if (isErr(held)) return held;
      rows.push(held.value ? { ...row, renders: 1 } : row);
    }
    return ok(rows);
  }

  async function planItem(mediaId: string, lease: Lease): Promise<Result<{ changed: boolean }, KestrelError>> {
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    if (media.value === null || !eligible(media.value.contentType)) return ok({ changed: false });
    const item = media.value;
    let touched = false;
    const touch = (): void => {
      touched = true;
    };
    const outcome = await placeItem(lease, item, touch);
    if (!touched) return outcome;
    return settleWrites(mediaId, outcome, { changed: false });
  }

  async function placeItem(lease: Lease, item: MediaFile, touch: () => void): Promise<Result<{ changed: boolean }, KestrelError>> {
    const stored = await rt.store.rowsOfItem(item.id);
    if (isErr(stored)) return stored;
    const framed = await rt.store.readFraming(item.id);
    if (isErr(framed)) return framed;
    return placeRows(lease, item, touch, stored.value, framed.value);
  }

  async function placeRows(lease: Lease, item: MediaFile, touch: () => void, byName: Map<string, Variant>, framing: Framing | null): Promise<Result<{ changed: boolean }, KestrelError>> {
    const mediaId = item.id;
    const cropsInPlay = framing !== null || [...byName.values()].some((row) => cropOf(row) !== "");

    const missing: Size[] = [];
    const respec: Array<{ size: Size; row: Variant }> = [];
    const reformat: Array<{ size: Size; row: Variant }> = [];
    const current: Array<{ size: Size; row: Variant }> = [];
    for (const size of state.effective) {
      const row = byName.get(size.name);
      if (row === undefined) missing.push(size);
      else if (row.spec !== spec(size)) (row.format === plannedFormat(size, item.contentType) ? respec : reformat).push({ size, row });
      else current.push({ size, row });
    }
    const unplaced = current.some(({ row }) => row.state === "planned");
    if (missing.length === 0 && respec.length === 0 && reformat.length === 0 && !unplaced && !cropsInPlay) return ok({ changed: false });

    const dims = await originalDimensions(item);
    if (isErr(dims)) return dims;
    if (dims.value === null) {
      const absent = await missingOriginal(item);
      return isErr(absent) ? absent : ok({ changed: false });
    }
    const { decodable, ow, oh, original } = dims.value;
    const settledState: VariantState = decodable ? "pending" : "failed";

    const toPlace: Variant[] = [];
    const recrop: Array<{ size: Size; row: Variant }> = [];
    for (const entry of current) {
      if (cropOf(entry.row) !== formatCrop(plannedCrop(entry.size, decodable, ow, oh, framing))) recrop.push(entry);
      else if (entry.row.state === "planned") toPlace.push(entry.row);
    }
    if (missing.length === 0 && respec.length === 0 && reformat.length === 0 && toPlace.length === 0 && recrop.length === 0) return ok({ changed: false });
    let changed = missing.length > 0 || respec.length > 0 || reformat.length > 0 || toPlace.length > 0;

    if (missing.length > 0) {
      const fresh = await newRows(item, missing, decodable, ow, oh, framing);
      if (isErr(fresh)) return fresh;
      const created = await db.createMany<Variant>(VARIANTS, fresh.value);
      if (isErr(created)) return created;
      for (const row of created.value) {
        const taken = await db.deleteMany(PRUNED, { slot: slotOf(item.id, fileOf(row)) });
        if (isErr(taken)) return taken;
      }
      touch();
      toPlace.push(...created.value);
    }

    for (const { size, row } of reformat) {
      touch();
      const oldFile = fileOf(row);
      const retired = await db.createOne<Retired>(RETIRED, { mediaId, file: oldFile, slot: slotOf(mediaId, oldFile), retiredAt: now() });
      if (isErr(retired) && retired.error.code !== "CONFLICT") return retired;
      const fresh = newRow(item, size, decodable, ow, oh, framing);
      const heldBefore = await heldBytes(mediaId, fileOf(fresh));
      if (isErr(heldBefore)) return heldBefore;
      const renders = (row.renders ?? 0) + (heldBefore.value ? 1 : 0);
      const may = await rt.leases.mayWrite(lease, false);
      if (isErr(may) || !may.value) return isErr(may) ? may : ok({ changed });
      const replanned = await rt.leases.updateAsRead(row, { key: fresh.key, format: fresh.format, spec: fresh.spec, width: fresh.width, height: fresh.height, bytes: 0, state: "planned", error: fresh.error, attempts: 0, updatedAt: now(), crop: fresh.crop, renderedCrop: "", renders, originalWidth: fresh.originalWidth, originalHeight: fresh.originalHeight });
      if (isErr(replanned)) return replanned;
      if (replanned.value === null) {
        const handed = await rt.leases.handBack(mediaId, false);
        return isErr(handed) ? handed : ok({ changed });
      }
      if (row.key !== fresh.key) {
        const dropped = await blobs.remove(row.key);
        if (isErr(dropped)) return dropped;
      }
      const current = await db.deleteMany(RETIRED, { slot: slotOf(mediaId, fileOf(replanned.value)) });
      if (isErr(current)) return current;
      const taken = await db.deleteMany(PRUNED, { slot: slotOf(mediaId, fileOf(replanned.value)) });
      if (isErr(taken)) return taken;
      if (config.publicCopy !== undefined) {
        const overwritten = await rt.leases.putCopyHeld(lease, oldFile, original.data, original.publishedType);
        if (isErr(overwritten)) return overwritten;
        if (overwritten.value === "lost") return ok({ changed });
      }
      toPlace.push(replanned.value);
    }

    for (const { size, row } of [...respec, ...recrop]) {
      touch();
      const fresh = newRow(item, size, decodable, ow, oh, framing);
      const dimsPatch = { spec: fresh.spec, width: fresh.width, height: fresh.height, crop: fresh.crop, originalWidth: fresh.originalWidth, originalHeight: fresh.originalHeight, updatedAt: now() };
      const patch: Partial<Variant> = row.state === "planned" ? dimsPatch : decodable ? { ...dimsPatch, state: "pending", attempts: 0, error: null } : { ...dimsPatch, state: "failed", error: UNDECODABLE };
      const updated = await rt.leases.updateAsRead(row, patch);
      if (isErr(updated)) return updated;
      if (updated.value === null) {
        const handed = await rt.leases.handBack(mediaId, false);
        return isErr(handed) ? handed : ok({ changed });
      }
      if (row.state === "planned") {
        toPlace.push(updated.value);
        changed = true;
      }
    }

    if (config.publicCopy === undefined) {
      for (const row of toPlace) {
        touch();
        const advanced = await db.updateMany<Variant>(VARIANTS, { id: row.id, state: "planned" }, { state: settledState, updatedAt: now() });
        if (isErr(advanced)) return advanced;
      }
      return ok({ changed });
    }

    const placed = await pool(
      toPlace.map((row) => async (): Promise<Result<void, KestrelError>> => {
        touch();
        const put = await rt.leases.putCopyHeld(lease, fileOf(row), original.data, original.publishedType);
        if (isErr(put) || put.value === "lost") return isErr(put) ? put : ok(undefined);
        const advanced = await db.updateMany<Variant>(VARIANTS, { id: row.id, state: "planned" }, { state: settledState, updatedAt: now() });
        return isErr(advanced) ? advanced : ok(undefined);
      }),
      PLACEMENT_CONCURRENCY,
    );
    if (isErr(placed)) return placed;
    return ok({ changed });
  }

  async function planIds(mediaIds: string[]): Promise<Result<void, KestrelError>> {
    const changedIds: string[] = [];
    for (const mediaId of mediaIds) {
      const planned = await planOne(mediaId);
      if (isErr(planned)) {
        rt.store.raiseVariantsChanged(changedIds);
        return planned;
      }
      if (planned.value.changed) changedIds.push(mediaId);
    }
    rt.store.raiseVariantsChanged(changedIds);
    return ok(undefined);
  }

  async function generateOnce(mediaId: string, lease: Lease): Promise<Result<Variant[], KestrelError>> {
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    if (media.value === null || !eligible(media.value.contentType)) return ok([]);
    const item = media.value;
    let touched = false;
    let recropped = false;
    const outcome = await renderItem(lease, item, {
      touch: () => {
        touched = true;
      },
      recrop: () => {
        recropped = true;
      },
    });
    const settled = touched ? await settleWrites(mediaId, outcome, []) : outcome;
    if (recropped) rt.store.raiseVariantsChanged([mediaId]);
    return settled;
  }

  function renderable(row: Variant, size: Size): boolean {
    return row.spec === spec(size) && RENDERABLE.has(row.state);
  }

  async function renderItem(lease: Lease, item: MediaFile, signals: RenderSignals): Promise<Result<Variant[], KestrelError>> {
    const mediaId = item.id;
    const { touch } = signals;
    const stored = await rt.store.rowsOfItem(mediaId);
    if (isErr(stored)) return stored;
    const byName = stored.value;

    let original: Original | null = null;
    const missing = state.effective.filter((size) => !byName.has(size.name));
    if (missing.length > 0) {
      const dims = await originalDimensions(item);
      if (isErr(dims)) return dims;
      if (dims.value === null) {
        const gone = await missingOriginal(item);
        return isErr(gone) ? gone : ok([]);
      }
      const { decodable, ow, oh } = dims.value;
      original = dims.value.original;
      const framed = await rt.store.readFraming(mediaId);
      if (isErr(framed)) return framed;
      const fresh = await newRows(item, missing, decodable, ow, oh, framed.value);
      if (isErr(fresh)) return fresh;
      const created = await db.createMany<Variant>(VARIANTS, fresh.value);
      if (isErr(created)) return created;
      for (const row of created.value) {
        const taken = await db.deleteMany(PRUNED, { slot: slotOf(item.id, fileOf(row)) });
        if (isErr(taken)) return taken;
      }
      touch();
      for (const row of created.value) byName.set(row.size, row);
      if (!decodable) {
        rt.leases.schedulePlacement(mediaId);
        return ok(state.effective.flatMap((size) => byName.get(size.name) ?? []));
      }
    }

    if (original === null && state.effective.some((size) => { const row = byName.get(size.name); return row !== undefined && renderable(row, size); })) {
      const loaded = await loadOriginal(mediaId);
      if (isErr(loaded)) return loaded;
      if (loaded.value === null) {
        const gone = await missingOriginal(item);
        return isErr(gone) ? gone : ok([]);
      }
      original = loaded.value;
    }

    const results: Variant[] = [];
    let stopped = false;
    for (const size of state.effective) {
      const row = byName.get(size.name);
      if (row === undefined) continue;
      if (original === null || stopped || !renderable(row, size) || removing.has(mediaId)) {
        results.push(row);
        continue;
      }
      const rendered = await renderVariant(lease, item, size, row, original, signals);
      if (isErr(rendered)) {
        if ([...byName.values()].some((stored) => stored.state === "planned")) rt.leases.schedulePlacement(mediaId);
        return rendered;
      }
      if (rendered.value === "gone") continue;
      if (rendered.value === null) {
        results.push(row);
        stopped = true;
        continue;
      }
      results.push(rendered.value);
      if (rendered.value.state !== "failed" && rendered.value.error?.startsWith(TIMED_OUT) === true) stopped = true;
    }

    if (results.some((row) => row.state === "planned")) rt.leases.schedulePlacement(mediaId);
    return ok(results);
  }

  function failurePatch(row: Variant, attempts: number, message: string, landed: Partial<Variant>): Partial<Variant> {
    return row.state === "planned" ? { error: message } : { state: attempts >= maxAttempts ? "failed" : "error", attempts, error: message, updatedAt: now(), ...landed };
  }

  function logFailure(row: Variant, size: Size): void {
    if (row.state === "error") logger.error(`images: variant ${size.name} for media/${row.mediaId} failed, attempt ${row.attempts}`, { mediaId: row.mediaId, size: size.name, error: row.error });
    if (row.state === "failed") logger.error(`images: variant ${size.name} for media/${row.mediaId} gave up after ${row.attempts} attempts`, { mediaId: row.mediaId, size: size.name, error: row.error });
  }

  async function recordFailure(row: Variant, size: Size, attempts: number, message: string, landed: Partial<Variant> = {}): Promise<Result<Variant | null, KestrelError>> {
    const recorded = await rt.leases.updateAsRead(row, failurePatch(row, attempts, message, landed));
    if (isErr(recorded) || recorded.value === null) return recorded;
    logFailure(recorded.value, size);
    return recorded;
  }

  async function writeRender(lease: Lease, row: Variant, rendered: Rendered, original: Original): Promise<Result<"written" | "lost" | { landed: KestrelError }, KestrelError>> {
    const previous = config.publicCopy !== undefined && row.bytes > 0 ? await blobs.get(row.key) : ok(null);
    if (isErr(previous)) return previous;
    const stored = await blobs.put(row.key, rendered.data, { contentType: rendered.contentType });
    if (isErr(stored)) return stored;
    if (config.publicCopy === undefined) return ok("written");
    const copied = await putCopy(lease.mediaId, fileOf(row), rendered.data, publicTypeOf(rendered.contentType));
    if (!isErr(copied)) return ok("written");
    const restored = previous.value === null ? await blobs.remove(row.key) : await blobs.put(row.key, previous.value, { contentType: contentTypeOf(row.format) });
    const recopied = isErr(restored)
      ? await putCopy(lease.mediaId, fileOf(row), rendered.data, publicTypeOf(rendered.contentType))
      : previous.value === null
        ? await putCopy(lease.mediaId, fileOf(row), original.data, original.publishedType)
        : await putCopy(lease.mediaId, fileOf(row), previous.value, publicTypeOf(contentTypeOf(row.format)));
    if (isErr(restored)) logger.error(`images: the earlier bytes of ${fileOf(row)} could not be put back after its public copy failed`, { mediaId: row.mediaId, error: restored.error.message });
    if (isErr(recopied)) logger.error(`images: the public copy of ${fileOf(row)} could not be written after its first write failed`, { mediaId: row.mediaId, error: recopied.error.message });
    const kept = await rt.leases.wroteHeld(lease);
    if (!isErr(kept) && !kept.value) return ok("lost");
    return isErr(restored) ? ok({ landed: copied.error }) : err(copied.error);
  }

  async function dropStaleRender(item: MediaFile, row: Variant, original: Original): Promise<Result<null | "gone", KestrelError>> {
    const file = fileOf(row);
    const owner = await rt.store.ownerOf(item.id, file);
    if (isErr(owner)) return owner;
    if (owner.value.row !== null) {
      const handed = await rt.leases.handBack(item.id, true);
      return isErr(handed) ? handed : ok(null);
    }
    const droppedBlob = await blobs.remove(row.key);
    if (isErr(droppedBlob)) return droppedBlob;
    if (config.publicCopy === undefined) return ok("gone");
    if (owner.value.retired !== null) {
      const put = await putCopy(item.id, file, original.data, original.publishedType);
      return isErr(put) ? put : ok("gone");
    }
    const droppedCopy = await blobs.remove(copyKey(item.id, file));
    return isErr(droppedCopy) ? droppedCopy : ok("gone");
  }

  async function recordWriteFailure(item: MediaFile, size: Size, row: Variant, original: Original, attempts: number, failed: KestrelError, landed: Rendered | null, signals: RenderSignals): Promise<Result<Variant | null | "gone", KestrelError>> {
    const renders = (row.renders ?? 0) + 1;
    const recorded = await recordFailure(row, size, attempts, failed.message, landed === null ? {} : { bytes: landed.data.byteLength, renderedCrop: cropOf(row), renders });
    if (isErr(recorded)) return recorded;
    if (recorded.value === null) {
      const dropped = await dropStaleRender(item, row, original);
      if (isErr(dropped) || dropped.value === "gone") return dropped;
    } else if (landed !== null && row.state !== "planned" && (renders >= 2 || cropOf(row) !== renderedCropOf(row))) signals.recrop();
    return err(failed);
  }

  async function countAttempt(row: Variant, size: Size): Promise<Result<Variant | null, KestrelError>> {
    if (row.attempts >= maxAttempts) {
      const abandoned = await rt.leases.updateAsRead(row, { state: "failed", error: NO_ATTEMPTS_LEFT, updatedAt: now() });
      if (isErr(abandoned) || abandoned.value === null) return abandoned;
      logFailure(abandoned.value, size);
      return abandoned;
    }
    return rt.leases.updateAsRead(row, { attempts: row.attempts + 1 });
  }

  async function refundAttempt(counted: Variant, row: Variant): Promise<Result<null, KestrelError>> {
    if (counted.attempts === row.attempts) return ok(null);
    const refunded = await rt.leases.updateAsRead(counted, { attempts: row.attempts });
    return isErr(refunded) ? refunded : ok(null);
  }

  async function renderVariant(lease: Lease, item: MediaFile, size: Size, read: Variant, original: Original, signals: RenderSignals): Promise<Result<Variant | null | "gone", KestrelError>> {
    let row = read;
    if (read.state !== "planned") {
      const counted = await countAttempt(read, size);
      if (isErr(counted) || counted.value === null) return isErr(counted) ? counted : ok(null);
      if (counted.value.state === "failed") return counted;
      row = counted.value;
    }
    const attempts = row.state === "planned" ? row.attempts + 1 : row.attempts;
    const attempt = await renderWithin(original.data, item.contentType, size, { width: row.width, height: row.height, format: row.format, crop: parseCrop(row.crop) });
    if (isErr(attempt)) return recordFailure(row, size, attempts, attempt.error.message);

    const may = await rt.leases.mayWrite(lease, true);
    if (isErr(may) || !may.value) return isErr(may) ? may : refundAttempt(row, read);
    signals.touch();
    const rendered = attempt.value;
    const written = await writeRender(lease, row, rendered, original);
    if (isErr(written)) return recordWriteFailure(item, size, row, original, attempts, written.error, null, signals);
    if (written.value === "lost") return refundAttempt(row, read);
    if (written.value !== "written") return recordWriteFailure(item, size, row, original, attempts, written.value.landed, rendered, signals);
    const kept = await rt.leases.wroteHeld(lease);
    if (isErr(kept) || !kept.value) return isErr(kept) ? kept : refundAttempt(row, read);

    const renders = (row.renders ?? 0) + 1;
    const committed = await rt.leases.updateAsRead(row, { state: "done", bytes: rendered.data.byteLength, attempts, error: null, updatedAt: now(), renderedCrop: cropOf(row), renders });
    if (isErr(committed)) return committed;
    if (committed.value === null) return dropStaleRender(item, row, original);
    if (renders >= 2 || cropOf(row) !== renderedCropOf(row)) signals.recrop();
    return committed;
  }

  async function loopOnce(): Promise<Result<"more" | "done", KestrelError>> {
    const found = await db.findOne<Job>(JOBS, { id: state.currentJobId! });
    if (isErr(found)) return found;
    const job = found.value;
    if (!job) return ok("done");
    const page = await library.scan(ELIGIBLE, { after: job.cursor === "" ? null : job.cursor, limit: config.chunk });
    if (isErr(page)) return page;
    if (page.value.items.length === 0) {
      const closedJob = await db.updateOne<Job>(JOBS, job.id, { state: "done", finishedAt: now(), updatedAt: now() });
      if (isErr(closedJob)) return closedJob;
      return ok("done");
    }
    let done = job.done;
    let failed = job.failed;
    const changedIds: string[] = [];
    for (const media of page.value.items) {
      let itemFailed = false;
      const placed = await planOne(media.id);
      if (isErr(placed)) {
        if (placed.error.retryable) {
          rt.store.raiseVariantsChanged(changedIds);
          return placed;
        }
        logger.error(`images: sync job skipped media/${media.id}, it could not be placed`, { mediaId: media.id, error: placed.error.message });
        itemFailed = true;
      } else {
        if (placed.value.changed) changedIds.push(media.id);
        const variants = await generate(media.id);
        if (isErr(variants)) {
          if (variants.error.retryable) {
            rt.store.raiseVariantsChanged(changedIds);
            return variants;
          }
          logger.error(`images: sync job skipped media/${media.id}, it could not be rendered`, { mediaId: media.id, error: variants.error.message });
          itemFailed = true;
        } else if (variants.value.some((v) => v.state === "error" || v.state === "failed")) {
          itemFailed = true;
        }
      }
      if (itemFailed) failed += 1;
      else done += 1;
      const progressed = await db.updateOne<Job>(JOBS, job.id, { done, failed, updatedAt: now() });
      if (isErr(progressed)) return progressed;
    }
    rt.store.raiseVariantsChanged(changedIds);
    const cursor = page.value.next ?? page.value.items[page.value.items.length - 1]!.id;
    const finished = page.value.next === null;
    const advanced = await db.updateOne<Job>(JOBS, job.id, finished ? { done, failed, cursor, state: "done", finishedAt: now(), updatedAt: now() } : { done, failed, cursor, updatedAt: now() });
    if (isErr(advanced)) return advanced;
    return ok(finished ? "done" : "more");
  }

  async function recordJobFailure(message: string): Promise<void> {
    if (state.currentJobId) {
      try {
        const marked = await db.updateOne<Job>(JOBS, state.currentJobId, { state: "error", error: message, updatedAt: now() });
        if (isErr(marked)) logger.error("images: could not record the sync job failure", { job: state.currentJobId, error: marked.error.message });
      } catch (cause) {
        logger.error("images: could not record the sync job failure", { job: state.currentJobId, error: errorMessage(cause) });
      }
    }
    logger.error("images: sync job failed", { error: message });
  }

  function runLoop(): void {
    setImmediate(() => {
      void (async () => {
        if (state.stopRequested || state.closed) {
          state.loopActive = false;
          rt.leases.notifyIdle();
          return;
        }
        try {
          const outcome = await loopOnce();
          if (isErr(outcome)) await recordJobFailure(outcome.error.message);
          else if (outcome.value === "more" && !state.stopRequested && !state.closed) {
            runLoop();
            return;
          }
        } catch (cause) {
          await recordJobFailure(errorMessage(cause));
        }
        state.loopActive = false;
        rt.leases.notifyIdle();
      })();
    });
  }

  function startLoop(): void {
    if (state.loopActive || state.closed) return;
    state.loopActive = true;
    state.stopRequested = false;
    runLoop();
  }

  async function currentJob(): Promise<Result<Job | null, KestrelError>> {
    if (!state.currentJobId) return ok(null);
    return db.findOne<Job>(JOBS, { id: state.currentJobId });
  }

  async function startSync(fromStart: boolean): Promise<Result<Job, KestrelError>> {
    const found = await currentJob();
    if (isErr(found)) return found;
    const job = found.value;
    if (job && job.state === "running" && now() - job.updatedAt < config.staleAfterMs) {
      return err(failure("CONFLICT", `images: sync job ${job.id} is running`));
    }
    let target: Job;
    if (job && job.state !== "done" && !fromStart) {
      const resumed = await db.updateOne<Job>(JOBS, job.id, { state: "running", updatedAt: now() });
      if (isErr(resumed)) return resumed;
      target = resumed.value;
    } else {
      const total = await library.count(ELIGIBLE);
      if (isErr(total)) return total;
      const created = await db.createOne<Job>(JOBS, { state: "running", total: total.value, done: 0, failed: 0, cursor: "", startedAt: now(), updatedAt: now(), finishedAt: null, error: null });
      if (isErr(created)) return created;
      target = created.value;
      state.currentJobId = target.id;
    }
    startLoop();
    return ok(target);
  }

  function beginSync(fromStart: boolean): Promise<Result<Job, KestrelError>> {
    if (state.closed) return Promise.resolve(rt.leases.shuttingDown());
    if (state.starting) return state.starting;
    const promise = rt.leases.tracked(
      startSync(fromStart).finally(() => {
        state.starting = null;
      }),
    );
    state.starting = promise;
    return promise;
  }

  async function removeVariants(mediaId: string): Promise<Result<number, KestrelError>> {
    let removed = 0;
    for (;;) {
      const page = await db.findMany<Variant>(VARIANTS, { mediaId }, { limit: PAGE });
      if (isErr(page)) return page;
      if (page.value.items.length === 0) break;
      for (const variant of page.value.items) {
        if (config.publicCopy !== undefined) {
          const droppedCopy = await blobs.remove(copyKey(mediaId, fileOf(variant)));
          if (isErr(droppedCopy)) return droppedCopy;
        }
        const dropped = await blobs.remove(variant.key);
        if (isErr(dropped)) return dropped;
        const deleted = await db.deleteOne(VARIANTS, variant.id);
        if (isErr(deleted)) return deleted;
        removed += 1;
      }
      if (page.value.items.length < PAGE) break;
    }
    for (;;) {
      const page = await db.findMany<Retired>(RETIRED, { mediaId }, { limit: PAGE });
      if (isErr(page)) return page;
      if (page.value.items.length === 0) break;
      for (const row of page.value.items) {
        if (config.publicCopy !== undefined) {
          const droppedCopy = await blobs.remove(copyKey(mediaId, row.file));
          if (isErr(droppedCopy)) return droppedCopy;
        }
        const deleted = await db.deleteOne(RETIRED, row.id);
        if (isErr(deleted)) return deleted;
      }
      if (page.value.items.length < PAGE) break;
    }
    const forgotten = await db.deleteMany(PRUNED, { mediaId });
    if (isErr(forgotten)) return forgotten;
    if (config.publicCopy !== undefined) {
      const treePrefix = `${publicTree()}${mediaId}/variants/`;
      const listed = await blobs.list(treePrefix);
      if (isErr(listed)) return listed;
      for (const info of listed.value) {
        const removedCopy = await blobs.remove(info.key);
        if (isErr(removedCopy)) return removedCopy;
      }
    }
    const privatePrefix = `${config.prefix}${mediaId}/`;
    const listedBlobs = await blobs.list(privatePrefix);
    if (isErr(listedBlobs)) return listedBlobs;
    for (const info of listedBlobs.value) {
      const removedBlob = await blobs.remove(info.key);
      if (isErr(removedBlob)) return removedBlob;
    }
    const unmarked = await db.deleteMany(HIDDEN, { mediaId });
    if (isErr(unmarked)) return unmarked;
    const unframed = await db.deleteMany(FRAMING, { mediaId });
    if (isErr(unframed)) return unframed;
    const unleased = await db.deleteMany(ITEMS, { mediaId });
    if (isErr(unleased)) return unleased;
    return ok(removed);
  }

  async function retiredPathsOf(name: string): Promise<Result<Retired[], KestrelError>> {
    const found: Retired[] = [];
    const walked = await rt.store.eachRow<Retired>(RETIRED, {}, async (row) => {
      if (sizeNameOf(row.file) === name) found.push(row);
      return ok(undefined);
    });
    return isErr(walked) ? walked : ok(found);
  }

  async function deleteRetiredPath(row: Retired): Promise<Result<void, KestrelError>> {
    const remembered = await db.createOne<Pruned>(PRUNED, { mediaId: row.mediaId, file: row.file, slot: slotOf(row.mediaId, row.file), prunedAt: now() });
    if (isErr(remembered) && remembered.error.code !== "CONFLICT") return remembered;
    if (config.publicCopy !== undefined) {
      const droppedCopy = await blobs.remove(copyKey(row.mediaId, row.file));
      if (isErr(droppedCopy)) return droppedCopy;
    }
    const dropped = await db.deleteOne(RETIRED, row.id);
    if (isErr(dropped)) return dropped;
    if (config.publicCopy === undefined) return ok(undefined);
    return blobs.remove(copyKey(row.mediaId, row.file));
  }

  async function deleteVariantPaths(variantId: string): Promise<Result<Variant | null, KestrelError>> {
    const found = await db.findOne<Variant>(VARIANTS, { id: variantId });
    if (isErr(found)) return found;
    const variant = found.value;
    if (variant === null) return ok(null);
    const mediaId = variant.mediaId;
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    if (media.value === null) {
      const removed = await removeVariants(mediaId);
      return isErr(removed) ? removed : ok(variant);
    }
    const retiredPaths: Retired[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await db.findMany<Retired>(RETIRED, { mediaId }, { sort: { id: "asc" }, limit: PAGE, offset });
      if (isErr(page)) return page;
      retiredPaths.push(...page.value.items.filter((row) => sizeNameOf(row.file) === variant.size));
      if (page.value.items.length < PAGE) break;
    }
    for (const file of [fileOf(variant), ...retiredPaths.map((row) => row.file)]) {
      const remembered = await db.createOne<Pruned>(PRUNED, { mediaId, file, slot: slotOf(mediaId, file), prunedAt: now() });
      if (isErr(remembered) && remembered.error.code !== "CONFLICT") return remembered;
    }
    if (config.publicCopy !== undefined) {
      for (const file of [fileOf(variant), ...retiredPaths.map((row) => row.file)]) {
        const droppedCopy = await blobs.remove(copyKey(mediaId, file));
        if (isErr(droppedCopy)) return droppedCopy;
      }
    }
    const droppedBlob = await blobs.remove(variant.key);
    if (isErr(droppedBlob)) return droppedBlob;
    for (const row of retiredPaths) {
      const unretired = await db.deleteOne(RETIRED, row.id);
      if (isErr(unretired)) return unretired;
    }
    const dropped = await db.deleteOne(VARIANTS, variant.id);
    if (isErr(dropped)) return dropped;
    if (config.publicCopy !== undefined) {
      for (const file of [fileOf(variant), ...retiredPaths.map((row) => row.file)]) {
        const lateCopy = await blobs.remove(copyKey(mediaId, file));
        if (isErr(lateCopy)) return lateCopy;
      }
    }
    const lateBlob = await blobs.remove(variant.key);
    return isErr(lateBlob) ? lateBlob : ok(variant);
  }

  async function detectAndStartSync(): Promise<void> {
    if (state.closed) return;
    const total = await library.count(ELIGIBLE);
    if (isErr(total)) {
      logger.error("images: could not check for a size-set shortfall", { error: total.error.message });
      return;
    }
    if (total.value === 0) return;
    for (const size of state.effective) {
      const matching = await db.count(VARIANTS, { size: size.name, spec: spec(size) });
      if (isErr(matching)) {
        logger.error("images: could not check for a size-set shortfall", { error: matching.error.message });
        return;
      }
      if (matching.value < total.value) {
        const started = await beginSync(false);
        if (isErr(started) && started.error.code !== "CONFLICT") logger.error("images: the size set changed, but the sync job that places it could not start", { error: started.error.message });
        return;
      }
    }
  }

  async function removeCopiesOfGoneItem(mediaId: string): Promise<Result<void, KestrelError>> {
    return rt.leases.exclusive(mediaId, async () => {
      const media = await rt.store.readMedia(mediaId);
      if (isErr(media)) return media;
      if (media.value !== null) return ok(undefined);
      const removed = await removeVariants(mediaId);
      return isErr(removed) ? removed : ok(undefined);
    });
  }

  async function removeRowsOfGoneItems(): Promise<Result<void, KestrelError>> {
    const ids = new Set<string>();
    const collect = async (row: { mediaId: string }): Promise<Result<void, KestrelError>> => {
      ids.add(row.mediaId);
      return ok(undefined);
    };
    const variants = await rt.store.eachRow<Variant>(VARIANTS, {}, collect);
    if (isErr(variants)) return variants;
    const retired = await rt.store.eachRow<Retired>(RETIRED, {}, collect);
    if (isErr(retired)) return retired;
    const pruned = await rt.store.eachRow<Pruned>(PRUNED, {}, collect);
    if (isErr(pruned)) return pruned;
    const marked = await rt.store.eachRow<Hidden>(HIDDEN, {}, collect);
    if (isErr(marked)) return marked;
    const framings = await rt.store.eachRow<FramingRow>(FRAMING, {}, collect);
    if (isErr(framings)) return framings;
    const leases = await rt.store.eachRow<ItemLease>(ITEMS, {}, collect);
    if (isErr(leases)) return leases;
    const all = [...ids];
    for (let i = 0; i < all.length && !state.closed; i += EVENT_CHUNK) {
      const chunk = all.slice(i, i + EVENT_CHUNK);
      const ready = await library.files(chunk);
      if (isErr(ready)) return ready;
      const live = new Set(ready.value.map((file) => file.id));
      for (const mediaId of chunk) {
        if (state.closed) return ok(undefined);
        if (live.has(mediaId)) continue;
        const removed = await removeCopiesOfGoneItem(mediaId);
        if (isErr(removed)) return removed;
      }
    }
    return ok(undefined);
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

  async function repair(): Promise<Result<Job | null, KestrelError>> {
    const at = now();
    const stale = at - config.staleAfterMs;
    const declared = { in: state.effective.map((size) => size.name) };
    const oldestFirst = { limit: REPAIR_SAMPLE, sort: { updatedAt: "asc" as const } };
    const cutOff = await db.findMany<ItemLease>(ITEMS, { writer: { ne: "" }, writerUntil: { lt: at } }, oldestFirst);
    if (isErr(cutOff)) return cutOff;
    const requested = await db.findMany<ItemLease>(ITEMS, { writer: "", request: { ne: "" }, updatedAt: { lt: stale } }, oldestFirst);
    if (isErr(requested)) return requested;
    const stalePending = await db.findMany<Variant>(VARIANTS, { state: "pending", size: declared, bytes: { gt: 0 }, updatedAt: { lt: stale } }, oldestFirst);
    if (isErr(stalePending)) return stalePending;
    const stalePlanned = await db.findMany<Variant>(VARIANTS, { state: "planned", size: declared, updatedAt: { lt: stale } }, oldestFirst);
    if (isErr(stalePlanned)) return stalePlanned;
    const failedOnce = await db.findMany<Variant>(VARIANTS, { state: "error", size: declared, updatedAt: { lt: stale } }, oldestFirst);
    if (isErr(failedOnce)) return failedOnce;
    const respecced: Variant[] = [];
    const syncing = await db.count(JOBS, { state: "running", updatedAt: { gte: stale } });
    if (isErr(syncing)) return syncing;
    for (const size of syncing.value === 0 ? state.effective : []) {
      if (respecced.length >= REPAIR_SAMPLE) break;
      const behind = await db.findMany<Variant>(VARIANTS, { size: size.name, spec: { ne: spec(size) }, updatedAt: { lt: stale } }, { ...oldestFirst, limit: REPAIR_SAMPLE - respecced.length });
      if (isErr(behind)) return behind;
      respecced.push(...behind.value.items);
    }
    const unstarted: string[] = [];
    const recent = await rt.store.eachMediaFile({ ...ELIGIBLE, createdSince: at - NEW_ITEM_WINDOW_MS }, async (file) => {
      if (unstarted.length >= REPAIR_SAMPLE) return ok(undefined);
      const has = await db.count(VARIANTS, { mediaId: file.id });
      if (isErr(has)) return has;
      if (has.value === 0) unstarted.push(file.id);
      return ok(undefined);
    });
    if (isErr(recent)) return recent;
    const mediaIdsOf = (rows: Array<{ mediaId: string }>): string[] => rows.map((row) => row.mediaId);
    const list = takeTurns([mediaIdsOf(cutOff.value.items), mediaIdsOf(requested.value.items), mediaIdsOf(stalePending.value.items), mediaIdsOf(stalePlanned.value.items), mediaIdsOf(failedOnce.value.items), mediaIdsOf(respecced), unstarted], REPAIR_SAMPLE);
    for (const id of list) {
      if (state.closed) return rt.leases.shuttingDown();
      const repaired = await rt.leases.withItem(id, (lease) => (lease.request === "" ? rt.leases.converge(lease) : Promise.resolve(ok(undefined))), async () => ok(undefined));
      if (isErr(repaired)) logger.error(`images: repair pass could not place and render media/${id}`, { mediaId: id, error: repaired.error.message });
    }
    if (state.closed) return rt.leases.shuttingDown();
    const tried = new Set(list);
    for (const row of [...stalePending.value.items, ...stalePlanned.value.items, ...failedOnce.value.items, ...respecced]) {
      if (!tried.has(row.mediaId)) continue;
      const passed = await db.updateMany<Variant>(VARIANTS, { id: row.id, state: row.state, updatedAt: row.updatedAt }, { updatedAt: now() });
      if (isErr(passed)) logger.error(`images: repair pass could not move media/${row.mediaId} behind the rows still waiting`, { mediaId: row.mediaId, size: row.size, error: passed.error.message });
    }

    const found = await currentJob();
    if (isErr(found)) return found;
    const job = found.value;
    if (!job || job.state === "done") return ok(null);
    if (job.state === "running" && now() - job.updatedAt < config.staleAfterMs) return ok(null);
    if (state.closed) return rt.leases.shuttingDown();
    const target = await db.updateOne<Job>(JOBS, job.id, { state: "running", updatedAt: now() });
    if (isErr(target)) return target;
    startLoop();
    return ok(target.value);
  }

  const api: Images = {
    async register(input) {
      if (!Array.isArray(input) || input.length === 0) return err(failure("VALIDATION", "images: registry must not be empty"));
      const parsed: Size[] = [];
      for (const raw of input) {
        const size = parseSize(raw);
        if (isErr(size)) return size;
        parsed.push(size.value);
      }
      const merged = mergeSizes(baseSizes, baseSource, parsed);
      if (isErr(merged)) return merged;
      const changed = merged.value.some((row) => {
        const previous = state.effective.find((r) => r.name === row.name);
        return previous === undefined || spec(previous) !== spec(row);
      });
      state.effective = merged.value;
      state.registrySeen = true;
      if (changed) await detectAndStartSync();
      return ok(merged.value);
    },

    async sizes() {
      return state.effective;
    },

    async exists(mediaId) {
      const media = await rt.store.readMedia(mediaId);
      if (isErr(media)) return media;
      return ok(media.value !== null);
    },

    plan: planIds,
    generate,

    sync() {
      return beginSync(false);
    },

    resume() {
      if (state.closed) return Promise.resolve(rt.leases.shuttingDown());
      return rt.leases.tracked(repair());
    },

    async retryFailed(mediaId) {
      if (state.closed) return rt.leases.shuttingDown();
      const filter: Filter = mediaId === undefined ? { state: "failed" } : { mediaId, state: "failed" };
      const affected = new Set<string>();
      const retryable: string[] = [];
      for (let offset = 0; ; offset += PAGE) {
        const page = await db.findMany<Variant>(VARIANTS, filter, { sort: { id: "asc" }, limit: PAGE, offset });
        if (isErr(page)) return page;
        for (const row of page.value.items) {
          if (row.error === UNDECODABLE) continue;
          affected.add(row.mediaId);
          retryable.push(row.id);
        }
        if (page.value.items.length < PAGE) break;
      }
      if (affected.size === 0) return ok({ variants: 0, media: 0, job: null });
      let resetCount = 0;
      for (let i = 0; i < retryable.length; i += PAGE) {
        const reset = await db.updateMany<Variant>(VARIANTS, { id: { in: retryable.slice(i, i + PAGE) }, state: "failed" }, { state: "pending", error: null, attempts: 0, updatedAt: now() });
        if (isErr(reset)) return reset;
        resetCount += reset.value;
      }
      if (mediaId !== undefined) {
        const regenerated = await generate(mediaId);
        if (isErr(regenerated)) return regenerated;
        return ok({ variants: resetCount, media: affected.size, job: null });
      }
      const started = await beginSync(true);
      if (!isErr(started)) return ok({ variants: resetCount, media: affected.size, job: started.value });
      if (started.error.code !== "CONFLICT") return started;
      const running = await currentJob();
      if (isErr(running)) return running;
      return ok({ variants: resetCount, media: affected.size, job: running.value });
    },

    async prune(names) {
      const uniqueNames = [...new Set(names)];
      const declared = new Set(state.effective.map((size) => size.name));
      for (const name of uniqueNames) {
        if (declared.has(name)) return err(failure("VALIDATION", `images: size "${name}" is a declared size, not an orphan`));
        const used = await db.count(VARIANTS, { size: name });
        if (isErr(used)) return used;
        if (used.value > 0) continue;
        const left = await retiredPathsOf(name);
        if (isErr(left)) return left;
        if (left.value.length === 0) return err(failure("VALIDATION", `images: size "${name}" has no variants`));
      }
      let sizesDeleted = 0;
      let variantsDeleted = 0;
      const affectedIds = new Set<string>();
      for (const name of uniqueNames) {
        for (;;) {
          const page = await db.findMany<Variant>(VARIANTS, { size: name }, { limit: PAGE });
          if (isErr(page)) return page;
          if (page.value.items.length === 0) break;
          for (const variant of page.value.items) {
            const known = affectedIds.has(variant.mediaId);
            affectedIds.add(variant.mediaId);
            const retired = await rt.leases.exclusive(variant.mediaId, () => deleteVariantPaths(variant.id));
            if (isErr(retired)) {
              rt.store.raiseVariantsChanged([...affectedIds]);
              return retired;
            }
            if (retired.value === null) {
              if (!known) affectedIds.delete(variant.mediaId);
              continue;
            }
            variantsDeleted += 1;
          }
          if (page.value.items.length < PAGE) break;
        }
        const left = await retiredPathsOf(name);
        if (isErr(left)) return left;
        for (const row of left.value) {
          const dropped = await rt.leases.exclusive(row.mediaId, () => deleteRetiredPath(row));
          if (isErr(dropped)) return dropped;
        }
        sizesDeleted += 1;
      }
      rt.store.raiseVariantsChanged([...affectedIds]);
      return ok({ sizes: sizesDeleted, variants: variantsDeleted });
    },

    async status() {
      const sizesOut: ImagesStatus["sizes"] = [];
      let declaredVariants = 0;
      for (const row of state.effective) {
        const [done, pending, planned, error, failed] = await Promise.all([
          db.count(VARIANTS, { size: row.name, state: "done" }),
          db.count(VARIANTS, { size: row.name, state: "pending" }),
          db.count(VARIANTS, { size: row.name, state: "planned" }),
          db.count(VARIANTS, { size: row.name, state: "error" }),
          db.count(VARIANTS, { size: row.name, state: "failed" }),
        ]);
        if (isErr(done)) return done;
        if (isErr(pending)) return pending;
        if (isErr(planned)) return planned;
        if (isErr(error)) return error;
        if (isErr(failed)) return failed;
        declaredVariants += done.value + pending.value + planned.value + error.value + failed.value;
        sizesOut.push({ ...row, used: row.source === "registered", variants: { done: done.value, pending: pending.value + planned.value, error: error.value, failed: failed.value } });
      }
      const job = await currentJob();
      if (isErr(job)) return job;
      const failedTotal = await db.count(VARIANTS, { state: "failed" });
      if (isErr(failedTotal)) return failedTotal;
      const recent = await db.findMany<Variant>(VARIANTS, { state: "failed" }, { sort: { updatedAt: "desc" }, limit: FAILURE_SAMPLE });
      if (isErr(recent)) return recent;
      const failed = {
        variants: failedTotal.value,
        recent: recent.value.items.map((row) => ({ mediaId: row.mediaId, size: row.size, attempts: row.attempts, error: row.error, updatedAt: row.updatedAt })),
      };
      if (!state.registrySeen) return ok({ sizes: sizesOut, job: job.value, orphaned: { sizes: [], variants: 0 }, registrySeen: state.registrySeen, failed });
      const orphaned = await rt.store.orphanedVariants(declaredVariants);
      if (isErr(orphaned)) return orphaned;
      return ok({ sizes: sizesOut, job: job.value, orphaned: orphaned.value, registrySeen: state.registrySeen, failed });
    },

    remove(mediaId) {
      removing.set(mediaId, (removing.get(mediaId) ?? 0) + 1);
      return rt.leases.exclusive(mediaId, async () => {
        const asked = await rt.leases.leaveRequest(mediaId);
        const removed = await removeVariants(mediaId);
        return isErr(asked) && isErr(removed) ? asked : removed;
      }).finally(() => {
        const left = (removing.get(mediaId) ?? 1) - 1;
        if (left === 0) removing.delete(mediaId);
        else removing.set(mediaId, left);
      });
    },

    variantsOf: rt.store.variantsOf,
    variantCounts: rt.store.variantCounts,

    async read(mediaId, file) {
      const hidden = await rt.store.isHidden(mediaId);
      if (isErr(hidden)) return hidden;
      if (hidden.value) return ok(null);
      const media = await rt.store.readMedia(mediaId);
      if (isErr(media)) return media;
      if (media.value === null) return ok(null);
      const owner = await rt.store.ownerOf(mediaId, file);
      if (isErr(owner)) return owner;
      if (owner.value.row === null && owner.value.retired === null) return ok(null);
      const content = await contentFor(media.value, owner.value.row);
      if (isErr(content)) return content;
      if (content.value === null) return ok(null);
      const { data, contentType, rendered } = content.value;
      return ok({ data, contentType, fallback: !rendered, variant: rendered ? "done" : "original" });
    },

    async exportTo(dir) {
      const base = resolvePath(dir);
      let written = 0;
      let skipped = 0;
      for (let offset = 0; ; offset += PAGE) {
        const page = await db.findMany<Variant>(VARIANTS, { state: "done" }, { sort: { id: "asc" }, limit: PAGE, offset });
        if (isErr(page)) return page;
        const hidden = await rt.store.hiddenAmong([...new Set(page.value.items.map((variant) => variant.mediaId))]);
        if (isErr(hidden)) return hidden;
        for (const variant of page.value.items) {
          if (hidden.value.has(variant.mediaId)) {
            skipped += 1;
            continue;
          }
          const media = await rt.store.readMedia(variant.mediaId);
          if (isErr(media)) return media;
          if (media.value === null) {
            skipped += 1;
            continue;
          }
          const target = resolvePath(base, media.value.folder, `${media.value.filename}.${variant.size}${extname(variant.key)}`);
          const rel = relative(base, target);
          if (rel.startsWith(`..${sep}`) || rel === ".." || rel === "") throw new Error(`images/default: export target ${target} escapes ${base}`);
          const existing = await stat(target).catch((cause: NodeJS.ErrnoException) => {
            if (cause.code === "ENOENT") return null;
            throw cause;
          });
          if (existing && existing.size === variant.bytes && existing.mtimeMs >= variant.updatedAt) {
            skipped += 1;
            continue;
          }
          const blob = await blobs.get(variant.key);
          if (isErr(blob)) return blob;
          if (blob.value === null) {
            skipped += 1;
            continue;
          }
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, blob.value);
          const updated = new Date(variant.updatedAt);
          await utimes(target, updated, updated);
          written += 1;
        }
        if (page.value.items.length < PAGE) break;
      }
      return ok({ written, skipped });
    },

    publicPath(mediaId, variant) {
      const path = `${config.publicPath}/${mediaId}/variants/${fileOf(variant)}`;
      const renders = variant.renders ?? 0;
      return renders < 2 ? path : `${path}?v=${versionToken(variant.id, renders)}`;
    },

    publicCopyEnabled() {
      return config.publicCopy !== undefined;
    },

    async syncPublic() {
      if (config.publicCopy === undefined) return ok({ written: 0, removed: 0, planned: 0, missing: 0 });
      let written = 0;
      let removed = 0;
      let planned = 0;
      let missing = 0;

      const ready = new Map<string, MediaFile>();
      const snapshot = await rt.store.eachMediaFile(ELIGIBLE, async (file) => {
        ready.set(file.id, file);
        return ok(undefined);
      });
      if (isErr(snapshot)) return snapshot;

      const hidden = new Set<string>();
      const suspects = new Set<string>();
      const surveyedHidden = await rt.store.eachRow<Hidden>(HIDDEN, { hidden: true }, async (row) => {
        hidden.add(row.mediaId);
        if (!ready.has(row.mediaId)) suspects.add(row.mediaId);
        return ok(undefined);
      });
      if (isErr(surveyedHidden)) return surveyedHidden;
      const sizesOf = new Map<string, Set<string>>();
      const unplaced = new Set<string>();
      let renderOutstanding = false;
      const surveyed = await rt.store.eachRow<Variant>(VARIANTS, {}, async (row) => {
        if (!ready.has(row.mediaId)) {
          suspects.add(row.mediaId);
          return ok(undefined);
        }
        const names = sizesOf.get(row.mediaId) ?? new Set<string>();
        names.add(row.size);
        sizesOf.set(row.mediaId, names);
        if (row.state === "planned") unplaced.add(row.mediaId);
        if (row.state === "pending" || row.state === "error") renderOutstanding = true;
        return ok(undefined);
      });
      if (isErr(surveyed)) return surveyed;
      const surveyedRetired = await rt.store.eachRow<Retired>(RETIRED, {}, async (row) => {
        if (!ready.has(row.mediaId)) suspects.add(row.mediaId);
        return ok(undefined);
      });
      if (isErr(surveyedRetired)) return surveyedRetired;

      for (const mediaId of suspects) {
        const dropped = await removeCopiesOfGoneItem(mediaId);
        if (isErr(dropped)) return dropped;
      }

      const names = state.effective.map((size) => size.name);
      const changedIds: string[] = [];
      for (const mediaId of ready.keys()) {
        const have = sizesOf.get(mediaId);
        if (!unplaced.has(mediaId) && names.every((name) => have?.has(name) === true)) continue;
        const placed = await planOne(mediaId);
        if (isErr(placed)) {
          if (placed.error.retryable) {
            rt.store.raiseVariantsChanged(changedIds);
            return placed;
          }
          logger.error(`images: public-copy sync could not place media/${mediaId}`, { mediaId, error: placed.error.message });
          missing += 1;
          continue;
        }
        if (placed.value.changed) {
          planned += 1;
          renderOutstanding = true;
          changedIds.push(mediaId);
        }
      }
      rt.store.raiseVariantsChanged(changedIds);

      const tree = publicTree();
      const listed = await blobs.list(tree);
      if (isErr(listed)) return listed;
      const files = new Map<string, { mediaId: string; file: string; size: number }>();
      for (const info of listed.value) {
        const parts = info.key.slice(tree.length).split("/");
        if (parts.length !== 3 || parts[1] !== "variants" || parts[0] === "" || parts[2] === "") continue;
        files.set(info.key, { mediaId: parts[0]!, file: parts[2]!, size: info.size });
      }
      const privateListedAt = now();
      const privateListed = await blobs.list(config.prefix);
      if (isErr(privateListed)) return privateListed;
      const privateSizes = new Map(privateListed.value.map((info) => [info.key, info.size]));

      const owned = new Set<string>();
      const ensureCopy = async (media: MediaFile, file: string, expectedSize: number | null | undefined): Promise<Result<void, KestrelError>> => {
        const key = copyKey(media.id, file);
        owned.add(key);
        const entry = files.get(key);
        if (entry !== undefined && (expectedSize === null || expectedSize === undefined || entry.size === expectedSize)) return ok(undefined);
        const kept = await rt.leases.withItem(media.id, (lease) => writeOwnedCopy(lease, media, file, entry?.size), async (): Promise<Result<CopyOutcome, KestrelError>> => ok("skipped"));
        if (isErr(kept)) return kept;
        if (kept.value === "written") written += 1;
        if (kept.value === "missing") missing += 1;
        return ok(undefined);
      };
      const copiedRows = await rt.store.eachRow<Variant>(VARIANTS, {}, async (row) => {
        const media = ready.get(row.mediaId);
        if (media === undefined || row.state === "planned" || hidden.has(row.mediaId)) return ok(undefined);
        if (row.bytes > 0 && row.updatedAt < privateListedAt && privateSizes.get(row.key) !== row.bytes && names.includes(row.size)) {
          const requeued = await rt.leases.withItem(row.mediaId, (lease) => requeueUnrecorded(lease, row.id), async () => ok(false));
          if (isErr(requeued)) return requeued;
          if (requeued.value) renderOutstanding = true;
        }
        return ensureCopy(media, fileOf(row), row.bytes > 0 ? (privateSizes.get(row.key) ?? media.size) : media.size);
      });
      if (isErr(copiedRows)) return copiedRows;
      const copiedRetired = await rt.store.eachRow<Retired>(RETIRED, {}, async (row) => {
        const media = ready.get(row.mediaId);
        if (media === undefined || hidden.has(row.mediaId) || owned.has(copyKey(row.mediaId, row.file))) return ok(undefined);
        if (privateSizes.has(`${config.prefix}${row.mediaId}/${row.file}`)) {
          const dropped = await rt.leases.withItem(row.mediaId, () => removeRetiredRender(row.mediaId, row.file), async () => ok(undefined));
          if (isErr(dropped)) return dropped;
        }
        return ensureCopy(media, row.file, media.size);
      });
      if (isErr(copiedRetired)) return copiedRetired;

      for (const [key, entry] of files) {
        if (owned.has(key)) continue;
        const dropped = await rt.leases.withItem(entry.mediaId, (lease) => removeForeignCopy(lease, key, entry.file), async () => ok(false));
        if (isErr(dropped)) return dropped;
        if (dropped.value) removed += 1;
      }

      if (renderOutstanding) {
        const started = await beginSync(false);
        if (isErr(started) && started.error.code !== "CONFLICT") logger.error("images: public-copy sync could not start a sync job", { error: started.error.message });
      }
      return ok({ written, removed, planned, missing });
    },

    async hide(mediaIds, versions) {
      const versionOf = (mediaId: string): number | undefined => trashVersionOf(versions, mediaId);
      for (const mediaId of new Set(mediaIds)) {
        const media = await rt.store.readMedia(mediaId);
        if (isErr(media)) return media;
        if (media.value === null) continue;
        if (config.publicCopy === undefined) {
          const marked = await rt.store.markHidden(mediaId, true, versionOf(mediaId));
          if (isErr(marked)) return marked;
          continue;
        }
        const asked = await rt.leases.askUnlessAsked(mediaId);
        if (isErr(asked)) return asked;
        const marked = await rt.store.markHidden(mediaId, true, versionOf(mediaId));
        if (isErr(marked)) return marked;
        const withdraw = async (): Promise<Result<number, KestrelError>> => {
          const still = await rt.store.isHidden(mediaId);
          if (isErr(still)) return still;
          return still.value ? removeAllCopies(mediaId) : ok(0);
        };
        const withdrawn = await rt.leases.withItem(mediaId, withdraw, withdraw, { asked: asked.value });
        if (isErr(withdrawn)) return withdrawn;
      }
      return ok(undefined);
    },

    async show(mediaIds, versions) {
      const versionOf = (mediaId: string): number | undefined => trashVersionOf(versions, mediaId);
      for (const mediaId of new Set(mediaIds)) {
        if (config.publicCopy === undefined) {
          const unmarked = await rt.store.markHidden(mediaId, false, versionOf(mediaId));
          if (isErr(unmarked)) return unmarked;
          continue;
        }
        const asked = await rt.leases.askUnlessAsked(mediaId);
        if (isErr(asked)) return asked;
        const unmarked = await rt.store.markHidden(mediaId, false, versionOf(mediaId));
        if (isErr(unmarked)) return unmarked;
        const rewritten = await rt.leases.withItem(
          mediaId,
          async (lease): Promise<Result<void, KestrelError>> => {
            const hidden = await rt.store.isHidden(mediaId);
            if (isErr(hidden)) return hidden;
            return hidden.value ? ok(undefined) : writeCopiesOf(mediaId, lease);
          },
          async () => ok(undefined),
          { asked: asked.value, takeIfLetGo: true },
        );
        if (isErr(rewritten)) return rewritten;
      }
      return ok(undefined);
    },

    hidden: rt.store.hiddenAmong,

    async setFraming(mediaId, input) {
      const media = await rt.store.readMedia(mediaId);
      if (isErr(media)) return media;
      const notFound = (): Result<never, KestrelError> => err(failure("NOT_FOUND", `images: media/${mediaId} not found`));
      if (media.value === null || !eligible(media.value.contentType)) return notFound();
      const hidden = await rt.store.isHidden(mediaId);
      if (isErr(hidden)) return hidden;
      if (hidden.value) return notFound();
      const dims = await originalDimensions(media.value);
      if (isErr(dims)) return dims;
      if (dims.value === null) {
        const absent = await missingOriginal(media.value);
        return isErr(absent) ? absent : notFound();
      }
      const { decodable, ow, oh } = dims.value;
      const parsed = parseFraming(input, decodable ? { width: ow, height: oh } : undefined);
      if (!parsed.ok) return err(failure("VALIDATION", `images: ${parsed.error}`));
      const framing = parsed.value;
      let stored = false;
      const store = async (): Promise<Result<boolean, KestrelError>> => {
        const still = await rt.store.readMedia(mediaId);
        if (isErr(still)) return still;
        if (still.value === null) return notFound();
        const hiddenMeanwhile = await rt.store.isHidden(mediaId);
        if (isErr(hiddenMeanwhile)) return hiddenMeanwhile;
        if (hiddenMeanwhile.value) return notFound();
        const previous = await rt.store.readFraming(mediaId);
        if (isErr(previous)) return previous;
        const written = await rt.store.writeFraming(mediaId, framing, ow, oh);
        if (isErr(written)) return written;
        stored = true;
        return ok(!sameRect(previous.value?.focus ?? null, framing.focus));
      };
      const answer = { id: mediaId, framing };
      const saved = await rt.leases.withItem(
        mediaId,
        async (lease): Promise<Result<{ id: string; framing: Framing }, KestrelError>> => {
          const focusChanged = await store();
          if (isErr(focusChanged)) return focusChanged;
          const planned = await planItem(mediaId, lease);
          if (planned.ok && planned.value.changed) rt.store.raiseVariantsChanged([mediaId]);
          else if (focusChanged.value) rt.store.raiseVariantsChanged([mediaId]);
          return isErr(planned) ? planned : ok(answer);
        },
        async () => {
          const focusChanged = await store();
          if (isErr(focusChanged)) return focusChanged;
          if (focusChanged.value) rt.store.raiseVariantsChanged([mediaId]);
          return ok(answer);
        },
        { serveLater: true },
      );
      if (isErr(saved) && stored) rt.leases.schedulePlacement(mediaId);
      return saved;
    },

    framingsOf: rt.store.framingsOf,

    attach(kestrel) {
      const detecting = removeRowsOfGoneItems()
        .then(
          (swept) => {
            if (isErr(swept)) logger.error("images: could not remove the variants of items that are no longer ready", { error: swept.error.message });
          },
          (cause: unknown) => {
            logger.error("images: could not remove the variants of items that are no longer ready", { error: errorMessage(cause) });
          },
        )
        .then(() => detectAndStartSync())
        .catch((cause: unknown) => {
          logger.error("images: could not check for a size-set shortfall", { error: errorMessage(cause) });
        });
      detections.add(detecting);
      void detecting.then(() => detections.delete(detecting));
      const pipelines = kestrel.describe().pipelines;
      const runs = (name: string): boolean => pipelines.some((p) => p.steps.some((s) => s.module === "images/default" && s.name === name));
      if (config.publicCopy === undefined) {
        const offender = pipelines.find((p) => p.steps.some((s) => s.module === "images/default" && s.name === "images.syncPublic"));
        if (offender) throw new Error(`images/default: pipeline "${offender.name}" runs images.syncPublic, but publicCopy is not set`);
        return;
      }
      if (!runs("images.serve")) {
        throw new Error(`images/default: publicCopy is set, but no pipeline runs images.serve – the public URL ${config.publicPath}/<id>/variants/<size>.<ext> must also resolve on this origin`);
      }
    },

    async close() {
      state.closed = true;
      state.stopRequested = true;
      await Promise.allSettled([...calls]);
      await Promise.all([...detections]);
      await rt.leases.idle();
      await rt.leases.idlePlacing();
      await rt.leases.idleItems();
      const found = await currentJob();
      if (isErr(found)) {
        logger.error("images: could not read the sync job while shutting down", { job: state.currentJobId, error: found.error.message });
        return;
      }
      if (found.value && found.value.state === "running") {
        const paused = await db.updateOne<Job>(JOBS, found.value.id, { state: "paused", updatedAt: now() });
        if (isErr(paused)) logger.error("images: could not pause the sync job while shutting down", { job: found.value.id, error: paused.error.message });
      }
    },
  };

  async function settleBackground(): Promise<void> {
    for (;;) {
      await Promise.all([...detections]);
      await rt.leases.idle();
      await rt.leases.idlePlacing();
      await rt.leases.idleItems();
      if (detections.size === 0 && !state.loopActive && placingQueue.size === 0 && itemTails.size === 0) return;
    }
  }

  return { putCopy, removeAllCopies, generate, plannedCrop, planItem, planIds, generateOnce, removeVariants, writeCopiesOf, api, settleBackground };
}
