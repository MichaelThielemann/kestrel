import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { TransferError, type TransferClient } from "./client.ts";
import { idOf, waitFor, type Reporter } from "./jobs.ts";

/** What an export reads: collections, media, users, and the locales of the content. */
export interface ExportChoice {
  content: string[];
  media: boolean;
  users: boolean;
  locales: string[];
}

/** What a finished export wrote: the file, its size and sha256 checksum, and its job. */
export interface ExportResult {
  file: string;
  size: number;
  sha256: string;
  job: Record<string, unknown>;
}

/**
 * Starts an export, waits until it is packed, downloads its parts in order into `out`, and checks the whole file
 * against the size and sha256 checksum the job names before writing it.
 */
export async function runExport(client: TransferClient, choice: ExportChoice, out: (id: string) => string, reporter: Reporter): Promise<ExportResult> {
  const body = { ...(choice.content.length > 0 ? { content: choice.content } : {}), ...(choice.media ? { media: true } : {}), ...(choice.users ? { users: true } : {}), ...(choice.locales.length > 0 ? { locales: choice.locales } : {}) };
  const id = idOf(await client.call("transfer.startExport", { json: body }));
  const job = await waitFor(client, id, ["finished"], reporter);
  const declared = typeof job.parts === "number" ? job.parts : 0;
  const chunks: Uint8Array[] = [];
  for (let part = 0, parts = Math.max(declared, 1); part < parts; part++) {
    const response = await client.send("transfer.exportPart", { params: { id }, query: { part: String(part) } });
    const header = Number(response.headers.get("x-kestrel-parts"));
    if (Number.isInteger(header) && header > 0) parts = header;
    chunks.push(new Uint8Array(await response.arrayBuffer()));
    reporter.progress.write(`downloaded part ${part + 1}/${parts}\n`);
  }
  const data = Buffer.concat(chunks);
  const sha256 = createHash("sha256").update(data).digest("hex");
  if (typeof job.size === "number" && data.length !== job.size) throw new TransferError(`the download has ${data.length} bytes, the export ${job.size}`);
  if (typeof job.sha256 === "string" && job.sha256 !== "" && job.sha256 !== sha256) throw new TransferError("the download does not match the SHA-256 of the export");
  const file = out(id);
  writeFileSync(file, data);
  return { file, size: data.length, sha256, job };
}
