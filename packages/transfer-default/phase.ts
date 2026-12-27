import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, type Result } from "@michaelthielemann/kestrel/result";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { JOBS, type JobRow } from "./store.ts";

/** The refusal of a request that needs the job in another phase. */
export function wrongPhase(row: Pick<JobRow, "phase">, message: string): KestrelError {
  return failure("CONFLICT", `transfer/default: ${message}`, { details: { reason: "phase", phase: row.phase } });
}

/** The refusal of a request whose job changed between its reading and the write, with the phase the job is in now. */
export async function changedMeanwhile(
  db: Persistence,
  jobId: string,
  effect: string,
): Promise<Result<never, KestrelError>> {
  const job = await db.findOne<JobRow>(JOBS, { id: jobId });
  if (isErr(job)) return job;
  if (job.value === null) return err(failure("NOT_FOUND", "transfer/default: no such job"));
  return err(
    wrongPhase(job.value, `the job changed in the meantime and is now in phase ${job.value.phase}, so ${effect}`),
  );
}

/** Why the upload of a job cannot be staged. */
export function notStageable(row: JobRow): KestrelError {
  if (row.kind !== "export" && row.phase === "failed" && row.failure !== null)
    return wrongPhase(row, `the file was refused (${row.failure.reason}), and its parts are removed`);
  if (row.phase !== "uploading")
    return wrongPhase(row, `the job is in phase ${row.phase}, and only a complete upload can be staged`);
  return wrongPhase(
    row,
    row.received < row.size
      ? `the upload is not complete, ${row.received} of ${row.size} bytes have arrived`
      : "every byte of the upload has arrived, but the file was not compared with its SHA-256",
  );
}
