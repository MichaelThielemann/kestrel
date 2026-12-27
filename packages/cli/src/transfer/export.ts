import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { writeLines } from "../output.ts";
import { TransferError, type TransferClient } from "./client.ts";
import { pendingFile } from "./files.ts";
import { idOf, JobEnded, readReport, waitFor, type Reporter } from "./jobs.ts";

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

const REFUSED: Readonly<Record<string, { one: string; many: string; hint: string }>> = {
  "invalid-entry": {
    one: "would not be read back",
    many: "would not be read back",
    hint: "change what is named for each entry: shorten a value that is too long, choose the entry again or empty the field where a value is not an id, replace the file of a media item that lost it or delete the item, let the read pipeline show a member that is missing; then export again",
  },
  "media-file-missing": {
    one: "has lost its file",
    many: "have lost their file",
    hint: "replace the file of each of these media items or delete the item, then export again",
  },
  "not-a-reference": {
    one: "holds a value in a ref field that is not an id",
    many: "hold a value in a ref field that is not an id",
    hint: "choose the entry again in each of these fields or empty it, then export again",
  },
};

async function withEntries(client: TransferClient, id: string, error: unknown): Promise<unknown> {
  const reason = error instanceof JobEnded && isRecord(error.job.failure) ? String(error.job.failure.reason) : "";
  const refused = Object.hasOwn(REFUSED, reason) ? REFUSED[reason] : undefined;
  if (refused === undefined || !(error instanceof JobEnded)) return error;
  const report: unknown[] = await readReport(client, id).catch(() => []);
  const entries = report
    .filter(isRecord)
    .flatMap((line) =>
      isRecord(line.failure)
        ? [`  ${String(line.area)} ${String(line.sourceId)}: ${String(line.failure.message)}`]
        : [],
    );
  const message = `the export failed and nothing was written, because ${entries.length === 1 ? `1 entry ${refused.one}` : `${entries.length} entries ${refused.many}`}:`;
  return new TransferError(entries.length === 0 ? error.message : message, {
    cause: error,
    hint: refused.hint,
    entries,
  });
}

/**
 * Starts an export, waits until it is packed, and downloads its parts in order into a temporary file next to the
 * file `target` names for the export's id. Only when the whole file matches the size and sha256 checksum the job
 * names does it replace the target; `target` refuses by throwing when the file may not be written. An export the server
 * could not write an entry of throws with every such entry, read from the report of the job.
 */
export async function runExport(
  client: TransferClient,
  choice: ExportChoice,
  target: (id: string) => Promise<string>,
  reporter: Reporter,
): Promise<ExportResult> {
  const body = {
    ...(choice.content.length > 0 ? { content: choice.content } : {}),
    ...(choice.media ? { media: true } : {}),
    ...(choice.users ? { users: true } : {}),
    ...(choice.locales.length > 0 ? { locales: choice.locales } : {}),
    ...(choice.omitHiddenBlocks === true ? { omitHiddenBlocks: true } : {}),
  };
  const id = idOf(await client.call("transfer.startExport", { json: body }));
  const job = await waitFor(client, id, ["finished"], reporter).catch(async (error: unknown) => {
    throw await withEntries(client, id, error);
  });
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
    if (typeof job.size === "number" && pending.size !== job.size)
      throw new TransferError(
        `the download has ${pending.size} bytes, the export ${job.size}, so it is incomplete and nothing was written`,
        { hint: "run the export again" },
      );
    if (typeof job.sha256 === "string" && job.sha256 !== "" && job.sha256 !== sha256)
      throw new TransferError(
        "the download does not match the sha256 checksum of the export, so it is damaged and nothing was written",
        { hint: "run the export again" },
      );
    await pending.commit();
    return { file, size: pending.size, sha256, job };
  } catch (error) {
    await pending.discard().catch(() => undefined);
    throw error;
  }
}
