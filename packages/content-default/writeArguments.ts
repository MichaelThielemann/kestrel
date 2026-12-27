import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";

/** The query parameter, and the argument that makes it required, with the version of the document as the client read it. */
export const EXPECTED = "expectedUpdatedAt";

function readArgument(
  step: string,
  arg: string,
  allowed: Readonly<Record<string, readonly string[]>>,
  takes: string,
): { type: string; raw: Readonly<Record<string, string>> } {
  const { target: type, raw } = parseStepArgument(arg);
  if (!arg.includes("?")) return { type, raw: {} };
  const given = Object.entries(raw);
  if (
    given.length === 0 ||
    given.some(([key, value]) => !Object.hasOwn(allowed, key) || allowed[key]?.includes(value) !== true)
  )
    throw new KestrelBootError(
      "content/default",
      `content.${step}:${arg}: after the type it takes ${takes}`,
      "step-argument",
    );
  return { type, raw };
}

/** Reads `<type>[?origin=import|trash]` of `content.createWithId`; fails the boot for another argument. */
export function createArgument(arg: string): { type: string; origin?: "import" | "trash" } {
  const { type, raw } = readArgument(
    "createWithId",
    arg,
    { origin: ["import", "trash"] },
    "origin=import or origin=trash",
  );
  return raw.origin === "import" || raw.origin === "trash" ? { type, origin: raw.origin } : { type };
}

/** What the argument of `content.planImport` says. */
export interface PlanArgument {
  type: string;
  /** Whether an entry nothing is stored for is refused as `content.createWithId` with `origin=import` refuses it. */
  creates: boolean;
  /** Whether an entry is refused that `completeWhen` keeps from being written. */
  completes: boolean;
}

/** Reads `<type>[?origin=new][&completeWhen=true]`; fails the boot for another argument. */
export function planArgument(arg: string): PlanArgument {
  const { type, raw } = readArgument(
    "planImport",
    arg,
    { origin: ["new"], completeWhen: ["true"] },
    "origin=new, for an entry that a create writes, and completeWhen=true, for a write that nothing judges before",
  );
  return { type, creates: raw.origin !== undefined, completes: raw.completeWhen !== undefined };
}

/** What the argument of a write to a stored document says. */
export interface WriteArgument {
  type: string;
  /** Whether a request without {@link EXPECTED} is refused. */
  required: boolean;
  /** Whether the write brings a translation back from the trash. */
  restores: boolean;
  /** Whether the write takes an entry of a transfer file: a field its payload leaves out stays as stored, and the job says whether undeclared parts may go. */
  imports: boolean;
}

/** Reads `<type>[?optional]` of `content.expect`: whether a run without {@link EXPECTED} passes; fails the boot for another argument. */
export function expectArgument(arg: string): { type: string; optional: boolean } {
  const { target } = parseStepArgument(arg);
  const { type, raw } = readArgument(
    "expect",
    arg,
    { optional: [""] },
    `optional, which lets a run without ${EXPECTED} pass, and nothing else; write content.expect:${target}?optional, or content.expect:${target} to require the parameter`,
  );
  return { type, optional: raw.optional !== undefined };
}

/** Reads `<type>[?expectedUpdatedAt=required]`, for `update` also with `origin=trash` or `origin=import` and for `set` with `origin=import`; fails the boot for another argument. */
export function writeArgument(verb: string, arg: string): WriteArgument {
  const updates = verb === "update";
  const sets = verb === "set";
  const { type, raw } = readArgument(
    verb,
    arg,
    {
      [EXPECTED]: ["required"],
      ...(updates ? { origin: ["trash", "import"] } : {}),
      ...(sets ? { origin: ["import"] } : {}),
    },
    `${EXPECTED}=required, which makes the precondition required${updates ? " and origin=trash, which brings a translation back from the trash, or origin=import, for an entry of a transfer file" : ""}${sets ? " and origin=import, which keeps what an imported entry leaves out" : ""}`,
  );
  return {
    type,
    required: raw[EXPECTED] !== undefined,
    restores: raw.origin === "trash",
    imports: raw.origin === "import",
  };
}
