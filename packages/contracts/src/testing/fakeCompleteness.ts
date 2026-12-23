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

/** In-memory `completeness@1` for tests of packages that judge documents: it looks into exactly the given fields, `"<collection>.<field>"`. */
export function createFakeCompleteness(fields: Readonly<Record<string, RequiredPlaces>>, options: FakeCompletenessOptions = {}): Completeness {
  return {
    targets: () => Object.keys(fields),
    gaps(target, value, limit) {
      const places = Object.hasOwn(fields, target) ? fields[target] : undefined;
      if (places === undefined) throw new Error(`no required places known for "${target}"`);
      if (!Number.isInteger(limit) || limit < 0) throw new Error(`limit must be a whole number from 0, not ${limit}`);
      const tooLarge = options.maxNodes !== undefined && asksForPlaces(places) && sizeOf(value) > options.maxNodes;
      const paths = tooLarge ? [""] : emptyPlaces(places, value, "");
      return { paths: paths.slice(0, limit), total: paths.length };
    },
  };
}
