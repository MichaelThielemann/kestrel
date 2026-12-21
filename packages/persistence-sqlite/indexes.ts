import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import type { FieldDefinition } from "@michaelthielemann/kestrel-contracts/persistence2";

const INDEX_BUILD_WARN_MS = 1000;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function quote(identifier: string): string {
  if (!IDENTIFIER.test(identifier)) throw new Error(`persistence/sqlite: invalid identifier "${identifier}"`);
  return `"${identifier}"`;
}

/** The name of the index over `fields`: the collection, `_idx_` and 12 hex digits of a hash of the field list. A unique index never has this form, because its name ends in `_unique`. */
export function declaredIndexName(collection: string, fields: readonly string[]): string {
  return `${collection}_idx_${createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 12)}`;
}

/**
 * Creates the declared indexes of `table` and drops every index of the form `declaredIndexName` gives that is no longer
 * declared and whose columns are all in `definitions`.
 */
export function reconcileIndexes(db: DatabaseSync, logger: Logger, collection: string, table: string, definitions: Record<string, FieldDefinition>, declared: readonly (readonly string[])[]): void {
  const wanted = new Set<string>();
  for (const fields of declared) {
    const index = declaredIndexName(collection, fields);
    wanted.add(index);
    const started = Date.now();
    db.exec(`CREATE INDEX IF NOT EXISTS ${quote(index)} ON ${table} (${fields.map(quote).join(", ")})`);
    const tookMs = Date.now() - started;
    if (tookMs > INDEX_BUILD_WARN_MS) logWarn(logger, "persistence/sqlite: building an index took longer than one second", { collection, fields: [...fields], tookMs });
  }
  const pattern = new RegExp(`^${collection}_idx_[0-9a-f]{12}$`);
  for (const { name: index } of boundaryCast<Array<{ name: string }>>(db.prepare(`PRAGMA index_list(${table})`).all(), "host")) {
    if (!pattern.test(index) || wanted.has(index)) continue;
    const columns = boundaryCast<Array<{ name: string | null }>>(db.prepare(`PRAGMA index_info(${quote(index)})`).all(), "host");
    if (columns.every((c) => c.name !== null && Object.hasOwn(definitions, c.name))) db.exec(`DROP INDEX ${quote(index)}`);
  }
}
