import { totalmem } from "node:os";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { GroupEndEvent, ModuleUsage, ModuleWaits } from "@michaelthielemann/kestrel";
import { errorCodeOf, errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import type { Load, LoadSample } from "@michaelthielemann/kestrel-contracts/insights2";

/** How often a sample ends. */
export const SAMPLE_MS = 60_000;

const RECENT = 60;
const SINCE_START = 360;
/** How often the timer runs whose lateness is the delay of the event loop. */
export const LOOP_TIMER_MS = 50;

type Field = keyof LoadSample;
const FIELDS = [
  "at",
  "ms",
  "rssBytes",
  "heapUsedBytes",
  "externalBytes",
  "cpuShare",
  "loopShare",
  "loopDelayP99Ms",
  "loopDelayMaxMs",
  "groupShare",
  "busyShare",
  "timedOutCalls",
  "abortedGroups",
] as const satisfies readonly Field[];
const DECIMALS: Readonly<Record<Field, number>> = {
  at: 0,
  ms: 0,
  rssBytes: 0,
  heapUsedBytes: 0,
  externalBytes: 0,
  cpuShare: 4,
  loopShare: 4,
  loopDelayP99Ms: 2,
  loopDelayMaxMs: 2,
  groupShare: 4,
  busyShare: 4,
  timedOutCalls: 0,
  abortedGroups: 0,
};
const SUMMED: ReadonlySet<Field> = new Set<Field>(["ms", "timedOutCalls", "abortedGroups"]);

function sampleOf(value: (field: Field) => number): LoadSample {
  return {
    at: value("at"),
    ms: value("ms"),
    rssBytes: value("rssBytes"),
    heapUsedBytes: value("heapUsedBytes"),
    externalBytes: value("externalBytes"),
    cpuShare: value("cpuShare"),
    loopShare: value("loopShare"),
    loopDelayP99Ms: value("loopDelayP99Ms"),
    loopDelayMaxMs: value("loopDelayMaxMs"),
    groupShare: value("groupShare"),
    busyShare: value("busyShare"),
    timedOutCalls: value("timedOutCalls"),
    abortedGroups: value("abortedGroups"),
  };
}

function rounded(sample: LoadSample): LoadSample {
  return sampleOf((field) => {
    const factor = 10 ** DECIMALS[field];
    return Math.round(sample[field] * factor) / factor;
  });
}

function merged(a: LoadSample, b: LoadSample): LoadSample {
  return sampleOf((field) => {
    if (SUMMED.has(field)) return a[field] + b[field];
    if (field.endsWith("Share")) return (a[field] * a.ms + b[field] * b.ms) / (a.ms + b.ms);
    return Math.max(a[field], b[field]);
  });
}

class Slots {
  private readonly values: Float64Array;

  constructor(values: Float64Array) {
    this.values = values;
  }

  read(slot: number): LoadSample {
    return sampleOf((field) => this.values[slot * FIELDS.length + FIELDS.indexOf(field)] ?? 0);
  }

  write(slot: number, sample: LoadSample): void {
    for (const [i, field] of FIELDS.entries()) this.values[slot * FIELDS.length + i] = sample[field];
  }
}

/**
 * The newest 60 samples, and a series of at most 360 that covers the whole time since the start: when it is full, each two
 * neighbours become one and every further entry holds twice as many samples. The memory is taken once and never grows.
 */
export class LoadHistory {
  readonly bytes: number;
  private readonly newest: Slots;
  private readonly series: Slots;
  private added = 0;
  private length = 0;
  private samplesPerEntry = 1;
  private samplesInLast = 0;

  constructor() {
    const values = new Float64Array((RECENT + SINCE_START) * FIELDS.length);
    this.bytes = values.byteLength;
    this.newest = new Slots(values.subarray(0, RECENT * FIELDS.length));
    this.series = new Slots(values.subarray(RECENT * FIELDS.length));
  }

  add(sample: LoadSample): void {
    this.newest.write(this.added % RECENT, sample);
    this.added += 1;
    if (this.samplesInLast > 0 && this.samplesInLast < this.samplesPerEntry) {
      this.series.write(this.length - 1, merged(this.series.read(this.length - 1), sample));
      this.samplesInLast += 1;
      return;
    }
    if (this.length === SINCE_START) this.halve();
    this.series.write(this.length, sample);
    this.length += 1;
    this.samplesInLast = 1;
  }

  /** Oldest first. */
  recent(): LoadSample[] {
    const count = Math.min(this.added, RECENT);
    return Array.from({ length: count }, (_, i) => rounded(this.newest.read((this.added - count + i) % RECENT)));
  }

  /** Oldest first; the last entry may hold fewer samples than the others. */
  sinceStart(): LoadSample[] {
    return Array.from({ length: this.length }, (_, i) => rounded(this.series.read(i)));
  }

  private halve(): void {
    this.length = SINCE_START / 2;
    for (let i = 0; i < this.length; i++)
      this.series.write(i, merged(this.series.read(2 * i), this.series.read(2 * i + 1)));
    this.samplesPerEntry *= 2;
  }
}

/** The memory limit in bytes; null when the system knows none or one that is not below its whole memory. */
export function memoryLimit(constrained: number | undefined, total: number): number | null {
  return constrained === undefined || constrained <= 0 || constrained >= total ? null : constrained;
}

export interface LoopDelayWatch {
  /** How late a timer of 50 ms fired since the last call. */
  read(): { p99Ms: number; maxMs: number };
  stop(): void;
}

/** What a sample is made of; every counter counts from the start of the process. */
export interface ProcessReadings {
  /** Milliseconds that never go back. */
  now(): number;
  memory(): { rss: number; heapUsed: number; external: number };
  /** The CPU time of all threads of the process. */
  cpuMs(): number;
  /** How long the event loop was not idle. */
  loopActiveMs(): number;
  limitBytes(): number | null;
  watchLoopDelay(): LoopDelayWatch;
}

function watchLoopDelay(): LoopDelayWatch {
  const delay = monitorEventLoopDelay({ resolution: LOOP_TIMER_MS });
  delay.enable();
  const late = (ns: number): number => Math.max(0, ns / 1e6 - LOOP_TIMER_MS);
  return {
    read() {
      const read =
        delay.count === 0 ? { p99Ms: 0, maxMs: 0 } : { p99Ms: late(delay.percentile(99)), maxMs: late(delay.max) };
      delay.reset();
      return read;
    },
    stop: () => void delay.disable(),
  };
}

export const processReadings: ProcessReadings = {
  now: () => performance.now(),
  memory: () => process.memoryUsage(),
  cpuMs() {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  },
  loopActiveMs: () => performance.eventLoopUtilization().active,
  limitBytes: () => memoryLimit(process.constrainedMemory(), totalmem()),
  watchLoopDelay,
};

function totalOf(all: Iterable<ModuleWaits>): ModuleWaits {
  const total: ModuleWaits = { count: 0, over10Ms: 0, timedOut: 0, totalMs: 0, maxMs: 0 };
  for (const waits of all) {
    total.count += waits.count;
    total.over10Ms += waits.over10Ms;
    total.timedOut += waits.timedOut;
    total.totalMs += waits.totalMs;
    total.maxMs = Math.max(total.maxMs, waits.maxMs);
  }
  return total;
}

type ModuleUsages = ReadonlyArray<{ module: string } & ModuleUsage>;

interface Counters {
  ms: number;
  cpuMs: number;
  loopActiveMs: number;
  busyMs: ReadonlyMap<string, number>;
}

function busyBetween(from: Counters, to: Counters): number {
  let sum = 0;
  for (const [module, busyMs] of to.busyMs) sum += Math.max(0, busyMs - (from.busyMs.get(module) ?? busyMs));
  return sum;
}

export interface LoadMonitorDeps {
  /** Epoch milliseconds, for the end of a sample. */
  now: () => number;
  logger: Logger;
  readings?: ProcessReadings | undefined;
}

/**
 * Measures the process between `start` and the function it returns, one sample per {@link SAMPLE_MS}. None of its methods
 * throws: a sample that cannot be taken is left out, and its cause is logged once.
 */
export class LoadMonitor {
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly readings: ProcessReadings;
  private readonly history = new LoadHistory();
  private readonly limitBytes: number | null;
  private readonly logged = new Set<string>();
  private readonly waits = new Map<string, ModuleWaits>();
  private peakRssBytes = 0;
  private groupShareOver50 = 0;
  private heldMs = 0;
  private timedOutCalls = 0;
  private abortedGroups = 0;
  private usage: () => ModuleUsages = () => [];

  constructor({ now, logger, readings = processReadings }: LoadMonitorDeps) {
    this.now = now;
    this.logger = logger;
    this.readings = readings;
    this.limitBytes = readings.limitBytes();
  }

  /** Counts a group in the sample it ends in. */
  groupEnded({ holdMs = 0, failed }: Pick<GroupEndEvent, "holdMs" | "failed">): void {
    this.heldMs += holdMs;
    if (failed === "begin" || failed === "timeout") this.abortedGroups += 1;
  }

  start(usage: () => ModuleUsages): () => void {
    this.usage = usage;
    const delay = this.readings.watchLoopDelay();
    this.attempt(() => this.readMemory());
    let last = this.attempt(() => this.counters());
    this.heldMs = 0;
    this.abortedGroups = 0;
    const timer = setInterval(() => {
      const from = last;
      const heldMs = this.heldMs;
      this.heldMs = 0;
      last = this.attempt(() => this.counters());
      const to = last;
      const late = this.attempt(() => delay.read());
      if (from !== undefined && to !== undefined && late !== undefined)
        this.attempt(() => this.addSample(from, to, late, heldMs));
    }, SAMPLE_MS);
    timer.unref();
    return () => {
      clearInterval(timer);
      delay.stop();
      this.attempt(() => this.readUsage());
      this.usage = () => [];
    };
  }

  load(): Load {
    this.attempt(() => this.readUsage());
    return {
      limitBytes: this.limitBytes,
      peakRssBytes: this.peakRssBytes,
      waits: totalOf(this.waits.values()),
      groupShareOver50: this.groupShareOver50,
      recent: this.history.recent(),
      sinceStart: this.history.sinceStart(),
    };
  }

  private attempt<T>(work: () => T): T | undefined {
    try {
      return work();
    } catch (error) {
      const data = errorData(error);
      if (!this.logged.has(data.error)) {
        this.logged.add(data.error);
        const code = errorCodeOf(error);
        if (code === "EMFILE" || code === "ENFILE")
          logWarn(
            this.logger,
            "insights/default: a minute is missing in the load, because the process has no file descriptor left to read its memory with",
            {
              hint: "raise the limit of open files (ulimit -n), or find what keeps so many open; the next minute is measured again, and this line comes once",
              ...data,
            },
          );
        else
          logWarn(
            this.logger,
            "insights/default: a minute is missing in the load, because the process could not be measured",
            {
              hint: "the cause is in error and stack; the next minute is measured again, and this line comes once per cause",
              ...data,
            },
          );
      }
      return undefined;
    }
  }

  private readMemory(): ReturnType<ProcessReadings["memory"]> {
    const memory = this.readings.memory();
    this.peakRssBytes = Math.max(this.peakRssBytes, memory.rss);
    return memory;
  }

  private readUsage(): ReadonlyMap<string, number> {
    const usages = this.usage();
    for (const { module, waits } of usages) {
      this.timedOutCalls += Math.max(0, waits.timedOut - (this.waits.get(module)?.timedOut ?? waits.timedOut));
      this.waits.set(module, waits);
    }
    return new Map(usages.map(({ module, busyMs }) => [module, busyMs]));
  }

  private counters(): Counters {
    return {
      ms: this.readings.now(),
      cpuMs: this.readings.cpuMs(),
      loopActiveMs: this.readings.loopActiveMs(),
      busyMs: this.readUsage(),
    };
  }

  private addSample(from: Counters, to: Counters, late: { p99Ms: number; maxMs: number }, heldMs: number): void {
    const ms = to.ms - from.ms;
    if (ms <= 0) return;
    const { rss, heapUsed, external } = this.readMemory();
    const groupShare = heldMs / ms;
    if (groupShare > 0.5) this.groupShareOver50 += 1;
    this.history.add({
      at: this.now(),
      ms,
      rssBytes: rss,
      heapUsedBytes: heapUsed,
      externalBytes: external,
      cpuShare: (to.cpuMs - from.cpuMs) / ms,
      loopShare: (to.loopActiveMs - from.loopActiveMs) / ms,
      loopDelayP99Ms: late.p99Ms,
      loopDelayMaxMs: late.maxMs,
      groupShare,
      busyShare: busyBetween(from, to) / ms,
      timedOutCalls: this.timedOutCalls,
      abortedGroups: this.abortedGroups,
    });
    this.timedOutCalls = 0;
    this.abortedGroups = 0;
  }
}
