import { DatabaseSync } from "node:sqlite";
import { jsonBodyLimit } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { existingColumns } from "./dataColumns.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import type { BodyLimits } from "./storages.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const SHOWN = 10;

interface Oversized {
  id: string;
  bytes: number;
}

function quoted(column: string): string {
  return `"${column.replaceAll('"', '""')}"`;
}

function oversizedDocuments(file: string, table: string, limit: number): Oversized[] {
  const columns = existingColumns(file, table);
  if (columns === undefined || !columns.has("id")) return [];
  const sizes = [...columns]
    .filter((column) => column !== "id")
    .map((column) => `coalesce(length(cast(${quoted(column)} as blob)), 0)`);
  if (sizes.length === 0) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT id, ${sizes.join(" + ")} AS bytes FROM ${quoted(table)} WHERE bytes > ? ORDER BY bytes DESC, id`)
      .all(limit);
    return boundaryCast<Array<{ id: unknown; bytes: number }>>(rows, "host").map((row) => ({
      id: String(row.id),
      bytes: row.bytes,
    }));
  } finally {
    db.close();
  }
}

/**
 * `data/json-body-limit`: a stored document of a content collection whose columns add up to more than the JSON body
 * limit of the 7.0 HTTP trigger, derived by core from the project's `http.maxJsonBodyBytes` (1 MiB by default) and
 * `http.maxBodyBytes`. Saving it sends the whole document as one JSON body, so the editor's save answers 413;
 * `transfer-default` admits entries of up to 8 MiB, so an import can store such a document. The sum of the stored
 * column sizes is close to the size of that body, not equal to it. One finding per collection, naming the largest
 * documents. Without `bodyLimits`, no project config was loaded and the default limit applies; the message says so.
 */
export function jsonBodyLimitFindings(
  file: string,
  model: DataContentModel | undefined,
  bodyLimits?: BodyLimits,
): Finding[] {
  if (model === undefined) return [];
  const limit = jsonBodyLimit(bodyLimits?.maxBodyBytes, bodyLimits?.maxJsonBodyBytes);
  const assumed = bodyLimits === undefined;
  const findings: Finding[] = [];
  for (const typeName of Object.keys(model.types)) {
    const over = oversizedDocuments(file, typeName, limit);
    if (over.length === 0) continue;
    const shown = over.slice(0, SHOWN).map((document) => `${document.id} (${document.bytes} bytes)`);
    findings.push({
      id: `data/json-body-limit:${typeName}`,
      rule: "data/json-body-limit",
      severity: "warning",
      tier: "data",
      where: { path: typeName },
      message: `${over.length} stored document(s) of "${typeName}" are larger than ${limit} bytes${assumed ? " (the default limit; no kestrel.config.ts was loaded to read the project's own)" : ""}, so saving one answers 413 from 7.0 on: ${shown.join(", ")}${over.length > SHOWN ? `, and ${over.length - SHOWN} more` : ""}`,
      suggestion: `raise http.maxJsonBodyBytes (and maxBodyBytes to at least that value) before the update, or shrink the document; the sum is the stored size of every column, close to the JSON body an editor sends`,
      fix: { kind: "none" },
      docs: upgradingDocs("data-json-body-limit"),
    });
  }
  return findings;
}
