import type { Manifest } from "@michaelthielemann/kestrel";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { Context, Step } from "@michaelthielemann/kestrel/context";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import type { ContentDefault } from "./impl.ts";
import { answered, expectedOf, payloadOf } from "./request.ts";
import type { TrashEntry } from "./trash.ts";
import { consentOf } from "./undeclared.guard.ts";

const RESTORES: ReadonlySet<string> = new Set(["content.createWithId", "content.update"]);

/**
 * The write of `content.createWithId` (for a deleted document) and `content.update` (for a translation) with
 * `origin=trash`: document and language are the ones the entry of `params.entry` names, whatever else the request says.
 */
export function restoreStep(content: ContentDefault, step: string, type: string, kind: TrashEntry["kind"]): Step {
  const { trash } = content;
  if (trash === undefined)
    throw new KestrelBootError(
      "content/default",
      `${step}: the module has no trash; set trashRetentionDays in its config`,
      "step-argument",
    );
  return async (ctx: Context) => {
    const entryId = ctx.params.entry;
    if (!entryId) return ctx.fail("VALIDATION", "missing entry");
    const read = await trash.read(entryId);
    if (isErr(read)) return ctx.fail(read.error);
    const entry = read.value;
    if (entry === null || entry.type !== type || entry.kind !== kind)
      return ctx.fail("NOT_FOUND", `the trash of ${type} has no ${kind} "${entryId}"`);
    const expected = expectedOf(ctx);
    if (isErr(expected)) return expected;
    const consent = kind === "translation" ? consentOf(ctx) : ok({});
    if (isErr(consent)) return consent;
    const written = await content.restoreEntry(entry, payloadOf(ctx), {
      ...expected.value,
      ...consent.value,
      keptFields: ctx.keptFields,
    });
    if (isErr(written)) return ctx.fail(written.error);
    return answered(ctx, type, written.value);
  };
}

/** Fails the boot for a write with `origin=trash` that no `content.loadTrash` of the same type stands before: it would drop the check of required fields in a save. */
export function checkRestoreWiring(manifest: Manifest): void {
  const problems = manifest.pipelines.flatMap(({ name, steps }) =>
    steps.flatMap(({ name: step, spec }, index) => {
      const { target, raw } = parseStepArgument(spec.slice(spec.indexOf(":") + 1));
      if (!RESTORES.has(step) || raw.origin !== "trash") return [];
      const loaded = steps
        .slice(0, index)
        .some(
          (other) =>
            other.name === "content.loadTrash" &&
            parseStepArgument(other.spec.slice(other.spec.indexOf(":") + 1)).target === target,
        );
      return loaded
        ? []
        : [
            `pipeline "${name}" runs ${spec} without content.loadTrash:${target} before it, so it has no entry to bring back; add it in a restore, and leave origin=trash out in a save`,
          ];
    }),
  );
  if (problems.length > 0) throw new Error(`content/default: ${problems.join("; ")}`);
}
