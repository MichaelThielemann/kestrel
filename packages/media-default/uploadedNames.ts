import type { Context } from "@michaelthielemann/kestrel/context";
import { noteCorrections, pointerTo, type CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { CorrectedValue } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { MediaItem } from "./impl.ts";
import { losesLetters, uncutName, uncutNameFor } from "./names.ts";

function changed(sent: string, uncut: string, stored: string): CorrectedValue {
  return { value: stored, changes: [...(uncut === sent ? [] : ["address-form" as const]), ...(stored === uncut && !losesLetters(sent) ? [] : ["shortened" as const])] };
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
