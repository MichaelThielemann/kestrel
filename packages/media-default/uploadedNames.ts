import type { Context } from "@michaelthielemann/kestrel/context";
import { noteCorrections, pointerTo, type CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { CorrectedValue, CorrectionChange } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { controlCharactersIn, removedCharacters, withoutControlCharacters } from "@michaelthielemann/kestrel-contracts/helpers/text-characters";
import type { MediaItem } from "./impl.ts";
import { losesLetters, uncutName, uncutNameFor } from "./names.ts";

function changed(sent: string, uncut: string, stored: string): CorrectedValue {
  const removed = removedCharacters(controlCharactersIn(sent));
  const changes: CorrectionChange[] = [];
  if (removed.length > 0) changes.push("control-characters");
  if (uncut !== withoutControlCharacters(sent)) changes.push("address-form");
  if (stored !== uncut || losesLetters(sent)) changes.push("shortened");
  return { value: stored, changes, ...(removed.length === 0 ? {} : { removed }) };
}

/** Whether the stored name lacks a part of the one that was sent. */
export function isShortened({ changes }: Pick<CorrectedValue, "changes">): boolean {
  return changes.includes("shortened");
}

/** How the `stored` name of a renamed file differs from the one that was `sent`. */
export function renamedFile(sent: string, stored: string): CorrectedValue {
  return changed(sent, uncutName(sent), stored);
}

/** How the stored name of the uploaded file at place `n` of the request differs from the one that was `sent`. */
export function uploadedFile(sent: string, n: number, item: Pick<MediaItem, "filename" | "contentType"> & { svgSanitized?: boolean | null }): CorrectedAt {
  const uncut = uncutNameFor(sent, item.contentType, item.svgSanitized === true);
  return { path: pointerTo("files", n, "filename"), sent: { field: "filename", value: sent }, ...changed(sent, uncut, item.filename) };
}

/** `ctx` with the names of an upload noted. Those that lost a part come first: an answer names a limited number of them, and most uploads only have their name formed. */
export function uploadedNames(ctx: Context, names: readonly CorrectedAt[]): Context {
  return noteCorrections(ctx, [...names.filter(isShortened), ...names.filter((name) => !isShortened(name))]);
}
