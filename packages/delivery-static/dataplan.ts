import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import type { ContentModel, FieldDefinition, TypeDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { DataValue } from "./data-format.ts";
import { MEDIA_TYPE } from "./datamedia.ts";
import type { Config } from "./types.ts";

export type DataConfig = Config["data"];
type CollectionConfig = DataConfig["collections"][string];
type NamedField = CollectionConfig["fields"][number];

/** What of a json value is written: all of it, a plain value, or the named members; `list` for a list of such values. */
export interface JsonCut {
  path: string;
  list: boolean;
  whole: boolean;
  members: Map<string, JsonCut> | null;
}

export type FieldPlan =
  | { kind: "value" | "richtext"; name: string }
  | { kind: "json"; name: string; cut: JsonCut }
  | { kind: "media"; name: string }
  | { kind: "relation"; name: string; target: CollectionPlan; fields: FieldPlan[] };

/** How the entries of one type are read and cut. A type that is only referred to by its page has no `fields`. */
export interface CollectionPlan {
  type: string;
  /** What an entry must satisfy in a locale to be public there. */
  filter: Filter;
  fields: FieldPlan[];
  sort: Array<{ name: string; descending: boolean }>;
  itemsPerFile: number | null;
  fallback: boolean;
  /** Its entries have pages, so each carries its path and is left out while its page is not delivered. */
  page: boolean;
  localized: ReadonlySet<string>;
  /** The localized fields that must be filled in a locale. */
  required: string[];
}

/** A field that names files of the media library. */
export interface MediaField {
  /** The entries that hold it. */
  plan: CollectionPlan;
  field: string;
  /** How the collection of the data file names it: `photo` or `author.portrait`. */
  path: string;
}

/** What a data file of a collection is built from. */
export interface DataSource {
  plan: CollectionPlan;
  /** The types whose stored documents the file shows. */
  types: string[];
  /** The types whose delivered paths the file shows. */
  pages: string[];
  /** The file holds rich text, whose links lead to any delivered type. */
  linked: boolean;
  /** The fields that show files of the media library, of its own entries and of referenced ones. */
  media: MediaField[];
}

const SEGMENT = /^([^.[\]\s]+)(\[\])?$/;
const SORTABLE = new Set<FieldDefinition["type"]>(["text", "slug", "number", "boolean", "date", "enum"]);
const EQUAL_TO: Partial<Record<FieldDefinition["type"], "string" | "number" | "boolean">> = {
  text: "string",
  slug: "string",
  enum: "string",
  ref: "string",
  number: "number",
  date: "number",
  boolean: "boolean",
};

interface Segment {
  name: string;
  list: boolean;
}

function segmentsOf(path: string): Segment[] | null {
  const out: Segment[] = [];
  for (const part of path.split(".")) {
    const match = SEGMENT.exec(part);
    if (match?.[1] === undefined) return null;
    out.push({ name: match[1], list: match[2] !== undefined });
  }
  return out;
}

const mediaIn = (plan: CollectionPlan, fields: readonly FieldPlan[], under: string): MediaField[] =>
  fields.flatMap((field) =>
    field.kind === "media" ? [{ plan, field: field.name, path: `${under}${field.name}` }] : [],
  );
const textOf = (segments: readonly Segment[]): string =>
  segments.map((s) => `${s.name}${s.list ? "[]" : ""}`).join(".");
const pathOf = (field: NamedField): string => (typeof field === "string" ? field : field.whole);
const isWhole = (field: NamedField): boolean => typeof field !== "string";

function covers(field: NamedField, path: string, whole: boolean): boolean {
  if (isWhole(field))
    return path === pathOf(field) || path.startsWith(`${pathOf(field)}.`) || path.startsWith(`${pathOf(field)}[]`);
  return !whole && field === path;
}

function addTo(cut: JsonCut, segments: readonly Segment[], whole: boolean): string | null {
  const [next, ...rest] = segments;
  if (next === undefined)
    return cut.whole || cut.members !== null
      ? `names ${JSON.stringify(cut.path)} both as a value and by its members`
      : `names ${JSON.stringify(cut.path)} twice`;
  if (cut.whole || cut.members === null) return `names ${JSON.stringify(cut.path)} both as a value and by its members`;
  const known = cut.members.get(next.name);
  const path = `${cut.path}.${textOf([next])}`;
  if (known === undefined) {
    cut.members.set(next.name, cutOf(path, next.list, rest, whole));
    return null;
  }
  if (known.list !== next.list)
    return `names ${JSON.stringify(known.path)} and ${JSON.stringify(path)}; it is a list or it is not`;
  return addTo(known, rest, whole);
}

function cutOf(path: string, list: boolean, rest: readonly Segment[], whole: boolean): JsonCut {
  const [next, ...further] = rest;
  if (next === undefined) return { path, list, whole, members: null };
  return {
    path,
    list,
    whole: false,
    members: new Map([[next.name, cutOf(`${path}.${textOf([next])}`, next.list, further, whole)]]),
  };
}

/** The part of a stored json value that `cut` names. A value that holds more than a plain value where a plain one is named is left out and told to `unnamed`. */
export function cutJson(cut: JsonCut, value: unknown, unnamed: (path: string) => void): DataValue {
  const one = (stored: unknown): DataValue | undefined => {
    if (cut.whole) return plainCopy(stored);
    if (cut.members === null) {
      if (typeof stored !== "object" || stored === null) return plainCopy(stored);
      unnamed(cut.path);
      return undefined;
    }
    if (!isRecord(stored)) return undefined;
    return Object.fromEntries(
      [...cut.members].map(([name, member]) => [
        name,
        cutJson(member, Object.hasOwn(stored, name) ? stored[name] : null, unnamed),
      ]),
    );
  };
  if (!cut.list) return one(value) ?? null;
  if (!Array.isArray(value)) return null;
  return value.flatMap((entry) => {
    const kept = one(entry);
    return kept === undefined ? [] : [kept];
  });
}

/** A stored value as JSON carries it. */
export function plainCopy(value: unknown): DataValue {
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(plainCopy);
  if (isRecord(value))
    return Object.fromEntries(Object.entries(value).map(([name, member]) => [name, plainCopy(member)]));
  return null;
}

/** The plan of every collection `config.data` lists. Throws one error that names every collection and field it refuses. */
export function planData(config: Pick<Config, "data" | "types">, model: ContentModel): Map<string, DataSource> {
  const { collections } = config.data;
  const problems: string[] = [];
  const typeOf = (type: string): TypeDefinition | undefined =>
    Object.hasOwn(model.types, type) ? model.types[type] : undefined;
  const definitionOf = (type: string, name: string): FieldDefinition | undefined => {
    const fields = typeOf(type)?.fields;
    const raw = fields !== undefined && Object.hasOwn(fields, name) ? fields[name] : undefined;
    return raw === undefined ? undefined : contentFieldDefinition(raw);
  };
  const pageConfig = (type: string): Config["types"][string] | undefined =>
    Object.hasOwn(config.types, type) ? config.types[type] : undefined;
  const collectionConfig = (type: string): CollectionConfig | undefined =>
    Object.hasOwn(collections, type) ? collections[type] : undefined;
  const localizedOf = (type: string): Array<[string, FieldDefinition]> =>
    Object.entries(typeOf(type)?.fields ?? {})
      .map(([name, raw]): [string, FieldDefinition] => [name, contentFieldDefinition(raw)])
      .filter(([, def]) => def.localized === true);

  const plans = new Map<string, CollectionPlan>();
  const planOf = (type: string): CollectionPlan => {
    const known = plans.get(type);
    if (known !== undefined) return known;
    const own = collectionConfig(type);
    const page = pageConfig(type);
    const localized = localizedOf(type);
    const plan: CollectionPlan = {
      type,
      filter: { ...own?.liveWhen, ...(page === undefined ? {} : { [page.statusField]: page.publishedValue }) },
      fields: [],
      sort: (own?.sort ?? []).map((entry) =>
        entry.startsWith("-") ? { name: entry.slice(1), descending: true } : { name: entry, descending: false },
      ),
      itemsPerFile: own?.itemsPerFile ?? null,
      fallback: own?.fallback ?? false,
      page: page !== undefined,
      localized: new Set(localized.map(([name]) => name)),
      required: own === undefined ? [] : localized.filter(([, def]) => def.required === true).map(([name]) => name),
    };
    plans.set(type, plan);
    return plan;
  };

  const decides = (type: string, name: string): boolean => {
    const own = collectionConfig(type);
    return (
      (own !== undefined && Object.hasOwn(own.liveWhen, name)) ||
      pageConfig(type)?.statusField === name ||
      typeOf(type)?.completeWhen?.field === name
    );
  };

  const planFields = (
    type: string,
    named: readonly NamedField[],
    refuse: (path: string, why: string) => void,
    asked: (path: string) => string,
    nested: boolean,
  ): FieldPlan[] => {
    const plans = new Map<string, FieldPlan>();
    const related = new Map<string, NamedField[]>();
    for (const field of named) {
      const path = pathOf(field);
      const whole = isWhole(field);
      const refused = (why: string): void => refuse(asked(path), why);
      const segments = segmentsOf(path);
      const [first, ...rest] = segments ?? [];
      if (first === undefined) {
        refused("is no field path, such as name, department.name or openingHours[].day");
        continue;
      }
      if (first.name === "id" && path === "id") {
        refused("is always written, so it is not named");
        continue;
      }
      const def = definitionOf(type, first.name);
      if (def === undefined) {
        refused(`does not exist: ${type} has no field ${JSON.stringify(first.name)}`);
        continue;
      }
      if (decides(type, first.name)) {
        refused("decides whether an entry is public, so it is never written");
        continue;
      }
      const known = plans.get(first.name);
      if (def.type === "json") {
        if (pageConfig(type)?.omitHiddenBlocks?.includes(first.name) === true) {
          refused("holds blocks, which a data file does not carry; name a field of its own for the text");
          continue;
        }
        if (!whole && !first.list && rest.length === 0) {
          refused(
            `is a json field, which may hold more than you mean: name its members (${path}.day, ${path}[].day in a list), ${path}[] for a list of plain values, or { whole: ${JSON.stringify(path)} } to publish everything in it, now and later`,
          );
          continue;
        }
        if (known?.kind !== "json")
          plans.set(first.name, {
            kind: "json",
            name: first.name,
            cut: cutOf(textOf([first]), first.list, rest, whole),
          });
        else if (known.cut.list !== first.list)
          refused(`is written another way than ${JSON.stringify(known.cut.path)}; it is a list or it is not`);
        else {
          const clash = addTo(known.cut, rest, whole);
          if (clash !== null) refused(clash);
        }
        continue;
      }
      if (whole && (def.type !== "ref" || rest.length === 0)) {
        refused("is no json field, so there is nothing in it to mark as whole");
        continue;
      }
      if (first.list) {
        refused(`is no list; write ${JSON.stringify(textOf([{ ...first, list: false }, ...rest]))}`);
        continue;
      }
      if (def.type !== "ref") {
        if (rest.length > 0) refused(`names a member, but ${JSON.stringify(first.name)} is a ${def.type} field`);
        else if (known !== undefined) refused("is named twice");
        else plans.set(first.name, { kind: def.type === "richtext" ? "richtext" : "value", name: first.name });
        continue;
      }
      const target = def.to ?? "";
      if (target === MEDIA_TYPE && typeOf(target) === undefined) {
        if (rest.length > 0)
          refused(
            `names a member of a file in the media library, which is written as one object; name ${JSON.stringify(asked(first.name))}`,
          );
        else if (known !== undefined) refused("is named twice");
        else plans.set(first.name, { kind: "media", name: first.name });
        continue;
      }
      if (nested) {
        refused("is a reference of a referenced entry; only one level is written");
        continue;
      }
      if (typeOf(target) === undefined) {
        refused(`refers to ${JSON.stringify(target)}, which is no content`);
        continue;
      }
      const own = collectionConfig(target);
      if (own === undefined && pageConfig(target) === undefined) {
        refused(
          `refers to ${JSON.stringify(target)}, which is not in data.collections; list it there with the fields that are public`,
        );
        continue;
      }
      const relation: FieldPlan = known ?? { kind: "relation", name: first.name, target: planOf(target), fields: [] };
      plans.set(first.name, relation);
      if (rest.length === 0) {
        if ((related.get(first.name) ?? []).some((other) => other === "")) refused("is named twice");
        related.set(first.name, [...(related.get(first.name) ?? []), ""]);
        continue;
      }
      const inner = textOf(rest);
      if (own?.fields.some((theirs) => covers(theirs, inner, whole)) !== true) {
        refused(
          own === undefined
            ? `names a field of ${JSON.stringify(target)}, which is not in data.collections; list it there with the fields that are public`
            : `names a field that data.collections.${target}.fields does not name`,
        );
        continue;
      }
      related.set(first.name, [...(related.get(first.name) ?? []), whole ? { whole: inner } : inner]);
    }
    for (const [name, inner] of related) {
      const relation = plans.get(name);
      if (relation?.kind === "relation")
        relation.fields = planFields(
          relation.target.type,
          inner.filter((path) => path !== ""),
          refuse,
          (path) => asked(`${name}.${path}`),
          true,
        );
    }
    return [...plans.values()];
  };

  const sources = new Map<string, DataSource>();
  for (const [type, own] of Object.entries(collections)) {
    const at = `data.collections.${type}`;
    if (typeOf(type) === undefined) {
      problems.push(`${at}: the content model has no type ${JSON.stringify(type)}`);
      continue;
    }
    const page = pageConfig(type);
    for (const [name, value] of Object.entries(own.liveWhen)) {
      const def = definitionOf(type, name);
      const expected = def === undefined ? undefined : EQUAL_TO[def.type];
      if (def === undefined) problems.push(`${at}.liveWhen: ${type} has no field ${JSON.stringify(name)}`);
      else if (expected === undefined)
        problems.push(
          `${at}.liveWhen: ${JSON.stringify(name)} is a ${def.type} field, which has no value to compare with`,
        );
      else if (typeof value !== expected)
        problems.push(
          `${at}.liveWhen: ${JSON.stringify(name)} is a ${def.type} field, so its value is a ${expected}, not ${JSON.stringify(value)}`,
        );
      else if (def.type === "enum" && !(def.options ?? []).some((option) => option === value))
        problems.push(
          `${at}.liveWhen: ${JSON.stringify(name)} has no option ${JSON.stringify(value)}, only ${(def.options ?? []).join(", ")}`,
        );
      else if (page?.statusField === name && page.publishedValue !== value)
        problems.push(
          `${at}.liveWhen: a page of ${type} is delivered when ${JSON.stringify(name)} is ${JSON.stringify(page.publishedValue)}, not ${JSON.stringify(value)}`,
        );
    }
    const plan = planOf(type);
    for (const { name } of plan.sort) {
      const def = definitionOf(type, name);
      if (def === undefined) problems.push(`${at}.sort: ${type} has no field ${JSON.stringify(name)}`);
      else if (!SORTABLE.has(def.type))
        problems.push(`${at}.sort: ${JSON.stringify(name)} is a ${def.type} field, which has no order`);
    }
    if (new Set(plan.sort.map(({ name }) => name)).size < plan.sort.length)
      problems.push(`${at}.sort names a field twice`);
    plan.fields = planFields(
      type,
      own.fields,
      (path, why) => problems.push(`${at}.fields: ${JSON.stringify(path)} ${why}`),
      (path) => path,
      false,
    );
    const relations = plan.fields.flatMap((field) => (field.kind === "relation" ? [field] : []));
    sources.set(type, {
      plan,
      types: [...new Set([type, ...relations.map((field) => field.target.type)])],
      pages: [
        ...new Set(
          [plan, ...relations.map((field) => field.target)].filter((read) => read.page).map((read) => read.type),
        ),
      ],
      linked: [...plan.fields, ...relations.flatMap((field) => field.fields)].some(
        (field) => field.kind === "richtext",
      ),
      media: [
        ...mediaIn(plan, plan.fields, ""),
        ...relations.flatMap((field) => mediaIn(field.target, field.fields, `${field.name}.`)),
      ],
    });
  }
  if (problems.length > 0) throw new Error(`delivery/static: ${problems.join("; ")}`);
  return sources;
}
