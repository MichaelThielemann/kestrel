import type { Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import type { FramingRefit } from "./refit.ts";
import type { Runtime } from "./runtime.ts";
import type { Images, ImagesStatus, Variant } from "./types.ts";
import { failureCodeOf } from "./failureCodes.ts";
import { FAILURE_SAMPLE, FRAMING_ATTEMPTS, originalHashOf, PAGE, parseSize, sameRect, UNDECODABLE } from "./helpers.ts";
import { VARIANTS } from "./collections.ts";
import { type Framing, parseFraming } from "./framing.ts";
import { eligible } from "./generate.ts";
import { mergeSizes, type Size, spec } from "./sizes.ts";

export function createAdmin(rt: Runtime) {
  const { db, now, baseSizes, baseSource } = rt.env;
  const { state } = rt;
  const { removing } = state;

  const register: Images["register"] = async (input) => {
    if (!Array.isArray(input) || input.length === 0)
      return err(failure("VALIDATION", "images: registry must not be empty"));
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
  };

  const sizes: Images["sizes"] = async () => {
    return state.effective;
  };

  const exists: Images["exists"] = async (mediaId) => {
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    return ok(media.value !== null);
  };

  const sync: Images["sync"] = () => {
    return rt.sync.beginSync(false);
  };

  const resume: Images["resume"] = () => {
    if (rt.leases.stopping()) return Promise.resolve(rt.leases.shuttingDown());
    return rt.leases.tracked(rt.sync.repair());
  };

  const retryFailed: Images["retryFailed"] = async (mediaId, options) => {
    if (rt.leases.stopping()) return rt.leases.shuttingDown();
    const filter: Filter = mediaId === undefined ? { state: "failed" } : { mediaId, state: "failed" };
    const affected = new Set<string>();
    const retryable: string[] = [];
    const walked = await rt.store.eachRow<Variant>(VARIANTS, filter, async (row) => {
      if (row.error === UNDECODABLE) return ok();
      affected.add(row.mediaId);
      retryable.push(row.id);
      return ok();
    });
    if (isErr(walked)) return walked;
    if (affected.size === 0) return ok({ variants: 0, media: 0, job: null });
    let resetCount = 0;
    for (let i = 0; i < retryable.length; i += PAGE) {
      const reset = await db.updateMany<Variant>(
        VARIANTS,
        { id: { in: retryable.slice(i, i + PAGE) }, state: "failed" },
        { state: "pending", error: null, errorCode: null, attempts: 0, updatedAt: now() },
      );
      if (isErr(reset)) return reset;
      resetCount += reset.value;
    }
    if (mediaId !== undefined) {
      const regenerated = await rt.runs.generate(mediaId, options);
      if (isErr(regenerated)) return regenerated;
      return ok({ variants: resetCount, media: affected.size, job: null });
    }
    const started = await rt.sync.beginSync(true);
    if (!isErr(started)) return ok({ variants: resetCount, media: affected.size, job: started.value });
    if (started.error.code !== "CONFLICT") return started;
    const running = await rt.sync.currentJob();
    if (isErr(running)) return running;
    return ok({ variants: resetCount, media: affected.size, job: running.value });
  };

  const prune: Images["prune"] = async (names) => {
    const uniqueNames = [...new Set(names)];
    const declared = new Set(state.effective.map((size) => size.name));
    for (const name of uniqueNames) {
      if (declared.has(name))
        return err(failure("VALIDATION", `images: size "${name}" is a declared size, not an orphan`));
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
  };

  const status: Images["status"] = async () => {
    const sizesOut: ImagesStatus["sizes"] = [];
    const failedBySize = new Map<string, number>();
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
      failedBySize.set(row.name, failed.value);
      sizesOut.push({
        ...row,
        used: row.source === "registered",
        variants: {
          done: done.value,
          pending: pending.value + planned.value,
          error: error.value,
          failed: failed.value,
        },
      });
    }
    const job = await rt.sync.currentJob();
    if (isErr(job)) return job;
    const stored = await rt.store.storedSizeNames();
    if (isErr(stored)) return stored;
    const orphanedSizes = stored.value.filter((name) => !failedBySize.has(name)).sort();
    let orphanedVariants = 0;
    for (const name of orphanedSizes) {
      const all = await db.count(VARIANTS, { size: name });
      if (isErr(all)) return all;
      const failed = await db.count(VARIANTS, { size: name, state: "failed" });
      if (isErr(failed)) return failed;
      orphanedVariants += all.value;
      failedBySize.set(name, failed.value);
    }
    const recent: Variant[] = [];
    let failedTotal = 0;
    for (const [name, count] of failedBySize) {
      if (count === 0) continue;
      failedTotal += count;
      const latest = await db.findMany<Variant>(
        VARIANTS,
        { size: name, state: "failed" },
        { sort: { updatedAt: "desc" }, limit: FAILURE_SAMPLE },
      );
      if (isErr(latest)) return latest;
      recent.push(...latest.value.items);
    }
    const failed = {
      variants: failedTotal,
      recent: recent
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, FAILURE_SAMPLE)
        .map((row) => ({
          mediaId: row.mediaId,
          size: row.size,
          attempts: row.attempts,
          error: row.error,
          code: failureCodeOf(row.errorCode),
          updatedAt: row.updatedAt,
        })),
    };
    const orphaned = state.registrySeen
      ? { sizes: orphanedSizes, variants: orphanedVariants }
      : { sizes: [], variants: 0 };
    return ok({ sizes: sizesOut, job: job.value, orphaned, registrySeen: state.registrySeen, failed });
  };

  const remove: Images["remove"] = (mediaId) => {
    removing.set(mediaId, (removing.get(mediaId) ?? 0) + 1);
    return rt.leases
      .exclusive(mediaId, async () => {
        const asked = await rt.leases.leaveRequest(mediaId);
        const removed = await rt.removal.removeVariants(mediaId);
        return isErr(asked) && isErr(removed) ? asked : removed;
      })
      .finally(() => {
        const left = (removing.get(mediaId) ?? 1) - 1;
        if (left === 0) removing.delete(mediaId);
        else removing.set(mediaId, left);
      });
  };

  const fitToOriginal = async (mediaId: string): Promise<Result<FramingRefit | null, KestrelError>> => {
    for (let attempt = 0; attempt < FRAMING_ATTEMPTS; attempt += 1) {
      const row = await rt.store.framingRowOf(mediaId);
      if (isErr(row)) return row;
      if (row.value === null) return ok(null);
      const media = await rt.store.readMedia(mediaId);
      if (isErr(media)) return media;
      if (media.value === null || !eligible(media.value.contentType)) return ok(null);
      const dims = await rt.planning.originalDimensions(media.value);
      if (isErr(dims)) return dims;
      if (dims.value === null) return ok(null);
      const { decodable, ow, oh, original } = dims.value;
      const asRecorded = await rt.originals.asRecorded(mediaId, original);
      if (isErr(asRecorded)) return asRecorded;
      if (!asRecorded.value) return ok(null);
      const fitted = await rt.store.refitStored(
        row.value,
        decodable ? { width: ow, height: oh } : null,
        originalHashOf(original.data, decodable),
      );
      if (isErr(fitted)) return fitted;
      if (fitted.value !== null) return ok(fitted.value.refit);
    }
    return err(
      failure(
        "TRANSIENT",
        `images: the framing of media/${mediaId} was not fitted to its original, because other calls changed it during each of ${FRAMING_ATTEMPTS} attempts`,
      ),
    );
  };

  const reframe: Images["reframe"] = async (mediaId, options = {}) => {
    const refit = await fitToOriginal(mediaId);
    if (!isErr(refit) || options.bestEffort !== true) return refit;
    logWarn(
      rt.env.logger,
      `images: the stored framing of media/${mediaId} was not fitted to its new original: ${refit.error.message}; the images.refresh that follows the replacement fits it again`,
      { mediaId, ...errorData(refit.error) },
    );
    return ok(null);
  };

  const setFraming: Images["setFraming"] = async (mediaId, input, options = {}) => {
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
    const { decodable, ow, oh, original } = dims.value;
    if (options.expectedUpdatedAt !== undefined) {
      const shaped = parseFraming(input);
      if (shaped.ok) {
        const current = await rt.store.checkStamp(mediaId, shaped.value, options.expectedUpdatedAt);
        if (isErr(current)) return current;
      }
    }
    const parsed = parseFraming(input, decodable ? { width: ow, height: oh } : undefined);
    if (!parsed.ok) return err(failure("VALIDATION", `images: ${parsed.error}`));
    const framing = parsed.value;
    let stored = false;
    let updatedAt: number | null = null;
    const store = async (): Promise<Result<boolean, KestrelError>> => {
      const still = await rt.store.readMedia(mediaId);
      if (isErr(still)) return still;
      if (still.value === null) return notFound();
      const hiddenMeanwhile = await rt.store.isHidden(mediaId);
      if (isErr(hiddenMeanwhile)) return hiddenMeanwhile;
      if (hiddenMeanwhile.value) return notFound();
      const previous = await rt.store.readFraming(mediaId);
      if (isErr(previous)) return previous;
      const written = await rt.store.writeFraming(
        mediaId,
        framing,
        { width: ow, height: oh, hash: originalHashOf(original.data, decodable) },
        options.expectedUpdatedAt,
      );
      if (isErr(written)) return written;
      updatedAt = written.value;
      stored = true;
      return ok(!sameRect(previous.value?.focus ?? null, framing.focus));
    };
    const answer = () => ({ id: mediaId, framing: { ...framing, updatedAt } });
    const saved = await rt.leases.withItem(
      mediaId,
      async (lease): Promise<Result<{ id: string; framing: Framing & { updatedAt: number | null } }, KestrelError>> => {
        const focusChanged = await store();
        if (isErr(focusChanged)) return focusChanged;
        const planned = await rt.planning.planItem(mediaId, lease);
        if (planned.ok && planned.value.changed) rt.store.raiseVariantsChanged([mediaId]);
        else if (focusChanged.value) rt.store.raiseVariantsChanged([mediaId]);
        return isErr(planned) ? planned : ok(answer());
      },
      async () => {
        const focusChanged = await store();
        if (isErr(focusChanged)) return focusChanged;
        if (focusChanged.value) rt.store.raiseVariantsChanged([mediaId]);
        return ok(answer());
      },
    );
    if (isErr(saved) && stored) rt.leases.schedulePlacement(mediaId);
    return saved;
  };

  return { register, sizes, exists, sync, resume, retryFailed, prune, status, remove, setFraming, reframe };
}
