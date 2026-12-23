import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";

const ORIGINS = { createWithId: ["import"], planImport: ["new"] } as const;

/** The steps that take where the document they write or compare comes from. */
export type OriginStep = keyof typeof ORIGINS;

/** Reads `<type>[?origin=<origin>]`; fails the boot for another argument or an origin the step does not know. */
export function originArgument<V extends OriginStep>(verb: V, arg: string): { type: string; origin?: (typeof ORIGINS)[V][number] } {
  const { target: type, raw } = parseStepArgument(arg);
  if (!arg.includes("?")) return { type };
  const known: readonly (typeof ORIGINS)[V][number][] = ORIGINS[verb];
  const origin = known.find((candidate) => candidate === raw.origin);
  if (origin === undefined || Object.keys(raw).length !== 1) throw new KestrelBootError("content/default", `content.${verb}:${arg}: the one argument after the type is origin=${known.join(" or origin=")}`, "step-argument");
  return { type, origin };
}
