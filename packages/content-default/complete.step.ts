import type { Manifest } from "@michaelthielemann/kestrel";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { ContentDocument, ContentError, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import { incompleteCause, incompleteHint, incompleteIn, isEmptyValue, type Incomplete, type JudgedDocument } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import "@michaelthielemann/kestrel-contracts/revisions";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { ContentDefault } from "./impl.ts";
import type { ContentReason } from "./reasons.ts";
import { localeOf, payloadOf } from "./request.ts";
import { decisiveFields } from "./state.ts";

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /** The empty required places `content.complete` found in an entry that comes back from the trash; `content.dropTrash` adds them to the answer. */
      incompleteRestore?: Incomplete;
    }
  }
}

type Instance = ContentDefault & { completeness?: Completeness };

const STEP = "content.complete";
const ORIGINS = ["trash", "revision"] as const;

interface Status {
  field: string;
  live: string;
  initial?: string;
  perLocale: boolean;
}

interface CompleteArgument {
  type: string;
  status?: Status;
  origin: (typeof ORIGINS)[number] | undefined;
}

function completeArgument(model: ContentModel, arg: string): CompleteArgument {
  const refuse = (cause: string): never => {
    throw new KestrelBootError("content/default", `${STEP}:${arg}: ${cause}`, "step-argument");
  };
  const { target: type, raw } = parseStepArgument(arg);
  const { origin: from, initial, ...rest } = raw;
  const definition = Object.hasOwn(model.types, type) ? model.types[type] : undefined;
  if (definition === undefined) return refuse(`the content model has no type "${type}"`);
  const origin = ORIGINS.find((candidate) => candidate === from);
  if (from !== undefined && origin === undefined) return refuse(`origin must be ${ORIGINS.join(" or ")}`);
  const [status, ...others] = Object.entries(rest);
  if (others.length > 0) return refuse(`it takes one status field, not ${Object.keys(rest).join(" and ")}`);
  if (status === undefined) return initial === undefined ? { type, origin } : refuse("initial needs the status field with its live state, as in status=published&initial=draft");
  const [field, live] = status;
  const declared = Object.hasOwn(definition.fields, field) ? definition.fields[field] : undefined;
  if (declared === undefined) return refuse(`"${type}" has no field "${field}"`);
  const { type: kind, options = [], localized = false } = contentFieldDefinition(declared);
  if (kind !== "enum") return refuse(`"${type}.${field}" is no enum field, so it has no live state`);
  const unknown = [live, initial].find((state) => state !== undefined && !options.includes(state));
  if (unknown !== undefined) return refuse(`"${type}.${field}" has no option "${unknown}" (${options.join(", ")})`);
  if (initial === live) return refuse(`initial must be another state than "${live}"`);
  if (origin === "trash" && initial === undefined) return refuse("origin=trash needs initial, the state an entry with an empty required field comes back in");
  return { type, origin, status: { field, live, perLocale: localized, ...(initial === undefined ? {} : { initial }) } };
}

interface TypeRules {
  model: ContentModel;
  status: Status | undefined;
  names: string[];
  shared: ReadonlySet<string>;
  decisive: string[];
}

interface Save {
  saved: string | undefined;
  before: ContentDocument | null;
  given: Readonly<Record<string, unknown>>;
  replaces: boolean;
  read: (locale: string) => Promise<Result<ContentDocument | null, ContentError>>;
}

function sameValue(a: unknown, b: unknown): boolean {
  return (isEmptyValue(a) && isEmptyValue(b)) || deepEqual(a, b);
}

async function standingLive({ model, status, names, shared, decisive }: TypeRules, { saved, before, given, replaces, read }: Save): Promise<Result<JudgedDocument[], ContentError>> {
  const patch = new Map(names.flatMap((name) => {
    const value = Object.hasOwn(given, name) ? given[name] : undefined;
    return replaces || value !== undefined ? [[name, value ?? null] as const] : [];
  }));
  const sharedPatch = new Map([...patch].filter(([name]) => shared.has(name)));
  const changed = before === null ? [] : [...sharedPatch].filter(([name, value]) => !sameValue(before[name], value)).map(([name]) => name);
  const after = { ...before, ...Object.fromEntries(patch) };

  const isLive = (document: Readonly<Record<string, unknown>> | null) => document !== null && (status === undefined || document[status.field] === status.live);
  const inUse = (locale: string) => locale === model.defaultLocale || before?._translations?.[locale] === true;
  const translates = decisive.length > 0 && decisive.every((name) => (after[name] ?? null) !== null);
  const perLocale = status?.perLocale === true;
  const goesLive = status !== undefined && !perLocale && isLive(after) && !isLive(before);

  const judged: JudgedDocument[] = [];
  if (isLive(after) && (perLocale || saved === undefined || inUse(saved) || translates)) judged.push({ ...(saved === undefined ? {} : { locale: saved }), document: after });
  if (decisive.length === 0 || (!goesLive && changed.length === 0) || (!perLocale && !isLive(after))) return ok(judged);
  for (const locale of model.locales ?? []) {
    if (locale === saved || (!perLocale && !inUse(locale))) continue;
    const other = before === null ? ok(null) : await read(locale);
    if (isErr(other)) return other;
    if (perLocale && !isLive(other.value)) continue;
    judged.push({ locale, document: { ...other.value, ...Object.fromEntries(sharedPatch) }, ...(goesLive ? {} : { only: changed }) });
  }
  return ok(judged);
}

/**
 * The step `content.complete:<type>[?<field>=<live>&initial=<state>]`: refuses the run when a required field would hold
 * nothing in a document that stands live after the write behind it. With `origin=trash` it refuses nothing: the entry
 * comes back in the state `initial`, or as it was where the type has no state of its own to fall back to, and
 * `content.dropTrash` names the gaps in the answer. With `origin=revision` the refusal says what became of the revision.
 */
export function completeStep(content: Instance) {
  const model = content.model();
  const { completeness } = content;
  return stepFactory((arg: string) => {
    const { type, status, origin } = completeArgument(model, arg);
    const { kind, fields = {} } = model.types[type] ?? {};
    const single = kind === "single";
    const names = Object.keys(fields);
    const shared = new Set(names.filter((name) => contentFieldDefinition(fields[name] ?? "text").localized !== true));
    const rules: TypeRules = { model, status, names, shared, decisive: decisiveFields(fields) };

    return async (ctx: Context) => {
      const id = single ? undefined : ctx.params.id;
      const { locale } = localeOf(ctx);
      if (locale !== undefined && !(model.locales ?? []).includes(locale)) return ctx.fail("VALIDATION", `content/default: unknown locale "${locale}"`);
      const saved = shared.size < names.length ? (locale ?? model.defaultLocale) : model.defaultLocale;
      const read = (wanted: string | undefined) => content.get(type, id, wanted === undefined ? {} : { locale: wanted });
      const found = single || id !== undefined ? await read(saved) : ok(null);
      if (isErr(found)) return ctx.fail(found.error);
      const before = found.value;
      if (before === null && id !== undefined && origin !== "trash") return ok(ctx);

      const judged = await standingLive(rules, { saved, before, given: payloadOf(ctx), replaces: single || before === null, read });
      if (isErr(judged)) return ctx.fail(judged.error);
      const incomplete = incompleteIn({ type, fields, ...(completeness === undefined ? {} : { completeness }) }, judged.value);
      if (incomplete === null) return ok(ctx);

      if (origin === "trash") {
        const offline = status?.initial !== undefined && (status.perLocale || before === null) ? { payload: { ...ctx.payload, [status.field]: status.initial } } : {};
        return ok({ ...ctx, ...offline, incompleteRestore: incomplete });
      }
      const name = single ? type : id === undefined ? `a new ${type} entry` : `${type}/${id}`;
      const history = origin === "revision" ? `; nothing was restored, revision ${ctx.revisionParent ?? "to restore"} stays in the history` : "";
      const kept = [saved, model.defaultLocale, ...judged.value.flatMap((document) => (document.only === undefined ? [] : [document.locale]))];
      return ctx.fail(
        failure("VALIDATION", `content/default: ${name} cannot stand live: ${incompleteCause(incomplete)}${history}`, {
          details: { reason: "incomplete" satisfies ContentReason, ...incomplete },
          hint: incompleteHint(incomplete, kept.filter((language) => language !== undefined)),
        }),
      );
    };
  });
}

const argumentOf = (spec: string): string => spec.slice(spec.indexOf(":") + 1);

/**
 * Fails the boot for a pipeline that runs `content.complete` without an origin before `content.createWithId` of the same
 * type. Without one, the step leaves an id nothing is stored under to the write, which answers 404 when it is an update.
 */
export function checkCompleteWiring(manifest: Manifest): void {
  const problems = manifest.pipelines.flatMap((pipeline) =>
    pipeline.steps.flatMap((step, index) => {
      if (step.name !== STEP) return [];
      const { target, raw } = parseStepArgument(argumentOf(step.spec));
      const write = pipeline.steps.slice(index + 1).find((later) => later.name === "content.createWithId" && argumentOf(later.spec) === target);
      if (write === undefined || raw.origin === "trash") return [];
      return [`pipeline "${pipeline.name}" runs ${step.spec} before ${write.spec} and needs origin=trash: an id that is not stored is judged only with it, and ${write.spec} would store the document unjudged`];
    }),
  );
  if (problems.length > 0) throw new Error(`content/default: ${problems.join("; ")}`);
}

const GAPS_SCHEMA: JsonSchema = {
  type: "array",
  items: { type: "object", properties: { locale: { type: "string" }, paths: { type: "array", items: { type: "string" }, description: "JSON Pointers into the document, such as /title or /body/2/props/title" }, total: { type: "number" } }, required: ["paths", "total"] },
};
/** What `content.dropTrash` adds to the answer for an entry that came back with empty required fields. */
export const INCOMPLETE_OUTPUT: JsonSchema = {
  type: "object",
  properties: { _incomplete: { type: "object", description: "the empty required fields the restored entry has, one entry of gaps per language; missing when it has none or did not stand live", properties: { locale: { type: "string" }, gaps: GAPS_SCHEMA, total: { type: "number" } }, required: ["gaps", "total"] } },
  required: [],
};

/** What `content.complete` does for one argument, and why it answers 400, for its description. */
export function completeTexts(arg: string): { origin: string | undefined; summary: string; refusal: string } {
  const { target, raw } = parseStepArgument(arg);
  if (raw.origin !== "trash") {
    return {
      origin: raw.origin,
      summary: `Refuse a write of ${target} after which a document stands live with an empty required field, its own or one inside a field; a draft and a document taken offline pass`,
      refusal: "a required field of a live document is empty (`details.reason` `incomplete`, the places in `details.gaps`), or an unknown locale",
    };
  }
  return {
    origin: raw.origin,
    summary: `Judge a ${target} entry that comes back from the trash and refuse nothing: one that would stand live with an empty required field comes back in the state ${raw.initial ?? "it had"}, and content.dropTrash names the empty fields in the answer`,
    refusal: "unknown locale",
  };
}
