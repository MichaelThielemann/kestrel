import { existsSync, writeFileSync } from "node:fs";
import { OpsError } from "../errors.ts";
import { keys, type Manifest } from "../layout.ts";
import { fixedText } from "../redact.ts";
import { sha256, sha256File } from "../sqlite.ts";
import type { UpdateContext } from "./types.ts";

/**
 * The database of the cutover backup `manifest` names, in a file of the run's workspace that nobody changes. The run
 * that wrote or read it before gets that file again while it hashes to the manifest; otherwise it is read from the
 * backup location and refused when it is missing or does not hash to the manifest.
 */
export async function cutoverDatabase(ctx: Pick<UpdateContext, "backups" | "location" | "workspace">, manifest: Manifest): Promise<string> {
  if (manifest.db === null) throw new OpsError(`the cutover backup ${manifest.id} holds no database`, 1, manifest.id);
  const file = ctx.workspace.path(`${manifest.id}.db`);
  if (existsSync(file) && sha256File(file) === manifest.db.sha256) return file;
  const data = await ctx.backups.get(ctx.location + keys.db(manifest.id));
  if (data === null || sha256(data) !== manifest.db.sha256) throw new OpsError(`the database of the cutover backup ${manifest.id} is ${data === null ? "missing" : "damaged: it differs from its manifest"}`, 1, keys.db(manifest.id), { hint: fixedText`bring the object ${ctx.location + keys.db(manifest.id)} back, from an earlier version of it or from a copy of the backup location` });
  writeFileSync(file, data);
  return file;
}
