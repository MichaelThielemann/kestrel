import type { Context } from "@michaelthielemann/kestrel/context";
import { CORRECTIONS_LIMIT, noteCorrections, pointerTo, type Corrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { correctFolder } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { BulkStart } from "./control.ts";
import type { BulkKind } from "./derive.ts";
import type { EntryCorrections } from "./store.ts";

/** The request of a start with the texts of its body and the folder of a move as they are stored, and the corrections in `noted` for the answer of the start, since the runs of the entries answer nobody. */
export function correctedStart(ctx: Context, request: BulkStart, kind: BulkKind): { noted: Context; corrected: BulkStart } {
  if (request.body === undefined) return { noted: ctx, corrected: request };
  const { folder: sent, ...fields } = request.body;
  const moves = kind === "moveMedia" && typeof sent === "string";
  const texts = correctTexts(moves ? fields : request.body, pointerTo("body"));
  const folder = moves ? correctFolder(sent) : null;
  const noted = noteCorrections(ctx, [...(folder === null ? [] : [{ path: pointerTo("body", "folder"), ...folder }]), ...texts.corrected]);
  return { noted, corrected: { ...request, body: { ...texts.value, ...(folder === null ? {} : { folder: folder.value }) } } };
}

/** `before`, what the earlier runs of an entry corrected, with what this run `noted` in the texts of the language `locale`; the texts themselves only with `keepsWritten`. */
export function correctedWith(before: EntryCorrections | null, noted: Corrections | undefined, locale: string | undefined, keepsWritten = false): EntryCorrections | null {
  if (noted === undefined) return before;
  const corrections = noted.corrections.map(({ path, written, changes, removed }) => ({ path, ...(keepsWritten && written !== undefined ? { written } : {}), changes, ...(removed === undefined ? {} : { removed }), ...(locale === undefined ? {} : { locale }) }));
  return { corrections: [...(before?.corrections ?? []), ...corrections].slice(0, CORRECTIONS_LIMIT), total: (before?.total ?? 0) + noted.total };
}
