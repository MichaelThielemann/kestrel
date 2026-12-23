import { open } from "node:fs/promises";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { TransferError, type TransferClient } from "./client.ts";
import { digestOf, readPart } from "./files.ts";
import { idOf, JobEnded, waitFor, type Reporter } from "./jobs.ts";

/** How an import runs: ids kept (migration) or new (import), what happens to changed entries, and the part size. */
export interface ImportChoice {
  mode: "migration" | "import";
  conflictMode: "skip" | "overwrite" | "stop";
  includeBroken: boolean;
  /** Let an overwrite remove the hidden blocks of stored documents that the file lacks; without it such entries are skipped. */
  removeHiddenBlocks: boolean;
  /** Drop the hidden blocks of the file's documents from the block fields the server's export routes name, as if the file were marked; the server refuses it when no collection of the file names any. */
  omitHiddenBlocks: boolean;
  partBytes: number;
}

/** A finished import: its job and every line of its report. */
export interface ImportResult {
  job: Record<string, unknown>;
  report: unknown[];
}

/** Asks whether to go on although stored content will be replaced; `lines` say what is at risk. */
export type ConfirmLoss = (lines: readonly string[]) => Promise<boolean>;

const REPORT_PAGE = 500;

function count(summary: unknown, statuses: readonly string[]): number {
  if (!isRecord(summary)) return 0;
  let total = 0;
  for (const counts of Object.values(summary)) if (isRecord(counts)) for (const status of statuses) total += typeof counts[status] === "number" ? counts[status] : 0;
  return total;
}

function overview(summary: unknown): string[] {
  if (!isRecord(summary)) return [];
  return Object.entries(summary).map(([area, counts]) => `  ${area}: ${isRecord(counts) ? Object.entries(counts).map(([status, n]) => `${String(n)} ${status}`).join(", ") : ""}`);
}

async function upload(client: TransferClient, file: string, partBytes: number, reporter: Reporter): Promise<string> {
  const { size, sha256 } = await digestOf(file);
  const id = idOf(await client.call("transfer.createUpload", { json: { size, sha256 } }));
  const parts = Math.ceil(size / partBytes);
  const handle = await open(file, "r");
  try {
    for (let part = 0; part < parts; part++) {
      const form = new FormData();
      form.set("part", String(part));
      form.set("file", new Blob([await readPart(handle, part * partBytes, partBytes)], { type: "application/octet-stream" }), `part-${part}`);
      await client.call("transfer.uploadPart", { params: { id }, form });
      reporter.progress.write(`uploaded part ${part + 1}/${parts}\n`);
    }
  } finally {
    await handle.close();
  }
  return id;
}

function missingOf(line: Record<string, unknown>): Record<string, unknown>[] {
  const problems = isRecord(line.problems) ? line.problems : {};
  return [problems.missing, problems.broken].flatMap((list): unknown[] => (Array.isArray(list) ? list : [])).filter(isRecord);
}

/** One line per entry of `report` that points at something neither the file nor the site holds. */
export function brokenLines(report: readonly unknown[]): string[] {
  return report.filter(isRecord).flatMap((line) => {
    const missing = missingOf(line);
    if (missing.length === 0) return [];
    const area = line.area === "content" && typeof line.collection === "string" ? `content.${line.collection}` : String(line.area);
    const name = typeof line.label === "string" && line.label !== "" ? line.label : String(line.sourceId);
    const locale = typeof line.locale === "string" ? ` (${line.locale})` : "";
    return [`  ${area} ${name}${locale}: ${missing.map((ref) => `${String(ref.field)} → ${String(ref.target)} ${String(ref.id)}`).join(", ")}`];
  });
}

function adding(effect: (error: TransferError) => string): (error: unknown) => never {
  return (error) => {
    if (!(error instanceof TransferError)) throw error;
    throw new TransferError(`${error.message}; ${effect(error)}`, { cause: error, ...(error.code === undefined ? {} : { code: error.code }), ...(error.hint === undefined ? {} : { hint: error.hint }) });
  };
}

async function readReport(client: TransferClient, id: string): Promise<unknown[]> {
  const lines: unknown[] = [];
  for (let offset = 0; ; offset += REPORT_PAGE) {
    const page = await client.call("transfer.report", { params: { id }, query: { limit: String(REPORT_PAGE), offset: String(offset) } });
    const items: unknown[] = Array.isArray(page.items) ? page.items : [];
    lines.push(...items);
    if (items.length < REPORT_PAGE) return lines;
  }
}

/**
 * Uploads `file` in parts, read one at a time, stages and checks it, prints the check's overview and what the import will do, asks
 * `confirmLoss` before stored entries are replaced, starts the import and waits for it, and reads its report.
 */
export async function runImport(client: TransferClient, file: string, choice: ImportChoice, confirmLoss: ConfirmLoss, reporter: Reporter): Promise<ImportResult> {
  const id = await upload(client, file, choice.partBytes, reporter);
  await client.call("transfer.stage", { params: { id } });
  await client.call("transfer.check", { params: { id }, json: { mode: choice.mode, ...(choice.omitHiddenBlocks ? { omitHiddenBlocks: true } : {}) } });
  const checked = await waitFor(client, id, ["checked"], reporter);
  const out = reporter.progress;
  out.write(["check:", ...overview(checked.summary), ""].join("\n"));
  const differing = count(checked.summary, ["changed", "conflict"]);
  const notices = ["The import is not undone automatically. Cancelling keeps what was imported so far."];
  if (choice.mode === "migration") {
    notices.push("Creation, change and upload dates are set to the time of the import. Version history and the audit log are not transferred.");
    notices.push("With a workflow, a new document keeps the state of the file only where it is the initial state or your account may make a transition into it; otherwise it starts in the initial state and the report names it. A stored document keeps its stored state.");
  }
  if (differing > 0 && choice.conflictMode === "skip") notices.push(`${differing} changed or conflicting entries are left as they are.`);
  const hidden = isRecord(checked.hiddenBlocks) ? Object.values(checked.hiddenBlocks).reduce<number>((sum, n) => sum + (typeof n === "number" ? n : 0), 0) : 0;
  const lacking = choice.omitHiddenBlocks ? "the import leaves out the hidden blocks" : "the file lacks the hidden blocks";
  if (hidden > 0 && choice.conflictMode === "overwrite" && !choice.removeHiddenBlocks) notices.push(`${hidden} entries are left as they are because ${lacking} their stored documents have; --remove-hidden-blocks replaces them as well.`);
  out.write(`${notices.join("\n")}\n`);
  if (choice.includeBroken) {
    const broken = brokenLines(await readReport(client, id));
    if (broken.length > 0) out.write([`${broken.length} entries are imported although they point at something neither the file nor the site holds:`, ...broken, ""].join("\n"));
  }
  if (differing > 0 && choice.conflictMode === "overwrite") {
    const risk = [`${differing} existing entries will be replaced. Their current content is lost unless the site's version history keeps it.`, "Saves by editors to the same entries while the import runs can be replaced as well."];
    if (hidden > 0 && choice.removeHiddenBlocks) risk.push(`${hidden} of them lose the hidden blocks of their stored documents, which ${choice.omitHiddenBlocks ? "the import leaves out" : "the file does not carry"}.`);
    if (!(await confirmLoss(risk))) throw new TransferError(`nothing was imported; the checked job ${id} stays until the server removes it`);
  }
  await client.call("transfer.confirm", { params: { id }, json: { conflictMode: choice.conflictMode, ...(choice.includeBroken ? { includeBroken: true } : {}), ...(choice.removeHiddenBlocks ? { removeHiddenBlocks: true } : {}) } }).catch(adding((error) => (error.uncertain ? `it is not known whether the import ${id} began` : `the import ${id} did not begin, and nothing was imported`)));
  const job = await waitFor(client, id, ["finished"], reporter).catch(adding((error) => (error instanceof JobEnded ? "what it imported until then stays" : `the import ${id} had begun, and the end of this command does not stop it; whether it still runs is not known, and what it imported stays`)));
  out.write(["import:", ...overview(job.summary), ""].join("\n"));
  return { job, report: await readReport(client, id).catch(adding(() => `the import ${id} is finished, only its report is missing`)) };
}

/** The notes of `report` as text: how many, then one line each with document, locale and the value not written. */
export function noteLines(report: readonly unknown[]): string[] {
  const notes = report.filter(isRecord).flatMap((line) => (Array.isArray(line.notes) ? line.notes.filter(isRecord) : []));
  if (notes.length === 0) return [];
  return [
    `${notes.length} ${notes.length === 1 ? "note" : "notes"}:`,
    ...notes.map((note) => {
      const locale = typeof note.locale === "string" ? ` (${note.locale})` : "";
      const field = typeof note.field === "string" ? ` ${note.field}` : "";
      const value = typeof note.value === "string" ? ` ${note.value}` : "";
      const written = typeof note.written === "string" ? ` → ${note.written}` : "";
      return `  ${String(note.document)}${locale}: ${String(note.reason)}${field}${value}${written}`;
    }),
  ];
}
