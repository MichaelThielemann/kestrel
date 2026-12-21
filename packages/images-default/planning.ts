import type { MediaFile } from "@michaelthielemann/kestrel-contracts/media";
import { contentMatchesMediaType } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { Lease, NewVariant, Original, Pruned, Retired, Variant, VariantState } from "./types.ts";
import { cropOf, fileOf, PLACEMENT_CONCURRENCY, pool, slotOf, UNDECODABLE } from "./helpers.ts";
import { PRUNED, RETIRED, VARIANTS } from "./collections.ts";
import { effectiveCrop, formatCrop, type Framing, type PixelCrop } from "./framing.ts";
import { eligible } from "./generate.ts";
import { orientedOriginalDimensions, plannedDimensions, plannedExt, plannedFormat } from "./plan.ts";
import { type Size, spec } from "./sizes.ts";

export function createPlanning(rt: Runtime) {
  const { config, blobs, db, now } = rt.env;
  const { state } = rt;
  const { waitingRenders } = state;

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

  async function originalDimensions(item: MediaFile): Promise<Result<{ decodable: boolean; ow: number; oh: number; original: Original } | null, KestrelError>> {
    const original = await rt.copies.loadOriginal(item.id);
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
      key: rt.copies.variantKey(item.id, size.name, plannedExt(size, item.contentType)),
      bytes: 0,
      state: "planned",
      error: decodable ? null : UNDECODABLE,
      errorCode: decodable ? null : "undecodable",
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
    return rt.rendering.settleWrites(mediaId, outcome, { changed: false });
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
      const replanned = await rt.leases.updateAsRead(row, { key: fresh.key, format: fresh.format, spec: fresh.spec, width: fresh.width, height: fresh.height, bytes: 0, state: "planned", error: fresh.error, errorCode: fresh.errorCode, attempts: 0, updatedAt: now(), crop: fresh.crop, renderedCrop: "", renders, originalWidth: fresh.originalWidth, originalHeight: fresh.originalHeight });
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
      const patch: Partial<Variant> = row.state === "planned" ? dimsPatch : decodable ? { ...dimsPatch, state: "pending", attempts: 0, error: null, errorCode: null } : { ...dimsPatch, state: "failed", error: UNDECODABLE, errorCode: "undecodable" };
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

  async function replanItem(item: MediaFile, lease: Lease): Promise<Result<boolean, KestrelError>> {
    const mediaId = item.id;
    const stored = await rt.store.rowsOfItem(mediaId);
    if (isErr(stored)) return stored;
    if (stored.value.size === 0) return ok(false);
    const framed = await rt.store.readFraming(mediaId);
    if (isErr(framed)) return framed;
    const dims = await originalDimensions(item);
    if (isErr(dims)) return dims;
    if (dims.value === null) {
      const absent = await missingOriginal(item);
      return isErr(absent) ? absent : ok(false);
    }
    const { decodable, ow, oh, original } = dims.value;
    let touched = false;
    for (const size of state.effective) {
      const row = stored.value.get(size.name);
      if (row === undefined) continue;
      const fresh = newRow(item, size, decodable, ow, oh, framed.value);
      const dimsPatch = { spec: fresh.spec, width: fresh.width, height: fresh.height, crop: fresh.crop, originalWidth: fresh.originalWidth, originalHeight: fresh.originalHeight, updatedAt: now() };
      const patch: Partial<Variant> = row.state === "planned" ? dimsPatch : decodable ? { ...dimsPatch, state: "pending", attempts: 0, error: null, errorCode: null } : { ...dimsPatch, state: "failed", error: UNDECODABLE, errorCode: "undecodable" };
      const updated = await rt.leases.updateAsRead(row, patch);
      if (isErr(updated)) return updated;
      touched = true;
      if (updated.value === null) {
        const handed = await rt.leases.handBack(mediaId, true);
        return isErr(handed) ? handed : ok(touched);
      }
      if (config.publicCopy !== undefined && row.state !== "planned" && row.bytes === 0) {
        const overwritten = await rt.leases.putCopyHeld(lease, fileOf(row), original.data, original.publishedType);
        if (isErr(overwritten)) return overwritten;
        if (overwritten.value === "lost") return ok(touched);
      }
    }
    return ok(touched);
  }

  function refresh(mediaId: string): Promise<Result<Variant[], KestrelError>> {
    return rt.leases.withItem(
      mediaId,
      async (lease) => {
        const media = await rt.store.readMedia(mediaId);
        if (isErr(media)) return media;
        if (media.value === null || !eligible(media.value.contentType)) return ok([]);
        const replanned = await replanItem(media.value, lease);
        if (isErr(replanned)) return replanned;
        return generateOnce(mediaId, lease);
      },
      async () => {
        const handed = await rt.leases.handBack(mediaId, true);
        return isErr(handed) ? handed : rt.store.currentVariants(mediaId);
      },
    );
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
    const outcome = await rt.rendering.renderItem(lease, item, {
      touch: () => {
        touched = true;
      },
      recrop: () => {
        recropped = true;
      },
    });
    const settled = touched ? await rt.rendering.settleWrites(mediaId, outcome, []) : outcome;
    if (recropped) rt.store.raiseVariantsChanged([mediaId]);
    return settled;
  }

  return { generate, refresh, replanItem, planOne, originalDimensions, missingOriginal, plannedCrop, newRows, planItem, planIds, generateOnce };
}
