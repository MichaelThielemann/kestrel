import { first, type Context, type StepResult } from "@michaelthielemann/kestrel/context";
import { isErr, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { noteCorrections, pointerTo, withCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctFolder } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { Media } from "./types.ts";

/** The folder name a write sent as `key`, in the form it is stored in, and the context with the correction noted; no `folder` when it sent none. */
export function sentFolder(ctx: Context, key: "folder" | "path"): { noted: Context; folder?: string } {
  const sent = first(ctx.payload[key]);
  if (sent === undefined) return { noted: ctx };
  const corrected = correctFolder(sent);
  return { noted: noteCorrections(ctx, [{ path: pointerTo(key), ...corrected }]), folder: corrected.value };
}

/** Runs `media.createFolder`: the folder `path` of the payload. */
export async function createFolder(media: Pick<Media, "createFolder">, ctx: Context): Promise<StepResult> {
  const { noted, folder: path } = sentFolder(ctx, "path");
  if (path === undefined) return ctx.fail("VALIDATION", "missing path");
  const folder = await media.createFolder(path);
  if (isErr(folder)) return ctx.fail(folder.error);
  return ok({ ...noted, result: withCorrections(noted, folder.value) });
}

/** Runs `media.renameFolder`: the folder `params.path` becomes `path` of the payload. */
export async function renameFolder(media: Pick<Media, "renameFolder">, ctx: Context): Promise<StepResult> {
  if (!ctx.params.path) return ctx.fail("VALIDATION", "missing path");
  const { noted, folder: path } = sentFolder(ctx, "path");
  if (path === undefined) return ctx.fail("VALIDATION", "missing target path");
  const renamed = await media.renameFolder(ctx.params.path, path);
  if (isErr(renamed)) return ctx.fail(renamed.error);
  if (renamed.value === null) return ctx.fail("NOT_FOUND", `media folder ${ctx.params.path} not found`);
  return ok({ ...noted, result: withCorrections(noted, renamed.value) });
}
