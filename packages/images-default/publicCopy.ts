import { createEntryLoop } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import type { MediaFile } from "@michaelthielemann/kestrel-contracts/media";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { CopyOutcome, Hidden, Images, Retired, Variant } from "./types.ts";
import { fileOf, trashVersionOf } from "./helpers.ts";
import { HIDDEN, RETIRED, VARIANTS } from "./collections.ts";
import { ELIGIBLE } from "./generate.ts";

export function createPublicCopy(rt: Runtime) {
  const { config, blobs, logger, now, writes } = rt.env;
  const { state } = rt;

  const syncPublic: Images["syncPublic"] = async () => {
    if (config.publicCopy === undefined) return ok({ written: 0, removed: 0, planned: 0, missing: 0 });
    let written = 0;
    let removed = 0;
    let planned = 0;
    let missing = 0;
    const refused = new Set<string>();
    const pictures = createEntryLoop<string, KestrelError>({
      writes,
      failed: async (mediaId, error) => {
        logger.error(`images: public-copy sync could not bring media/${mediaId} up to date`, {
          mediaId,
          ...errorData(error),
        });
        refused.add(mediaId);
        return ok(undefined);
      },
    });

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
      const dropped = await pictures.handle(mediaId, () => rt.removal.removeCopiesOfGoneItem(mediaId));
      if (isErr(dropped)) return dropped;
    }

    const names = state.effective.map((size) => size.name);
    const changedIds: string[] = [];
    for (const mediaId of ready.keys()) {
      const have = sizesOf.get(mediaId);
      if (!unplaced.has(mediaId) && names.every((name) => have?.has(name) === true)) continue;
      const placed = await pictures.handle(mediaId, async () => {
        const plan = await rt.planning.planOne(mediaId);
        if (isErr(plan)) return plan;
        if (plan.value.changed) {
          planned += 1;
          renderOutstanding = true;
          changedIds.push(mediaId);
        }
        return ok(undefined);
      });
      if (isErr(placed)) {
        rt.store.raiseVariantsChanged(changedIds);
        return placed;
      }
    }
    rt.store.raiseVariantsChanged(changedIds);

    const tree = rt.copies.publicTree();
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
    const ensureCopy = async (
      media: MediaFile,
      file: string,
      expectedSize: number | null | undefined,
    ): Promise<Result<void, KestrelError>> => {
      const key = rt.copies.copyKey(media.id, file);
      owned.add(key);
      const entry = files.get(key);
      if (entry !== undefined && (expectedSize === null || expectedSize === undefined || entry.size === expectedSize))
        return ok(undefined);
      const kept = await rt.leases.withItem(
        media.id,
        (lease) => rt.copies.writeOwnedCopy(lease, media, file, entry?.size),
        async (): Promise<Result<CopyOutcome, KestrelError>> => ok("skipped"),
      );
      if (isErr(kept)) return kept;
      if (kept.value === "written") written += 1;
      if (kept.value === "missing") missing += 1;
      return ok(undefined);
    };
    const copiedRows = await rt.store.eachRow<Variant>(VARIANTS, {}, (row) =>
      pictures.handle(row.mediaId, async () => {
        const media = ready.get(row.mediaId);
        if (media === undefined || row.state === "planned" || hidden.has(row.mediaId)) return ok(undefined);
        if (
          row.bytes > 0 &&
          row.updatedAt < privateListedAt &&
          privateSizes.get(row.key) !== row.bytes &&
          names.includes(row.size)
        ) {
          const requeued = await rt.leases.withItem(
            row.mediaId,
            (lease) => rt.copies.requeueUnrecorded(lease, row.id),
            async () => ok(false),
          );
          if (isErr(requeued)) return requeued;
          if (requeued.value) renderOutstanding = true;
        }
        return ensureCopy(media, fileOf(row), row.bytes > 0 ? (privateSizes.get(row.key) ?? media.size) : media.size);
      }),
    );
    if (isErr(copiedRows)) return copiedRows;
    const copiedRetired = await rt.store.eachRow<Retired>(RETIRED, {}, (row) =>
      pictures.handle(row.mediaId, async () => {
        const media = ready.get(row.mediaId);
        if (media === undefined || hidden.has(row.mediaId) || owned.has(rt.copies.copyKey(row.mediaId, row.file)))
          return ok(undefined);
        if (privateSizes.has(`${config.prefix}${row.mediaId}/${row.file}`)) {
          const dropped = await rt.leases.withItem(
            row.mediaId,
            () => rt.copies.removeRetiredRender(row.mediaId, row.file),
            async () => ok(undefined),
          );
          if (isErr(dropped)) return dropped;
        }
        return ensureCopy(media, row.file, media.size);
      }),
    );
    if (isErr(copiedRetired)) return copiedRetired;

    for (const [key, entry] of files) {
      if (owned.has(key)) continue;
      const dropped = await pictures.handle(entry.mediaId, async () => {
        const gone = await rt.leases.withItem(
          entry.mediaId,
          (lease) => rt.copies.removeForeignCopy(lease, key, entry.file),
          async () => ok(false),
        );
        if (isErr(gone)) return gone;
        if (gone.value) removed += 1;
        return ok(undefined);
      });
      if (isErr(dropped)) return dropped;
    }
    const ended = await pictures.end();
    if (isErr(ended)) return ended;

    if (renderOutstanding) {
      const started = await rt.sync.beginSync(false);
      if (isErr(started) && started.error.code !== "CONFLICT")
        logger.error("images: public-copy sync could not start a sync job", errorData(started.error));
    }
    return ok({ written, removed, planned, missing: missing + refused.size });
  };

  const hide: Images["hide"] = async (mediaIds, versions) => {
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
        return still.value ? rt.copies.removeAllCopies(mediaId) : ok(0);
      };
      const withdrawn = await rt.leases.withItem(mediaId, withdraw, withdraw, { asked: asked.value });
      if (isErr(withdrawn)) return withdrawn;
    }
    return ok(undefined);
  };

  const show: Images["show"] = async (mediaIds, versions) => {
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
          return hidden.value ? ok(undefined) : rt.copies.writeCopiesOf(mediaId, lease);
        },
        async () => ok(undefined),
        { asked: asked.value, takeIfLetGo: true },
      );
      if (isErr(rewritten)) return rewritten;
    }
    return ok(undefined);
  };

  return { syncPublic, hide, show };
}
