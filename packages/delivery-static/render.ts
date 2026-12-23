import { randomUUID } from "node:crypto";
import { publishedLocale } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { omitHiddenBlocksIn } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { RenderInput, RenderOutcome as RendererOutcome, RenderOutput, RendererError } from "@michaelthielemann/kestrel-contracts/renderer2";
import { observeReads, type ObservedRead } from "@michaelthielemann/kestrel/reads";
import { copyKeyOf, gzipBytes, isCompressible } from "./compress.ts";
import { sha256 } from "./encoding.ts";
import { statusIdOf, type OutputRef } from "./keys.ts";
import { KEPT_HASHES, STATUS } from "./constants.ts";
import type { Delivery, DeliveryError, Flight, PublishStatus, RenderOutcome, RenderUpload, StatusRow, Withheld, Work } from "./types.ts";
import { bytes, errorText, filesKept, hashesOf, keyFor, reservedMatch, transientOnly } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createRender(rt: Runtime) {
  const { config, content, site, renderer, blobs, db, dependencies, locales, uploadedAssets, state } = rt.env;
  const { typeConfig, readRow } = rt.base;

  const renderWithTimeout = async (input: RenderInput): Promise<Result<RendererOutcome, RendererError> | "timeout"> => {
    const rendering = renderer.render(input);
    const settled = rendering.then(
      (value) => ({ value }),
      (reason: unknown) => ({ reason }),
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
    if ("reason" in winner) throw winner.reason;
    return winner.value;
  };

  const renderFormats = async (type: string, id: string, locale: string | undefined, path: string, document: Record<string, unknown>): Promise<{ outputs: Array<{ format: string; output: RenderOutput }> } | { withheld: Withheld } | { failure: string }> => {
    const outputs: Array<{ format: string; output: RenderOutput }> = [];
    const answers: Withheld[] = [];
    for (const format of config.formats) {
      const rendered = await renderWithTimeout({ type, id, ...(locale === undefined ? {} : { locale }), path, format, document });
      if (rendered === "timeout") return { failure: `render timed out after ${dependencies.renderTimeoutSeconds}s` };
      if (isErr(rendered)) return { failure: rendered.error.message };
      if (rendered.value.kind === "withheld") {
        answers.push(rendered.value.reason === "gone" ? { reason: "gone" } : { reason: "redirected", target: rendered.value.target });
        continue;
      }
      for (const asset of rendered.value.assets ?? []) {
        const assetPath = asset.path.replace(/^\/+/, "");
        if (assetPath === "" || assetPath.split("/").some((p) => p === "..")) throw new Error(`delivery/static: invalid asset path ${JSON.stringify(asset.path)}`);
        const reservedAsset = reservedMatch(`/${assetPath}`, config.reservedPaths);
        if (reservedAsset !== undefined) return { failure: `asset /${assetPath} lies under the reserved path ${reservedAsset}` };
      }
      outputs.push({ format, output: rendered.value });
    }
    const [first] = answers;
    if (first === undefined) return { outputs };
    if (outputs.length > 0 || answers.some((answer) => answer.reason !== first.reason)) return { failure: `the formats disagree on whether ${path} is withheld` };
    return { withheld: first };
  };

  const publishLocale = async (type: string, id: string, locale: string | undefined): Promise<Result<RenderOutcome, DeliveryError>> => {
    state.renderStarts += 1;
    state.rendersInFlight += 1;
    try {
      const flight = await rt.changes.startFlight();
      if (isErr(flight)) return flight;
      return await renderLocale(flight.value, type, id, locale);
    } finally {
      state.rendersInFlight -= 1;
    }
  };

  const putFile = async (key: string, data: Uint8Array, contentType: string, rowId: string | null, copyOnRecord: boolean, noteCopy: (copyKey: string) => void = () => {}, skip?: () => Promise<Result<boolean, KestrelError>>): Promise<Result<"stored" | "skipped", KestrelError>> => {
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
    if (compress || copyOnRecord) {
      const gone = await blobs.remove(copyKey);
      if (isErr(gone)) return gone;
    }
    const noteWrite = (done: boolean): void => {
      if (rowId === null) return;
      const last = state.outputWrites.get(key);
      state.outputWrites.set(key, { count: (last?.count ?? 0) + 1, rowId: done || last === undefined || last.rowId === rowId ? rowId : null });
    };
    noteWrite(false);
    const stored = await blobs.put(key, data, { contentType });
    noteWrite(!isErr(stored));
    if (isErr(stored)) return stored;
    if (packed === null) return ok("stored");
    noteCopy(copyKey);
    const copied = await blobs.put(copyKey, packed, { contentType: "application/gzip" });
    if (isErr(copied)) {
      await blobs.remove(copyKey);
      return copied;
    }
    return ok("stored");
  };

  const renderLocale = async (flight: Flight, type: string, id: string, locale: string | undefined): Promise<Result<RenderOutcome, DeliveryError>> => {
    const tc = typeConfig(type);
    const output: OutputRef = { type, docId: id, locale: locale ?? "" };
    const found = await readRow(type, id, output.locale);
    if (isErr(found)) return found;
    const before = found.value;
    const renderId = randomUUID();
    const statusFilter = { [tc.statusField]: tc.publishedValue };
    const viewResult = await publishedLocale(content, type, id, locale, statusFilter, { fallback: config.fallback });
    if (isErr(viewResult)) return err(transientOnly(viewResult.error, "content@1"));
    const view = viewResult.value === null || tc.omitHiddenBlocks === undefined ? viewResult.value : omitHiddenBlocksIn(viewResult.value, tc.omitHiddenBlocks);
    if (!view) {
      if (before?.state === "deleted") return ok({ status: null, failure: null });
      return rt.commit.commit(flight, output, before, renderId, { state: "draft", path: null, error: null }, { renderPath: null, written: {}, set: { kind: "none" }, failure: null });
    }
    const rules = { ...(tc.home === undefined ? {} : { home: tc.home }), slugField: tc.slugField, prefixPrimary: config.prefixPrimary, fallback: config.fallback, filter: statusFilter };
    const options = { ...(locale === undefined ? {} : { locale }), rules };
    const linkScope = await observeReads(() => site.resolveLinks(type, view, options));
    if (linkScope.result.status === "rejected") throw linkScope.result.reason;
    const linked = linkScope.result.value;
    if (isErr(linked)) return err(transientOnly(linked.error, "site@1"));
    const doc = linked.value;
    const path = site.pathOf(type, doc, options);
    const keptPath = before !== null && (before.state === "live" || before.state === "error" || (before.state === "withheld" && filesKept(before))) ? before.path : null;
    const failed = async (message: string, work: Omit<Work, "failure" | "set">, reads: ObservedRead[], cause?: KestrelError): Promise<Result<RenderOutcome, DeliveryError>> => {
      const outcome = await rt.commit.commit(flight, output, before, renderId, { state: "error", path: keptPath, error: message }, { ...work, set: { kind: "failure", reads }, failure: message });
      return isErr(outcome) || cause === undefined ? outcome : ok({ ...outcome.value, cause });
    };
    if (path === null) return rt.commit.commit(flight, output, before, renderId, { state: "error", path: null, error: "no public path" }, { renderPath: null, written: {}, set: { kind: "empty" }, failure: null });
    const reservedPage = reservedMatch(path, config.reservedPaths);
    if (reservedPage !== undefined) return failed(`path ${path} is reserved (${reservedPage})`, { renderPath: null, written: {} }, linkScope.reads);

    const renderScope = await observeReads(() => renderFormats(type, id, locale, path, doc));
    const reads = [...linkScope.reads, ...renderScope.reads];
    if (renderScope.result.status === "rejected") return failed(errorText(renderScope.result.reason), { renderPath: null, written: {} }, reads);
    const rendered = renderScope.result.value;
    if ("failure" in rendered) return failed(rendered.failure, { renderPath: null, written: {} }, reads);
    if ("withheld" in rendered) return rt.commit.commit(flight, output, before, renderId, { state: "withheld", path, error: null, withheld: rendered.withheld, sourceUpdatedAt: view.updatedAt }, { renderPath: null, written: {}, set: { kind: "none" }, failure: null });

    const written: Record<string, string> = {};
    const recorded = new Set(Object.values(before?.writtenKeys ?? {}));
    const rowId = before?.id ?? statusIdOf(type, id, output.locale);
    const leftPath = async (): Promise<Result<boolean, KestrelError>> => {
      const current = await db.findOne<StatusRow>(STATUS, { id: rowId });
      if (isErr(current)) return current;
      const row = current.value;
      if (row === null) return ok(before !== null && before.state !== "deleted");
      return ok(row.version !== before?.version && !((row.state === "live" || row.state === "error") && row.path === path));
    };
    const upload: RenderUpload = { path, keys: [], hashes: {}, output };
    const hashes: Record<string, string[]> = {};
    const noteHashes = (key: string, stored: boolean): void => {
      for (const written of [key, copyKeyOf(key)]) {
        const hash = upload.hashes[written];
        if (hash === undefined) continue;
        const known = before === null ? undefined : hashesOf(before)?.[written];
        if (stored) hashes[written] = [hash];
        else if (known !== undefined) hashes[written] = [...new Set([hash, ...known])].slice(0, KEPT_HASHES);
      }
    };
    for (const { output: out } of rendered.outputs) {
      const key = keyFor(config.prefix, path, out.extension);
      const hash = sha256(bytes(out.data));
      for (const stored of config.precompress && isCompressible(out.contentType) ? [key, copyKeyOf(key)] : [key]) {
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
          if (isErr(put)) return failed(put.error.message, { renderPath: path, written }, reads, put.error);
          uploadedAssets.add(assetKey);
        }
      }
      const noted = await rt.removal.noteUpload(renderId, upload);
      if (isErr(noted)) return failed(noted.error.message, { renderPath: null, written: {} }, reads, noted.error);
      for (const { format, output: out } of rendered.outputs) {
        const key = keyFor(config.prefix, path, out.extension);
        written[format] = key;
        const stored = await putFile(key, bytes(out.data), out.contentType, rowId, recorded.has(copyKeyOf(key)), (copy) => {
          written[copyKeyOf(format)] = copy;
        }, leftPath);
        if (isErr(stored) || stored.value === "stored") noteHashes(key, !isErr(stored));
        if (isErr(stored)) return failed(stored.error.message, { renderPath: path, written, upload, hashes }, reads, stored.error);
        if (stored.value === "skipped") {
          delete written[format];
          return await rt.commit.commit(flight, output, before, renderId, { state: "live", path, error: null, sourceUpdatedAt: view.updatedAt }, { renderPath: path, written, upload, hashes, set: { kind: "none" }, failure: null });
        }
      }
    } catch (error) {
      return failed(errorText(error), { renderPath: path, written, upload, hashes }, reads);
    }
    return rt.commit.commit(flight, output, before, renderId, { state: "live", path, error: null, sourceUpdatedAt: view.updatedAt }, { renderPath: path, written, upload, hashes, set: { kind: "known", reads, rendererReads: renderScope.reads }, failure: null });
  };

  const publish: Delivery["publish"] = async (type, id) => {
    typeConfig(type);
    const out: PublishStatus[] = [];
    for (const locale of locales.length > 0 ? locales : [undefined]) {
      const outcome = await publishLocale(type, id, locale);
      if (isErr(outcome)) return outcome;
      if (outcome.value.status) out.push(outcome.value.status);
    }
    return ok(out);
  };

  return { renderWithTimeout, renderFormats, publishLocale, putFile, renderLocale, publish };
}
