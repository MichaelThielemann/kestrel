import type { Completeness } from "../completeness.ts";
import type { RequiredPlaces } from "../completeness.contract.test.ts";
import { isEmptyMember } from "../helpers/completeness.ts";
import { isRecord } from "../helpers/guards.ts";

export interface FakeCompletenessOptions {
  /** The most values a field may hold, itself included, before it counts as too large to look into. Default: no limit. */
  maxNodes?: number;
}

function sizeOf(value: unknown): number {
  if (typeof value !== "object" || value === null) return 1;
  return Object.values(value).reduce<number>((sum, child) => sum + sizeOf(child), 1);
}

function asksForPlaces({ required = [], members = {}, entries }: RequiredPlaces): boolean {
  return required.length > 0 || Object.values(members).some(asksForPlaces) || (entries !== undefined && asksForPlaces(entries));
}

const escaped = (name: string): string => name.replaceAll("~", "~0").replaceAll("/", "~1");

function emptyPlaces(places: RequiredPlaces, value: unknown, at: string): string[] {
  if (Array.isArray(value)) {
    const { entries } = places;
    return entries === undefined ? [] : value.flatMap((entry, index) => emptyPlaces(entries, entry, `${at}/${index}`));
  }
  if (!isRecord(value)) return [];
  const required = places.required ?? [];
  const names = [...Object.keys(value), ...required.filter((name) => !Object.hasOwn(value, name)).sort()];
  return names.flatMap((name) => {
    const path = `${at}/${escaped(name)}`;
    if (isEmptyMember(value, name)) return required.includes(name) ? [path] : [];
    const member = places.members !== undefined && Object.hasOwn(places.members, name) ? places.members[name] : undefined;
    return member === undefined ? [] : emptyPlaces(member, value[name], path);
  });
}

function replaceEmptyTexts(places: RequiredPlaces, value: unknown): unknown {
  if (Array.isArray(value)) {
    const { entries } = places;
    if (entries === undefined) return value;
    const replaced = value.map((entry: unknown) => replaceEmptyTexts(entries, entry));
    return replaced.some((entry, index) => entry !== value[index]) ? replaced : value;
  }
  if (!isRecord(value)) return value;
  const replaced = Object.entries(value).map(([name, member]): [string, unknown] => {
    if (member === "" && places.texts?.includes(name) === true) return [name, null];
    const inside = places.members !== undefined && Object.hasOwn(places.members, name) ? places.members[name] : undefined;
    return [name, inside === undefined ? member : replaceEmptyTexts(inside, member)];
  });
  return replaced.some(([name, member]) => member !== value[name]) ? Object.fromEntries(replaced) : value;
}

/** In-memory `completeness@1` for tests of packages that judge documents: it looks into exactly the given fields, `"<collection>.<field>"`, and knows as texts what `texts` names. */
export function createFakeCompleteness(fields: Readonly<Record<string, RequiredPlaces>>, options: FakeCompletenessOptions = {}): Completeness {
  const placesOf = (target: string): RequiredPlaces => {
    const places = Object.hasOwn(fields, target) ? fields[target] : undefined;
    if (places === undefined) throw new Error(`no required places known for "${target}"`);
    return places;
  };
  return {
    targets: () => Object.keys(fields),
    gaps(target, value, limit) {
      const places = placesOf(target);
      if (!Number.isInteger(limit) || limit < 0) throw new Error(`limit must be a whole number from 0, not ${limit}`);
      const tooLarge = options.maxNodes !== undefined && asksForPlaces(places) && sizeOf(value) > options.maxNodes;
      const paths = tooLarge ? [""] : emptyPlaces(places, value, "");
      return { paths: paths.slice(0, limit), total: paths.length };
    },
    withoutEmptyTexts(target, value) {
      const places = placesOf(target);
      return options.maxNodes !== undefined && sizeOf(value) > options.maxNodes ? value : replaceEmptyTexts(places, value);
    },
  };
}
