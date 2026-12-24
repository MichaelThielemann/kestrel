import type { Manifest } from "@michaelthielemann/kestrel";
import { defineContract } from "@michaelthielemann/kestrel/defineContract";

export type { Manifest } from "@michaelthielemann/kestrel";

export interface Timing {
  count: number;
  /** Every outcome that is not ok, 4xx included. */
  failed: number;
  /** The 5xx share of `failed`: thrown steps and failures whose status is 500 or above. */
  errors: number;
  p50Ms: number;
  p95Ms: number;
  /** The longest since the start; the percentiles may cover the newest ones only. */
  maxMs: number;
}

export interface PipelineStats extends Timing {
  name: string;
  lastAt: number | null;
}

export interface StepStats extends Timing {
  pipeline: string;
  /** The step spec as written in the pipeline, argument included. */
  step: string;
}

export interface EventStats {
  name: string;
  count: number;
  lastAt: number | null;
}

/**
 * One failed run, as the runner reported it: the message a client would see, never a stack, a cause or a hint, and not
 * who sent the request. The server log has the causes under `runId` and `requestId`.
 */
export interface RecentFailure {
  at: number;
  runId: string;
  /** The request the run goes back to, whose id the caller has; absent when there is none. */
  requestId?: string;
  pipeline: string;
  trigger: { kind: string; name: string };
  status: number;
  ms: number;
  /** Absent when it is not shaped like a code: letters and digits joined by `-`, `_` or `.`, at most 64 characters. */
  code?: string;
  /** The `details.reason` of the answer: the cause as a fixed word, absent when it is not shaped like a `code`. */
  reason?: string;
  step?: string;
  message?: string;
}

/**
 * One atomic group of a pipeline: how often it ran, how it ended and how long it kept other calls of the store waiting.
 * It says nothing about the runs, their requests or who sent them. Every time is 0 while there is none to report.
 */
export interface GroupStats {
  pipeline: string;
  /** The 1-based ordinal of the group inside the pipeline. */
  group: number;
  /** Every group a run reached, whatever it ended in. */
  count: number;
  /** The groups of `count` rolled back because one of their steps failed. */
  rollbacks: number;
  /** The groups of `count` the store failed, by what it failed at; `begin` holds those that waited too long for their turn. */
  failed: { begin: number; commit: number; rollback: number; timeout: number };
  /** From the start of the group to its end, commit or rollback included. */
  holdP50Ms: number;
  holdP95Ms: number;
  /** The longest since the start, as {@link Timing.maxMs}. */
  holdMaxMs: number;
  /** The longest a group waited for the store before it started or gave up. */
  waitMaxMs: number;
}

/** Numbers of one process since it started; another instance of the same site has its own. */
export interface Stats {
  generatedAt: number;
  process: { pid: number; startedAt: number; uptimeMs: number };
  runs: { active: number; total: number; failed: number; errors: number };
  pipelines: PipelineStats[];
  steps: StepStats[];
  events: EventStats[];
  groups: GroupStats[];
  /** The newest failed runs first, capped by the module's ring buffer. */
  recentFailures: RecentFailure[];
}

/** Both methods read process memory only and never fail; `manifest()` is the core's static view, `stats()` the live counters. */
export interface Insights {
  manifest(): Manifest;
  stats(): Stats;
}

export const INSIGHTS = defineContract<Insights>()("insights@2", ["manifest", "stats"]);
