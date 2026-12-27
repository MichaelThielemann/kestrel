import { first, type Context, type StepResult } from "@michaelthielemann/kestrel/context";
import { failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type {} from "@michaelthielemann/kestrel-contracts/transferContext";
import { noteCorrections, pointerTo, withCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctSentTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { isKept, refusedSentFields } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { TEXT_FIELDS } from "./constants.ts";
import { sentFolder } from "./folders.steps.ts";
import { sentProvenance } from "./helpers.ts";
import { correctFileName } from "./names.ts";
import type { ItemPatch, Media, TextPatch } from "./types.ts";

/** The locale a request names, in its route or its payload. */
export function localeOf(ctx: Context): string | undefined {
  return ctx.params.locale ?? first(ctx.payload.locale);
}

/** `ctx` with the texts and the provenance a request sent in the form they are stored in, the corrections noted; the folder and the file name have rules of their own, see {@link sentFolder} and {@link correctFileName}. */
export function sentTexts(ctx: Context): Context {
  const { provenance } = ctx.payload;
  const parsed = sentProvenance(provenance);
  return correctSentTexts(parsed === provenance ? ctx : { ...ctx, payload: { ...ctx.payload, provenance: parsed } }, {
    except: ["folder", "filename"],
  });
}

function textsOf(ctx: Context): TextPatch {
  const texts: TextPatch = {};
  for (const field of TEXT_FIELDS) {
    const value = ctx.payload[field];
    if (value === null || typeof value === "string") texts[field] = value;
  }
  return texts;
}

function expectedOf(ctx: Context): Result<{ expectedUpdatedAt?: number }, KestrelError> {
  const raw = ctx.query.expectedUpdatedAt;
  if (raw === undefined) return ok({});
  const text = typeof raw === "number" ? String(raw) : first(raw);
  if (text === undefined || !/^\d+$/.test(text))
    return ctx.fail(
      "VALIDATION",
      "media/default: expectedUpdatedAt must be the updatedAt of the item as read, a non-negative integer",
    );
  return ok({ expectedUpdatedAt: Number(text) });
}

function withoutFolder({ keptFields }: Context, error: KestrelError): KestrelError {
  if (error.details?.reason !== "name-taken" || !isKept(keptFields, "folder")) return error;
  return {
    ...error,
    message: `media/default: another item in the folder of this one is already named ${String(error.details.filename)}`,
  };
}

const WRITABLE_TEXTS = [...TEXT_FIELDS, "textOrigin"];
const WRITABLE_FIELDS = ["filename", "folder", "provenance", ...WRITABLE_TEXTS];

/** Runs `media.update`: name, folder, provenance and texts of the item `params.id`. */
export async function updateItem(media: Pick<Media, "update" | "toPublicItem">, sent: Context): Promise<StepResult> {
  const refusal = refusedSentFields(sent, "media", WRITABLE_FIELDS);
  if (refusal !== undefined) return sent.fail(refusal);
  const ctx = sentTexts(sent);
  if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
  const expected = expectedOf(ctx);
  if (isErr(expected)) return expected;
  const patch: ItemPatch = textsOf(ctx);
  const filename = first(ctx.payload.filename);
  if (filename !== undefined) patch.filename = filename;
  const { noted: moved, folder } = sentFolder(ctx, "folder");
  if (folder !== undefined) patch.folder = folder;
  if (ctx.payload.provenance !== undefined) patch.provenance = ctx.payload.provenance;
  if (ctx.payload.textOrigin !== undefined) patch.textOrigin = ctx.payload.textOrigin;
  const item = await media.update(ctx.params.id, patch, localeOf(ctx), expected.value);
  if (isErr(item)) return ctx.fail(withoutFolder(ctx, item.error));
  if (item.value === null) return ctx.fail("NOT_FOUND", `media/${ctx.params.id} not found`);
  const noted =
    filename === undefined
      ? moved
      : noteCorrections(moved, [{ path: pointerTo("filename"), ...correctFileName(filename) }]);
  return ok({ ...noted, result: withCorrections(noted, media.toPublicItem(item.value)) });
}

/** Runs `media.expectTexts`: refuses a request that changes a text and names no version of the item. */
export function expectTexts(ctx: Context): StepResult {
  const named = Object.keys(textsOf(ctx));
  if (named.length === 0 || ctx.query.expectedUpdatedAt !== undefined) return ok(ctx);
  return ctx.fail(
    failure(
      "VALIDATION",
      `media/default: the request changes ${named.join(", ")} without expectedUpdatedAt, so it could replace a text nobody has seen, and nothing was stored`,
      { hint: "send expectedUpdatedAt in the query, the updatedAt of the item as read" },
    ),
  );
}

/** Runs `media.importTexts`: writes the texts of a transfer file where the item has none and reports each other one with the text the item keeps, which is the same where nothing was left to write. */
export async function importTexts(
  media: Pick<Media, "importTexts" | "toPublicItem">,
  sent: Context,
): Promise<StepResult> {
  const refusal = refusedSentFields(sent, "media", WRITABLE_TEXTS);
  if (refusal !== undefined) return sent.fail(refusal);
  const ctx = sentTexts(sent);
  const { id } = ctx.params;
  if (!id) return ctx.fail("VALIDATION", "missing id");
  const texts = textsOf(ctx);
  const locale = localeOf(ctx);
  const imported = await media.importTexts(id, { ...texts, textOrigin: ctx.payload.textOrigin }, locale);
  if (isErr(imported)) return ctx.fail(imported.error);
  if (imported.value === null) return ctx.fail("NOT_FOUND", `media/${id} not found`);
  const { item, written, kept, same } = imported.value;
  for (const field of [...kept, ...same])
    ctx.transferJob?.report({
      reason: "text-kept",
      document: id,
      ...(locale === undefined ? {} : { locale }),
      field,
      value: texts[field] ?? "",
      written: item[field] ?? "",
    });
  return written.length === 0 ? ctx.done({}) : ok({ ...ctx, result: withCorrections(ctx, media.toPublicItem(item)) });
}
