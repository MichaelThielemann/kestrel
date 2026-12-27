import type {
  Document,
  Persistence,
  PersistenceError,
  Schema,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import { ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { isErr } from "@michaelthielemann/kestrel/result";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { errorText, isRecord } from "./guards.ts";
import type { DataContentModel, DataContentType, DataRoute } from "./plugin.ts";
import type { Finding, Severity } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const PAGE = 500;
const SHOWN = 20;

interface Hit {
  id: string;
  locale: string;
  fields: string[];
}

interface Source {
  fields: string[];
  hidden: boolean;
}

function shows(value: unknown): boolean {
  if (value === null || value === undefined || value === "" || value === false) return false;
  if (Array.isArray(value)) return value.some(shows);
  return isRecord(value) ? Object.values(value).some(shows) : true;
}

function parsed(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  try {
    return boundaryCast<unknown>(JSON.parse(value), "json");
  } catch {
    return value;
  }
}

function deliveredPages(delivery: unknown): Record<string, DataRoute> {
  if (!isRecord(delivery) || !isRecord(delivery.types) || delivery.fallback === true) return {};
  return Object.fromEntries(
    Object.entries(delivery.types).map(([name, options]): [string, DataRoute] => {
      const { slugField, statusField = "status", publishedValue = "published" } = isRecord(options) ? options : {};
      return [
        name,
        {
          ...(typeof slugField === "string" ? { slugField } : {}),
          liveWhen: { [String(statusField)]: publishedValue },
        },
      ];
    }),
  );
}

async function hitsOf(
  db: Persistence,
  typeName: string,
  { fields }: DataContentType,
  route: DataRoute,
  locales: readonly string[],
  defaultLocale: string,
  seoField: string,
): Promise<Result<{ hidden: Hit[]; empty: Hit[] }, PersistenceError | KestrelError>> {
  const columnOf = (field: string, locale: string): string =>
    fields[field]?.localized === true ? localizedColumn(field, locale) : field;
  const slugField = route.slugField ?? "slug";
  const liveWhen = Object.entries(route.liveWhen ?? {});
  const localized = Object.keys(fields).filter((field) => fields[field]?.localized === true);
  const columns: Record<string, Schema[string]> = {};
  for (const locale of locales) {
    for (const field of [...localized, slugField])
      columns[columnOf(field, locale)] = fields[field]?.type === "boolean" ? "boolean" : "string";
    for (const [field, value] of liveWhen)
      columns[columnOf(field, locale)] = fields[field]?.type ?? (typeof value === "boolean" ? "boolean" : "string");
  }
  const found: { hidden: Hit[]; empty: Hit[] } = { hidden: [], empty: [] };
  const ensured = await db.ensureCollection(typeName, columns);
  if (isErr(ensured)) return ensured;
  const eachLive = (locale: string, visit: (row: Document) => void) =>
    eachPage<Document>(
      db,
      typeName,
      {
        filter: boundaryCast<Filter>(
          Object.fromEntries(liveWhen.map(([field, value]) => [columnOf(field, locale), value])),
          "host",
        ),
        pageSize: PAGE,
      },
      (rows) => {
        rows.forEach(visit);
        return ok();
      },
    );
  const sources = new Map<string, Source>();
  const read = await eachLive(defaultLocale, (row) => {
    const valueOf = (field: string): unknown => parsed(row[columnOf(field, defaultLocale)]);
    const seo = fields[seoField]?.localized === true ? valueOf(seoField) : undefined;
    sources.set(row.id, {
      fields: localized.filter((field) => shows(valueOf(field))),
      hidden: isRecord(seo) && seo.noindex === true,
    });
  });
  if (isErr(read)) return read;
  for (const locale of locales) {
    if (locale === defaultLocale) continue;
    const translated = await eachLive(locale, (row) => {
      const source = sources.get(row.id);
      const isStored = localized.some((field) => shows(parsed(row[columnOf(field, locale)])));
      if (source === undefined || !isStored || !shows(row[columnOf(slugField, locale)])) return;
      const empty = source.fields.filter((field) => (row[columnOf(field, locale)] ?? null) === null);
      const isHidden = source.hidden && empty.includes(seoField);
      if (isHidden) found.hidden.push({ id: row.id, locale, fields: [seoField] });
      const others = isHidden ? empty.filter((field) => field !== seoField) : empty;
      if (others.length > 0) found.empty.push({ id: row.id, locale, fields: others });
    });
    if (isErr(translated)) return translated;
  }
  return ok(found);
}

function notRun(type: string, cause: string): Finding {
  return {
    ...finding(
      "data/inherited-noindex",
      "error",
      type,
      `the published entries of "${type}" could not be read (${cause}), so data/inherited-noindex and data/inherited-values did not run for this type`,
      "remove the cause, then run data again on a new copy of the database",
    ),
    id: `data/inherited-noindex:${type}:not-run`,
  };
}

const nameOf = ({ id, locale }: Hit): string => `${id} (${locale})`;

function listed(hits: readonly Hit[], text: (hit: Hit) => string): string {
  return `${hits.slice(0, SHOWN).map(text).join("; ")}${hits.length > SHOWN ? `; and ${hits.length - SHOWN} more` : ""}`;
}

function finding(rule: string, severity: Severity, type: string, message: string, suggestion: string): Finding {
  return {
    id: `${rule}:${type}`,
    rule,
    severity,
    tier: "data",
    where: { path: type },
    message,
    suggestion,
    fix: { kind: "none" },
    docs: upgradingDocs(rule.replace("/", "-")),
  };
}

/**
 * `data/inherited-noindex` and `data/inherited-values`: the published translations with a localized field that holds `null`
 * while the published default language fills it with more than an empty text, list or object or `false`. 6.x shows the value
 * of the default language there; 7.0 shows what is stored in the page's own language. A translation without SEO details of its
 * own under a default language with `noindex: true` is reported by the first rule, since search engines get it from 7.0 on.
 * A type whose entries cannot be read is an error of the first rule. The pages are the types `delivery-static` delivers, none while its `fallback` is `true`, or, where a host plugin gives the
 * content model (`isHosted`), the types of its `routes`.
 */
export async function inheritedValueFindings(
  db: Persistence,
  model: DataContentModel | undefined,
  delivery: unknown,
  isHosted: boolean,
): Promise<Finding[]> {
  const locales = model?.locales ?? [];
  const defaultLocale = model?.defaultLocale ?? locales[0];
  if (model === undefined || defaultLocale === undefined || locales.length < 2) return [];
  const llms = isRecord(delivery) && isRecord(delivery.llms) ? delivery.llms : {};
  const seoField = typeof llms.seoField === "string" ? llms.seoField : "seo";
  const findings: Finding[] = [];
  for (const [type, route] of Object.entries(isHosted ? (model.routes ?? {}) : deliveredPages(delivery))) {
    const declared = model.types[type];
    if (declared === undefined) continue;
    let hits: Awaited<ReturnType<typeof hitsOf>>;
    try {
      hits = await hitsOf(db, type, declared, route, locales, defaultLocale, seoField);
    } catch (thrown) {
      findings.push(notRun(type, errorText(thrown)));
      continue;
    }
    if (isErr(hits)) {
      findings.push(notRun(type, hits.error.message));
      continue;
    }
    const { hidden, empty } = hits.value;
    if (hidden.length > 0) {
      findings.push(
        finding(
          "data/inherited-noindex",
          "warning",
          type,
          `${hidden.length} published translation(s) of "${type}" have no "${seoField}" of their own, while the default language "${defaultLocale}" hides the page from search engines: ${hidden.map(nameOf).join("; ")}; 6.x hides them as well, and from 7.0 on search engines, sitemap.xml and llms.txt get them`,
          `hide each translation that is to stay hidden from search engines (noindex in "${seoField}" of that language) and save it before the update`,
        ),
      );
    }
    if (empty.length > 0) {
      findings.push(
        finding(
          "data/inherited-values",
          "info",
          type,
          `${empty.length} published translation(s) of "${type}" have fields without a value that the default language "${defaultLocale}" fills: ${listed(empty, (hit) => `${nameOf(hit)}: ${hit.fields.join(", ")}`)}; 6.x shows the value of "${defaultLocale}" there, and from 7.0 on the page shows none`,
          "fill the fields in the translation, before the update for a page without a gap, or leave them empty on purpose; nothing is copied",
        ),
      );
    }
  }
  return findings;
}
