import { z } from "zod";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import type {
  WorkflowDefinition,
  WorkflowState,
  WorkflowTransition,
} from "@michaelthielemann/kestrel-contracts/workflow";

const conditionSchema = z.union([
  z.literal("complete"),
  z.object({ defaultLocaleIn: z.array(z.string().min(1)).min(1) }).strict(),
  z.object({ notBy: z.array(z.string().min(1)).min(1) }).strict(),
]);

const transitionSchema = z
  .object({
    from: z.union([z.string().min(1), z.array(z.string().min(1))]),
    to: z.string().min(1),
    permission: z.string().min(1).optional(),
    when: z.array(conditionSchema).optional(),
    schedulable: z.boolean().optional(),
    comment: z.enum(["none", "optional", "required"]).optional(),
  })
  .strict();

const definitionSchema = z
  .object({
    template: z.enum(["default", "review"]).optional(),
    field: z.string().min(1).optional(),
    initial: z.string().min(1).optional(),
    live: z.string().min(1).optional(),
    states: z
      .record(z.string(), z.object({ locked: z.boolean().optional() }).strict())
      .meta({ keys: "names" })
      .optional(),
    transitions: z
      .record(z.string(), z.union([transitionSchema, z.literal(false)]))
      .meta({ keys: "names" })
      .optional(),
  })
  .strict();

export const configSchema = z
  .object({
    collections: z
      .record(z.string(), z.union([z.literal("default"), z.literal("review"), definitionSchema]))
      .meta({ keys: "names" }),
    latenessSeconds: z.number().int().positive().default(86400),
    claimSeconds: z.number().int().positive().default(600),
    dueBatch: z.number().int().positive().default(50),
    scheduleMarker: z.string().min(1).default("schedule"),
  })
  .strict();

export type WorkflowConfig = z.infer<typeof configSchema>;
export type WorkflowConfigInput = z.input<typeof configSchema>;
/** A condition a transition checks before it runs; see the README for each kind. */
export type Condition = z.infer<typeof conditionSchema>;
type DefinitionInput = z.infer<typeof definitionSchema>;
type TransitionInput = z.infer<typeof transitionSchema>;

/** One collection's definition as the contract shows it, plus the conditions of each transition, which the contract leaves to the provider. */
export interface ExpandedWorkflow {
  definition: WorkflowDefinition;
  /** Whether the status field is localized, so the state is kept per locale. */
  localized: boolean;
  when: Readonly<Record<string, readonly Condition[]>>;
}

const DRAFT = "draft";
const FINISHED = "finished";
const REVIEW = "review";
const LIVE = "published";

function templateTransitions(
  template: "default" | "review",
  collection: string,
  options: readonly string[],
): Record<string, TransitionInput> {
  if (template === "review") {
    return {
      submit: { from: DRAFT, to: REVIEW, permission: `${collection}.submit`, when: ["complete"], comment: "optional" },
      approve: {
        from: REVIEW,
        to: LIVE,
        permission: `${collection}.approve`,
        when: [{ notBy: ["submit"] }],
        schedulable: true,
      },
      reject: { from: REVIEW, to: DRAFT, permission: `${collection}.approve`, comment: "required" },
      unpublish: { from: LIVE, to: DRAFT, permission: `${collection}.approve`, schedulable: true },
    };
  }
  const finished = options.includes(FINISHED);
  return {
    publish: {
      from: finished ? [DRAFT, FINISHED] : [DRAFT],
      to: LIVE,
      permission: `${collection}.publish`,
      when: ["complete"],
      schedulable: true,
    },
    unpublish: { from: LIVE, to: DRAFT, permission: `${collection}.publish`, schedulable: true },
    ...(finished
      ? {
          finish: { from: DRAFT, to: FINISHED, permission: `${collection}.write` },
          reopen: { from: FINISHED, to: DRAFT, permission: `${collection}.write` },
        }
      : {}),
  };
}

function enumOptions(
  model: ContentModel,
  collection: string,
  field: string,
  fail: (cause: string) => never,
): { options: string[]; localized: boolean } {
  const raw = model.types[collection]?.fields[field];
  if (raw === undefined) fail(`has no field "${field}"`);
  const definition: FieldDefinition = typeof raw === "string" ? { type: raw } : raw;
  if (definition.type !== "enum") fail(`field "${field}" is a ${definition.type}, not an enum`);
  const options = definition.options ?? [];
  if (options.length === 0) fail(`enum field "${field}" declares no options`);
  return { options, localized: definition.localized === true };
}

function expandOne(
  collection: string,
  raw: WorkflowConfig["collections"][string],
  model: ContentModel,
): ExpandedWorkflow {
  const fail: (cause: string) => never = (cause) => {
    throw new Error(`workflow/default: collection "${collection}" ${cause}`);
  };
  const type = Object.hasOwn(model.types, collection) ? model.types[collection] : undefined;
  if (type === undefined) fail("is not a type of the content model");
  if (type?.kind !== "multi") fail("is a single type; only multi types can have a workflow");
  const input: DefinitionInput = typeof raw === "string" ? { template: raw } : raw;
  const field = input.field ?? "status";
  const { options, localized } = enumOptions(model, collection, field, fail);
  const has = (state: string): boolean => options.includes(state);

  const template = input.template;
  if (template === "default" && (!has(DRAFT) || !has(LIVE)))
    fail(`uses the template "default", which needs the options "${DRAFT}" and "${LIVE}" in field "${field}"`);
  if (template === "review" && (!has(DRAFT) || !has(REVIEW) || !has(LIVE)))
    fail(
      `uses the template "review", which needs the options "${DRAFT}", "${REVIEW}" and "${LIVE}" in field "${field}"`,
    );

  const live = input.live ?? LIVE;
  if (!has(live)) fail(`names the live state "${live}", which is not an option of field "${field}"`);
  const initial = input.initial ?? (template === undefined ? options[0] : DRAFT) ?? DRAFT;
  if (!has(initial)) fail(`names the initial state "${initial}", which is not an option of field "${field}"`);

  const states: Record<string, WorkflowState> = {};
  for (const option of options)
    states[option] = { live: option === live, locked: template === "review" && option === REVIEW };
  for (const [name, flags] of Object.entries(input.states ?? {})) {
    const state = states[name];
    if (state === undefined) fail(`sets flags on "${name}", which is not an option of field "${field}"`);
    else if (flags.locked !== undefined) states[name] = { ...state, locked: flags.locked };
  }

  const merged: Record<string, TransitionInput> =
    template === undefined ? {} : templateTransitions(template, collection, options);
  for (const [name, transition] of Object.entries(input.transitions ?? {})) {
    if (transition === false) {
      if (!Object.hasOwn(merged, name)) fail(`removes the transition "${name}", which its template does not have`);
      delete merged[name];
    } else merged[name] = transition;
  }

  const transitions: Record<string, WorkflowTransition> = {};
  const when: Record<string, readonly Condition[]> = {};
  for (const [name, transition] of Object.entries(merged)) {
    const from = typeof transition.from === "string" ? [transition.from] : transition.from;
    if (from.length === 0) fail(`transition "${name}" starts from no state`);
    for (const state of [...from, transition.to])
      if (!has(state)) fail(`transition "${name}" names "${state}", which is not an option of field "${field}"`);
    if (transition.schedulable === true && transition.comment === "required")
      fail(`transition "${name}" is schedulable and requires a comment, which a scheduled run cannot carry`);
    transitions[name] = {
      from,
      to: transition.to,
      permission: transition.permission ?? `${collection}.${name}`,
      schedulable: transition.schedulable ?? false,
      comment: transition.comment ?? "none",
    };
    when[name] = transition.when ?? [];
  }
  if (Object.keys(transitions).length === 0) fail("has no transitions");

  for (const [name, conditions] of Object.entries(when)) {
    for (const condition of conditions) {
      if (typeof condition === "string") continue;
      if ("defaultLocaleIn" in condition) {
        if (!localized) fail(`transition "${name}" uses defaultLocaleIn, but field "${field}" is not localized`);
        for (const state of condition.defaultLocaleIn)
          if (!has(state)) fail(`transition "${name}" names "${state}" in defaultLocaleIn, which is not a state`);
      } else {
        for (const other of condition.notBy)
          if (!Object.hasOwn(transitions, other))
            fail(`transition "${name}" names "${other}" in notBy, which is not a transition`);
      }
    }
  }

  return { definition: { field, initial, states, transitions }, localized, when };
}

/** Expands every configured collection against the content model, with conditions. Throws, naming the collection and the cause, on any definition error. */
export function expandWorkflows(
  config: Pick<WorkflowConfig, "collections">,
  model: ContentModel,
): Record<string, ExpandedWorkflow> {
  return Object.fromEntries(
    Object.entries(config.collections).map(([collection, raw]) => [collection, expandOne(collection, raw, model)]),
  );
}

/**
 * The definitions `workflow@1`'s `definitions()` returns for this config and content model, without templates or
 * defaults left to fill in. A pure function, so a pipeline composer can call it before boot. Throws, naming the
 * collection and the cause, when the collection is not a multi type, the field is not an enum, a state or transition
 * name is unknown, or a condition does not fit the field.
 */
export function expandDefinitions(
  config: { collections: WorkflowConfigInput["collections"] },
  model: ContentModel,
): Record<string, WorkflowDefinition> {
  const parsed = configSchema.parse({ collections: config.collections });
  return Object.fromEntries(
    Object.entries(expandWorkflows(parsed, model)).map(([collection, expanded]) => [collection, expanded.definition]),
  );
}
