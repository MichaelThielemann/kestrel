import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { existingColumns } from "./dataColumns.ts";
import { isRecord } from "./guards.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const STATUS_TABLE = "delivery_publish_status";
const SHOWN = 10;

interface Group {
  type: string;
  locale: string;
  count: number;
}

function placeholders(values: readonly string[]): string {
  return values.map(() => "?").join(", ");
}

function outsideGroups(file: string, types: readonly string[], locales: readonly string[] | undefined): Group[] {
  const columns = existingColumns(file, STATUS_TABLE);
  if (columns === undefined || !["type", "locale", "state"].every((column) => columns.has(column))) return [];
  const outside = [
    `type NOT IN (${placeholders(types)})`,
    ...(locales === undefined ? [] : [`locale NOT IN (${placeholders(locales)})`]),
  ];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT type, locale, COUNT(*) AS count FROM ${STATUS_TABLE} WHERE state <> 'deleted' AND (${outside.join(" OR ")}) GROUP BY type, locale ORDER BY type, locale`,
      )
      .all(...types, ...(locales ?? []));
    return boundaryCast<Array<{ type: string; locale: string | null; count: number }>>(rows, "host").map((row) => ({
      type: row.type,
      locale: row.locale ?? "",
      count: row.count,
    }));
  } finally {
    db.close();
  }
}

/**
 * `data/undelivered-outputs`: the status rows of `delivery-static` that are not `deleted` and whose type is not a key of
 * the configured `types` or whose locale is not one of the content model's `locales` (a model without locales delivers
 * the locale `""`). From 7.0 the first `delivery.resumeStale` unpublishes them and removes their files. Without a content
 * model only the types are compared. One finding names the count per type and locale. `config` is the project's
 * `delivery-static` config, `undefined` without the module.
 */
export function undeliveredOutputFindings(
  file: string,
  config: unknown,
  model: DataContentModel | undefined,
): Finding[] {
  if (!isRecord(config) || !isRecord(config.types)) return [];
  const types = Object.keys(config.types);
  const locales =
    model === undefined ? undefined : (model.locales ?? []).length > 0 ? [...(model.locales ?? [])] : [""];
  const groups = outsideGroups(file, types, locales);
  if (groups.length === 0) return [];
  const total = groups.reduce((sum, group) => sum + group.count, 0);
  const shown = groups
    .slice(0, SHOWN)
    .map((group) => `${group.type}${group.locale === "" ? "" : ` in locale ${group.locale}`}: ${group.count}`);
  return [
    {
      id: "data/undelivered-outputs",
      rule: "data/undelivered-outputs",
      severity: "warning",
      tier: "data",
      where: { path: STATUS_TABLE },
      message: `${total} published output(s) of delivery-static are of a type or locale that is not delivered by the config (${shown.join("; ")}${groups.length > SHOWN ? `; and ${groups.length - SHOWN} more` : ""}); the first delivery.resumeStale of 7.0 unpublishes them and removes their files`,
      suggestion:
        "add the type to types or the locale to the content model's locales to keep these outputs online; otherwise let the pass take them offline, and run delivery.publishAll for a type afterwards to deliver its pages again",
      fix: { kind: "none" },
      docs: upgradingDocs("data-undelivered-outputs"),
    },
  ];
}
