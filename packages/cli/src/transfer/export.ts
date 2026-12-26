import { writeLines } from "../output.ts";
import { TransferError, type TransferClient } from "./client.ts";
import { pendingFile } from "./files.ts";
import { idOf, waitFor, type Reporter } from "./jobs.ts";

/** What an export reads: collections, media, users, and the locales of the content. */
export interface ExportChoice {
  content: string[];
  media: boolean;
  users: boolean;
  locales: string[];
  /** Leave the hidden blocks out of the block fields the server's export routes name; the server refuses it when no chosen collection names any. */
  omitHiddenBlocks?: boolean;
}

/** What a finished export wrote: the file, its size and sha256 checksum, and its job. */
export interface ExportResult {
  file: string;
  size: number;
  sha256: string;
  job: Record<string, unknown>;
}

/**
 * Starts an export, waits until it is packed, and downloads its parts in order into a temporary file next to the
 * file `target` names for the export's id. Only when the whole file matches the size and sha256 checksum the job
 * names does it replace the target; `target` refuses by throwing when the file may not be written.
 */
export async function runExport(client: TransferClient, choice: ExportChoice, target: (id: string) => Promise<string>, reporter: Reporter): Promise<ExportResult> {
  const body = { ...(choice.content.length > 0 ? { content: choice.content } : {}), ...(choice.media ? { media: true } : {}), ...(choice.users ? { users: true } : {}), ...(choice.locales.length > 0 ? { locales: choice.locales } : {}), ...(choice.omitHiddenBlocks === true ? { omitHiddenBlocks: true } : {}) };
  const id = idOf(await client.call("transfer.startExport", { json: body }));
  const job = await waitFor(client, id, ["finished"], reporter);
  const file = await target(id);
  const pending = await pendingFile(file);
  try {
    const declared = typeof job.parts === "number" ? job.parts : 0;
    for (let part = 0, parts = Math.max(declared, 1); part < parts; part++) {
      const response = await client.send("transfer.exportPart", { params: { id }, query: { part: String(part) } });
      const header = Number(response.headers.get("x-kestrel-parts"));
      if (Number.isInteger(header) && header > 0) parts = header;
      await pending.append(new Uint8Array(await response.arrayBuffer()));
      writeLines(reporter.progress, [`downloaded part ${part + 1}/${parts}`]);
    }
    const sha256 = pending.digest();
    if (typeof job.size === "number" && pending.size !== job.size) throw new TransferError(`the download has ${pending.size} bytes, the export ${job.size}, so it is incomplete and nothing was written`, { hint: "run the export again" });
    if (typeof job.sha256 === "string" && job.sha256 !== "" && job.sha256 !== sha256) throw new TransferError("the download does not match the sha256 checksum of the export, so it is damaged and nothing was written", { hint: "run the export again" });
    await pending.commit();
    return { file, size: pending.size, sha256, job };
  } catch (error) {
    await pending.discard().catch(() => undefined);
    throw error;
  }
}
