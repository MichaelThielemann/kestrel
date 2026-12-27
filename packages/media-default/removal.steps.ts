import type { Context, StepResult } from "@michaelthielemann/kestrel/context";
import { isErr, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Media } from "./types.ts";

/** Runs `media.remove` or `media.removeTrashed`: deletes the item `params.id` for good. */
export async function removeItem(
  media: Pick<Media, "remove" | "removeTrashed">,
  how: "remove" | "removeTrashed",
  ctx: Context,
): Promise<StepResult> {
  if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
  const removed = await media[how](ctx.params.id);
  if (isErr(removed)) return ctx.fail(removed.error);
  return ok({ ...ctx, result: { ok: true } });
}
