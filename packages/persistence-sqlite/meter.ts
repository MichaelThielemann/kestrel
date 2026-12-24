import type { ModuleUsage } from "@michaelthielemann/kestrel/defineModule";

const LONG_WAIT_MS = 10;

/** Counts how long the calls of one store ran and waited; it reads the clock three times per call, twice for one inside a group. */
export class Meter {
  /** The clock of the store, in milliseconds that never go back. */
  readonly now: () => number;
  private busyMs = 0;
  private readonly waits = { count: 0, over10Ms: 0, timedOut: 0, totalMs: 0, maxMs: 0 };

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  /** Runs `work`, which must be synchronous, and adds its time to `busyMs`. */
  busy<T>(work: () => T, started: number = this.now()): T {
    try {
      return work();
    } finally {
      this.busyMs += this.now() - started;
    }
  }

  /** Runs the call that has waited for its turn since `queued`. */
  turn<T>(queued: number, work: () => T): T {
    const started = this.now();
    this.waited(started - queued);
    return this.busy(work, started);
  }

  /** Counts the call that has waited since `queued` and does not run. */
  gaveUp(queued: number): void {
    this.waits.timedOut += 1;
    this.waited(this.now() - queued);
  }

  usage(): ModuleUsage {
    return { busyMs: this.busyMs, waits: { ...this.waits } };
  }

  private waited(ms: number): void {
    const { waits } = this;
    waits.count += 1;
    waits.totalMs += ms;
    if (ms > LONG_WAIT_MS) waits.over10Ms += 1;
    if (ms > waits.maxMs) waits.maxMs = ms;
  }
}
