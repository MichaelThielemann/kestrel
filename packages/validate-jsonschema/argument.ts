import type { Manifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import type { StoredOrigin } from "./restored.ts";

const CHECK = "validate.check";
const CLEAN = "validate.sanitize";
const CLEAN_TEXT = "validate.sanitizeHtml";
const FIND = "validate.findUnrestorable";

const LOADED_BY: Readonly<Record<StoredOrigin, string>> = { trash: "content.loadTrash", revision: "revisions.restore" };
const SOURCES: Readonly<Record<StoredOrigin, string>> = {
  trash: "an entry the trash brings back",
  revision: "an older version",
};

/** What the argument of a step of this module says. */
export interface CheckArgument {
  /** The schema, `<type>.<field>`; for `validate.sanitizeHtml` the field. */
  target: string;
  field: string;
  /** Where the value was stored that the run writes back, `undefined` for one its request sends. */
  origin: StoredOrigin | undefined;
}

const originsOf = (step: string): StoredOrigin[] => (step === CLEAN_TEXT ? ["trash"] : ["trash", "revision"]);

/**
 * Reads `<target>[?origin=trash|revision]` of a step of this module; fails the boot for another argument.
 * `validate.sanitizeHtml` takes no `revision`, since a text as a whole holds nothing its schema does not declare.
 */
export function checkArgument(arg: string, step: string = CHECK): CheckArgument {
  const { target, raw } = parseStepArgument(arg);
  const origins = originsOf(step);
  const origin = origins.find((candidate) => candidate === raw.origin);
  if (arg.includes("?") && (Object.keys(raw).length !== 1 || origin === undefined))
    throw new KestrelBootError(
      "validate/jsonschema",
      `${step}:${arg}: after the field it takes ${origins.map((candidate) => `origin=${candidate}, for ${SOURCES[candidate]}`).join(", or ")}`,
      "step-argument",
    );
  return { target, field: target.slice(target.indexOf(".") + 1), origin };
}

/** What the argument of `validate.findUnrestorable` says. */
export interface FindArgument {
  type: string;
  /** The fields that hold a text in HTML as a whole, which no schema describes. */
  html: string[];
}

/** Reads `<type>[?html=<field>,<field>]`; fails the boot for another argument, and for a type with nothing to look into. */
export function findArgument(arg: string, targets: readonly string[]): FindArgument {
  const { target: type, raw } = parseStepArgument(arg);
  const refuse = (cause: string): never => {
    throw new KestrelBootError("validate/jsonschema", `${FIND}:${arg}: ${cause}`, "step-argument");
  };
  const unknown = Object.keys(raw).filter((key) => key !== "html");
  if (unknown.length > 0)
    refuse(
      `unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}; after the type it takes html, the fields that hold a text in HTML`,
    );
  const html = (raw.html ?? "").split(",").filter((field) => field !== "");
  if (html.length === 0 && !targets.some((target) => target.startsWith(`${type}.`)))
    refuse(`there is no schema for a field of "${type}", and html names no field either; leave the step out`);
  return { type, html };
}

/** Whether a step in front of another one put an entry of `type` on the run that was stored as `origin`; without `type` an entry of any. */
export function loadsStored(
  ahead: readonly PipelineStepManifest[],
  origin: StoredOrigin,
  type: string | undefined,
): boolean {
  const loader = LOADED_BY[origin];
  return ahead.some(
    ({ name, spec }) =>
      name === loader && (type === undefined || parseStepArgument(spec.slice(loader.length + 1)).target === type),
  );
}

function letThrough(step: string, origin: StoredOrigin): string {
  if (origin === "trash")
    return step === CHECK
      ? "input over the bounds of the field would be saved"
      : "a sent address would be saved uncorrected";
  return step === CHECK
    ? "a sent part the schema does not declare would be saved"
    : "a sent part the schema does not declare would be saved uncleaned";
}

function warningFor(
  pipeline: string,
  step: string,
  spec: string,
  ahead: readonly PipelineStepManifest[],
  type: string | undefined,
): ModuleWarningInput | undefined {
  if (loadsStored(ahead, "trash", type)) {
    if (step === CHECK)
      return {
        check: "trash-entry-refused",
        pipeline,
        message: `pipeline "${pipeline}" runs ${spec} on what the trash holds, which refuses an entry that holds a value over a bound or outside a choice the site has now, or a part it no longer declares`,
        hint: `write ${spec}?origin=trash, which lets such an entry back`,
      };
    return {
      check: "stored-addresses-corrected",
      pipeline,
      message: `pipeline "${pipeline}" runs ${spec} on what the trash holds, so a restore corrects the addresses of links in it`,
      hint: `write ${spec}?origin=trash, which keeps them`,
    };
  }
  if (step === CLEAN_TEXT || !loadsStored(ahead, "revision", type)) return undefined;
  const effect =
    step === CHECK
      ? "refuses one that holds a part the site no longer declares"
      : "changes the texts in a part the site no longer declares by the rules of other parts";
  return {
    check: "undeclared-in-version",
    pipeline,
    message: `pipeline "${pipeline}" runs ${spec} on an older version, which ${effect}`,
    hint: `write ${spec}?origin=revision, which leaves such parts as they are`,
  };
}

/**
 * Fails the boot for a step with an `origin` that no step before it loads an entry of the same type from: in a save it
 * would let through or leave alone what the request sends. Answers the pipelines that judge or clean a stored entry
 * without saying so.
 */
export function checkStoredWiring(manifest: Manifest): ModuleWarningInput[] {
  const problems: string[] = [];
  const warnings: ModuleWarningInput[] = [];
  for (const { name, steps } of manifest.pipelines) {
    for (const [index, { name: step, spec }] of steps.entries()) {
      if (step === FIND) {
        const type = parseStepArgument(spec.slice(step.length + 1)).target;
        if (!loadsStored(steps.slice(0, index), "trash", type))
          problems.push(
            `pipeline "${name}" runs ${spec} without ${LOADED_BY.trash}:${type} before it, so there is no entry to look into; add it in a restore, and leave ${spec} out in a save`,
          );
        const cleaned = steps
          .slice(index)
          .flatMap((behind) =>
            behind.name === CLEAN_TEXT
              ? [checkArgument(behind.spec.slice(CLEAN_TEXT.length + 1), CLEAN_TEXT).field]
              : [],
          );
        const named = (parseStepArgument(spec.slice(step.length + 1)).raw.html ?? "")
          .split(",")
          .filter((field) => field !== "");
        const missing = cleaned.filter((field) => !named.includes(field));
        const surplus = named.filter((field) => !cleaned.includes(field));
        if (missing.length > 0)
          problems.push(
            `pipeline "${name}" runs ${CLEAN_TEXT} on ${missing.map((field) => `"${field}"`).join(", ")} behind ${spec}, which does not look into ${missing.length === 1 ? "this field" : "these fields"}, so a text it refuses keeps the entry in the trash; name every such field in html`,
          );
        if (surplus.length > 0)
          problems.push(
            `pipeline "${name}" runs ${spec}, but no ${CLEAN_TEXT} behind it cleans ${surplus.map((field) => `"${field}"`).join(", ")}, so a text would be given up that the entry can come back with; take ${surplus.length === 1 ? "this field" : "these fields"} out of html`,
          );
      }
      if (step !== CHECK && step !== CLEAN && step !== CLEAN_TEXT) continue;
      const { target, origin } = checkArgument(spec.slice(step.length + 1), step);
      const type = step === CLEAN_TEXT ? undefined : target.slice(0, target.indexOf("."));
      const ahead = steps.slice(0, index);
      const warning = origin === undefined ? warningFor(name, step, spec, ahead, type) : undefined;
      if (warning !== undefined) warnings.push(warning);
      if (origin !== undefined && !loadsStored(ahead, origin, type))
        problems.push(
          `pipeline "${name}" runs ${spec} without ${LOADED_BY[origin]}${type === undefined ? "" : `:${type}`} before it, so ${letThrough(step, origin)}; add it in a restore, and leave origin=${origin} out in a save`,
        );
    }
  }
  if (problems.length > 0) throw new Error(`validate/jsonschema: ${problems.join("; ")}`);
  return warnings;
}
