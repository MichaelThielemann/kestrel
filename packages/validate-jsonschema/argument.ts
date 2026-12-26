import type { Manifest } from "@michaelthielemann/kestrel";
import type { ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";

const CHECK = "validate.check";
const CLEAN = "validate.sanitize";
const CLEAN_TEXT = "validate.sanitizeHtml";
const LOAD_TRASH = "content.loadTrash";

/** What the argument of a step of this module says. */
export interface CheckArgument {
  /** The schema, `<type>.<field>`; for `validate.sanitizeHtml` the field. */
  target: string;
  field: string;
  /** Whether the value is one an entry of the trash holds, so a bound of the schema refuses nothing. */
  stored: boolean;
}

/** Reads `<target>[?origin=trash]` of a step of this module; fails the boot for another argument. */
export function checkArgument(arg: string, step: string = CHECK): CheckArgument {
  const { target, raw } = parseStepArgument(arg);
  const given = Object.entries(raw);
  if (arg.includes("?") && (given.length !== 1 || raw.origin !== "trash")) throw new KestrelBootError("validate/jsonschema", `${step}:${arg}: after the field it takes origin=trash, for an entry the trash brings back`, "step-argument");
  return { target, field: target.slice(target.indexOf(".") + 1), stored: raw.origin === "trash" };
}

/**
 * Fails the boot for a step with `origin=trash` that no `content.loadTrash` of the same type stands before: in a save it
 * would drop the bounds or the corrections. Answers the pipelines that clean what the trash holds without it, so the
 * addresses of links in it are corrected.
 */
export function checkStoredWiring(manifest: Manifest): ModuleWarningInput[] {
  const problems: string[] = [];
  const warnings: ModuleWarningInput[] = [];
  for (const { name, steps } of manifest.pipelines) {
    for (const [index, { name: step, spec }] of steps.entries()) {
      if (step !== CHECK && step !== CLEAN && step !== CLEAN_TEXT) continue;
      const { target, stored } = checkArgument(spec.slice(step.length + 1), step);
      const type = step === CLEAN_TEXT ? undefined : target.slice(0, target.indexOf("."));
      const loaded = steps.slice(0, index).some((other) => other.name === LOAD_TRASH && (type === undefined || parseStepArgument(other.spec.slice(LOAD_TRASH.length + 1)).target === type));
      if (stored && !loaded) problems.push(`pipeline "${name}" runs ${spec} without ${LOAD_TRASH}${type === undefined ? "" : `:${type}`} before it, so ${step === CHECK ? "input over the bounds of the field would be saved" : "a sent address would be saved uncorrected"}; add it in a restore, and leave origin=trash out in a save`);
      if (!stored && loaded && step !== CHECK) warnings.push({ check: "stored-addresses-corrected", pipeline: name, message: `pipeline "${name}" runs ${spec} on what the trash holds, so a restore corrects the addresses of links in it`, hint: `write ${spec}?origin=trash` });
    }
  }
  if (problems.length > 0) throw new Error(`validate/jsonschema: ${problems.join("; ")}`);
  return warnings;
}
