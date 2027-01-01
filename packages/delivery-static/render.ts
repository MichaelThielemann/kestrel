import { randomUUID } from "node:crypto";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { publishedLocale } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { unreadSentence, VALUE_TOO_LARGE } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type {
  RenderInput,
  RenderOutcome as RendererOutcome,
  RenderOutput,
  RendererError,
} from "@michaelthielemann/kestrel-contracts/renderer2";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import { observeReads, type ObservedRead } from "@michaelthielemann/kestrel/reads";
import { copyKeyOf, gzipBytes, isCompressible } from "./compress.ts";
import { sha256 } from "./encoding.ts";
import { PUBLISH_AGAIN, unreadOf } from "./declared.ts";
import type { OutputRef } from "./keys.ts";
import { KEPT_HASHES, STATUS, UNPUBLISH_TRIES } from "./constants.ts";
import type {
  Delivery,
  DeliveryError,
  Failure,
  Flight,
  PublishStatus,
  RenderOutcome,
  RenderUpload,
  StatusRow,
  Withheld,
  Work,
} from "./types.ts";
import {
  bytes,
  contended,
  errorText,
  filesKept,
  hashesOf,
  isContended,
  keyFor,
  reservedMatch,
  transientOnly,
  unrendered,
  waitsForPaths,
} from "./helpers.ts";
import { failureOf, NO_PUBLIC_PATH, pendingOf, storeFailure } from "./leftfiles.ts";
import { deliveryReasonOf, storageCauseOf } from "./reasons.ts";
import type { Runtime } from "./runtime.ts";

const RENDERER_KNOWS = /^(?:storage|render)-/;

function rendererFailure(error: RendererError): Failure {
  const named = deliveryReasonOf(error.details?.reason);
  return {
    error: error.message,
    reason:
      named !== null && RENDERER_KNOWS.test(named)
        ? named
        : error.code === "TRANSIENT" && error.retryable
          ? "render-unavailable"
          : error.code === "RENDER_FAILED"
            ? "render-failed"
            : null,
  };
}

export function createRender(rt: Runtime) {
  const { config, content, site, renderer, blobs, db, logger, now, dependencies, locales, uploadedAssets, state } =
    rt.env;
  const { typeConfig, siteRules, dbFailure, toPublic, maskEarlierError, readRow } = rt.base;

  const renderWithTimeout = async (
    input: RenderInput,
  ): Promise<{ answer: Result<RendererOutcome, RendererError> } | { threw: unknown } | "timeout"> => {
    const settled = (async () => renderer.render(input))().then(
      (answer) => ({ answer }),
      (threw: unknown) => ({ threw }),
    );
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), dependencies.renderTimeoutSeconds * 1000);
      timer.unref();
    });
    const winner = await Promise.race([settled, timeout]);
    clearTimeout(timer);
    if (winner === "timeout") {
      state.abandoned += 1;
      void settled.then(() => {
        state.abandoned -= 1;
      });
      return "timeout";
    }
    return winner;
  };

  const renderFormats = async (
    type: string,
    id: string,
    locale: string | undefined,
    path: string,
    document: Record<string, unknown>,
  ): Promise<
    { outputs: Array<{ format: string; output: RenderOutput }> } | { withheld: Withheld } | { failure: Failure }
  > => {
    const outputs: Array<{ format: string; output: RenderOutput }> = [];
    const answers: Withheld[] = [];
    for (const format of config.formats) {
      const settled = await renderWithTimeout({
        type,
        id,
        ...(locale === undefined ? {} : { locale }),
        path,
        format,
        document,
      });
      if (settled === "timeout")
        return {
          failure: { error: `render timed out after ${dependencies.renderTimeoutSeconds}s`, reason: "render-timeout" },
        };
      if ("threw" in settled) return { failure: { error: errorText(settled.threw), reason: "render-threw" } };
      const rendered = settled.answer;
      if (isErr(rendered)) return { failure: rendererFailure(rendered.error) };
      if (rendered.value.kind === "withheld") {
        answers.push(
          rendered.value.reason === "gone"
            ? { reason: "gone" }
            : { reason: "redirected", target: rendered.value.target },
        );
        continue;
      }
      for (const asset of rendered.value.assets ?? []) {
        const assetPath = typeof asset.path === "string" ? asset.path.replace(/^\/+/, "") : "";
        if (assetPath === "" || assetPath.split("/").some((p) => p === ".."))
          return {
            failure: {
              error: `delivery/static: invalid asset path ${JSON.stringify(asset.path)}`,
              reason: "asset-invalid",
            },
          };
        const reservedAsset = reservedMatch(`/${assetPath}`, config.reservedPaths);
        if (reservedAsset !== undefined)
          return {
            failure: {
              error: `asset /${assetPath} lies under the reserved path ${reservedAsset}`,
              reason: "asset-reserved",
            },
          };
      }
      outputs.push({ format, output: rendered.value });
    }
    const [first] = answers;
    if (first === undefined) return { outputs };
    if (outputs.length > 0 || answers.some((answer) => answer.reason !== first.reason))
      return { failure: { error: `the formats disagree on whether ${path} is withheld`, reason: "formats-disagree" } };
    return { withheld: first };
  };

  const publishLocale = async (
    type: string,
    id: string,
    locale: string | undefined,
  ): Promise<Result<RenderOutcome, DeliveryError>> => {
    state.renderStarts += 1;
    state.rendersInFlight += 1;
    try {
      for (let tries = 0; tries < UNPUBLISH_TRIES; tries++) {
        const flight = await rt.changes.startFlight();
        if (isErr(flight)) return flight;
        const outcome = await renderLocale(flight.value, type, id, locale);
        if (isErr(outcome) || outcome.value.stillServed !== true) return outcome;
      }
      return err(contended({ type, docId: id, locale: locale ?? "" }, "it was being unpublished"));
    } finally {
      state.rendersInFlight -= 1;
    }
  };

  const putBlob = async (
    what: string,
    key: string,
    data: Uint8Array,
    contentType: string,
  ): Promise<Result<void, DeliveryError>> => {
    try {
      const stored = await blobs.put(key, data, { contentType });
      return isErr(stored) ? err(storeFailure(what, `write ${JSON.stringify(key)}`, stored.error)) : ok();
    } catch (error) {
      return err(storeFailure(what, `write ${JSON.stringify(key)}`, error));
    }
  };

  const putFile = async (
    key: string,
    data: Uint8Array,
    contentType: string,
    rowId: string | null,
    copyOnRecord: boolean,
    noteCopy: (copyKey: string) => void = () => {},
    skip?: () => Promise<Result<boolean, KestrelError>>,
  ): Promise<Result<"stored" | "skipped", KestrelError>> => {
    const compress = config.precompress && isCompressible(contentType);
    const copyKey = copyKeyOf(key);
    if (compress) {
      const ready = await rt.copies.copiesReady();
      if (isErr(ready)) return ready;
    }
    const packed = compress ? await gzipBytes(data) : null;
    if (skip !== undefined) {
      const skipped = await skip();
      if (isErr(skipped)) return skipped;
      if (skipped.value) return ok("skipped");
    }
    const gone = compress || copyOnRecord ? await rt.removal.removeKeys([copyKey]) : ok();
    if (isErr(gone)) {
      if (packed !== null) noteCopy(copyKey);
      const replaced = await putBlob(
        "could not replace the compressed copy of the page, so the page stays as it was",
        copyKey,
        packed ?? (await gzipBytes(data)),
        "application/gzip",
      );
      if (isErr(replaced)) return replaced;
      logWarn(
        logger,
        "delivery/static: could not delete the compressed copy of a file before the file is written, so the copy was replaced",
        { key: copyKey, ...errorData(gone.error) },
      );
    }
    const noteWrite = (done: boolean): void => {
      if (rowId === null) return;
      const last = state.outputWrites.get(key);
      state.outputWrites.set(key, {
        count: (last?.count ?? 0) + 1,
        rowId: done || last === undefined || last.rowId === rowId ? rowId : null,
      });
    };
    noteWrite(false);
    const stored = await putBlob("could not write a file of the page", key, data, contentType);
    noteWrite(!isErr(stored));
    if (isErr(stored)) return stored;
    if (packed === null || isErr(gone)) return ok("stored");
    noteCopy(copyKey);
    const copied = await putBlob(
      "could not write the compressed copy of the page",
      copyKey,
      packed,
      "application/gzip",
    );
    if (isErr(copied)) {
      await rt.removal.removeKeys([copyKey]);
      return copied;
    }
    return ok("stored");
  };

  const begin = async (
    output: OutputRef,
    readView: () => Promise<Result<ContentDocument | null, DeliveryError>>,
  ): Promise<Result<{ before: StatusRow; view: ContentDocument | null } | { ended: RenderOutcome }, DeliveryError>> => {
    for (let tries = 0; tries < UNPUBLISH_TRIES; tries++) {
      const found = await readRow(output.type, output.docId, output.locale);
      if (isErr(found)) return found;
      const row = found.value;
      const view = await readView();
      if (isErr(view)) return view;
      if (row !== null && row.state !== "deleted") return ok({ before: row, view: view.value });
      if (row === null) {
        const opened = unrendered(output, now());
        const created = await db.createOne<StatusRow>(
          STATUS,
          view.value === null ? { ...opened, writtenKeys: {} } : opened,
        );
        if (isErr(created) && created.error.code !== "CONFLICT") return err(dbFailure(created.error));
        if (!isErr(created) && view.value === null)
          return ok({ ended: { status: toPublic(created.value), failure: null } });
        continue;
      }
      if (view.value === null) {
        const left = await rt.retries.finishWithdrawal(row);
        return isErr(left) ? left : ok({ ended: { status: left.value, failure: null } });
      }
      const masked = await maskEarlierError(row);
      if (isErr(masked)) return masked;
      const reopened = await db.updateMany<StatusRow>(
        STATUS,
        { id: row.id, version: row.version },
        rt.retries.reopened(row),
      );
      if (isErr(reopened)) return err(dbFailure(reopened.error));
    }
    return err(contended(output, "its render began"));
  };

  const renderLocale = async (
    flight: Flight,
    type: string,
    id: string,
    locale: string | undefined,
  ): Promise<Result<RenderOutcome, DeliveryError>> => {
    const output: OutputRef = { type, docId: id, locale: locale ?? "" };
    const renderId = randomUUID();
    const rules = siteRules(type);
    const begun = await begin(output, async () => {
      const read = await publishedLocale(content, type, id, locale, rules.filter, { fallback: config.fallback });
      return isErr(read) ? err(transientOnly(read.error, "content@1")) : read;
    });
    if (isErr(begun)) return begun;
    if ("ended" in begun.value) return ok(begun.value.ended);
    const { before, view } = begun.value;
    if (view === null) {
      return rt.commit.commit(
        flight,
        output,
        before,
        renderId,
        { state: "draft", path: null, error: null },
        { renderPath: null, written: {}, set: { kind: "none" }, failure: null },
      );
    }
    const unread = unreadOf(view);
    if (unread !== undefined) {
      rt.env.leftOut({ type, id, ...(locale === undefined ? {} : { locale }) }, unread, view.updatedAt);
      return rt.commit.commit(
        flight,
        output,
        before,
        renderId,
        {
          state: "error",
          path: null,
          error: unreadSentence({ type, id }, unread, PUBLISH_AGAIN),
          reason: VALUE_TOO_LARGE,
        },
        { renderPath: null, written: {}, set: { kind: "empty" }, failure: null },
      );
    }
    const options = { ...(locale === undefined ? {} : { locale }), rules };
    const linkScope = await observeReads(() => site.resolveLinks(type, view, options));
    if (linkScope.result.status === "rejected") throw linkScope.result.reason;
    const linked = linkScope.result.value;
    if (isErr(linked)) return err(transientOnly(linked.error, "site@1"));
    const doc = linked.value;
    const path = site.pathOf(type, doc, options);
    const keptPath =
      before.state === "live" || before.state === "error" || (before.state === "withheld" && filesKept(before))
        ? before.path
        : null;
    const failed = async (
      failure: Failure,
      work: Omit<Work, "failure" | "set">,
      reads: ObservedRead[],
      cause?: KestrelError,
    ): Promise<Result<RenderOutcome, DeliveryError>> => {
      const replaced = keptPath === null ? ok(false) : await rt.servedat.isReplaced(before, work.hashes ?? {});
      if (isErr(replaced)) return replaced;
      const outcome = await rt.commit.commit(
        flight,
        output,
        before,
        renderId,
        { state: "error", path: replaced.value ? null : keptPath, ...failure },
        { ...work, set: { kind: "failure", reads }, failure, attempted: path },
      );
      return isErr(outcome) || cause === undefined ? outcome : ok({ ...outcome.value, cause });
    };
    if (path === null)
      return rt.commit.commit(
        flight,
        output,
        before,
        renderId,
        { state: "error", path: null, error: NO_PUBLIC_PATH, reason: "no-path" },
        { renderPath: null, written: {}, set: { kind: "empty" }, failure: null },
      );
    const reservedPage = reservedMatch(path, config.reservedPaths);
    if (reservedPage !== undefined)
      return failed(
        { error: `path ${path} is reserved (${reservedPage})`, reason: "reserved" },
        { renderPath: null, written: {} },
        linkScope.reads,
      );

    const renderScope = await observeReads(() => renderFormats(type, id, locale, path, doc));
    const reads = [...linkScope.reads, ...renderScope.reads];
    if (renderScope.result.status === "rejected")
      return failed(
        { error: errorText(renderScope.result.reason), reason: null },
        { renderPath: null, written: {} },
        reads,
      );
    const rendered = renderScope.result.value;
    if ("failure" in rendered) return failed(rendered.failure, { renderPath: null, written: {} }, reads);
    if ("withheld" in rendered)
      return rt.commit.commit(
        flight,
        output,
        before,
        renderId,
        { state: "withheld", path, error: null, withheld: rendered.withheld, sourceUpdatedAt: view.updatedAt },
        { renderPath: null, written: {}, set: { kind: "none" }, failure: null },
      );

    const written: Record<string, string> = {};
    const recorded = new Set([
      ...Object.values(before.writtenKeys ?? {}),
      ...(pendingOf(before) ?? []).flatMap(({ keys }) => keys),
    ]);
    const copiesLeft = config.precompress ? ok(false) : await rt.copies.copiesLeft();
    if (isErr(copiesLeft)) return copiesLeft;
    const mayHaveCopy = (key: string): boolean => copiesLeft.value || recorded.has(copyKeyOf(key));
    const rowId = before.id;
    const leftPath = async (): Promise<Result<boolean, KestrelError>> => {
      const current = await db.findOne<StatusRow>(STATUS, { id: rowId });
      if (isErr(current)) return current;
      const row = current.value;
      if (row === null) return ok(true);
      return ok(
        row.version !== before.version && !((row.state === "live" || row.state === "error") && row.path === path),
      );
    };
    const upload: RenderUpload = { path, keys: [], hashes: {}, output };
    const hashes: Record<string, string[]> = {};
    const noteHashes = (key: string, stored: boolean): void => {
      for (const written of [key, copyKeyOf(key)]) {
        const hash = upload.hashes[written];
        if (hash === undefined) continue;
        const known = hashesOf(before)?.[written];
        if (stored) hashes[written] = [hash];
        else if (known !== undefined) hashes[written] = [...new Set([hash, ...known])].slice(0, KEPT_HASHES);
      }
    };
    for (const { output: out } of rendered.outputs) {
      const key = keyFor(config.prefix, path, out.extension);
      const hash = sha256(bytes(out.data));
      for (const stored of (config.precompress && isCompressible(out.contentType)) || mayHaveCopy(key)
        ? [key, copyKeyOf(key)]
        : [key]) {
        upload.keys.push(stored);
        upload.hashes[stored] = hash;
      }
    }
    try {
      for (const { output: out } of rendered.outputs) {
        for (const asset of out.assets ?? []) {
          const assetKey = `${config.prefix}${asset.path.replace(/^\/+/, "")}`;
          if (uploadedAssets.has(assetKey)) continue;
          const put = await putFile(assetKey, bytes(asset.data), asset.contentType, null, false);
          if (isErr(put))
            return failed(
              { ...failureOf(put.error), asset: asset.path },
              { renderPath: path, written },
              reads,
              put.error,
            );
          uploadedAssets.add(assetKey);
        }
      }
      const noted = await rt.lateuploads.noteUpload(renderId, upload);
      if (isErr(noted)) return failed(failureOf(noted.error), { renderPath: null, written: {} }, reads, noted.error);
      for (const { format, output: out } of rendered.outputs) {
        const key = keyFor(config.prefix, path, out.extension);
        written[format] = key;
        const stored = await putFile(
          key,
          bytes(out.data),
          out.contentType,
          rowId,
          mayHaveCopy(key),
          (copy) => {
            written[copyKeyOf(format)] = copy;
          },
          leftPath,
        );
        if (isErr(stored) || stored.value === "stored") noteHashes(key, !isErr(stored));
        if (isErr(stored))
          return failed(failureOf(stored.error), { renderPath: path, written, upload, hashes }, reads, stored.error);
        if (stored.value === "skipped") {
          delete written[format];
          return await rt.commit.commit(
            flight,
            output,
            before,
            renderId,
            { state: "live", path, error: null, sourceUpdatedAt: view.updatedAt },
            { renderPath: path, written, upload, hashes, set: { kind: "none" }, failure: null },
          );
        }
      }
    } catch (error) {
      return failed(
        { error: errorText(error), reason: storageCauseOf(error) },
        { renderPath: path, written, upload, hashes },
        reads,
      );
    }
    return rt.commit.commit(
      flight,
      output,
      before,
      renderId,
      { state: "live", path, error: null, sourceUpdatedAt: view.updatedAt },
      {
        renderPath: path,
        written,
        upload,
        hashes,
        set: { kind: "known", reads, rendererReads: renderScope.reads },
        failure: null,
      },
    );
  };

  const publishLocales = async (
    type: string,
    id: string,
  ): Promise<Result<{ statuses: PublishStatus[]; contended: DeliveryError[] }, DeliveryError>> => {
    typeConfig(type);
    const statuses: PublishStatus[] = [];
    const lost: DeliveryError[] = [];
    const wanted = locales.length > 0 ? locales : [undefined];
    for (const [at, locale] of wanted.entries()) {
      const outcome = await publishLocale(type, id, locale);
      if (isErr(outcome) && waitsForPaths(outcome.error)) {
        for (const unsent of wanted.slice(at)) {
          const owed = await rt.marking.owe({ type, docId: id, locale: unsent ?? "" });
          if (isErr(owed)) return owed;
        }
      }
      if (isErr(outcome) && isContended(outcome.error)) {
        lost.push(outcome.error);
        continue;
      }
      if (isErr(outcome)) return outcome;
      const { cause } = outcome.value;
      if (cause !== undefined)
        logger.error("delivery/static: could not store the files of a page, its status shows the error", {
          type,
          docId: id,
          locale: locale ?? "",
          ...errorData(cause),
        });
      if (outcome.value.status) statuses.push(outcome.value.status);
    }
    return ok({ statuses, contended: lost });
  };

  const publish: Delivery["publish"] = async (type, id) => {
    const published = await publishLocales(type, id);
    if (isErr(published)) return published;
    const [first] = published.value.contended;
    return first === undefined ? ok(published.value.statuses) : err(first);
  };

  return { renderWithTimeout, renderFormats, publishLocale, putFile, renderLocale, publishLocales, publish };
}
