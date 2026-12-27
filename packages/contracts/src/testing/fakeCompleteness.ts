import type { Completeness, Declared, Undeclared, UndeclaredPart } from "../completeness.ts";
import type { RequiredPlaces } from "../completeness.contract.test.ts";
import { HIDDEN_BLOCK_KEY, isHiddenBlock } from "../helpers/blocks.ts";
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

function asksForPlaces({ required = [], members = {}, entries, kinds = {} }: RequiredPlaces): boolean {
  return (
    required.length > 0 ||
    Object.values(members).some(asksForPlaces) ||
    Object.values(kinds).some(asksForPlaces) ||
    (entries !== undefined && asksForPlaces(entries))
  );
}

const GONE = Symbol("a part of a kind the field does not have");

function kindOf(places: RequiredPlaces, value: Readonly<Record<string, unknown>>): RequiredPlaces | typeof GONE {
  if (places.kinds === undefined || typeof value.type !== "string") return places;
  return Object.hasOwn(places.kinds, value.type) ? (places.kinds[value.type] ?? GONE) : GONE;
}

function declaredPart(places: RequiredPlaces, value: unknown): unknown {
  if (Array.isArray(value)) {
    const { entries } = places;
    if (entries === undefined) return value;
    const kept = value.map((entry: unknown) => declaredPart(entries, entry));
    return kept.some((entry, index) => entry !== value[index]) ? kept.filter((entry) => entry !== GONE) : value;
  }
  if (!isRecord(value)) return value;
  const kind = kindOf(places, value);
  if (
    kind === GONE ||
    (kind.known?.includes(HIDDEN_BLOCK_KEY) === false && isHiddenBlock(value) && typeof value.type === "string")
  )
    return GONE;
  const members = Object.entries(value).flatMap(([name, member]): [string, unknown][] => {
    if (kind.known?.includes(name) === false) return [];
    const inside = kind.members !== undefined && Object.hasOwn(kind.members, name) ? kind.members[name] : undefined;
    const kept = inside === undefined ? member : declaredPart(inside, member);
    return kept === GONE ? [] : [[name, kept]];
  });
  return members.length < Object.keys(value).length || members.some(([name, member]) => member !== value[name])
    ? Object.fromEntries(members)
    : value;
}

interface FoundPart extends UndeclaredPart {
  isHiddenMark: boolean;
}

function undeclaredParts(places: RequiredPlaces, value: unknown, path = ""): FoundPart[] {
  if (Array.isArray(value)) {
    const { entries } = places;
    return entries === undefined
      ? []
      : value.flatMap((entry: unknown, index) => undeclaredParts(entries, entry, `${path}/${index}`));
  }
  if (!isRecord(value)) return [];
  const kind = kindOf(places, value);
  if (kind === GONE) return [{ path, kind: "type", name: String(value.type), isHiddenMark: false }];
  return Object.entries(value).flatMap(([name, member]) => {
    const at = `${path}/${escaped(name)}`;
    if (kind.known?.includes(name) === false)
      return [
        {
          path: at,
          kind: "member" as const,
          name,
          isHiddenMark: name === HIDDEN_BLOCK_KEY && isHiddenBlock(value) && typeof value.type === "string",
        },
      ];
    const inside = kind.members !== undefined && Object.hasOwn(kind.members, name) ? kind.members[name] : undefined;
    return inside === undefined ? [] : undeclaredParts(inside, member, at);
  });
}

const escaped = (name: string): string => name.replaceAll("~", "~0").replaceAll("/", "~1");

function emptyPlaces(places: RequiredPlaces, value: unknown, at: string): string[] {
  if (Array.isArray(value)) {
    const { entries } = places;
    return entries === undefined ? [] : value.flatMap((entry, index) => emptyPlaces(entries, entry, `${at}/${index}`));
  }
  if (!isRecord(value)) return [];
  const kind = kindOf(places, value);
  if (kind === GONE) return [];
  const required = kind.required ?? [];
  const names = [...Object.keys(value), ...required.filter((name) => !Object.hasOwn(value, name)).sort()];
  return names.flatMap((name) => {
    const path = `${at}/${escaped(name)}`;
    if (isEmptyMember(value, name)) return required.includes(name) ? [path] : [];
    const member = kind.members !== undefined && Object.hasOwn(kind.members, name) ? kind.members[name] : undefined;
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
    const inside =
      places.members !== undefined && Object.hasOwn(places.members, name) ? places.members[name] : undefined;
    return [name, inside === undefined ? member : replaceEmptyTexts(inside, member)];
  });
  return replaced.some(([name, member]) => member !== value[name]) ? Object.fromEntries(replaced) : value;
}

/** In-memory `completeness@1` for tests of packages that judge documents: it looks into exactly the given fields, `"<collection>.<field>"`, and knows as texts what `texts` names. */
export function createFakeCompleteness(
  fields: Readonly<Record<string, RequiredPlaces>>,
  options: FakeCompletenessOptions = {},
): Completeness {
  const placesOf = (target: string): RequiredPlaces => {
    const places = Object.hasOwn(fields, target) ? fields[target] : undefined;
    if (places === undefined) throw new Error(`no required places known for "${target}"`);
    return places;
  };
  const tooLarge = { unread: { cause: `holds more than ${options.maxNodes ?? Infinity} values`, fix: "shorten it" } };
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
      return options.maxNodes !== undefined && sizeOf(value) > options.maxNodes
        ? value
        : replaceEmptyTexts(places, value);
    },
    withoutUndeclared(target, value): Declared {
      const places = placesOf(target);
      if (options.maxNodes !== undefined && sizeOf(value) > options.maxNodes) return tooLarge;
      const kept = declaredPart(places, value);
      return { value: kept === GONE ? null : kept };
    },
    undeclared(target, value, limit): Undeclared {
      const places = placesOf(target);
      if (!Number.isInteger(limit) || limit < 0) throw new Error(`limit must be a whole number from 0, not ${limit}`);
      if (options.maxNodes !== undefined && sizeOf(value) > options.maxNodes) return tooLarge;
      const found = undeclaredParts(places, value);
      return {
        places: found.slice(0, limit).map(({ path, kind, name }) => ({ path, kind, name })),
        total: found.length,
        unhidden: found.filter(({ isHiddenMark }) => isHiddenMark).length,
      };
    },
  };
}
