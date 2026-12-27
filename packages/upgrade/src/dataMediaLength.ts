import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { textLength } from "@michaelthielemann/kestrel-contracts/helpers/field-bounds";
import { correctFolder } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { isLongerThan, LENGTH_LIMITS } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { existingColumns } from "./dataColumns.ts";
import { isRecord } from "./guards.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const COLLECTION = "media_items";
const COLUMNS = ["folder", "filename", "provenance"] as const;
const SHOWN = 20;

function provenanceIn(stored: unknown): Record<string, unknown> {
  if (typeof stored !== "string") return {};
  try {
    const provenance: unknown = JSON.parse(stored);
    return isRecord(provenance) ? provenance : {};
  } catch {
    return {};
  }
}

function tooLong(field: string, value: unknown, limit: number): string[] {
  return typeof value === "string" && isLongerThan(value, limit) ? [`${field} of ${textLength(value)} characters`] : [];
}

function longItems(file: string): string[] {
  const columns = existingColumns(file, COLLECTION);
  const read = COLUMNS.filter((column) => columns?.has(column) === true);
  if (read.length === 0) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT id, ${read.join(", ")} FROM ${COLLECTION} ORDER BY id`).iterate();
    const long: string[] = [];
    for (const row of boundaryCast<Iterable<Record<string, unknown>>>(rows, "host")) {
      const { tool, model } = provenanceIn(row.provenance);
      const found = [
        ...tooLong(
          "folder",
          typeof row.folder === "string" ? correctFolder(row.folder).value : undefined,
          LENGTH_LIMITS.mediaFolder,
        ),
        ...tooLong("filename", row.filename, LENGTH_LIMITS.fileName),
        ...tooLong("provenance.tool", tool, LENGTH_LIMITS.aiTool),
        ...tooLong("provenance.model", model, LENGTH_LIMITS.aiTool),
      ];
      if (found.length > 0) long.push(`${String(row.id)} (${found.join(", ")})`);
    }
    return long;
  } finally {
    db.close();
  }
}

/**
 * `data/media-length`: the items of `media-default` with a folder, a file name, or an AI tool or model in their
 * provenance that has more characters than 7.0 takes for a new value, named by id. They stay readable and usable, so it
 * is a `warning`; an export of `transfer-default` fails while there is one with a longer folder, tool or model.
 */
export function mediaLengthFindings(file: string): Finding[] {
  const long = longItems(file);
  if (long.length === 0) return [];
  const listed = `${long.slice(0, SHOWN).join(", ")}${long.length > SHOWN ? `, and ${long.length - SHOWN} more` : ""}`;
  return [
    {
      id: `data/media-length:${COLLECTION}`,
      rule: "data/media-length",
      severity: "warning",
      tier: "data",
      where: { path: COLLECTION },
      message: `${long.length} item(s) of ${COLLECTION} have a folder of more than ${LENGTH_LIMITS.mediaFolder} characters, a file name of more than ${LENGTH_LIMITS.fileName} or an AI tool or model of more than ${LENGTH_LIMITS.aiTool}, which 7.0 takes for no new value: ${listed}. They stay as they are, but an export fails while there is one with a longer folder, tool or model`,
      suggestion:
        "give each item a shorter value with media.update, or its folder a shorter name with media.renameFolder, before or after the update",
      fix: { kind: "none" },
      docs: upgradingDocs("data-media-length"),
    },
  ];
}
