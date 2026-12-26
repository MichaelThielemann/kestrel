import type { Context } from "@michaelthielemann/kestrel/context";
import { noteCorrections, pointerTo, type CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { CorrectedValue } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { MediaItem } from "./impl.ts";
import { correctUploadName } from "./names.ts";

/** Whether the stored name lacks a part of the one that was sent. */
export function isShortened({ changes }: Pick<CorrectedValue, "changes">): boolean {
  return changes.includes("shortened");
}

/** How the stored name of the uploaded file at place `n` of the request differs from the one that was `sent`. */
export function uploadedFile(sent: string, n: number, item: Pick<MediaItem, "contentType"> & { svgSanitized?: boolean | null }): CorrectedAt {
  return { path: pointerTo("files", n, "filename"), sent: { field: "filename", value: sent }, ...correctUploadName(sent, item.contentType, item.svgSanitized === true) };
}

/** `ctx` with the names of an upload noted. Those that lost a part come first: an answer names a limited number of them, and most uploads only have their name formed. */
export function uploadedNames(ctx: Context, names: readonly CorrectedAt[]): Context {
  return noteCorrections(ctx, [...names.filter(isShortened), ...names.filter((name) => !isShortened(name))]);
}
