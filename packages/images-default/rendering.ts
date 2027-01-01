import type { MediaFile } from "@michaelthielemann/kestrel-contracts/media";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { contentMatchesMediaType } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import {
  isLostProcess,
  renderFailure,
  renderFailureCodeOf,
  RenderCrashed,
  type ImageFailureCode,
} from "./failureCodes.ts";
import {
  cropOf,
  errorMessage,
  fileOf,
  hashOfRender,
  NO_ATTEMPTS_LEFT,
  publicTypeOf,
  RENDERABLE,
  renderedCropOf,
  slotOf,
  TIMED_OUT,
} from "./helpers.ts";
import type { Lease, Original, RenderSignals, Variant } from "./types.ts";
import { PRUNED, VARIANTS } from "./collections.ts";
import { parseCrop } from "./framing.ts";
import { contentTypeOf, type Planned, type Rendered } from "./generate.ts";
import type { RenderSession, Watch } from "./session.ts";
import type { Slot } from "./slots.ts";
import { type Size, spec } from "./sizes.ts";

export function createRendering(rt: Runtime) {
  const { config, blobs, db, logger, openSession, now, maxAttempts } = rt.env;
  const { state } = rt;
  const { removing } = state;

  async function settleWrites<T>(
    mediaId: string,
    outcome: Result<T, KestrelError>,
    whenGone: T,
  ): Promise<Result<T, KestrelError>> {
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return isErr(outcome) ? outcome : media;
    if (media.value !== null) return outcome;
    const removed = await rt.removal.removeVariants(mediaId);
    if (isErr(removed)) return removed;
    return ok(whenGone);
  }

  async function within<T>(slot: Slot, work: (watch: Watch) => Promise<T>): Promise<Result<T, KestrelError>> {
    const timedOut = (): Result<T, KestrelError> =>
      err(renderFailure("render-timeout", "TRANSIENT", `${TIMED_OUT} after ${config.renderTimeoutMs}ms`));
    const abandoned = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expire: () => void = () => {};
    const expiry = new Promise<"timeout">((resolve) => {
      expire = () => resolve("timeout");
    });
    const started = (): void => {
      timer ??= setTimeout(expire, config.renderTimeoutMs);
    };
    const settled = work({ signal: abandoned.signal, started }).then(
      (value) => ({ value }),
      (cause: unknown) => ({ cause }),
    );
    try {
      const outcome = await Promise.race([settled, expiry]);
      if (outcome === "timeout") {
        abandoned.abort();
        slot.abandon(settled);
        return timedOut();
      }
      if ("cause" in outcome && outcome.cause instanceof Error && outcome.cause.message.startsWith("timeout"))
        return timedOut();
      if ("cause" in outcome && outcome.cause instanceof RenderCrashed)
        return err(renderFailure(outcome.cause.code, "TRANSIENT", outcome.cause.message, outcome.cause));
      if ("cause" in outcome)
        return err(renderFailure("render-failed", "VALIDATION", errorMessage(outcome.cause), outcome.cause));
      return ok(outcome.value);
    } finally {
      clearTimeout(timer);
    }
  }

  interface Run {
    slot: Slot;
    original: Original;
    decodeOnce: boolean;
    session: RenderSession | null;
    /** Set when opening the session timed out or failed for good, until the run has dealt with it. */
    openFailed: boolean;
  }

  function open(run: Run): Promise<Result<RenderSession, KestrelError>> {
    const options = {
      timeoutSeconds: Math.max(1, Math.ceil(config.renderTimeoutMs / 1000)),
      limitInputPixels: config.limitInputPixels,
      decodeOnce: run.decodeOnce,
    };
    return within(run.slot, (watch) => openSession(run.original.data, { ...options, ...watch }));
  }

  async function renderWith(
    run: Run,
    contentType: string,
    size: Size,
    planned: Planned,
  ): Promise<Result<Rendered, KestrelError>> {
    const session = run.session;
    if (session === null)
      return err(
        renderFailure(
          "content-mismatch",
          "VALIDATION",
          `the original's content does not match its media type ${contentType}`,
        ),
      );
    const rendered = await within(run.slot, (watch) => session.render(size, planned, watch));
    if (isErr(rendered)) return rendered;
    if (rendered.value.data.byteLength === 0)
      return err(renderFailure("empty-render", "VALIDATION", "the render produced no bytes"));
    return rendered;
  }

  function renderable(row: Variant, size: Size): boolean {
    return row.spec === spec(size) && RENDERABLE.has(row.state);
  }

  function renderKey(row: Variant): string {
    return `${row.spec}|${row.width}x${row.height}|${row.format}|${row.crop ?? ""}`;
  }

  type Shared = Map<string, { pending: number; render: Promise<Result<Rendered, KestrelError>> | null }>;

  function sharedRenders(byName: Map<string, Variant>): Shared {
    const shared: Shared = new Map();
    for (const size of state.effective) {
      const row = byName.get(size.name);
      if (row === undefined || !renderable(row, size)) continue;
      const key = renderKey(row);
      const group = shared.get(key);
      if (group === undefined) shared.set(key, { pending: 1, render: null });
      else group.pending += 1;
    }
    return shared;
  }

  function renderShared(
    shared: Shared,
    row: Variant,
    item: MediaFile,
    size: Size,
    run: Run,
  ): Promise<Result<Rendered, KestrelError>> {
    const key = renderKey(row);
    const group = shared.get(key) ?? { pending: 1, render: null };
    group.render ??= renderWith(run, item.contentType, size, {
      width: row.width,
      height: row.height,
      format: row.format,
      crop: parseCrop(row.crop),
    });
    const render = group.render;
    group.pending -= 1;
    if (group.pending <= 0) shared.delete(key);
    else shared.set(key, group);
    return render;
  }

  async function renderItem(
    lease: Lease,
    item: MediaFile,
    signals: RenderSignals,
    slot: Slot,
  ): Promise<Result<Variant[], KestrelError>> {
    const mediaId = item.id;
    const { touch } = signals;
    const stored = await rt.store.rowsOfItem(mediaId);
    if (isErr(stored)) return stored;
    const byName = stored.value;

    let original: Original | null = null;
    const missing = state.effective.filter((size) => !byName.has(size.name));
    if (missing.length > 0) {
      const dims = await rt.planning.originalDimensions(item);
      if (isErr(dims)) return dims;
      if (dims.value === null) {
        const gone = await rt.planning.missingOriginal(item);
        return isErr(gone) ? gone : ok([]);
      }
      const { decodable, ow, oh } = dims.value;
      original = dims.value.original;
      const framed = await rt.store.readFraming(mediaId);
      if (isErr(framed)) return framed;
      const fresh = await rt.planning.newRows(item, missing, decodable, ow, oh, framed.value, original.hash);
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

    if (
      original === null &&
      state.effective.some((size) => {
        const row = byName.get(size.name);
        return row !== undefined && renderable(row, size);
      })
    ) {
      const loaded = await rt.copies.loadOriginal(mediaId);
      if (isErr(loaded)) return loaded;
      if (loaded.value === null) {
        const gone = await rt.planning.missingOriginal(item);
        return isErr(gone) ? gone : ok([]);
      }
      original = loaded.value;
    }

    const results: Variant[] = [];
    const shared = sharedRenders(byName);
    const run: Run | null =
      original === null ? null : { slot, original, decodeOnce: shared.size >= 2, session: null, openFailed: false };
    try {
      const rendered = await renderSizes(lease, item, byName, signals, shared, run, results);
      if (isErr(rendered)) return rendered;
    } finally {
      run?.session?.close();
    }

    if (results.some((row) => row.state === "planned")) rt.leases.schedulePlacement(mediaId);
    return ok(results);
  }

  async function renderSizes(
    lease: Lease,
    item: MediaFile,
    byName: Map<string, Variant>,
    signals: RenderSignals,
    shared: Shared,
    run: Run | null,
    results: Variant[],
  ): Promise<Result<void, KestrelError>> {
    const mediaId = item.id;
    let stopped = false;
    let timedOut = false;
    for (const size of state.effective) {
      const row = byName.get(size.name);
      if (row === undefined) continue;
      if (
        run === null ||
        stopped ||
        !renderable(row, size) ||
        removing.has(mediaId) ||
        (timedOut && (shared.get(renderKey(row))?.render ?? null) === null)
      ) {
        results.push(row);
        continue;
      }
      const rendered = await renderVariant(lease, item, size, row, run, signals, shared);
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
      if (rendered.value.state !== "failed" && rendered.value.error?.startsWith(TIMED_OUT) === true) timedOut = true;
      if (run.openFailed && rendered.value.state !== "failed") stopped = true;
      run.openFailed = false;
    }
    return ok(undefined);
  }

  function failurePatch(
    row: Variant,
    attempts: number,
    message: string,
    code: ImageFailureCode,
    landed: Partial<Variant>,
  ): Partial<Variant> {
    return row.state === "planned"
      ? { error: message, errorCode: code }
      : {
          state: attempts >= maxAttempts ? "failed" : "error",
          attempts,
          error: message,
          errorCode: code,
          updatedAt: now(),
          ...landed,
        };
  }

  function logFailure(row: Variant, size: Size): void {
    if (row.state === "error")
      logger.error(`images: variant ${size.name} for media/${row.mediaId} failed, attempt ${row.attempts}`, {
        mediaId: row.mediaId,
        size: size.name,
        error: row.error,
      });
    if (row.state === "failed")
      logger.error(`images: variant ${size.name} for media/${row.mediaId} gave up after ${row.attempts} attempts`, {
        mediaId: row.mediaId,
        size: size.name,
        error: row.error,
      });
  }

  async function recordFailure(
    row: Variant,
    size: Size,
    attempts: number,
    message: string,
    code: ImageFailureCode,
    landed: Partial<Variant> = {},
  ): Promise<Result<Variant | null, KestrelError>> {
    const recorded = await rt.leases.updateAsRead(row, failurePatch(row, attempts, message, code, landed));
    if (isErr(recorded) || recorded.value === null) return recorded;
    logFailure(recorded.value, size);
    return recorded;
  }

  async function countRefusal(mediaId: string): Promise<Result<void, KestrelError>> {
    const stored = await rt.store.rowsOfItem(mediaId);
    if (isErr(stored)) return stored;
    for (const size of state.effective) {
      const row = stored.value.get(size.name);
      if (row === undefined || row.state !== "error" || row.errorCode !== "storage-write-failed") continue;
      const recorded = await recordFailure(row, size, row.attempts + 1, row.error ?? "", row.errorCode);
      return isErr(recorded) ? recorded : ok(undefined);
    }
    return ok(undefined);
  }

  async function writeRender(
    lease: Lease,
    row: Variant,
    rendered: Rendered,
    original: Original,
  ): Promise<Result<"written" | "lost" | { landed: KestrelError }, KestrelError>> {
    const previous = config.publicCopy !== undefined && row.bytes > 0 ? await blobs.get(row.key) : ok(null);
    if (isErr(previous)) return previous;
    const stored = await blobs.put(row.key, rendered.data, { contentType: rendered.contentType });
    if (isErr(stored)) return stored;
    if (config.publicCopy === undefined) return ok("written");
    const copied = await rt.copies.putCopy(
      lease.mediaId,
      fileOf(row),
      rendered.data,
      publicTypeOf(rendered.contentType),
    );
    if (!isErr(copied)) return ok("written");
    const restored =
      previous.value === null
        ? await blobs.remove(row.key)
        : await blobs.put(row.key, previous.value, { contentType: contentTypeOf(row.format) });
    const recopied = isErr(restored)
      ? await rt.copies.putCopy(lease.mediaId, fileOf(row), rendered.data, publicTypeOf(rendered.contentType))
      : previous.value === null
        ? await rt.copies.putCopy(lease.mediaId, fileOf(row), original.data, original.publishedType)
        : await rt.copies.putCopy(lease.mediaId, fileOf(row), previous.value, publicTypeOf(contentTypeOf(row.format)));
    if (isErr(restored))
      logger.error(`images: the earlier bytes of ${fileOf(row)} could not be put back after its public copy failed`, {
        mediaId: row.mediaId,
        ...errorData(restored.error),
      });
    if (isErr(recopied))
      logger.error(`images: the public copy of ${fileOf(row)} could not be written after its first write failed`, {
        mediaId: row.mediaId,
        ...errorData(recopied.error),
      });
    const kept = await rt.leases.wroteHeld(lease);
    if (!isErr(kept) && !kept.value) return ok("lost");
    return isErr(restored) ? ok({ landed: copied.error }) : err(copied.error);
  }

  async function dropStaleRender(
    item: MediaFile,
    row: Variant,
    original: Original,
  ): Promise<Result<null | "gone", KestrelError>> {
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
      const put = await rt.copies.putCopy(item.id, file, original.data, original.publishedType);
      return isErr(put) ? put : ok("gone");
    }
    const droppedCopy = await blobs.remove(rt.copies.copyKey(item.id, file));
    return isErr(droppedCopy) ? droppedCopy : ok("gone");
  }

  async function recordWriteFailure(
    item: MediaFile,
    size: Size,
    read: Variant,
    row: Variant,
    original: Original,
    attempts: number,
    failed: KestrelError,
    landed: Rendered | null,
    signals: RenderSignals,
  ): Promise<Result<Variant | null | "gone", KestrelError>> {
    const renders = (row.renders ?? 0) + 1;
    const left: Partial<Variant> =
      landed === null
        ? {}
        : {
            bytes: landed.data.byteLength,
            renderedCrop: cropOf(row),
            renders,
            originalHash: hashOfRender(row, original),
          };
    const recorded = causedOutsideEntry(failed)
      ? await rt.leases.updateAsRead(
          row,
          failurePatch(row, read.attempts, failed.message, "storage-write-failed", left),
        )
      : await recordFailure(row, size, attempts, failed.message, "storage-write-failed", left);
    if (isErr(recorded)) return recorded;
    if (recorded.value === null) {
      const dropped = await dropStaleRender(item, row, original);
      if (isErr(dropped) || dropped.value === "gone") return dropped;
    } else if (landed !== null && row.state !== "planned" && (renders >= 2 || cropOf(row) !== renderedCropOf(row)))
      signals.recrop();
    return err(failed);
  }

  async function countAttempt(row: Variant, size: Size): Promise<Result<Variant | null, KestrelError>> {
    if (row.attempts >= maxAttempts) {
      const abandoned = await rt.leases.updateAsRead(row, {
        state: "failed",
        error: NO_ATTEMPTS_LEFT,
        errorCode: "attempts-exhausted",
        updatedAt: now(),
      });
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

  async function outlast(lease: Lease, slot: Slot): Promise<Result<boolean, KestrelError>> {
    if (!slot.busy()) return ok(true);
    const held = await rt.leases.mayWrite(lease, false);
    if (isErr(held) || !held.value) return held;
    await slot.settled();
    return rt.leases.mayWrite(lease, false);
  }

  async function renderVariant(
    lease: Lease,
    item: MediaFile,
    size: Size,
    read: Variant,
    run: Run,
    signals: RenderSignals,
    shared: Shared,
  ): Promise<Result<Variant | null | "gone", KestrelError>> {
    const free = await outlast(lease, run.slot);
    if (isErr(free) || !free.value) return isErr(free) ? free : ok(null);
    let row = read;
    if (read.state !== "planned") {
      const counted = await countAttempt(read, size);
      if (isErr(counted) || counted.value === null) return isErr(counted) ? counted : ok(null);
      if (counted.value.state === "failed") return counted;
      row = counted.value;
    }
    const attempts = row.state === "planned" ? row.attempts + 1 : row.attempts;
    const { original } = run;
    if (run.session?.lost === true) run.session = null;
    if (run.session === null && contentMatchesMediaType(original.data, item.contentType)) {
      let opened = await open(run);
      const code = isErr(opened) ? renderFailureCodeOf(opened.error) : null;
      const decodeFailed = code !== null && code !== "render-timeout" && !isLostProcess(code);
      if (isLostProcess(code)) run.decodeOnce = false;
      if (decodeFailed) {
        run.decodeOnce = false;
        opened = await open(run);
      }
      if (isErr(opened)) {
        run.openFailed = !isLostProcess(code);
        return recordFailure(row, size, attempts, opened.error.message, renderFailureCodeOf(opened.error));
      }
      run.session = opened.value;
      if (opened.value.decoded || decodeFailed) {
        const held = await rt.leases.mayWrite(lease, false);
        if (isErr(held) || !held.value) return isErr(held) ? held : refundAttempt(row, read);
      }
    }
    const attempt = await renderShared(shared, row, item, size, run);
    if (isErr(attempt) && isLostProcess(renderFailureCodeOf(attempt.error))) run.decodeOnce = false;
    if (isErr(attempt))
      return recordFailure(row, size, attempts, attempt.error.message, renderFailureCodeOf(attempt.error));

    const may = await rt.leases.mayWrite(lease, true);
    if (isErr(may) || !may.value) return isErr(may) ? may : refundAttempt(row, read);
    signals.touch();
    const rendered = attempt.value;
    const written = await writeRender(lease, row, rendered, original);
    if (isErr(written))
      return recordWriteFailure(item, size, read, row, original, attempts, written.error, null, signals);
    if (written.value === "lost") return refundAttempt(row, read);
    if (written.value !== "written")
      return recordWriteFailure(item, size, read, row, original, attempts, written.value.landed, rendered, signals);
    const kept = await rt.leases.wroteHeld(lease);
    if (isErr(kept) || !kept.value) return isErr(kept) ? kept : refundAttempt(row, read);

    const renders = (row.renders ?? 0) + 1;
    const committed = await rt.leases.updateAsRead(row, {
      state: "done",
      bytes: rendered.data.byteLength,
      attempts,
      error: null,
      errorCode: null,
      updatedAt: now(),
      renderedCrop: cropOf(row),
      renders,
      originalHash: hashOfRender(row, original),
    });
    if (isErr(committed)) return committed;
    if (committed.value === null) return dropStaleRender(item, row, original);
    if (renders >= 2 || cropOf(row) !== renderedCropOf(row)) signals.recrop();
    return committed;
  }

  return { settleWrites, renderable, renderItem, countRefusal };
}
