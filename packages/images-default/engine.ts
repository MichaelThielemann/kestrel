import { mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, extname, relative, resolve as resolvePath, sep } from "node:path";
import type { MediaFile } from "@michaelthielemann/kestrel-contracts/media";
import type { Filter } from "@michaelthielemann/kestrel-contracts/persistence";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { CopyOutcome, Hidden, Images, ImagesStatus, Job, Retired, Variant } from "./types.ts";
import { errorMessage, FAILURE_SAMPLE, fileOf, PAGE, parseSize, sameRect, trashVersionOf, UNDECODABLE, versionToken } from "./helpers.ts";
import { HIDDEN, JOBS, RETIRED, VARIANTS } from "./collections.ts";
import { type Framing, parseFraming } from "./framing.ts";
import { ELIGIBLE, eligible } from "./generate.ts";
import { mergeSizes, type Size, spec } from "./sizes.ts";

export function createEngine(rt: Runtime) {
  const { config, blobs, db, logger, now, baseSizes, baseSource } = rt.env;
  const { state } = rt;
  const { placingQueue, calls, itemTails, detections, removing } = state;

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
      if (changed) await rt.sync.detectAndStartSync();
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

    plan: rt.planning.planIds,
    generate: rt.planning.generate,

    sync() {
      return rt.sync.beginSync(false);
    },

    resume() {
      if (state.closed) return Promise.resolve(rt.leases.shuttingDown());
      return rt.leases.tracked(rt.sync.repair());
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
        const regenerated = await rt.planning.generate(mediaId);
        if (isErr(regenerated)) return regenerated;
        return ok({ variants: resetCount, media: affected.size, job: null });
      }
      const started = await rt.sync.beginSync(true);
      if (!isErr(started)) return ok({ variants: resetCount, media: affected.size, job: started.value });
      if (started.error.code !== "CONFLICT") return started;
      const running = await rt.sync.currentJob();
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
        const left = await rt.removal.retiredPathsOf(name);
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
            const retired = await rt.leases.exclusive(variant.mediaId, () => rt.removal.deleteVariantPaths(variant.id));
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
        const left = await rt.removal.retiredPathsOf(name);
        if (isErr(left)) return left;
        for (const row of left.value) {
          const dropped = await rt.leases.exclusive(row.mediaId, () => rt.removal.deleteRetiredPath(row));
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
      const job = await rt.sync.currentJob();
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
        const removed = await rt.removal.removeVariants(mediaId);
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
      const content = await rt.copies.contentFor(media.value, owner.value.row);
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
        const dropped = await rt.removal.removeCopiesOfGoneItem(mediaId);
        if (isErr(dropped)) return dropped;
      }

      const names = state.effective.map((size) => size.name);
      const changedIds: string[] = [];
      for (const mediaId of ready.keys()) {
        const have = sizesOf.get(mediaId);
        if (!unplaced.has(mediaId) && names.every((name) => have?.has(name) === true)) continue;
        const placed = await rt.planning.planOne(mediaId);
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
      const ensureCopy = async (media: MediaFile, file: string, expectedSize: number | null | undefined): Promise<Result<void, KestrelError>> => {
        const key = rt.copies.copyKey(media.id, file);
        owned.add(key);
        const entry = files.get(key);
        if (entry !== undefined && (expectedSize === null || expectedSize === undefined || entry.size === expectedSize)) return ok(undefined);
        const kept = await rt.leases.withItem(media.id, (lease) => rt.copies.writeOwnedCopy(lease, media, file, entry?.size), async (): Promise<Result<CopyOutcome, KestrelError>> => ok("skipped"));
        if (isErr(kept)) return kept;
        if (kept.value === "written") written += 1;
        if (kept.value === "missing") missing += 1;
        return ok(undefined);
      };
      const copiedRows = await rt.store.eachRow<Variant>(VARIANTS, {}, async (row) => {
        const media = ready.get(row.mediaId);
        if (media === undefined || row.state === "planned" || hidden.has(row.mediaId)) return ok(undefined);
        if (row.bytes > 0 && row.updatedAt < privateListedAt && privateSizes.get(row.key) !== row.bytes && names.includes(row.size)) {
          const requeued = await rt.leases.withItem(row.mediaId, (lease) => rt.copies.requeueUnrecorded(lease, row.id), async () => ok(false));
          if (isErr(requeued)) return requeued;
          if (requeued.value) renderOutstanding = true;
        }
        return ensureCopy(media, fileOf(row), row.bytes > 0 ? (privateSizes.get(row.key) ?? media.size) : media.size);
      });
      if (isErr(copiedRows)) return copiedRows;
      const copiedRetired = await rt.store.eachRow<Retired>(RETIRED, {}, async (row) => {
        const media = ready.get(row.mediaId);
        if (media === undefined || hidden.has(row.mediaId) || owned.has(rt.copies.copyKey(row.mediaId, row.file))) return ok(undefined);
        if (privateSizes.has(`${config.prefix}${row.mediaId}/${row.file}`)) {
          const dropped = await rt.leases.withItem(row.mediaId, () => rt.copies.removeRetiredRender(row.mediaId, row.file), async () => ok(undefined));
          if (isErr(dropped)) return dropped;
        }
        return ensureCopy(media, row.file, media.size);
      });
      if (isErr(copiedRetired)) return copiedRetired;

      for (const [key, entry] of files) {
        if (owned.has(key)) continue;
        const dropped = await rt.leases.withItem(entry.mediaId, (lease) => rt.copies.removeForeignCopy(lease, key, entry.file), async () => ok(false));
        if (isErr(dropped)) return dropped;
        if (dropped.value) removed += 1;
      }

      if (renderOutstanding) {
        const started = await rt.sync.beginSync(false);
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
          return still.value ? rt.copies.removeAllCopies(mediaId) : ok(0);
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
            return hidden.value ? ok(undefined) : rt.copies.writeCopiesOf(mediaId, lease);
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
      const dims = await rt.planning.originalDimensions(media.value);
      if (isErr(dims)) return dims;
      if (dims.value === null) {
        const absent = await rt.planning.missingOriginal(media.value);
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
          const planned = await rt.planning.planItem(mediaId, lease);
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
      const detecting = rt.removal.removeRowsOfGoneItems()
        .then(
          (swept) => {
            if (isErr(swept)) logger.error("images: could not remove the variants of items that are no longer ready", { error: swept.error.message });
          },
          (cause: unknown) => {
            logger.error("images: could not remove the variants of items that are no longer ready", { error: errorMessage(cause) });
          },
        )
        .then(() => rt.sync.detectAndStartSync())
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
      const found = await rt.sync.currentJob();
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

  return { api, settleBackground };
}
