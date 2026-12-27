import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { ConditionFields } from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";
import { deepEqual, isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import type { EmptyTexts, KeptFor } from "./emptyTexts.ts";
import { MODEL_COLLECTION, MODEL_FORMAT } from "./model.ts";
import { CHANGED, stampColumn } from "./state.ts";

/** One column of a content type that can hold an empty text. */
export interface Place {
  field: string;
  locale: string | undefined;
  column: string;
  json: boolean;
  /** Whether it is a text of the default language that decides, as long as nothing was saved in it, whether the entry exists there. */
  decides: boolean;
}

/** The columns of a content type that a start looks at, and those of its JSON fields without a known schema. */
export interface PlannedType {
  type: string;
  places: readonly Place[];
  unread: readonly string[];
}

type Form = "null" | "decides" | "condition" | "content" | "left";
const FORMS: readonly unknown[] = ["null", "decides", "condition", "content", "left"] satisfies Form[];

interface Row {
  id: string;
  type: string;
  forms: Readonly<Record<string, Form>>;
}

/**
 * The form in which each column holds its empty texts, as `content_model` records it per type: `null` in `null` and in
 * `decides`, that of a {@link Place} that `decides`, and `""` in the others. `condition` keeps them for a declared condition
 * alone; `content` keeps them because `null` says something else in the language; `left` stores `null` at a write and
 * leaves those that `content` kept.
 */
export interface Forms {
  rows: readonly Row[];
}

/** A column that stored its empty texts as `null` and keeps them as `""` from now on, or whose `null` decides from now on whether an entry exists in the default language. */
export interface Grown {
  type: string;
  place: Place;
  keptFor: KeptFor | "existence";
}

/** What a start has to do about the recorded {@link Forms}. */
export interface FormPlan {
  /** The types with a column whose empty texts are to become `null`. */
  convert: ReadonlySet<string>;
  grown: readonly Grown[];
  /** Whether the empty texts stored in a field stay `""` although a save stores `null` there now. */
  leaves(type: string, field: string, locale: string | undefined): boolean;
  /** The rows of {@link Forms} that say something else afterwards. */
  next: readonly Row[];
}

/**
 * One boot finding per declared condition that keeps the empty texts of a field as `""`, with the fields, the reason and how
 * to state the condition so that they become `null`; of a localized field only the texts of the default language can.
 */
export function conditionFindings(
  { types, defaultLocale }: ContentModel,
  conditions: ConditionFields,
): Array<{ check: string; message: string; hint: string }> {
  const found = new Map<string, { fields: string[]; fix: string }>();
  const named = (type: string, field: string): string =>
    `"${type}.${field}"${contentFieldDefinition(types[type]?.fields[field] ?? "text").localized === true ? ` in the language "${defaultLocale ?? ""}"` : ""}`;
  for (const [type, fields] of conditions) {
    for (const [field, declared] of fields) {
      for (const { place, fix } of declared)
        found.set(place, { fix, fields: [...(found.get(place)?.fields ?? []), named(type, field)] });
    }
  }
  return [...found].map(([place, { fields, fix }]) => ({
    check: "empty-text-condition",
    message: `content/default: an empty text in ${fields.join(", ")} stays "" where another field stores null, because a condition answers "" differently from null, or may: ${place}`,
    hint: `${fix}; the next start then stores as null the empty texts that only the condition kept in ${fields.length === 1 ? "the field" : "these fields"}`,
  }));
}

const isForm = (value: unknown): value is Form => FORMS.includes(value);

const isNull = (form: Form | undefined): boolean => form === "null" || form === "decides";

function formAfter(was: Form | undefined, keptFor: KeptFor | null, decides: boolean): Form {
  const hasKept = was === "content" || was === "left";
  if (keptFor === null) return hasKept ? "left" : decides ? "decides" : "null";
  return hasKept || typeof keptFor === "string" ? "content" : "condition";
}

function formsOf(stored: unknown): Record<string, Form> {
  return Object.fromEntries(
    Object.entries(isRecord(stored) ? stored : {}).map(([column, form]) => [column, isForm(form) ? form : "content"]),
  );
}

/** Reads the recorded {@link Forms}, without the types whose row a newer release wrote. */
export async function readForms(db: Persistence): Promise<Result<Forms, PersistenceError>> {
  const rows = await db.findMany(MODEL_COLLECTION, {});
  if (isErr(rows)) return rows;
  return ok({
    rows: rows.value.items
      .filter(({ format }) => typeof format === "number" && format <= MODEL_FORMAT)
      .map(({ id, type, emptyTexts }) => ({ id, type: String(type), forms: formsOf(emptyTexts) })),
  });
}

/** Records the forms of `rows`. */
export async function writeForms(db: Persistence, rows: readonly Row[]): Promise<Result<void, PersistenceError>> {
  for (const { id, forms } of rows) {
    const written = await db.updateOne(MODEL_COLLECTION, id, { emptyTexts: forms });
    if (isErr(written)) return written;
  }
  return ok();
}

/**
 * Compares the recorded forms with what `emptyTexts` says about the `places` of each type now. A column is converted when
 * only a condition kept its empty texts, or when nothing is recorded about it, as after the first conversion or for a JSON
 * field that got its first schema. The record of a column the model does not have now stays, so that a language or a field
 * that comes back is compared with it.
 */
export function planForms(
  { rows }: Forms,
  types: readonly PlannedType[],
  emptyTexts: Pick<EmptyTexts, "keptFor">,
): FormPlan {
  const convert = new Set<string>();
  const grown: Grown[] = [];
  const next: Row[] = [];
  const left = new Set<string>();
  const keyOf = (type: string, field: string, locale: string | undefined): string => `${type} ${field} ${locale ?? ""}`;
  for (const { type, places, unread } of types) {
    const row = rows.find((one) => one.type === type);
    if (row === undefined) continue;
    const forms = Object.fromEntries(Object.entries(row.forms).filter(([column]) => !unread.includes(column)));
    for (const place of places) {
      const keptFor = emptyTexts.keptFor(type, place.field, place.locale);
      const was = Object.hasOwn(row.forms, place.column) ? row.forms[place.column] : undefined;
      const form = formAfter(was, keptFor, place.decides);
      forms[place.column] = form;
      if (isNull(form) && !isNull(was)) convert.add(type);
      if (form === "left") left.add(keyOf(type, place.field, place.locale));
      if (keptFor !== null && (isNull(was) || was === "left")) grown.push({ type, place, keptFor });
      if (form === "decides" && was === "null") grown.push({ type, place, keptFor: "existence" });
    }
    if (!deepEqual(row.forms, forms)) next.push({ ...row, forms });
  }
  return { convert, grown, next, leaves: (type, field, locale) => left.has(keyOf(type, field, locale)) };
}

/** What a start or a check says about a {@link Grown}. The message is the same on every start; the number of entries stands in the hint. */
export interface GrownFinding {
  check: string;
  message: string;
  hint: string;
  stopsDeploy?: true;
}

function finding(
  { defaultLocale = "" }: ContentModel,
  { type, place: { field, locale }, keptFor }: Grown,
  entries: number,
): GrownFinding {
  const where = `content/default: "${type}.${field}"${locale === undefined ? "" : ` in the language "${locale}"`} holds null where a text was emptied or never entered`;
  const holding = `${entries} ${entries === 1 ? "entry holds" : "entries hold"} null there, those without a text ever entered included`;
  if (keptFor === "language") {
    return {
      check: "empty-text-default-language-changed",
      message: `${where} while "${locale}" was the default language; since "${defaultLocale}" is, null there shows the text of "${defaultLocale}" with a fallback`,
      hint: `${holding}: set defaultLocale to "${locale}" again, which changes no stored text, or save the emptied texts again, since an empty one is stored as "" from now on`,
      stopsDeploy: true,
    };
  }
  if (keptFor === "existence") {
    return {
      check: "empty-text-decides-existence",
      message: `${where}, and since a change of the model the field decides whether an entry not saved in that language since 7.0 exists in it, which null says it does not`,
      hint: `${entries} such ${entries === 1 ? "entry holds" : "entries hold"} null there, those that never existed in the language included: save the others in "${locale ?? ""}" again, with a text or without one, or undo the change that makes the field decide: it is required now, or no other localized field of the type is any more`,
      stopsDeploy: true,
    };
  }
  return {
    check: "empty-text-condition-added",
    message: `${where}, and a condition added since then answers null differently from "": ${keptFor.map(({ place }) => place).join("; ")}`,
    hint: `${holding}: ${[...new Set(keptFor.map(({ fix }) => fix))].join("; ")}; otherwise save the emptied texts again, since an empty one is stored as "" from now on`,
  };
}

/** Whether a {@link Grown} follows from the content model alone, so that a start knows it before the declared conditions. */
export const isOfModel = ({ keptFor }: Grown): boolean => typeof keptFor === "string";

/** Finds the {@link GrownFinding} of each column of `grown` that holds `null` in at least one entry of `db`. */
export async function findingsOfGrown(
  db: Persistence,
  model: ContentModel,
  grown: readonly Grown[],
): Promise<Result<GrownFinding[], PersistenceError>> {
  const findings: GrownFinding[] = [];
  for (const one of grown) {
    const { column, locale } = one.place;
    const entries = await db.count(one.type, {
      [column]: null,
      ...(one.keptFor === "existence" && locale !== undefined ? { [stampColumn(CHANGED, locale)]: null } : {}),
    });
    if (isErr(entries)) return entries;
    if (entries.value > 0) findings.push(finding(model, one, entries.value));
  }
  return ok(findings);
}

/** Logs, with cause and fix, each column of `grown` that holds `null` in at least one entry. */
export function warnOfGrown(
  logger: Logger,
  model: ContentModel,
  grown: ReadonlyArray<Grown & { entries: number }>,
): void {
  for (const one of grown) {
    if (one.entries === 0) continue;
    const { message, check, hint } = finding(model, one, one.entries);
    const { field, locale } = one.place;
    logWarn(logger, message, {
      check,
      hint,
      type: one.type,
      field,
      ...(locale === undefined ? {} : { locale }),
      entries: one.entries,
    });
  }
}
