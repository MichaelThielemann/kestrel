import { DatabaseSync } from "node:sqlite";
import type { NamedTables } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { STORAGE_VERSIONS } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { OpsError } from "../errors.ts";
import { fixedText, literal } from "../redact.ts";
import { AUDIT_TABLE, FACTORS_TABLE, tables, USERS_TABLE } from "../sqlite.ts";
import type { UpdateContext } from "./types.ts";

const MODEL_TABLE = "content_model";

/** The tables of the database `file` that hold the documents of a content type, as `content/default` recorded its model there; none in a database of a release before 7, which records no model. */
export function contentTables(file: string): Set<string> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!tables(db).includes(MODEL_TABLE)) return new Set();
    return new Set(
      boundaryCast<Array<{ type: unknown }>>(db.prepare(`SELECT "type" FROM "${MODEL_TABLE}"`).all(), "host").map(
        (row) => String(row.type),
      ),
    );
  } finally {
    db.close();
  }
}

/** The tables of Kestrel whose rows come from no other stored data, with what is in them. No host and no module can name one as instance state. */
export const STORED_CONTENT: Readonly<Record<string, string>> = {
  [USERS_TABLE]: "user accounts",
  [FACTORS_TABLE]: "second factors",
  [AUDIT_TABLE]: "the audit log",
  authn_recoveries: "the account recoveries that were applied",
  mfa_recoveries: "the recoveries of second factors that were applied",
  media_folders: "the folders of the media library",
  media_legacy_keys: "the earlier addresses of files",
  images_framing: "the crops persons set",
  images_hidden: "the images that are hidden with their trashed file",
  content_trash: "deleted documents",
  revisions_entries: "the versions of documents",
  revisions_heads: "the newest version of each document",
  revisions_working_copies: "changes that are not published yet",
  workflow_schedules: "scheduled publications",
  workflow_history: "the approvals and their history",
  redirects_auto_paths: "redirects from the earlier addresses of pages",
  redirects_auto_targets: "redirects from the earlier addresses of pages",
  inbox_messages: "messages to persons",
  bulk_jobs: "bulk jobs persons started",
  bulk_entries: "the entries of bulk jobs",
  transfer_jobs: "imports and exports persons started",
  transfer_entries: "the entries of imports and exports",
  events_queue: "events that wait for their delivery",
  content_migrations: "the content migrations that were applied",
  [STORAGE_VERSIONS]: "the storage versions of the modules",
};

function storedContent(ctx: Pick<UpdateContext, "env">, database: string): Map<string, string> {
  return new Map([
    ...[...contentTables(database)].map((table): [string, string] => [table, "documents of a content type"]),
    [ctx.env.app.media.collection, "the media library"],
    ...Object.entries(STORED_CONTENT),
  ]);
}

/**
 * Refuses with exit 2 a release whose host names a table with stored content in `instanceStateTables`: the media library
 * of the environment, a table of kestrel whose rows come from no other stored data, such as the user accounts, the
 * versions or the scheduled publications, or a table that the content model in `database`, a copy of the replica, records
 * as a content type. A table of a module that is not kestrel's cannot be told apart here.
 */
export function refuseNamedContent(ctx: Pick<UpdateContext, "host" | "env">, database: string): void {
  const named = [...new Set(ctx.host.instanceStateTables ?? [])];
  if (named.length === 0) return;
  const known = storedContent(ctx, database);
  const refused = named.filter((table) => known.has(table));
  if (refused.length === 0) return;
  const listed = refused.map((table) => `${table} (${known.get(table) ?? ""})`).join(", ");
  throw new OpsError(
    fixedText`instanceStateTables of the ops hook names ${listed}: a rollback of the update would discard what is saved there without a question`,
    2,
    "instanceStateTables",
    { hint: fixedText`take ${refused.join(", ")} out of instanceStateTables of the ops hook in the host plugin` },
  );
}

/**
 * The tables of a release that hold only instance state: those the host names and those its modules name themselves
 * (`named`). A table {@link refuseNamedContent} would refuse stays stored content though a module names it, with a warning
 * that says which module.
 */
export function instanceStateOf(
  ctx: Pick<UpdateContext, "host" | "env" | "out">,
  database: string,
  named: readonly NamedTables[],
): string[] {
  const known = storedContent(ctx, database);
  for (const { module, instanceState } of named) {
    const refused = instanceState.filter((table) => known.has(table));
    if (refused.length === 0) continue;
    const listed = refused.map((table) => `${table} (${known.get(table) ?? ""})`).join(", ");
    ctx.out.warn(
      fixedText`${literal(module)} names ${literal(listed)} as instance state, but a row there comes from no other stored data, so it counts as stored content and no rollback discards it without a question`,
      {
        hint: fixedText`take ${literal(refused.join(", "))} out of instanceState of the module ${literal(module)}, which may name only tables it creates itself`,
      },
    );
  }
  return [
    ...new Set([...(ctx.host.instanceStateTables ?? []), ...named.flatMap(({ instanceState }) => instanceState)]),
  ].filter((table) => !known.has(table));
}
