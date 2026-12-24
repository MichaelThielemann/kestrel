import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { OpsError } from "../errors.ts";
import { fixedText } from "../redact.ts";
import { AUDIT_TABLE, FACTORS_TABLE, tables, USERS_TABLE } from "../sqlite.ts";
import type { UpdateContext } from "./types.ts";

const MODEL_TABLE = "content_model";

/** The tables of the database `file` that hold the documents of a content type, as `content/default` recorded its model there; none in a database of a release before 7, which records no model. */
export function contentTables(file: string): Set<string> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!tables(db).includes(MODEL_TABLE)) return new Set();
    return new Set(boundaryCast<Array<{ type: unknown }>>(db.prepare(`SELECT "type" FROM "${MODEL_TABLE}"`).all(), "host").map((row) => String(row.type)));
  } finally {
    db.close();
  }
}

/**
 * Refuses with exit 2 a release whose host names a table with stored content in `instanceStateTables`: the media library
 * of the environment, the user accounts, the second factors, the audit log, or a table that the content model in
 * `database`, a copy of the replica, records as a content type. A table of any other module cannot be told apart here.
 */
export function refuseNamedContent(ctx: Pick<UpdateContext, "host" | "env">, database: string): void {
  const named = [...new Set(ctx.host.instanceStateTables ?? [])];
  if (named.length === 0) return;
  const known = new Map<string, string>([
    ...[...contentTables(database)].map((table): [string, string] => [table, "documents of a content type"]),
    [ctx.env.app.media.collection, "the media library"],
    [USERS_TABLE, "user accounts"],
    [FACTORS_TABLE, "second factors"],
    [AUDIT_TABLE, "the audit log"],
  ]);
  const refused = named.filter((table) => known.has(table));
  if (refused.length === 0) return;
  const listed = refused.map((table) => `${table} (${known.get(table) ?? ""})`).join(", ");
  throw new OpsError(fixedText`instanceStateTables of the ops hook names ${listed}: a rollback of the update would discard what is saved there without a question`, 2, "instanceStateTables", { hint: fixedText`take ${refused.join(", ")} out of instanceStateTables of the ops hook in the host plugin` });
}
