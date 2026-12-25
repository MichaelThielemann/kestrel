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

/**
 * What the process used in one stretch of time. A share is a part of `ms`, so 0.5 is half of the time. When several samples
 * are merged into one, the shares are the mean weighted by `ms`, memory and delays the highest of them, and
 * `timedOutCalls` and `abortedGroups` their sum; those of a stretch that could not be measured are in the sample after it.
 */
export interface LoadSample {
  /** When the sample ended, in epoch milliseconds. */
  at: number;
  /**
   * How much time it measured: about a minute, or a multiple of it once merged. Where that is less than the time since the
   * `at` of the sample before it, the rest could not be measured and no value stands for it. In `recent` that gap lies
   * before the sample, which began at `at - ms`. In `sinceStart` a merged sample may hold it anywhere between the two
   * `at`: its length is known, its place is not, so `at - ms` is not where such a sample began.
   */
  ms: number;
  /** The memory of the process at the end of the sample: the resident set, the used heap, and what is held outside the heap. */
  rssBytes: number;
  heapUsedBytes: number;
  externalBytes: number;
  /** The CPU time of all threads as a share of one core, so it can be over 1. */
  cpuShare: number;
  /** The share of the time the event loop was not idle. */
  loopShare: number;
  /** How late a timer of 20 milliseconds fired: the 99th percentile and the longest. */
  loopDelayP99Ms: number;
  loopDelayMaxMs: number;
  /** The share of the time an atomic group held its store. A group counts in the sample it ends in, so it can be over 1. */
  groupShare: number;
  /** The share of the time calls of the modules that report `usage()` ran, all of them added up. */
  busyShare: number;
  /** How many calls outside an atomic group gave up waiting for their turn, of all modules that report `usage()`. */
  timedOutCalls: number;
  /** How many atomic groups did not begin, or were aborted at the time limit; a group rolled back because a step failed is none of them. */
  abortedGroups: number;
}

/**
 * How loaded this process is and was since it started; memory only, so it is empty after a restart. It describes the whole
 * process and names no module, pipeline, request or caller.
 */
export interface Load {
  /** The memory limit of the process; null when the system sets none. */
  limitBytes: number | null;
  /** The highest `rssBytes` measured since the start. */
  peakRssBytes: number;
  /** How long calls waited for their turn since the start, over all modules that report `usage()`; without the waits of atomic groups. */
  waits: { count: number; over10Ms: number; timedOut: number; totalMs: number; maxMs: number };
  /** How many samples since the start had a `groupShare` over 0.5, each counted before it was merged. */
  groupShareOver50: number;
  /** The newest samples of about a minute each, at most 60, oldest first. */
  recent: LoadSample[];
  /** The whole time since the start in at most 360 samples, oldest first; neighbours are merged as it gets longer. */
  sinceStart: LoadSample[];
}

/**
 * The methods read process memory only and never fail: `manifest()` is the core's static view, `stats()` the live
 * counters, `load()` what the process uses. No number of `stats().groups` or `load()` is kept per account, role, address,
 * run or request.
 */
export interface Insights {
  manifest(): Manifest;
  stats(): Stats;
  load(): Load;
}

export const INSIGHTS = defineContract<Insights>()("insights@2", ["manifest", "stats", "load"]);
