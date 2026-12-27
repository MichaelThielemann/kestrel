import type { Context } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { correctedFields } from "../internal/corrections.ts";
import type { KeptFields } from "../keptFields.ts";
import { incompleteIn, type GapRules, type Incomplete, type JudgedDocument } from "./completeness.ts";
import { fieldAt, pointerTo, withoutCorrections } from "./corrections.ts";

/** The values `details.reason` takes in the refusals of this file, with the situation each one stands for. */
export const KEPT_REASONS = {
  "kept-field": "the request sends a field it must not change",
  "kept-required": "a required field the request must not change is empty",
  "kept-invalid": "a stored value of a field the request must not change is refused",
  "kept-undeclared":
    "the write would delete content the site no longer declares in a field the request must not change",
} as const;

export type KeptReason = keyof typeof KEPT_REASONS;

/** Whether a run with `kept` must leave `field` as it is, and name it in no answer. */
export function isKept(kept: KeptFields | undefined, field: string): boolean {
  return kept !== undefined && !kept.except.includes(field);
}

/**
 * The refusal of a request that sends one of `fields`, the fields of `type`, although the run must not change it, or
 * `undefined` when it sends none. It names the fields the request has named itself. A `null` counts as sent. A value
 * only a step put into the payload is not the request's, and neither is a stored record that is written whole.
 */
export function refusedSentFields(
  ctx: Pick<Context, "keptFields" | "body">,
  type: string,
  fields: readonly string[],
): KestrelError<"VALIDATION"> | undefined {
  const { keptFields: kept, body } = ctx;
  if (kept === undefined || kept.whole === true) return undefined;
  const sent = fields.filter((field) => isKept(kept, field) && Object.hasOwn(body, field) && body[field] !== undefined);
  if (sent.length === 0) return undefined;
  const names = sent.map((field) => `"${field}"`).join(", ");
  return failure(
    "VALIDATION",
    `${type}: nothing was written, because the request sends ${names}, which this account must not change`,
    {
      details: {
        reason: "kept-field" satisfies KeptReason,
        fields: sent.map((field) => ({ field, message: "must not be changed by this account" })),
      },
      hint: "send the entry without the fields named under fields",
    },
  );
}

/**
 * The stored values of those `fields` a run with `kept` must leave as they are and `given` does not name, `null` where
 * nothing is stored: `{ ...heldFields(…), ...given }` is the entry as it stands after the write. Empty without `kept`.
 */
export function heldFields(
  kept: KeptFields | undefined,
  fields: readonly string[],
  stored: Readonly<Record<string, unknown>> | null,
  given: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    fields
      .filter((field) => isKept(kept, field) && (!Object.hasOwn(given, field) || given[field] === undefined))
      .map((field) => [field, stored?.[field] ?? null]),
  );
}

/** `values` without the fields a run with `kept` must leave as they are. */
export function withoutKept(kept: KeptFields | undefined, values: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([field]) => !isKept(kept, field)));
}

const FAILED = {
  "kept-field": {
    cause: "it changes a field this account must not change",
    hint: "have it done by an account that may change the field",
    logged: "kept fields",
  },
  "kept-required": {
    cause: "a required field is empty that this account must not change",
    hint: "have the field filled by an account that may change every field",
    logged: "empty required fields",
  },
  "kept-invalid": {
    cause: "a stored value is refused in a field this account must not change",
    hint: "have the field corrected by an account that may change every field",
    logged: "refused fields",
  },
  "kept-undeclared": {
    cause: "it would delete content the site no longer declares in a field this account must not change",
    hint: "have it done by an account that may change every field",
    logged: "fields that would lose content",
  },
} as const satisfies Partial<Record<KeptReason, { cause: string; hint: string; logged: string }>>;

/** What an answer about an entry carries as `notice` when a run with `keptFields` read it: always the same words, so that they say nothing about what is stored. */
export const WITHHELD_FIELDS = {
  code: "withheld-fields",
  message: "Fields this account may not see are left out.",
} as const;

/** The JSON schema of {@link WITHHELD_FIELDS} as the member `notice` of an answer. */
export const WITHHELD_NOTICE: JsonSchema = {
  type: "object",
  description: "Fields the caller may not see are left out of the answer; missing when nothing was held back from it",
  properties: { code: { type: "string", enum: [WITHHELD_FIELDS.code] }, message: { type: "string" } },
  required: ["code", "message"],
};

/** The member `notice` of an answer a run with `kept` gives, and nothing without it. */
export function withheldNotice(kept: KeptFields | undefined): { notice?: typeof WITHHELD_FIELDS } {
  return kept === undefined ? {} : { notice: WITHHELD_FIELDS };
}

/** The details that say, naming none, that a required field the caller may not see is empty. */
export const KEPT_REQUIRED_DETAILS = {
  reason: "kept-required" satisfies KeptReason,
  message: FAILED["kept-required"].cause,
  gaps: [],
  total: 0,
} as const;

/** What a {@link keptFailure} adds: `outcome` to the end of its message, `refusal`, the words of the check that refused, to the log. */
export interface KeptFailureParts {
  outcome?: string;
  refusal?: string;
}

/**
 * The refusal of a write for what a field holds that the run must not change: `what` stands in front of the cause in
 * the message. The answer names no field; the names of `fields` reach the log alone.
 */
export function keptFailure(
  reason: keyof typeof FAILED,
  what: string,
  fields: readonly string[],
  { outcome = "", refusal }: KeptFailureParts = {},
): KestrelError<"VALIDATION"> {
  const { cause, hint, logged } = FAILED[reason];
  const inLog = `${logged}: ${fields.join(", ")}${refusal === undefined ? "" : ` (${refusal})`}`;
  return failure("VALIDATION", `${what}, because ${cause}${outcome}`, {
    details: { reason: reason satisfies KeptReason },
    cause: new Error(inLog),
    hint,
  });
}

/**
 * The refusal of a check that refused `fields` of `type`, when one of them is a field the run must not change: that the
 * request sends it, or else that what is stored in it is refused. `undefined` when the check may name them all. The
 * words of the check, `refusal`, reach the log alone.
 */
export function refusedKept(
  ctx: Pick<Context, "keptFields" | "body">,
  type: string,
  fields: readonly string[],
  refusal: string,
): KestrelError<"VALIDATION"> | undefined {
  const kept = [...new Set(fields.filter((field) => isKept(ctx.keptFields, field)))];
  if (kept.length === 0) return undefined;
  return (
    refusedSentFields(ctx, type, kept) ?? keptFailure("kept-invalid", `${type}: nothing was written`, kept, { refusal })
  );
}

/** `ctx` without the corrections noted in fields the run must leave as they are, which its answer may not name. */
export function withoutKeptCorrections(ctx: Context): Context {
  const { keptFields: kept } = ctx;
  if (kept === undefined) return ctx;
  return withoutCorrections(
    ctx,
    correctedFields(ctx)
      .filter((field) => isKept(kept, field))
      .map((field) => pointerTo(field)),
  );
}

/** The gaps of documents as {@link incompleteIn} finds them, parted by whether an answer may name them. */
export interface PartedGaps {
  /** All of them, which a write is judged by; `null` when there are none. */
  all: Incomplete | null;
  /** Those an answer may name. */
  shown: Incomplete | null;
  /** The fields with a gap that no answer may name. */
  hidden: string[];
}

/** {@link incompleteIn}, with the gaps in fields a run with `kept` must leave as they are set apart. */
export function partedGaps(
  kept: KeptFields | undefined,
  rules: GapRules,
  documents: readonly JudgedDocument[],
): PartedGaps {
  const all = incompleteIn(rules, documents);
  if (kept === undefined || all === null) return { all, shown: all, hidden: [] };
  const among = (hidden: boolean): Incomplete | null =>
    incompleteIn(
      {
        ...rules,
        fields: Object.fromEntries(Object.entries(rules.fields).filter(([field]) => isKept(kept, field) === hidden)),
      },
      documents,
    );
  return {
    all,
    shown: among(false),
    hidden: [...new Set((among(true)?.gaps ?? []).flatMap(({ paths }) => paths.map(fieldAt)))],
  };
}
