import type { Context } from "@michaelthielemann/kestrel/context";
import { noteCorrections, pointerTo } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { correctFolder } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { BulkStart } from "./control.ts";
import type { BulkKind } from "./derive.ts";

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
