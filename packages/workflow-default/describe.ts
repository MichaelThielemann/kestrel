import { WITHHELD_NOTICE } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { WorkflowTransition } from "@michaelthielemann/kestrel-contracts/workflow";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import type { ExpandedWorkflow } from "./definitions.ts";

/** The argument of `workflow.guard`: the collection, the origin of the write and which content write it precedes. */
export interface GuardArgument {
  collection: string;
  origin: "import" | "trash" | null;
  write: "removeTranslation" | null;
}

export interface TransitionArgument {
  collection: string;
  transition: string;
}

const ORIGINS = ["import", "trash"];
const WRITES = ["removeTranslation"];

function parsed(
  step: string,
  arg: string,
  workflows: Readonly<Record<string, ExpandedWorkflow>>,
  allowed: readonly string[],
): { collection: string; raw: Record<string, string> } {
  const { target, raw } = parseStepArgument(arg);
  const name = `workflow.${step}:${arg}`;
  if (!Object.hasOwn(workflows, target))
    throw new Error(`${name}: "${target}" has no workflow; configure it under collections`);
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length > 0)
    throw new Error(
      `${name}: unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}${allowed.length === 0 ? "; the step takes none" : `; it takes ${allowed.map((key) => `"${key}"`).join(", ")}`}`,
    );
  return { collection: target, raw };
}

/** Validates the argument of a step that takes only the collection; throws at wiring. */
export function plainArgument(
  step: string,
  arg: string,
  workflows: Readonly<Record<string, ExpandedWorkflow>>,
): { collection: string } {
  return { collection: parsed(step, arg, workflows, []).collection };
}

/** Validates `<collection>?transition=<name>`; throws at wiring for an unknown transition, or one that is not schedulable when `schedulable` is set. */
export function transitionArgument(
  step: string,
  arg: string,
  workflows: Readonly<Record<string, ExpandedWorkflow>>,
  schedulable = false,
): TransitionArgument {
  const { collection, raw } = parsed(step, arg, workflows, ["transition"]);
  const transition = raw.transition;
  const definition = workflows[collection]?.definition;
  if (transition === undefined || definition === undefined)
    throw new Error(`workflow.${step}:${arg}: missing ?transition=<name>`);
  const found = definition.transitions[transition];
  if (found === undefined)
    throw new Error(
      `workflow.${step}:${arg}: "${collection}" has no transition "${transition}" (${Object.keys(definition.transitions).join(", ")})`,
    );
  if (schedulable && !found.schedulable)
    throw new Error(`workflow.${step}:${arg}: transition "${transition}" is not schedulable`);
  return { collection, transition };
}

/** Validates `<collection>?deletedBy=<pipeline>`; throws at wiring. */
export function translationRefusalsArgument(
  arg: string,
  workflows: Readonly<Record<string, ExpandedWorkflow>>,
): { collection: string; deletedBy: string } {
  const { collection, raw } = parsed("translationRefusals", arg, workflows, ["deletedBy"]);
  if (raw.deletedBy === undefined) throw new Error(`workflow.translationRefusals:${arg} needs ?deletedBy=<pipeline>`);
  return { collection, deletedBy: raw.deletedBy };
}

/** Validates `<collection>[?origin=import|trash][&write=removeTranslation]`; throws at wiring. */
export function guardArgument(arg: string, workflows: Readonly<Record<string, ExpandedWorkflow>>): GuardArgument {
  const { collection, raw } = parsed("guard", arg, workflows, ["origin", "write"]);
  if (raw.origin !== undefined && !ORIGINS.includes(raw.origin))
    throw new Error(`workflow.guard:${arg}: unknown origin "${raw.origin}" (${ORIGINS.join(", ")})`);
  if (raw.write !== undefined && !WRITES.includes(raw.write))
    throw new Error(`workflow.guard:${arg}: unknown write "${raw.write}" (${WRITES.join(", ")})`);
  if (raw.origin !== undefined && raw.write !== undefined)
    throw new Error(`workflow.guard:${arg}: origin and write do not combine`);
  return {
    collection,
    origin: raw.origin === "import" ? "import" : raw.origin === "trash" ? "trash" : null,
    write: raw.write === "removeTranslation" ? "removeTranslation" : null,
  };
}

const ACTOR: JsonSchema = {
  type: "object",
  properties: { id: { type: ["string", "null"] }, name: { type: ["string", "null"] } },
  required: ["id", "name"],
};
const BLOCK: JsonSchema = {
  type: ["object", "null"],
  properties: { code: { type: "string" }, details: { type: "object" } },
  required: ["code"],
};
const TARGET_PROPERTIES: Record<string, JsonSchema> = {
  collection: { type: "string" },
  documentId: { type: "string" },
  locale: { type: "string" },
};
const ENTRY_PROPERTIES: Record<string, JsonSchema> = {
  id: { type: "string" },
  ...TARGET_PROPERTIES,
  transition: { type: "string" },
  from: { type: "string" },
  to: { type: "string" },
  actor: ACTOR,
  scheduledBy: { ...ACTOR, type: ["object", "null"] },
  comment: { type: ["string", "null"] },
  at: { type: "number" },
};
const ENTRY: JsonSchema = { type: "object", properties: ENTRY_PROPERTIES, required: Object.keys(ENTRY_PROPERTIES) };
const SCHEDULE_PROPERTIES: Record<string, JsonSchema> = {
  id: { type: "string" },
  ...TARGET_PROPERTIES,
  transition: { type: "string" },
  at: { type: "number" },
  by: ACTOR,
  createdAt: { type: "number" },
  state: { type: "string", enum: ["pending", "missed"] },
  blocked: BLOCK,
};
const SCHEDULE: JsonSchema = {
  type: "object",
  properties: SCHEDULE_PROPERTIES,
  required: Object.keys(SCHEDULE_PROPERTIES),
};
const STATUS_PROPERTIES: Record<string, JsonSchema> = {
  ...TARGET_PROPERTIES,
  state: { type: ["string", "null"] },
  options: {
    type: "array",
    items: {
      type: "object",
      properties: { transition: { type: "string" }, to: { type: "string" }, blocked: BLOCK },
      required: ["transition", "to", "blocked"],
    },
  },
  schedules: { type: "array", items: SCHEDULE },
};
const STATUS: JsonSchema = {
  type: "object",
  properties: { ...STATUS_PROPERTIES, notice: WITHHELD_NOTICE },
  required: Object.keys(STATUS_PROPERTIES),
};
const HISTORY_PAGE: JsonSchema = {
  type: "object",
  properties: { items: { type: "array", items: ENTRY }, total: { type: "number" }, notice: WITHHELD_NOTICE },
  required: ["items", "total"],
};
const REASSIGN: JsonSchema = {
  type: "object",
  properties: { from: { type: "string" }, to: { type: ["object", "null"] }, workflow: { type: "number" } },
  required: ["from", "to", "workflow"],
};

/** The `query` of a step that takes only the locale. */
export const LOCALE_QUERY: Record<string, JsonSchema> = { locale: { type: "string" } };
/** The `query` of `workflow.apply`. */
export const APPLY_QUERY: Record<string, JsonSchema> = {
  ...LOCALE_QUERY,
  expectedUpdatedAt: {
    type: "integer",
    minimum: 0,
    description: "updatedAt of the document as last read; a different stored value answers 409",
  },
};
/** The `query` of `workflow.history`. */
export function historyQuery(maxLimit: number): Record<string, JsonSchema> {
  return {
    ...LOCALE_QUERY,
    limit: { type: "integer", minimum: 1, maximum: maxLimit },
    offset: { type: "integer", minimum: 0 },
  };
}
const COMMENT_MODES: Readonly<Record<WorkflowTransition["comment"], string>> = {
  none: "The transition takes none: one that is sent and not empty is refused",
  optional: "Kept in the history; may be left out",
  required: "Kept in the history; required, and more than white space",
};
/** The body of `workflow.apply:<arg>`, whose comment says whether the transition takes one. */
export function applyInput(arg: string, workflows: Readonly<Record<string, ExpandedWorkflow>>): JsonSchema {
  const { target, raw } = parseStepArgument(arg);
  const mode = workflows[target]?.definition.transitions[raw.transition ?? ""]?.comment;
  return {
    type: "object",
    properties: {
      comment: {
        type: ["string", "null"],
        maxLength: 2000,
        ...(mode === undefined ? {} : { description: COMMENT_MODES[mode] }),
      },
    },
    required: [],
    additionalProperties: false,
  };
}
export const SCHEDULE_INPUT: JsonSchema = {
  type: "object",
  properties: { at: { type: "number", description: "when the transition runs, in milliseconds since the epoch" } },
  required: ["at"],
  additionalProperties: false,
};
export const EVENT_INPUT: JsonSchema = { type: "object", additionalProperties: true };
export const DUE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    emitted: { type: "number" },
    late: { type: "number" },
    failed: {
      type: "array",
      items: {
        type: "object",
        properties: { scheduleId: { type: "string" }, message: { type: "string" } },
        required: ["scheduleId", "message"],
      },
    },
  },
  required: ["emitted", "late", "failed"],
};
export const SKIPPED: JsonSchema = {
  type: "object",
  properties: { skipped: { type: "string", enum: ["collection", "gone", "missed"] }, blocked: BLOCK },
  required: ["skipped"],
};
export { ENTRY, HISTORY_PAGE, REASSIGN, SCHEDULE, STATUS };
