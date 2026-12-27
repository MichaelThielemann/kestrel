import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { ContentError, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import {
  isEmptyMember,
  isEmptyValue,
  type Incomplete,
  type JudgedDocument,
} from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { fieldAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { heldFields, isKept, keptFailure, partedGaps } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import { contentFieldDefinition, decisiveFields } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { MARKUP_FIXES, MarkupRefused, unjudgedFailure } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { KestrelBootError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { ContentDefault, StoredDocument } from "./impl.ts";
import { isTranslated, namesContent } from "./state.ts";

/** What judging needs of the module's instance. */
export type JudgingInstance = ContentDefault & { completeness?: Completeness };

/** The field that holds the state of a document, its live value and the state a document starts in. */
export interface Status {
  field: string;
  live: string;
  initial?: string;
  /** Whether each language has a state of its own. */
  perLocale: boolean;
}

/** A step argument `<type>[?<field>=<live>&initial=<state>]`, with the values of the other keys the step takes. */
export interface CompleteArgument {
  type: string;
  status?: Status;
  extra: Readonly<Partial<Record<string, string>>>;
}

/** Fails the boot for the argument of a step, naming the cause. */
export function refuseArgument(step: string, arg: string, cause: string): never {
  throw new KestrelBootError("content/default", `${step}:${arg}: ${cause}`, "step-argument");
}

/** Reads the argument of `step` against the content model; `extras` names the keys beside the status field and `initial`. */
export function completeArgument(
  model: ContentModel,
  step: string,
  arg: string,
  extras: readonly string[],
): CompleteArgument {
  const refuse = (cause: string): never => refuseArgument(step, arg, cause);
  const { target: type, raw } = parseStepArgument(arg);
  const { initial, ...named } = raw;
  const extra = Object.fromEntries(Object.entries(named).filter(([key]) => extras.includes(key)));
  const rest = Object.fromEntries(Object.entries(named).filter(([key]) => !extras.includes(key)));
  const definition = Object.hasOwn(model.types, type) ? model.types[type] : undefined;
  if (definition === undefined) return refuse(`the content model has no type "${type}"`);
  const [status, ...others] = Object.entries(rest);
  if (others.length > 0) return refuse(`it takes one status field, not ${Object.keys(rest).join(" and ")}`);
  if (status === undefined)
    return initial === undefined
      ? { type, extra }
      : refuse("initial needs the status field with its live state, as in status=published&initial=draft");
  const [field, live] = status;
  return {
    type,
    extra,
    status: statusOf(model, type, { field, live, ...(initial === undefined ? {} : { initial }) }, refuse),
  };
}

/** The {@link Status} of a type from the names a step argument gives, or `refuse` with what the model does not have. */
export function statusOf(
  model: ContentModel,
  type: string,
  { field, live, initial }: { field: string; live: string; initial?: string },
  refuse: (cause: string) => never,
): Status {
  const fields = model.types[type]?.fields ?? {};
  const declared = Object.hasOwn(fields, field) ? fields[field] : undefined;
  if (declared === undefined) return refuse(`"${type}" has no field "${field}"`);
  const { type: kind, options = [], localized = false } = contentFieldDefinition(declared);
  if (kind !== "enum") return refuse(`"${type}.${field}" is no enum field, so it has no live state`);
  const unknown = [live, initial].find((state) => state !== undefined && !options.includes(state));
  if (unknown !== undefined) return refuse(`"${type}.${field}" has no option "${unknown}" (${options.join(", ")})`);
  if (initial === live) return refuse(`initial must be another state than "${live}"`);
  return { field, live, perLocale: localized, ...(initial === undefined ? {} : { initial }) };
}

/** The slug field a step argument names as the public address of a type, or `refuse` with what the model does not have. */
export function addressOf(model: ContentModel, type: string, field: string, refuse: (cause: string) => never): string {
  const fields = model.types[type]?.fields ?? {};
  const declared = Object.hasOwn(fields, field) ? fields[field] : undefined;
  if (declared === undefined) return refuse(`"${type}" has no field "${field}"`);
  return contentFieldDefinition(declared).type === "slug"
    ? field
    : refuse(`address: "${type}.${field}" is no slug field`);
}

/** The state an incomplete entry of the trash comes back in instead of its own; `undefined` when it comes back as it was. */
export function restoredAs(status: Status | undefined, stored: StoredDocument | null): string | undefined {
  return status !== undefined && (status.perLocale || stored === null) ? status.initial : undefined;
}

/** A write about to happen, as the step in front of it sees it. */
export interface Save {
  /** The language the write is in; `undefined` where the model has none. */
  saved: string | undefined;
  /** What is stored before the write; `null` when the write stores the document first. */
  stored: StoredDocument | null;
  given: Readonly<Record<string, unknown>>;
  /** Languages other entries of the same file bring the document in, for a check that writes nothing; a write leaves them out and judges what is stored. */
  elsewhere?: readonly string[];
  /** Whether the write of a single keeps the stored value of a field `given` leaves out, as the write of an import does. */
  keeps?: boolean;
  /** Whether another write stores the document first, so that a shared field this one leaves out may be filled by then. */
  follows?: boolean;
  /** The fields the write leaves as they are: they are judged by what is stored, and their gaps stand apart. */
  keptFields?: KeptFields | undefined;
}

/** What a write leaves empty in live content, and the languages whose gaps only a value closes, since removing them is not possible. */
export interface Judgement {
  incomplete: Incomplete | null;
  /** The part of `incomplete` an answer may name. */
  shown: Incomplete | null;
  /** The fields with a gap that no answer may name. */
  hidden: string[];
  kept: string[];
}

/** Judges the writes of one type. */
export interface Judge {
  single: boolean;
  /** The language a write in `locale` is in, or a refusal of one the model does not have. */
  savedLocale: (locale: string | undefined) => Result<string | undefined, ContentError>;
  isLive: (document: Readonly<Record<string, unknown>> | null) => boolean;
  /** Throws as `incompleteIn` does; {@link judged} answers it. */
  judge: (save: Save) => Judgement;
}

/** How a refusal of a write that would be live with a gap begins; with `unstated` it does not say that the entry would be live. */
export const refusedEntry = (name: string, unstated: boolean): string =>
  unstated ? `nothing of ${name} was written` : `${name} cannot stand live`;

/**
 * What `judge` gives, or the refusal where the rule of a field cannot read a text in HTML; one in a field a run with
 * `keptFields` must leave as it is stays unnamed. `name` is the entry that cannot stand live for it, which `unstated`
 * leaves unsaid; without it the entry stays in the trash, where nobody can change the text.
 */
export function judged<T>(
  judge: () => T,
  { name, unstated = false, keptFields }: { name?: string; unstated?: boolean; keptFields: KeptFields | undefined },
): Result<T, KestrelError<"VALIDATION">> {
  try {
    return ok(judge());
  } catch (thrown) {
    if (!(thrown instanceof MarkupRefused)) throw thrown;
    const refusal =
      name === undefined
        ? unjudgedFailure("content/default", thrown, "keeps the entry in the trash")
        : unjudgedFailure(
            "content/default",
            thrown,
            `keeps ${name} from ${unstated ? "being written" : "standing live"}`,
            MARKUP_FIXES[thrown.reason],
          );
    const field = fieldAt(thrown.path);
    if (!isKept(keptFields, field)) return err(refusal);
    return err(
      keptFailure(
        "kept-invalid",
        `content/default: ${name === undefined ? "the entry stays in the trash" : refusedEntry(name, unstated)}`,
        [field],
        { refusal: refusal.message },
      ),
    );
  }
}

function joined(one: Incomplete | null, other: Incomplete | null): Incomplete | null {
  if (one === null || other === null) return one ?? other;
  return { ...one, gaps: [...one.gaps, ...other.gaps], total: one.total + other.total };
}

function sameValue(a: unknown, b: unknown): boolean {
  return (isEmptyValue(a) && isEmptyValue(b)) || deepEqual(a, b);
}

/**
 * Builds the {@link Judge} of a type: which languages stand live after a write, and what is empty in them. With
 * `address`, the slug field of a type with public paths, a live language needs that field too, and one that has it needs
 * its texts, also when the languages share the address and it was never translated.
 */
export function createJudge(
  content: JudgingInstance,
  { type, status, address }: Pick<CompleteArgument, "type" | "status"> & { address?: string | undefined },
): Judge {
  const model = content.model();
  const { kind, fields = {} } = model.types[type] ?? {};
  const single = kind === "single";
  const names = Object.keys(fields);
  const shared = new Set(names.filter((name) => contentFieldDefinition(fields[name] ?? "text").localized !== true));
  const decisive = decisiveFields(fields);
  const required = decisive.filter((name) => contentFieldDefinition(fields[name] ?? "text").required === true);
  const perLocale = status?.perLocale === true;
  const { completeness } = content;
  const needed = Object.fromEntries(
    names.map((name) => [name, { ...contentFieldDefinition(fields[name] ?? "text"), required: true }]),
  );

  const isLive: Judge["isLive"] = (document) =>
    document !== null && (status === undefined || document[status.field] === status.live);

  const holdsAfter = (
    locale: string | undefined,
    document: Readonly<Record<string, unknown>>,
    { saved, stored }: Save,
    sent: Save["given"],
  ): boolean =>
    locale !== undefined &&
    isTranslated(
      fields,
      (name) => document[name],
      stored?.isStored(locale) === true || (locale === saved && namesContent(fields, sent)),
    );

  const standingLive = (save: Save, sent: Save["given"]): JudgedDocument[] => {
    const { saved, stored, given, keeps = false, elsewhere = [], follows = false } = save;
    const before = stored?.(saved) ?? null;
    const replaces = (single && !keeps) || before === null;
    const patch = new Map(
      names.flatMap((name) => {
        const value = Object.hasOwn(given, name) ? given[name] : undefined;
        return replaces || value !== undefined ? [[name, value ?? null] as const] : [];
      }),
    );
    const sharedPatch = new Map([...patch].filter(([name]) => shared.has(name)));
    const changed =
      before === null
        ? []
        : [...sharedPatch].filter(([name, value]) => !sameValue(before[name], value)).map(([name]) => name);
    const after = { ...before, ...Object.fromEntries(patch) };

    const inUse = (locale: string) => locale === model.defaultLocale || before?._translations?.[locale] === true;
    const goesLive = status !== undefined && !perLocale && isLive(after) && !isLive(before);

    const judged: JudgedDocument[] = [];
    if (
      isLive(after) &&
      (before === null || perLocale || saved === undefined || inUse(saved) || holdsAfter(saved, after, save, sent))
    )
      judged.push({
        ...(saved === undefined ? {} : { locale: saved }),
        document: after,
        ...(follows ? { only: names.filter((name) => !shared.has(name) || Object.hasOwn(given, name)) } : {}),
      });
    if (decisive.length === 0 || (!goesLive && changed.length === 0) || (!perLocale && !isLive(after))) return judged;
    for (const locale of model.locales ?? []) {
      if (locale === saved || (!perLocale && !inUse(locale)) || (goesLive && elsewhere.includes(locale))) continue;
      const other = stored?.(locale) ?? null;
      if (perLocale && !isLive(other)) continue;
      judged.push({
        locale,
        document: { ...other, ...Object.fromEntries(sharedPatch) },
        ...(goesLive ? {} : { only: changed }),
      });
    }
    return judged;
  };

  const unserved = (slug: string, save: Save, sent: Save["given"], found: Incomplete | null): JudgedDocument[] => {
    const { saved, stored, given } = save;
    const patch = names.flatMap((name) => (given[name] === undefined ? [] : [[name, given[name]] as const]));
    const named = new Set(found?.gaps.map((gap) => gap.locale));
    return (model.locales ?? [undefined]).flatMap((locale) => {
      const before = stored?.(locale) ?? null;
      const document = {
        ...before,
        ...Object.fromEntries(patch.filter(([name]) => locale === saved || shared.has(name))),
      };
      if (named.has(locale) || !isLive(document)) return [];
      const main = locale === model.defaultLocale;
      const translated = names.some((name) => !shared.has(name) && !isEmptyMember(document, name));
      const texts =
        main || (locale !== saved && isLive(before))
          ? []
          : (holdsAfter(locale, document, save, sent) ? required : decisive).filter(
              (name) => (document[name] ?? null) === null,
            );
      const only = !isEmptyMember(document, slug) ? texts : locale === saved && (main || translated) ? [slug] : [];
      return only.length === 0 ? [] : [{ ...(locale === undefined ? {} : { locale }), document, only }];
    });
  };

  return {
    single,
    isLive,

    savedLocale(locale) {
      if (locale !== undefined && !(model.locales ?? []).includes(locale))
        return err(failure("VALIDATION", `content/default: unknown locale "${locale}"`));
      return ok(shared.size < names.length ? (locale ?? model.defaultLocale) : model.defaultLocale);
    },

    judge(sent) {
      const { keptFields } = sent;
      const save = {
        ...sent,
        given: { ...heldFields(keptFields, names, sent.stored?.(sent.saved) ?? null, sent.given), ...sent.given },
      };
      const judged = standingLive(save, sent.given);
      const kept = [
        save.saved,
        model.defaultLocale,
        ...judged.flatMap((document) => (document.only === undefined ? [] : [document.locale])),
      ];
      const found = partedGaps(
        keptFields,
        { type, fields, ...(completeness === undefined ? {} : { completeness }) },
        judged,
      );
      const lacking = partedGaps(
        keptFields,
        { type, fields: needed },
        address === undefined ? [] : unserved(address, save, sent.given, found.all),
      );
      return {
        incomplete: joined(found.all, lacking.all),
        shown: joined(found.shown, lacking.shown),
        hidden: [...new Set([...found.hidden, ...lacking.hidden])],
        kept: kept.filter((language) => language !== undefined),
      };
    },
  };
}
