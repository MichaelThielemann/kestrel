import { Worker } from "node:worker_threads";
import { backfillAttempted } from "./databaseFiles.ts";
import { COPY_BACK, RESTART } from "./workerScripts.ts";

const RUN = 1;
const CANCEL = 2;
const CHECKPOINTING = 1;
const RETURNED = 2;
const START_WAIT_MS = 50;
const START_POLL_MS = 0.05;

/** One passive checkpoint on a worker thread that waits until it is started. */
export interface CopyBack {
  /** Starts the checkpoint; returns once it has set out to copy frames or is done, after 50 ms at the latest. */
  start(): void;
  /** Ends the worker without a checkpoint unless it was started. */
  cancel(): void;
  /** Resolves once the worker is done, also when its checkpoint failed. */
  done: Promise<void>;
}

/** Starts a worker that is ready to copy the WAL of `file` back into it; null when it could not be started. */
export async function prepareCopyBack(file: string): Promise<CopyBack | null> {
  const attempted = await backfillAttempted(file);
  const signal = new Int32Array(new SharedArrayBuffer(8));
  let worker: Worker;
  try {
    worker = new Worker(COPY_BACK, {
      eval: true,
      workerData: { file, signal: signal.buffer },
      execArgv: ["--disable-warning=ExperimentalWarning"],
    });
  } catch {
    await attempted?.release();
    return null;
  }
  const done = new Promise<void>((resolve) => {
    worker.once("error", () => resolve());
    worker.once("exit", () => resolve());
  }).then(() => attempted?.release());
  const wake = (command: number): boolean => {
    if (Atomics.compareExchange(signal, 0, 0, command) !== 0) return false;
    Atomics.notify(signal, 0);
    return true;
  };
  const copyBack: CopyBack = {
    start: () => {
      const before = attempted?.read() ?? null;
      if (!wake(RUN)) return;
      const deadline = performance.now() + START_WAIT_MS;
      for (
        let state = Atomics.load(signal, 1);
        state !== RETURNED && performance.now() < deadline;
        state = Atomics.load(signal, 1)
      ) {
        if (state === CHECKPOINTING && (before === null || attempted?.read() !== before)) return;
        Atomics.wait(
          signal,
          1,
          state,
          state === CHECKPOINTING ? START_POLL_MS : Math.max(0, deadline - performance.now()),
        );
      }
    },
    cancel: () => {
      wake(CANCEL);
    },
    done,
  };
  return new Promise<CopyBack | null>((resolve) => {
    worker.once("message", () => resolve(copyBack));
    void done.then(() => resolve(null));
  });
}

const RESTART_RETRY_MS = 1000;
const RESTART_PROBE_MS = 0.5;

/** Retries a restarting checkpoint of `file` on a worker thread for up to a second; `done` says whether one succeeded. */
export function restartOnWorker(file: string): { done: Promise<boolean>; cancel: () => void } {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const cancel = (): void => {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  };
  let worker: Worker;
  try {
    worker = new Worker(RESTART, {
      eval: true,
      workerData: { file, signal: signal.buffer, ms: RESTART_RETRY_MS, probeMs: RESTART_PROBE_MS },
      execArgv: ["--disable-warning=ExperimentalWarning"],
    });
  } catch {
    return { done: Promise.resolve(false), cancel };
  }
  const done = new Promise<boolean>((resolve) => {
    worker.once("message", (restarted: unknown) => resolve(restarted === true));
    worker.once("error", () => resolve(false));
    worker.once("exit", () => resolve(false));
  });
  return { done, cancel };
}

/** Copies the WAL of `file` back into it once on a worker thread; resolves also when that failed. */
export async function copyBackOnWorker(file: string): Promise<void> {
  const copyBack = await prepareCopyBack(file);
  if (copyBack === null) return;
  copyBack.start();
  await copyBack.done;
}
