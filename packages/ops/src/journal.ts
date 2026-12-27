import { appendFileSync } from "node:fs";
import { keys, parseJson } from "./layout.ts";
import type { Redactor } from "./redact.ts";
import type { PollOptions } from "./replica.ts";
import { inGroups, stableList, type ObjectStore } from "./store.ts";

/** One journal entry: a step's transition with its inputs and outputs (ids and hashes, never secrets). */
export interface JournalEntry {
  runId: string;
  seq: number;
  step: string;
  state: "started" | "done" | "failed" | "skipped";
  at: number;
  data: Record<string, unknown>;
}

const TERMINAL = new Set(["run-done", "run-failed"]);

/**
 * A run's journal in the backup location, one write-once object per transition, mirrored into a local file. Entries
 * are written through {@link Redactor.document}: verbatim, but for the free text of their error messages. `startSeq`
 * continues the journal of a run another process began: the first entry gets `startSeq + 1`, so no key of that run is
 * written twice.
 */
export class Journal {
  #seq: number;

  readonly runId: string;
  private readonly store: ObjectStore;
  private readonly location: string;
  private readonly redactor: Redactor;
  private readonly clock: () => number;
  private readonly mirror: string | null;

  constructor(
    runId: string,
    store: ObjectStore,
    location: string,
    redactor: Redactor,
    clock: () => number,
    mirror: string | null,
    startSeq = 0,
  ) {
    this.runId = runId;
    this.store = store;
    this.location = location;
    this.redactor = redactor;
    this.clock = clock;
    this.mirror = mirror;
    this.#seq = startSeq;
  }

  /**
   * Writes one entry. The entry takes the next sequence number only once its write succeeded, or once its key reads back
   * after a write that reported a failure; a write that failed leaves the number to the next record, so the journal
   * never has a gap.
   */
  async record(step: string, state: JournalEntry["state"], data: Record<string, unknown> = {}): Promise<void> {
    const seq = this.#seq + 1;
    const entry: JournalEntry = { runId: this.runId, seq, step, state, at: this.clock(), data };
    const text = this.redactor.document(entry, 2);
    const key = this.location + keys.journal(this.runId, seq, step, state);
    try {
      await this.store.put(key, new TextEncoder().encode(text + "\n"), { contentType: "application/json" });
    } catch (error) {
      if ((await this.store.head(key).catch(() => null)) === null) throw error;
    }
    this.#seq = seq;
    if (this.mirror !== null) appendFileSync(this.mirror, this.redactor.document(entry) + "\n", { mode: 0o600 });
  }

  /** A journal of run `runId` after its entry `lastSeq`, written through this journal's store, location, redactor, clock and mirror. */
  continueRun(runId: string, lastSeq: number): Journal {
    return new Journal(runId, this.store, this.location, this.redactor, this.clock, this.mirror, lastSeq);
  }

  /** Ends the run; a run without this entry counts as open. */
  async finish(ok: boolean, data: Record<string, unknown> = {}): Promise<void> {
    await this.record(ok ? "run-done" : "run-failed", ok ? "done" : "failed", data);
  }
}

/** A run as its journal shows it. */
export interface RunSummary {
  runId: string;
  command: string;
  /** The environment the run's opening entry names, or null when it names none. */
  env: string | null;
  startedAt: number;
  lastAt: number;
  finished: boolean;
  /** Backup ids the run pinned or wrote. */
  backups: string[];
}

/** How long a run without a new journal entry still counts as open. */
export const RUN_STALE_MS = 2 * 60 * 60 * 1000;

/** Every run in the journal of the backup location; with `poll`, listed until two listings agree. */
export async function listRuns(store: ObjectStore, location: string, poll?: PollOptions): Promise<RunSummary[]> {
  const byRun = new Map<string, RunSummary>();
  const readable: Array<{ run: RunSummary; key: string }> = [];
  for (const info of poll === undefined
    ? await store.list(`${location}runs/`)
    : await stableList(store, `${location}runs/`, poll)) {
    const m = /^runs\/([^/]+)\/(\d{6})-(.+)-(started|done|failed|skipped)\.json$/.exec(info.key.slice(location.length));
    if (!m) continue;
    const runId = m[1] ?? "";
    const step = m[3] ?? "";
    let run = byRun.get(runId);
    if (!run) {
      run = {
        runId,
        command: "",
        env: null,
        startedAt: info.lastModified,
        lastAt: info.lastModified,
        finished: false,
        backups: [],
      };
      byRun.set(runId, run);
    }
    run.lastAt = Math.max(run.lastAt, info.lastModified);
    run.startedAt = Math.min(run.startedAt, info.lastModified);
    if (TERMINAL.has(step)) run.finished = true;
    if (step === "run" || /-backup$/.test(step) || step === "backup") readable.push({ run, key: info.key });
  }
  const entries = await inGroups(readable, async ({ key }) => {
    const data = await store.get(key);
    return data === null ? null : parseJson(data);
  });
  readable.forEach(({ run }, i) => {
    const entry = entries[i];
    const payload: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "data") : null;
    if (typeof payload === "object" && payload !== null) {
      const command: unknown = Reflect.get(payload, "command");
      const backup: unknown = Reflect.get(payload, "backupId");
      const env: unknown = Reflect.get(payload, "env");
      if (typeof command === "string") run.command = command;
      if (typeof command === "string" && typeof env === "string") run.env = env;
      if (typeof backup === "string" && !run.backups.includes(backup)) run.backups.push(backup);
    }
  });
  return [...byRun.values()].sort((a, b) => a.startedAt - b.startedAt);
}

/** Runs without an end entry whose last entry is younger than {@link RUN_STALE_MS}. */
export function openRuns(runs: readonly RunSummary[], now: number): RunSummary[] {
  return runs.filter((r) => !r.finished && now - r.lastAt < RUN_STALE_MS);
}
