import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";

/** The query parameter, and the argument that makes it required, with the version of the document as the client read it. */
export const EXPECTED = "expectedUpdatedAt";

const ORIGINS = { createWithId: ["import", "trash"], planImport: ["new"] } as const;

/** Reads `<type>[?origin=<origin>]`; fails the boot for another argument or an origin the step does not know. */
export function originArgument<V extends keyof typeof ORIGINS>(verb: V, arg: string): { type: string; origin?: (typeof ORIGINS)[V][number] } {
  const { target: type, raw } = parseStepArgument(arg);
  if (!arg.includes("?")) return { type };
  const known: readonly (typeof ORIGINS)[V][number][] = ORIGINS[verb];
  const origin = known.find((candidate) => candidate === raw.origin);
  if (origin === undefined || Object.keys(raw).length !== 1) throw new KestrelBootError("content/default", `content.${verb}:${arg}: the one argument after the type is origin=${known.join(" or origin=")}`, "step-argument");
  return { type, origin };
}

/** What the argument of a write to a stored document says. */
export interface WriteArgument {
  type: string;
  /** Whether a request without {@link EXPECTED} is refused. */
  required: boolean;
  /** Whether the write brings a translation back from the trash. */
  restores: boolean;
}

/** Reads `<type>[?expectedUpdatedAt=required]`, for `update` also with `origin=trash`; fails the boot for another argument. */
export function writeArgument(verb: string, arg: string): WriteArgument {
  const { target, raw } = parseStepArgument(arg);
  if (!arg.includes("?")) return { type: arg, required: false, restores: false };
  const allowed = new Map([[EXPECTED, "required"], ...(verb === "update" ? [["origin", "trash"] as const] : [])]);
  const given = Object.entries(raw);
  if (given.length === 0 || given.some(([key, value]) => allowed.get(key) !== value)) {
    const restoring = verb === "update" ? " and origin=trash, which brings a translation back from the trash" : "";
    throw new KestrelBootError("content/default", `content.${verb}:${arg}: after the type it takes ${EXPECTED}=required, which makes the precondition required${restoring}`, "step-argument");
  }
  return { type: target, required: raw[EXPECTED] !== undefined, restores: raw.origin !== undefined };
}
