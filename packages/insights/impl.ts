import type {
  Detach,
  GroupEndEvent,
  Introspection,
  Manifest,
  RunEndEvent,
  RunObserver,
  Unobserve,
} from "@michaelthielemann/kestrel";
import type {
  EventStats,
  GroupStats,
  Insights,
  PipelineStats,
  RecentFailure,
  Stats,
  StepStats,
  Timing,
} from "@michaelthielemann/kestrel-contracts/insights2";
import { fixedWord } from "@michaelthielemann/kestrel-contracts/helpers/fixed-word";
import { consoleLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { LoadMonitor, type ProcessReadings } from "./load.ts";

export interface InsightsOptions {
  /** Wall clock in epoch milliseconds for `generatedAt`, a pipeline's `lastAt` and a failure's `at`; `Date.now` by default. */
  now?: () => number;
  /** Duration samples kept per pipeline, per step and per atomic group for the percentiles; counts and maxima cover every one. */
  sampleSize?: number;
  /** Failed runs kept per ring for `stats().recentFailures`: server-side failures (status 500 and above, any non-HTTP run) and the remaining failures each get a ring of this size, so the list holds up to twice this many; 0 turns both off. */
  recentFailureSize?: number;
  processStartedAt?: number;
  /** Where a sample that could not be taken is reported; the console by default. */
  logger?: Logger;
  /** What `load()` measures; the running process by default. */
  readings?: ProcessReadings;
}

export interface InsightsDefault extends Insights {
  observer: RunObserver;
  attach(kestrel: Introspection): Detach;
}

const DEFAULT_SAMPLE_SIZE = 1000;
export const DEFAULT_RECENT_FAILURE_SIZE = 50;

function failureOf(e: RunEndEvent, at: number): RecentFailure {
  const failure: RecentFailure = {
    at,
    runId: e.runId,
    pipeline: e.pipeline,
    trigger: { kind: e.trigger.kind, name: e.trigger.name },
    status: e.status,
    ms: e.ms,
  };
  if (e.requestId !== undefined) failure.requestId = e.requestId;
  const code = fixedWord(e.code);
  if (code !== undefined) failure.code = code;
  const reason = fixedWord(e.details?.reason);
  if (reason !== undefined) failure.reason = reason;
  if (e.step !== undefined) failure.step = e.step;
  if (e.message !== undefined) failure.message = e.message;
  return failure;
}

interface Sequenced {
  seq: number;
  failure: RecentFailure;
}

class RecentFailures {
  private readonly entries: Sequenced[] = [];
  private next = 0;
  private readonly size: number;

  constructor(size: number) {
    this.size = size;
  }

  record(e: RunEndEvent, at: number, seq: number): void {
    if (this.size === 0) return;
    const entry = { seq, failure: failureOf(e, at) };
    if (this.entries.length < this.size) this.entries.push(entry);
    else {
      this.entries[this.next] = entry;
      this.next = (this.next + 1) % this.size;
    }
  }

  list(): Sequenced[] {
    const oldestFirst =
      this.entries.length < this.size
        ? this.entries
        : [...this.entries.slice(this.next), ...this.entries.slice(0, this.next)];
    return [...oldestFirst].reverse();
  }
}

class Durations {
  maxMs = 0;
  private readonly samples: number[] = [];
  private next = 0;
  private readonly size: number;

  constructor(size: number) {
    this.size = size;
  }

  record(ms: number): void {
    if (ms > this.maxMs) this.maxMs = ms;
    if (this.samples.length < this.size) this.samples.push(ms);
    else {
      this.samples[this.next] = ms;
      this.next = (this.next + 1) % this.size;
    }
  }

  percentiles(): { p50Ms: number; p95Ms: number } {
    const sorted = [...this.samples].sort((a, b) => a - b);
    return { p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95) };
  }
}

class Series {
  count = 0;
  failed = 0;
  errors = 0;
  lastAt: number | null = null;
  private readonly durations: Durations;

  constructor(size: number) {
    this.durations = new Durations(size);
  }

  record(ms: number, status: number, at: number): void {
    this.count += 1;
    if (status >= 400) this.failed += 1;
    if (status >= 500) this.errors += 1;
    this.lastAt = at;
    this.durations.record(ms);
  }

  timing(): Timing {
    return {
      count: this.count,
      failed: this.failed,
      errors: this.errors,
      ...this.durations.percentiles(),
      maxMs: this.durations.maxMs,
    };
  }
}

class Group {
  private count = 0;
  private rollbacks = 0;
  private readonly failed = { begin: 0, commit: 0, rollback: 0, timeout: 0 };
  private waitMaxMs = 0;
  private readonly holds: Durations;
  private readonly name: Pick<GroupStats, "pipeline" | "group">;

  constructor(name: Pick<GroupStats, "pipeline" | "group">, size: number) {
    this.name = name;
    this.holds = new Durations(size);
  }

  record(e: GroupEndEvent): void {
    this.count += 1;
    if (e.verdict === "rollback") this.rollbacks += 1;
    if (e.failed !== undefined) this.failed[e.failed] += 1;
    if (e.waitMs > this.waitMaxMs) this.waitMaxMs = e.waitMs;
    if (e.holdMs !== undefined) this.holds.record(e.holdMs);
  }

  stats(): GroupStats {
    const { p50Ms, p95Ms } = this.holds.percentiles();
    return {
      ...this.name,
      count: this.count,
      rollbacks: this.rollbacks,
      failed: { ...this.failed },
      holdP50Ms: p50Ms,
      holdP95Ms: p95Ms,
      holdMaxMs: this.holds.maxMs,
      waitMaxMs: this.waitMaxMs,
    };
  }
}

/** Nearest-rank percentile over an ascending list; 0 for an empty one. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1] ?? 0;
}

export function createInsights(options: InsightsOptions = {}): InsightsDefault {
  const now = options.now ?? Date.now;
  const size = options.sampleSize ?? DEFAULT_SAMPLE_SIZE;
  const startedAt = options.processStartedAt ?? now() - Math.round(process.uptime() * 1000);
  const pipelines = new Map<string, Series>();
  const steps = new Map<string, { pipeline: string; step: string; series: Series }>();
  const groups = new Map<string, Group>();
  const events = new Map<string, { count: number; lastAt: number | null }>();
  const failureSize = options.recentFailureSize ?? DEFAULT_RECENT_FAILURE_SIZE;
  const clientFailures = new RecentFailures(failureSize);
  const serverFailures = new RecentFailures(failureSize);
  let failureSeq = 0;
  const runs = { active: 0, total: 0, failed: 0, errors: 0 };
  const monitor = new LoadMonitor({ now, logger: options.logger ?? consoleLogger, readings: options.readings });
  let manifest: Manifest | undefined;
  let unobserve: Unobserve | undefined;
  let stopMonitor: (() => void) | undefined;

  const series = (map: Map<string, Series>, key: string): Series => {
    let s = map.get(key);
    if (!s) {
      s = new Series(size);
      map.set(key, s);
    }
    return s;
  };

  const observer: RunObserver = {
    runStart(e) {
      runs.active += 1;
      if (e.trigger.kind === "event") {
        const entry = events.get(e.trigger.name) ?? { count: 0, lastAt: null };
        entry.count += 1;
        entry.lastAt = e.at;
        events.set(e.trigger.name, entry);
      }
    },
    runEnd(e) {
      const endedAt = now();
      runs.active = Math.max(0, runs.active - 1);
      runs.total += 1;
      if (e.status >= 400) runs.failed += 1;
      if (e.status >= 500) runs.errors += 1;
      if (e.outcome !== "ok") {
        failureSeq += 1;
        (e.status >= 500 || e.trigger.kind !== "http" ? serverFailures : clientFailures).record(e, endedAt, failureSeq);
      }
      series(pipelines, e.pipeline).record(e.ms, e.status, endedAt);
    },
    stepEnd(e) {
      const key = `${e.pipeline}\u0000${e.step}`;
      let entry = steps.get(key);
      if (!entry) {
        entry = { pipeline: e.pipeline, step: e.step, series: new Series(size) };
        steps.set(key, entry);
      }
      entry.series.record(e.ms, e.status, now());
    },
    groupEnd(e) {
      const key = `${e.pipeline}\u0000${e.group}`;
      let entry = groups.get(key);
      if (!entry) {
        entry = new Group({ pipeline: e.pipeline, group: e.group }, size);
        groups.set(key, entry);
      }
      entry.record(e);
      monitor.groupEnded(e);
    },
  };
  const detach: Detach = () => {
    unobserve?.();
    unobserve = undefined;
    stopMonitor?.();
    stopMonitor = undefined;
  };

  return {
    observer,
    attach(kestrel) {
      manifest = kestrel.describe();
      detach();
      unobserve = kestrel.observe(observer);
      stopMonitor = monitor.start(() => kestrel.usage?.() ?? []);
      return detach;
    },
    load: () => monitor.load(),
    manifest() {
      if (!manifest) throw new Error("insights/default: not attached to a booted instance");
      return manifest;
    },
    stats(): Stats {
      const at = now();
      const pipelineStats: PipelineStats[] = [...pipelines]
        .map(([name, s]) => ({ name, ...s.timing(), lastAt: s.lastAt }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const stepStats: StepStats[] = [...steps.values()]
        .map((e) => ({ pipeline: e.pipeline, step: e.step, ...e.series.timing() }))
        .sort((a, b) => a.pipeline.localeCompare(b.pipeline) || a.step.localeCompare(b.step));
      const eventStats: EventStats[] = [...events]
        .map(([name, e]) => ({ name, count: e.count, lastAt: e.lastAt }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return {
        generatedAt: at,
        process: { pid: process.pid, startedAt, uptimeMs: Math.max(0, at - startedAt) },
        runs: { ...runs },
        pipelines: pipelineStats,
        steps: stepStats,
        events: eventStats,
        groups: [...groups.values()]
          .map((group) => group.stats())
          .sort((a, b) => a.pipeline.localeCompare(b.pipeline) || a.group - b.group),
        recentFailures: [...clientFailures.list(), ...serverFailures.list()]
          .sort((a, b) => b.seq - a.seq)
          .map((entry) => entry.failure),
      };
    },
  };
}
