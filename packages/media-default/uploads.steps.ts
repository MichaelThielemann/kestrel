import { first, type Context, type StepResult } from "@michaelthielemann/kestrel/context";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import {
  pointerTo,
  withCorrections,
  withoutCorrections,
  type CorrectedAt,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { refusedSentFields, withoutKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { sentFolder } from "./folders.steps.ts";
import type { Media, MediaItem } from "./impl.ts";
import { sentTexts } from "./texts.steps.ts";
import { takenFile, uploadedFile, uploadedNames } from "./uploadedNames.ts";

type Uploads = Pick<Media, "upload" | "uploadWithId" | "replace" | "toPublicItem" | "logLeftOut" | "sanitizesSvg">;

const refusedIn = (ctx: Context, fields: readonly string[]) => refusedSentFields(ctx, "media", fields);

/** The refusal of a request to `media.uploadWithId` or `media.planImport` that sends a field of the item its caller must not change. */
export const refusedWithId = (ctx: Context): ReturnType<typeof refusedIn> =>
  refusedIn(ctx, ["folder", "filename", "provenance"]);

/** Runs `media.upload`: stores the files of the request; the step ends the run itself when each of them was there already. */
export async function upload(media: Uploads, sent: Context): Promise<StepResult> {
  const refusal = refusedIn(sent, ["folder", "provenance"]);
  if (refusal !== undefined) return sent.fail(refusal);
  const ctx = sentTexts(sent);
  if (ctx.files.length === 0) return ctx.fail("VALIDATION", "no file uploaded (multipart field expected)");
  const { noted, folder = "" } = sentFolder(ctx, "folder");
  if (ctx.files.length === 1) {
    const [file] = ctx.files;
    if (!file) throw new Error("media/default: upload: expected exactly one file");
    const uploaded = await media.upload(file, folder, ctx.payload.provenance, media.sanitizesSvg(ctx.runId));
    if (isErr(uploaded)) return ctx.fail(uploaded.error);
    const named = uploadedNames(noted, [uploadedFile(file.filename, 0, uploaded.value.item)]);
    const item = withCorrections(named, media.toPublicItem(uploaded.value.item));
    return uploaded.value.created ? ok({ ...named, result: item }) : named.done(withoutKept(ctx.keptFields, item));
  }
  const names: CorrectedAt[] = [];
  const refused: string[] = [];
  const items: MediaItem[] = [];
  const ids: string[] = [];
  const errors: Array<{
    filename: string;
    status: number;
    code: string;
    message: string;
    details?: Record<string, unknown>;
  }> = [];
  for (const [n, file] of ctx.files.entries()) {
    const uploaded = await media.upload(file, folder, ctx.payload.provenance, media.sanitizesSvg(ctx.runId));
    if (!isErr(uploaded)) {
      items.push(uploaded.value.item);
      names.push(uploadedFile(file.filename, n, uploaded.value.item));
      if (uploaded.value.created) ids.push(uploaded.value.item.id);
      continue;
    }
    if (uploaded.error.code === "TRANSIENT") return ctx.fail(uploaded.error);
    refused.push(pointerTo("files", n));
    media.logLeftOut(file.filename, uploaded.error, { runId: ctx.runId, requestId: ctx.requestId });
    errors.push({
      filename: file.filename,
      status: uploaded.error.status,
      code: uploaded.error.code,
      message: uploaded.error.message,
      ...(uploaded.error.details === undefined ? {} : { details: uploaded.error.details }),
    });
  }
  const uploaded = { items: items.map((item) => media.toPublicItem(item)), errors, ids };
  const named = uploadedNames(withoutCorrections(noted, refused), names);
  const result = items.length === 0 ? uploaded : withCorrections(named, uploaded);
  return ids.length === 0
    ? named.done({ ...result, items: uploaded.items.map((item) => withoutKept(ctx.keptFields, item)) })
    : ok({ ...named, result });
}

/** Runs `media.uploadWithId`: stores the one file of the request as the item `params.id`, and ends the run itself when the item was there already. */
export async function uploadWithId(media: Uploads, sent: Context): Promise<StepResult> {
  const refusal = refusedWithId(sent);
  if (refusal !== undefined) return sent.fail(refusal);
  const ctx = sentTexts(sent);
  if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
  const [file, ...more] = ctx.files;
  if (file === undefined || more.length > 0) return ctx.fail("VALIDATION", "media.uploadWithId takes exactly one file");
  const { noted, folder } = sentFolder(ctx, "folder");
  const taken = first(ctx.payload.filename);
  const uploaded = await media.uploadWithId(
    ctx.params.id,
    file,
    folder ?? "",
    ctx.payload.provenance,
    media.sanitizesSvg(ctx.runId),
    taken,
  );
  if (isErr(uploaded)) return ctx.fail(uploaded.error);
  const named = uploadedNames(noted, [
    taken === undefined ? uploadedFile(file.filename, 0, uploaded.value.item) : takenFile(taken),
  ]);
  const item = withCorrections(named, media.toPublicItem(uploaded.value.item));
  return uploaded.value.created ? ok({ ...named, result: item }) : named.done(withoutKept(ctx.keptFields, item));
}

/** Runs `media.replace`: puts the one file of the request under the item `params.id`, and ends the run itself when the item held these bytes already. */
export async function replaceItem(media: Uploads, sent: Context): Promise<StepResult> {
  const refusal = refusedIn(sent, ["provenance"]);
  if (refusal !== undefined) return sent.fail(refusal);
  const ctx = sentTexts(sent);
  if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
  const [file, ...more] = ctx.files;
  if (file === undefined || more.length > 0) return ctx.fail("VALIDATION", "media.replace takes exactly one file");
  const replaced = await media.replace(ctx.params.id, file, ctx.payload.provenance, media.sanitizesSvg(ctx.runId));
  if (isErr(replaced)) return ctx.fail(replaced.error);
  if (replaced.value === null) return ctx.fail("NOT_FOUND", `media/${ctx.params.id} not found`);
  const item = withCorrections(ctx, media.toPublicItem(replaced.value.item));
  return replaced.value.replaced ? ok({ ...ctx, result: item }) : ctx.done(withoutKept(ctx.keptFields, item));
}
