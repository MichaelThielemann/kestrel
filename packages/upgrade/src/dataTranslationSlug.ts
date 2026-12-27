import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { isErr } from "@michaelthielemann/kestrel/result";
import { isRecord } from "./guards.ts";
import type { DataContentModel, DataRoute } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const SLUG_PAGE = 500;
const SLUG_SHOWN = 20;

function present(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}

function matches(stored: unknown, expected: unknown): boolean {
  if (typeof expected === "boolean")
    return expected
      ? stored === true || stored === 1 || stored === "1" || stored === "true"
      : stored === false || stored === 0 || stored === "0" || stored === "false";
  const scalar = (value: unknown): string | undefined =>
    typeof value === "string" || typeof value === "number" ? String(value) : undefined;
  return scalar(stored) !== undefined && scalar(stored) === scalar(expected);
}

interface SlugHit {
  id: string;
  locale: string;
  copyable: string | null;
}

interface SegmentHit {
  id: string;
  locale: string;
  below: string;
}

interface RoutedRows {
  typeName: string;
  route: DataRoute;
  fields: Record<string, { localized?: boolean }>;
  rows: Map<string, Document>;
}

function columnOf(fields: Record<string, { localized?: boolean }>, field: string, locale: string): string {
  return fields[field]?.localized === true ? localizedColumn(field, locale) : field;
}

async function readRouted(
  db: Persistence,
  typeName: string,
  fields: Record<string, { localized?: boolean }>,
  route: DataRoute,
  locales: readonly string[],
): Promise<Map<string, Document>> {
  const columns: Record<string, "string"> = {};
  const wanted = [
    ...Object.keys(fields).filter((field) => fields[field]?.localized === true),
    route.slugField ?? "slug",
    ...Object.keys(route.liveWhen ?? {}),
  ];
  for (const locale of locales) for (const field of wanted) columns[columnOf(fields, field, locale)] = "string";
  if (route.parentField !== undefined) columns[route.parentField] = "string";
  const rows = new Map<string, Document>();
  try {
    if (isErr(await db.ensureCollection(typeName, columns))) return rows;
  } catch {
    return rows;
  }
  for (let offset = 0; ; offset += SLUG_PAGE) {
    const page = await db.findMany<Document>(typeName, {}, { sort: { id: "asc" }, limit: SLUG_PAGE, offset });
    if (isErr(page)) return rows;
    for (const row of page.value.items) rows.set(row.id, row);
    if (page.value.items.length < SLUG_PAGE) return rows;
  }
}

async function mountAssignments(db: Persistence, mounts: DataContentModel["mounts"]): Promise<Record<string, string>> {
  if (mounts === undefined) return {};
  try {
    if (isErr(await db.ensureCollection(mounts.type, { [mounts.field]: "json" }))) return {};
    const page = await db.findMany<Document>(mounts.type, {}, { limit: 1 });
    const value = isErr(page) ? undefined : page.value.items[0]?.[mounts.field];
    return isRecord(value)
      ? Object.fromEntries(
          Object.entries(value).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
          ),
        )
      : {};
  } catch {
    return {};
  }
}

function listed<T>(items: readonly T[], text: (item: T) => string): string {
  return `${items.slice(0, SLUG_SHOWN).map(text).join(", ")}${items.length > SLUG_SHOWN ? `, and ${items.length - SLUG_SHOWN} more` : ""}`;
}

/** `data/translation-slug`: the routed documents published in a locale without a slug of their own there, and those published below a page without one. */
export async function translationSlugFindings(
  db: Persistence,
  model: DataContentModel | undefined,
): Promise<Finding[]> {
  const locales = model?.locales ?? [];
  if (model?.routes === undefined || locales.length === 0) return [];
  const defaultLocale = model.defaultLocale ?? locales[0] ?? "";
  const routed: RoutedRows[] = [];
  for (const [typeName, route] of Object.entries(model.routes)) {
    const type = model.types[typeName];
    if (type === undefined) continue;
    routed.push({
      typeName,
      route,
      fields: type.fields,
      rows: await readRouted(db, typeName, type.fields, route, locales),
    });
  }
  const mounted = await mountAssignments(db, model.mounts);
  const mountTarget = routed.find((r) => r.typeName === (model.mounts?.target ?? "pages"));
  const findings: Finding[] = [];
  for (const { typeName, route, fields, rows } of routed) {
    const slugField = route.slugField ?? "slug";
    const localized = Object.keys(fields).filter((field) => fields[field]?.localized === true);
    const live = (row: Document, locale: string): boolean =>
      Object.entries(route.liveWhen ?? {}).every(([field, expected]) =>
        matches(row[columnOf(fields, field, locale)], expected),
      );
    const own = (row: Document | undefined, locale: string, of = fields, slug = slugField): boolean =>
      row !== undefined && present(row[columnOf(of, slug, locale)]);
    const missingAbove = (row: Document, locale: string): string | undefined => {
      let at: Document | undefined = row;
      for (let depth = 0; at !== undefined && depth < 64; depth++) {
        const parentId: unknown = route.parentField === undefined ? undefined : at[route.parentField];
        if (typeof parentId === "string" && parentId !== "") {
          const parent = rows.get(parentId);
          if (!own(parent, locale)) return `${typeName}/${parentId}`;
          at = parent;
          continue;
        }
        const page = at === row && route.mount === true ? mounted[typeName] : undefined;
        if (page !== undefined && mountTarget !== undefined) {
          const holder = mountTarget.rows.get(page);
          if (!own(holder, locale, mountTarget.fields, mountTarget.route.slugField ?? "slug"))
            return `${mountTarget.typeName}/${page}`;
        }
        return undefined;
      }
      return undefined;
    };
    const slugHits: SlugHit[] = [];
    const segmentHits: SegmentHit[] = [];
    for (const row of rows.values()) {
      const source = row[columnOf(fields, slugField, defaultLocale)];
      const copyable = live(row, defaultLocale) && typeof source === "string" && source !== "" ? source : null;
      for (const locale of locales) {
        if (!live(row, locale)) continue;
        if (!own(row, locale)) {
          if (
            fields[slugField]?.localized === true &&
            locale !== defaultLocale &&
            localized.some((field) => present(row[columnOf(fields, field, locale)]))
          )
            slugHits.push({ id: row.id, locale, copyable });
          continue;
        }
        const below = missingAbove(row, locale);
        if (below !== undefined) segmentHits.push({ id: row.id, locale, below });
      }
    }
    const name = (hit: { id: string; locale: string }): string => `${hit.id} (${hit.locale})`;
    if (slugHits.length > 0) {
      const copyable = slugHits.filter((hit) => hit.copyable !== null);
      const manual = slugHits.filter((hit) => hit.copyable === null);
      const parts = [
        ...(copyable.length === 0
          ? []
          : [
              `the default locale is published, so its slug is public already and can be copied: ${listed(copyable, (hit) => `${name(hit)}: "${hit.copyable ?? ""}"`)}`,
            ]),
        ...(manual.length === 0
          ? []
          : [`the default locale is not published, so give each a new slug or withdraw it: ${listed(manual, name)}`]),
      ];
      findings.push({
        id: `data/translation-slug:${typeName}`,
        rule: "data/translation-slug",
        severity: "error",
        tier: "data",
        where: { path: typeName },
        message: `${slugHits.length} translation(s) of "${typeName}" are published without a slug of their own, so 6.0.0 serves none of them and refuses to save them published: ${listed(slugHits, name)}`,
        suggestion: `set a slug in that locale or withdraw the translation; ${parts.join("; ")}`,
        fix: { kind: "manual" },
        docs: upgradingDocs("data-translation-slug"),
      });
    }
    if (segmentHits.length > 0) {
      findings.push({
        id: `data/translation-slug:${typeName}:below`,
        rule: "data/translation-slug",
        severity: "error",
        tier: "data",
        where: { path: typeName },
        message: `${segmentHits.length} document(s) of "${typeName}" are published below a page without a slug in their locale, so 6.0.0 gives them no path there: ${listed(segmentHits, (hit) => `${name(hit)} below ${hit.below}`)}`,
        suggestion: "give the page above a slug in that locale, or withdraw the documents below it in that locale",
        fix: { kind: "manual" },
        docs: upgradingDocs("data-translation-slug"),
      });
    }
  }
  return findings;
}
