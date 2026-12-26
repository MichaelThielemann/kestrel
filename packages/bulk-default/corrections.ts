import type { Context } from "@michaelthielemann/kestrel/context";
import { noteCorrections, pointerTo } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctFolder } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { BulkStart } from "./control.ts";
import type { BulkKind } from "./derive.ts";

/** The request of a start with the folder of a move as it is stored, and the correction in `noted` for the answer of the start, since the runs of the entries answer nobody. */
export function correctedStart(ctx: Context, request: BulkStart, kind: BulkKind): { noted: Context; corrected: BulkStart } {
  const sent = request.body?.folder;
  if (kind !== "moveMedia" || typeof sent !== "string") return { noted: ctx, corrected: request };
  const folder = correctFolder(sent);
  return { noted: noteCorrections(ctx, [{ path: pointerTo("body", "folder"), ...folder }]), corrected: { ...request, body: { ...request.body, folder: folder.value } } };
}
