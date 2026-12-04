import { createHash } from "node:crypto";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { TransferError, type TransferClient } from "./client.ts";
import { idOf, waitFor, type Reporter } from "./jobs.ts";

/** How an import runs: ids kept (migration) or new (import), what happens to changed entries, and the part size. */
export interface ImportChoice {
  mode: "migration" | "import";
  conflictMode: "skip" | "overwrite" | "stop";
  includeBroken: boolean;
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

async function upload(client: TransferClient, data: Uint8Array<ArrayBuffer>, partBytes: number, reporter: Reporter): Promise<string> {
  const sha256 = createHash("sha256").update(data).digest("hex");
  const id = idOf(await client.call("transfer.createUpload", { json: { size: data.length, sha256 } }));
  const parts = Math.ceil(data.length / partBytes);
  for (let part = 0; part < parts; part++) {
    const form = new FormData();
    form.set("part", String(part));
    form.set("file", new Blob([data.slice(part * partBytes, (part + 1) * partBytes)], { type: "application/octet-stream" }), `part-${part}`);
    await client.call("transfer.uploadPart", { params: { id }, form });
    reporter.progress.write(`uploaded part ${part + 1}/${parts}\n`);
  }
  return id;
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
 * Uploads `data` in parts, stages and checks it, prints the check's overview and what the import will do, asks
 * `confirmLoss` before stored entries are replaced, starts the import and waits for it, and reads its report.
 */
export async function runImport(client: TransferClient, data: Uint8Array<ArrayBuffer>, choice: ImportChoice, confirmLoss: ConfirmLoss, reporter: Reporter): Promise<ImportResult> {
  const id = await upload(client, data, choice.partBytes, reporter);
  await client.call("transfer.stage", { params: { id } });
  await client.call("transfer.check", { params: { id }, json: { mode: choice.mode } });
  const checked = await waitFor(client, id, ["checked"], reporter);
  const out = reporter.progress;
  out.write(["check:", ...overview(checked.summary), ""].join("\n"));
  const differing = count(checked.summary, ["changed", "conflict"]);
  const notices = ["The import is not undone automatically. Cancelling keeps what was imported so far."];
  if (choice.mode === "migration") notices.push("Creation, change and upload dates are set to the time of the import. Version history and the audit log are not transferred.");
  if (differing > 0 && choice.conflictMode === "skip") notices.push(`${differing} changed or conflicting entries are left as they are.`);
  out.write(`${notices.join("\n")}\n`);
  if (differing > 0 && choice.conflictMode === "overwrite") {
    const risk = [`${differing} existing entries will be replaced. Their current content is lost unless the site's version history keeps it.`, "Saves by editors to the same entries while the import runs can be replaced as well."];
    if (!(await confirmLoss(risk))) throw new TransferError(`nothing was imported; the checked job ${id} stays until the server removes it`);
  }
  await client.call("transfer.confirm", { params: { id }, json: { conflictMode: choice.conflictMode, ...(choice.includeBroken ? { includeBroken: true } : {}) } });
  const job = await waitFor(client, id, ["finished"], reporter);
  out.write(["import:", ...overview(job.summary), ""].join("\n"));
  return { job, report: await readReport(client, id) };
}
