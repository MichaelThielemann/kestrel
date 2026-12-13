import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { FramingRow, Hidden, ItemLease, Pruned, Retired, Variant } from "./types.ts";
import { EVENT_CHUNK, fileOf, PAGE, sizeNameOf, slotOf } from "./helpers.ts";
import { FRAMING, HIDDEN, ITEMS, PRUNED, RETIRED, VARIANTS } from "./collections.ts";

export function createRemoval(rt: Runtime) {
  const { config, blobs, db, library, now } = rt.env;
  const { state } = rt;

  async function removeVariants(mediaId: string): Promise<Result<number, KestrelError>> {
    let removed = 0;
    for (;;) {
      const page = await db.findMany<Variant>(VARIANTS, { mediaId }, { limit: PAGE });
      if (isErr(page)) return page;
      if (page.value.items.length === 0) break;
      for (const variant of page.value.items) {
        if (config.publicCopy !== undefined) {
          const droppedCopy = await blobs.remove(rt.copies.copyKey(mediaId, fileOf(variant)));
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
          const droppedCopy = await blobs.remove(rt.copies.copyKey(mediaId, row.file));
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
      const treePrefix = `${rt.copies.publicTree()}${mediaId}/variants/`;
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
      const droppedCopy = await blobs.remove(rt.copies.copyKey(row.mediaId, row.file));
      if (isErr(droppedCopy)) return droppedCopy;
    }
    const dropped = await db.deleteOne(RETIRED, row.id);
    if (isErr(dropped)) return dropped;
    if (config.publicCopy === undefined) return ok(undefined);
    return blobs.remove(rt.copies.copyKey(row.mediaId, row.file));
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
        const droppedCopy = await blobs.remove(rt.copies.copyKey(mediaId, file));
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
        const lateCopy = await blobs.remove(rt.copies.copyKey(mediaId, file));
        if (isErr(lateCopy)) return lateCopy;
      }
    }
    const lateBlob = await blobs.remove(variant.key);
    return isErr(lateBlob) ? lateBlob : ok(variant);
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

  return { removeVariants, retiredPathsOf, deleteRetiredPath, deleteVariantPaths, removeCopiesOfGoneItem, removeRowsOfGoneItems };
}
