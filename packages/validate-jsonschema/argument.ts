import type { Manifest } from "@michaelthielemann/kestrel";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";

const CHECK = "validate.check";
const LOAD_TRASH = "content.loadTrash";

/** What the argument of `validate.check` says. */
export interface CheckArgument {
  /** The schema, `<type>.<field>`. */
  target: string;
  field: string;
  /** Whether the value is one an entry of the trash holds, so a bound of the schema refuses nothing. */
  stored: boolean;
}

/** Reads `<type>.<field>[?origin=trash]` of `validate.check`; fails the boot for another argument. */
export function checkArgument(arg: string): CheckArgument {
  const { target, raw } = parseStepArgument(arg);
  const given = Object.entries(raw);
  if (arg.includes("?") && (given.length !== 1 || raw.origin !== "trash")) throw new KestrelBootError("validate/jsonschema", `${CHECK}:${arg}: after the field it takes origin=trash, for an entry the trash brings back`, "step-argument");
  return { target, field: target.slice(target.indexOf(".") + 1), stored: raw.origin === "trash" };
}

/** Fails the boot for a `validate.check` with `origin=trash` that no `content.loadTrash` of the same type stands before: it would drop the bounds in a save. */
export function checkStoredWiring(manifest: Manifest): void {
  const problems = manifest.pipelines.flatMap(({ name, steps }) =>
    steps.flatMap(({ name: step, spec }, index) => {
      if (step !== CHECK) return [];
      const { target, stored } = checkArgument(spec.slice(CHECK.length + 1));
      const type = target.slice(0, target.indexOf("."));
      const loaded = steps.slice(0, index).some((other) => other.name === LOAD_TRASH && parseStepArgument(other.spec.slice(LOAD_TRASH.length + 1)).target === type);
      return !stored || loaded ? [] : [`pipeline "${name}" runs ${spec} without ${LOAD_TRASH}:${type} before it, so input over the bounds of the field would be saved; add it in a restore, and leave origin=trash out in a save`];
    }),
  );
  if (problems.length > 0) throw new Error(`validate/jsonschema: ${problems.join("; ")}`);
}
