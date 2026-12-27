import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { printable } from "@michaelthielemann/kestrel/logger";
import { existingColumns } from "./dataColumns.ts";
import { isRecord } from "./guards.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const COLLECTION = "media_items";
const INDEX = "references_index";
const SHOWN = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;

interface UsedFile {
  id: string;
  filename: string | null;
  uses: number;
}

function expiredUsedFiles(file: string, before: number): UsedFile[] {
  const items = existingColumns(file, COLLECTION);
  const index = existingColumns(file, INDEX);
  const complete =
    ["filename", "status", "trashedAt"].every((column) => items?.has(column)) &&
    ["fromType", "fromId", "toId"].every((column) => index?.has(column));
  if (!complete) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `
      SELECT item.id, item.filename, COUNT(DISTINCT used.fromType || '/' || used.fromId) AS uses
      FROM ${COLLECTION} AS item JOIN ${INDEX} AS used ON used.toId = item.id
      WHERE item.status = 'trashed' AND item.trashedAt <= ?
      GROUP BY item.id ORDER BY item.id
    `,
      )
      .all(before);
    return boundaryCast<UsedFile[]>(rows, "host");
  } finally {
    db.close();
  }
}

/**
 * `data/expired-used-files`: files in the trash of `media-default` that a document uses and whose `trashRetentionDays`,
 * read from `mediaConfig`, are over. 6.x kept them for as long as they were used; a run that purges what expired
 * without `references.dropReferenced` deletes them in the first night. Read from the stored reference index.
 */
export function expiredUsedFileFindings(file: string, mediaConfig: unknown, now: number = Date.now()): Finding[] {
  const configured = isRecord(mediaConfig) ? mediaConfig.trashRetentionDays : undefined;
  const days = typeof configured === "number" ? configured : DEFAULT_RETENTION_DAYS;
  const found = expiredUsedFiles(file, now - days * DAY_MS);
  if (found.length === 0) return [];
  const shown = found
    .slice(0, SHOWN)
    .map(({ id, filename, uses }) => `${printable(filename ?? id)} (${printable(id)}, used by ${uses})`);
  return [
    {
      id: `data/expired-used-files:${COLLECTION}`,
      rule: "data/expired-used-files",
      severity: "warning",
      tier: "data",
      where: { path: COLLECTION },
      message: `${found.length} used file(s) are in the trash for longer than ${days} days, so the first run of a pipeline that purges expired files without references.dropReferenced deletes them for good: ${shown.join(", ")}${found.length > SHOWN ? `, and ${found.length - SHOWN} more` : ""}. The places that use them stay broken then`,
      suggestion:
        "restore the files that are still needed before the update, or raise trashRetentionDays of media-default",
      fix: { kind: "none" },
      docs: upgradingDocs("data-expired-used-files"),
    },
  ];
}
