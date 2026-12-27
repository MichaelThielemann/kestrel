import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { withEventIdentity } from "@michaelthielemann/kestrel-contracts/helpers/events.envelope";
import type { MediaFile, MediaFilter, MediaScan } from "@michaelthielemann/kestrel-contracts/media";
import type { Document, Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { FramingRow, Hidden, Owner, Retired, Variant, VariantCounts } from "./types.ts";
import {
  cropOf,
  EVENT_CHUNK,
  fileOf,
  FRAMING_ATTEMPTS,
  isEmptyFraming,
  PAGE,
  renderedCropOf,
  sameFraming,
  sizeNameOf,
  slotOf,
  VARIANTS_CHANGED,
} from "./helpers.ts";
import { FRAMING, HIDDEN, RETIRED, VARIANTS } from "./collections.ts";
import { framingView, type StampedFramingView } from "./framed.ts";
import { type FramingRefit, refitFraming } from "./refit.ts";
import { EMPTY_FRAMING, formatCrop, type Framing, parseFraming } from "./framing.ts";
import { eligible } from "./generate.ts";
import { spec } from "./sizes.ts";

export function createStore(rt: Runtime) {
  const { db, logger, library, bus, now } = rt.env;
  const { state } = rt;

  async function currentVariants(mediaId: string): Promise<Result<Variant[], KestrelError>> {
    const stored = await rowsOfItem(mediaId);
    if (isErr(stored)) return stored;
    return ok(state.effective.flatMap((size) => stored.value.get(size.name) ?? []));
  }

  function raiseVariantsChanged(ids: string[]): void {
    if (bus === undefined || ids.length === 0) return;
    for (let i = 0; i < ids.length; i += EVENT_CHUNK) {
      const chunk = ids.slice(i, i + EVENT_CHUNK);
      void bus
        .emit(
          VARIANTS_CHANGED,
          withEventIdentity(VARIANTS_CHANGED, { id: null, ids: chunk, identity: null, params: {} }),
        )
        .catch((cause: unknown) => {
          logger.error(`images: ${VARIANTS_CHANGED} was rejected by a subscriber`, { ids: chunk, ...errorData(cause) });
        });
    }
  }

  function eachRow<T extends Document>(
    collection: string,
    filter: Filter,
    visit: (row: T) => Promise<Result<void, KestrelError>>,
  ): Promise<Result<void, KestrelError>> {
    return eachPage<T, KestrelError>(db, collection, { filter, pageSize: PAGE }, async (rows) => {
      for (const row of rows) {
        const visited = await visit(row);
        if (isErr(visited)) return visited;
      }
      return ok(undefined);
    });
  }

  async function storedSizeNames(): Promise<Result<string[], KestrelError>> {
    const names: string[] = [];
    for (let after = ""; ;) {
      const next = await db.findMany<Variant>(VARIANTS, { size: { gt: after } }, { sort: { size: "asc" }, limit: 1 });
      if (isErr(next)) return next;
      const [row] = next.value.items;
      if (row === undefined) return ok(names);
      after = row.size;
      names.push(after);
    }
  }

  async function readMedia(mediaId: string): Promise<Result<MediaFile | null, KestrelError>> {
    return library.file(mediaId);
  }

  async function isHidden(mediaId: string): Promise<Result<boolean, KestrelError>> {
    const marked = await db.count(HIDDEN, { mediaId, hidden: true });
    return isErr(marked) ? marked : ok(marked.value > 0);
  }

  async function hiddenAmong(mediaIds: string[]): Promise<Result<Set<string>, KestrelError>> {
    const found = new Set<string>();
    for (let i = 0; i < mediaIds.length; i += EVENT_CHUNK) {
      const page = await db.findMany<Hidden>(
        HIDDEN,
        { mediaId: { in: mediaIds.slice(i, i + EVENT_CHUNK) }, hidden: true },
        { limit: EVENT_CHUNK },
      );
      if (isErr(page)) return page;
      for (const row of page.value.items) found.add(row.mediaId);
    }
    return ok(found);
  }

  function storedFraming(row: FramingRow): Framing {
    const parsed = parseFraming({ focus: row.focus, crops: row.crops });
    if (parsed.ok) return parsed.value;
    logger.error(`images: the stored framing of media/${row.mediaId} is invalid and is read as empty`, {
      mediaId: row.mediaId,
      error: parsed.error,
    });
    return EMPTY_FRAMING;
  }

  async function readFraming(mediaId: string): Promise<Result<Framing | null, KestrelError>> {
    const found = await db.findOne<FramingRow>(FRAMING, { mediaId });
    if (isErr(found)) return found;
    return ok(found.value === null || !isStored(found.value) ? null : storedFraming(found.value));
  }

  const isStored = (row: FramingRow): boolean => !isEmptyFraming({ focus: row.focus, crops: row.crops });

  async function framingRowOf(mediaId: string): Promise<Result<FramingRow | null, KestrelError>> {
    const found = await db.findOne<FramingRow>(FRAMING, { mediaId });
    if (isErr(found)) return found;
    return ok(found.value !== null && isStored(found.value) ? found.value : null);
  }

  function stampConflict(
    mediaId: string,
    row: FramingRow | null,
    framing: Framing,
    expected: number | undefined,
  ): Result<void, KestrelError> {
    const previous = row !== null && isStored(row) ? storedFraming(row) : null;
    const stamp = row !== null && isStored(row) ? row.updatedAt : 0;
    if (expected === undefined || expected === stamp || sameFraming(previous ?? EMPTY_FRAMING, framing)) return ok();
    return err(
      failure(
        "CONFLICT",
        `images: the framing of media/${mediaId} was changed since it was read, so nothing was stored`,
        { details: { reason: "stale", updatedAt: stamp } },
      ),
    );
  }

  async function checkStamp(mediaId: string, framing: Framing, expected: number): Promise<Result<void, KestrelError>> {
    const found = await db.findOne<FramingRow>(FRAMING, { mediaId });
    return isErr(found) ? found : stampConflict(mediaId, found.value, framing, expected);
  }

  async function writeFraming(
    mediaId: string,
    framing: Framing,
    original: { width: number; height: number; hash: string },
    expected?: number,
  ): Promise<Result<number | null, KestrelError>> {
    const { width, height, hash } = original;
    const empty = isEmptyFraming(framing);
    for (let attempt = 0; attempt < FRAMING_ATTEMPTS; attempt += 1) {
      const found = await db.findOne<FramingRow>(FRAMING, { mediaId });
      if (isErr(found)) return found;
      const row = found.value;
      const previous = row !== null && isStored(row) ? storedFraming(row) : null;
      const stamp = row !== null && isStored(row) ? row.updatedAt : 0;
      const same = sameFraming(previous ?? EMPTY_FRAMING, framing);
      const current = stampConflict(mediaId, row, framing, expected);
      if (isErr(current)) return current;
      const readable = row === null || parseFraming({ focus: row.focus, crops: row.crops }).ok;
      if (same && readable && (previous === null || (row?.width === width && row.height === height)))
        return ok(previous === null ? null : stamp);
      const updatedAt = Math.max(now(), (row?.updatedAt ?? 0) + 1);
      const fields = { focus: framing.focus, crops: framing.crops, width, height, updatedAt, originalHash: hash };
      const written = empty ? null : updatedAt;
      if (row === null) {
        const created = await db.createOne<FramingRow>(FRAMING, { mediaId, ...fields });
        if (!isErr(created)) return ok(written);
        if (created.error.code !== "CONFLICT") return created;
        continue;
      }
      const updated = await db.updateMany<FramingRow>(FRAMING, { id: row.id, updatedAt: row.updatedAt }, fields);
      if (isErr(updated)) return updated;
      if (updated.value > 0) return ok(written);
    }
    return err(
      failure(
        "TRANSIENT",
        `images: the framing of media/${mediaId} was not saved, because other calls changed it during each of ${FRAMING_ATTEMPTS} attempts`,
      ),
    );
  }

  async function refitStored(
    row: FramingRow,
    dims: { width: number; height: number } | null,
    hash: string,
  ): Promise<Result<{ refit: FramingRefit | null } | null, KestrelError>> {
    if (row.originalHash === hash) return ok({ refit: null });
    const refitted = dims === null ? null : refitFraming(storedFraming(row), dims.width, dims.height);
    const changed = refitted !== null && refitted.refit.limited.length + refitted.refit.removed.length > 0;
    const patch = {
      ...(changed ? { crops: refitted.framing.crops } : {}),
      ...(dims ?? {}),
      originalHash: hash,
      updatedAt: Math.max(now(), row.updatedAt + 1),
    };
    const updated = await db.updateMany<FramingRow>(FRAMING, { id: row.id, updatedAt: row.updatedAt }, patch);
    if (isErr(updated)) return updated;
    return ok(updated.value > 0 ? { refit: changed ? refitted.refit : null } : null);
  }

  async function framingRowsOf(mediaIds: string[]): Promise<Result<Map<string, FramingRow>, KestrelError>> {
    const stored = new Map<string, FramingRow>();
    for (let i = 0; i < mediaIds.length; i += EVENT_CHUNK) {
      const chunk = mediaIds.slice(i, i + EVENT_CHUNK);
      const page = await db.findMany<FramingRow>(FRAMING, { mediaId: { in: chunk } }, { limit: chunk.length });
      if (isErr(page)) return page;
      for (const row of page.value.items) if (isStored(row)) stored.set(row.mediaId, row);
    }
    return ok(stored);
  }

  async function framingsOf(
    mediaIds: string[],
    rows?: ReadonlyMap<string, Variant[]>,
  ): Promise<Result<Map<string, StampedFramingView>, KestrelError>> {
    const read = await framingRowsOf(mediaIds);
    if (isErr(read)) return read;
    const stored = read.value;
    const planned = rows === undefined ? await variantsOf(mediaIds.filter((id) => !stored.has(id))) : ok(rows);
    if (isErr(planned)) return planned;
    const views = new Map<string, StampedFramingView>();
    for (const id of mediaIds) {
      const row = stored.get(id);
      if (row !== undefined) {
        views.set(id, {
          ...framingView(storedFraming(row), state.effective, row.width, row.height),
          updatedAt: row.updatedAt,
        });
        continue;
      }
      const sized = (planned.value.get(id) ?? []).find(
        (variant) => (variant.originalWidth ?? 0) > 0 && (variant.originalHeight ?? 0) > 0,
      );
      views.set(id, {
        ...framingView(EMPTY_FRAMING, state.effective, sized?.originalWidth ?? 0, sized?.originalHeight ?? 0),
        updatedAt: null,
      });
    }
    return ok(views);
  }

  async function markHidden(
    mediaId: string,
    hidden: boolean,
    version: number | undefined,
  ): Promise<Result<boolean, KestrelError>> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const found = await db.findOne<Hidden>(HIDDEN, { mediaId });
      if (isErr(found)) return found;
      const row = found.value;
      if (row === null) {
        if (!hidden && version === undefined) return ok(true);
        const created = await db.createOne<Hidden>(HIDDEN, {
          mediaId,
          hidden,
          version: version ?? 0,
          updatedAt: now(),
        });
        if (isErr(created)) {
          if (created.error.code === "CONFLICT") continue;
          return created;
        }
        return ok(true);
      }
      if (version !== undefined && version < row.version) return ok(false);
      const updated = await db.updateMany<Hidden>(
        HIDDEN,
        { id: row.id, hidden: row.hidden, version: row.version },
        { hidden, version: version ?? row.version, updatedAt: now() },
      );
      if (isErr(updated)) return updated;
      if (updated.value > 0) return ok(true);
    }
    return err(
      failure(
        "TRANSIENT",
        `images: media/${mediaId} could not be marked as ${hidden ? "hidden" : "shown"}, because other calls changed its mark at the same time`,
      ),
    );
  }

  async function eachMediaFile(
    filter: MediaFilter,
    visit: (file: MediaFile) => Promise<Result<void, KestrelError>>,
  ): Promise<Result<void, KestrelError>> {
    let after: string | null = null;
    for (;;) {
      const page: Result<MediaScan, KestrelError> = await library.scan(filter, { after, limit: PAGE });
      if (isErr(page)) return page;
      for (const file of page.value.items) {
        const visited = await visit(file);
        if (isErr(visited)) return visited;
      }
      if (page.value.next === null) return ok(undefined);
      after = page.value.next;
    }
  }

  async function rowsOfItem(mediaId: string): Promise<Result<Map<string, Variant>, KestrelError>> {
    const stored = await db.findMany<Variant>(
      VARIANTS,
      { mediaId },
      { sort: { id: "asc" }, limit: state.effective.length + 50 },
    );
    if (isErr(stored)) return stored;
    return ok(new Map(stored.value.items.map((row) => [row.size, row])));
  }

  async function ownerOf(mediaId: string, file: string): Promise<Result<Owner, KestrelError>> {
    const row = await db.findOne<Variant>(VARIANTS, { slot: slotOf(mediaId, sizeNameOf(file)) });
    if (isErr(row)) return row;
    if (row.value !== null && fileOf(row.value) === file) return ok({ row: row.value, retired: null });
    const retired = await db.findOne<Retired>(RETIRED, { slot: slotOf(mediaId, file) });
    if (isErr(retired)) return retired;
    return ok({ row: null, retired: retired.value });
  }

  async function variantsOf(mediaIds: string[]): Promise<Result<Map<string, Variant[]>, KestrelError>> {
    const map = new Map<string, Variant[]>();
    for (const id of mediaIds) map.set(id, []);
    for (let i = 0; i < mediaIds.length; i += 200) {
      const read = await eachRow<Variant>(VARIANTS, { mediaId: { in: mediaIds.slice(i, i + 200) } }, async (row) => {
        map.get(row.mediaId)?.push(row);
        return ok(undefined);
      });
      if (isErr(read)) return read;
    }
    return ok(map);
  }

  async function variantCounts(mediaIds: string[]): Promise<Result<Map<string, VariantCounts>, KestrelError>> {
    const counts = new Map<string, VariantCounts>();
    for (const id of mediaIds) counts.set(id, { done: 0, pending: 0, error: 0, failed: 0 });
    if (mediaIds.length === 0) return ok(counts);

    const described = await library.files(mediaIds);
    if (isErr(described)) return described;
    const eligibleIds = described.value.filter((file) => eligible(file.contentType)).map((file) => file.id);
    if (eligibleIds.length === 0) return ok(counts);

    const byMedia = await variantsOf(eligibleIds);
    if (isErr(byMedia)) return byMedia;
    const framings = await framingRowsOf(eligibleIds);
    if (isErr(framings)) return framings;

    for (const id of eligibleIds) {
      const byName = new Map((byMedia.value.get(id) ?? []).map((row) => [row.size, row]));
      const stored = framings.value.get(id);
      const framing = stored === undefined ? null : storedFraming(stored);
      const sized = stored !== undefined && stored.width > 0 && stored.height > 0;
      const tally: VariantCounts = { done: 0, pending: 0, error: 0, failed: 0 };
      for (const size of state.effective) {
        const row = byName.get(size.name);
        const cut = formatCrop(rt.planning.plannedCrop(size, sized, stored?.width ?? 0, stored?.height ?? 0, framing));
        if (
          row !== undefined &&
          row.state === "done" &&
          row.spec === spec(size) &&
          cropOf(row) === renderedCropOf(row) &&
          renderedCropOf(row) === cut
        )
          tally.done += 1;
        else if (row !== undefined && row.state === "error") tally.error += 1;
        else if (row !== undefined && row.state === "failed") tally.failed += 1;
        else tally.pending += 1;
      }
      counts.set(id, tally);
    }
    return ok(counts);
  }

  return {
    currentVariants,
    raiseVariantsChanged,
    eachRow,
    storedSizeNames,
    readMedia,
    isHidden,
    hiddenAmong,
    readFraming,
    framingRowOf,
    checkStamp,
    writeFraming,
    refitStored,
    framingsOf,
    markHidden,
    eachMediaFile,
    rowsOfItem,
    ownerOf,
    variantsOf,
    variantCounts,
  };
}
