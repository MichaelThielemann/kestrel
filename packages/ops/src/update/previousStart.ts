import type { UpdateRun } from "./types.ts";

/** The previous release the last rollback attempt of a run started on the generation it promoted again. */
export interface StartedPrevious {
  /** The generation the attempt promoted from the cutover backup, with the nonce of its `origin.json`. */
  generation: string;
  nonce: string;
  /** The droplet the attempt made current, or null when it recorded none. */
  droplet: string | null;
  /** When the attempt recorded the start, by the journal's clock. */
  startedAt: number;
}

/**
 * The previous release the last rollback attempt of `run` started after it promoted the cutover state again: the
 * records after its newest `rollback` started record hold a `re-promote` done record and a `start` started record after
 * it. Null when that attempt did not get that far, or restarted the previous release without a promotion.
 */
export function startedPrevious(run: Pick<UpdateRun, "records">): StartedPrevious | null {
  const begun = run.records.map((r) => r.step === "rollback" && r.state === "started").lastIndexOf(true);
  if (begun < 0) return null;
  const attempt = run.records.slice(begun + 1);
  const promotedAt = attempt.findIndex((r) => r.step === "re-promote" && r.state === "done");
  const promoted = attempt[promotedAt];
  if (promoted === undefined) return null;
  const later = attempt.slice(promotedAt + 1);
  const start = later.find((r) => r.step === "start" && r.state === "started");
  const { generation, nonce } = promoted.data;
  if (start === undefined || typeof generation !== "string" || typeof nonce !== "string") return null;
  const droplet = later
    .filter((r) => r.step === "restore-droplet" && (r.state === "done" || r.state === "skipped"))
    .at(-1)?.data.droplet;
  return { generation, nonce, droplet: typeof droplet === "string" ? droplet : null, startedAt: start.at };
}

/**
 * How far the last rollback attempt of deploy run `run` got with the start of the previous release: `started` when the
 * platform took the start, shown by a `start` record in state `done` or `failed`, which the readiness wait following a
 * start writes; `starting` when the attempt holds only a `start` record in state `started`, so the start may have
 * failed; `none` when the attempt holds no `start` record in one of those states, or the run has no rollback attempt.
 */
export function previousReleaseStart(run: Pick<UpdateRun, "records">): "none" | "starting" | "started" {
  const begun = run.records.map((r) => r.step === "rollback" && r.state === "started").lastIndexOf(true);
  if (begun < 0) return "none";
  const starts = run.records.slice(begun + 1).filter((r) => r.step === "start");
  if (starts.some((r) => r.state === "done" || r.state === "failed")) return "started";
  return starts.some((r) => r.state === "started") ? "starting" : "none";
}

/** The versions of the release a stop of run `run` ends, as its journal shows them: the new ones after the start of the deploy, else the previous ones; null when the run does not know them. */
export function stoppedVersions(run: UpdateRun): Readonly<Record<string, string>> | null {
  const start = run.records.filter((r) => r.step === "start" && r.state === "started").at(-1);
  return start?.phase === "deploy" ? (run.versions?.to ?? null) : (run.versions?.from ?? null);
}

/**
 * The generations whose seal was there before a stop of run `run` ended a running app, also a stop inside which the
 * process ended: while such a generation is the newest, what that app saved was never shipped.
 */
export function sealedBeforeStops(run: UpdateRun): string[] {
  return run.records
    .filter((r) => r.step === "stop")
    .flatMap((r) => {
      const names: unknown[] = Array.isArray(r.data.sealedBefore) ? r.data.sealedBefore : [];
      return names.filter((name) => typeof name === "string");
    });
}
