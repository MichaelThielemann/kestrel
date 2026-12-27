import type { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { writeLines } from "../output.ts";
import { TransferError, type TransferClient } from "./client.ts";

/** How the commands report: progress lines go to `progress`, and `pollMs` spaces the reads of a running job. */
export interface Reporter {
  progress: Writable;
  pollMs: number;
}

/** The job ended without reaching the phase the command waited for: it failed, or it was cancelled. */
export class JobEnded extends TransferError {
  /** The job as the server answered it last. */
  readonly job: Record<string, unknown>;

  constructor(message: string, job: Record<string, unknown>) {
    super(message);
    this.job = job;
  }
}

const SETTLED = ["finished", "failed", "cancelled"];

function progressLine(job: Record<string, unknown>): string {
  const progress = isRecord(job.progress) ? job.progress : {};
  const counted =
    typeof progress.total === "number" && typeof progress.settled === "number" && progress.total > 0
      ? ` ${progress.settled}/${progress.total}`
      : "";
  return `${String(job.phase)}${counted}`;
}

/** Reads job `id` until it reaches one of `phases` or a phase it does not leave on its own, printing each change of its progress. */
export async function waitFor(
  client: TransferClient,
  id: string,
  phases: readonly string[],
  reporter: Reporter,
): Promise<Record<string, unknown>> {
  let shown = "";
  for (;;) {
    const job = await client.call("transfer.job", { params: { id } });
    const line = progressLine(job);
    if (line !== shown) {
      writeLines(reporter.progress, [line]);
      shown = line;
    }
    if (phases.includes(String(job.phase))) return job;
    if (SETTLED.includes(String(job.phase)))
      throw new JobEnded(
        `the job ${id} ${job.phase === "cancelled" ? "was cancelled at the server" : `ended ${String(job.phase)}`}${failureText(job)}`,
        job,
      );
    await sleep(reporter.pollMs);
  }
}

/** The reason a failed job names, as ` – <reason>: <message>`, or nothing. */
export function failureText(job: Record<string, unknown>): string {
  const failure = isRecord(job.failure) ? job.failure : null;
  if (failure === null) return "";
  const member = typeof failure.member === "string" ? ` in ${failure.member}` : "";
  return ` – ${String(failure.reason)}${member}: ${String(failure.message)}`;
}

/** The id of a job view. */
export function idOf(job: Record<string, unknown>): string {
  if (typeof job.id !== "string")
    throw new TransferError("the server answered a job without an id, so its progress cannot be read");
  return job.id;
}

const REPORT_PAGE = 500;

/** Every line of the report of job `id`. */
export async function readReport(client: TransferClient, id: string): Promise<unknown[]> {
  const lines: unknown[] = [];
  for (let offset = 0; ; offset += REPORT_PAGE) {
    const page = await client.call("transfer.report", {
      params: { id },
      query: { limit: String(REPORT_PAGE), offset: String(offset) },
    });
    const items: unknown[] = Array.isArray(page.items) ? page.items : [];
    lines.push(...items);
    if (items.length < REPORT_PAGE) return lines;
  }
}
