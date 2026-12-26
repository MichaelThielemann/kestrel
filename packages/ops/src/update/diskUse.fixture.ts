import { once } from "node:events";
import { Worker } from "node:worker_threads";

const WATCHER = `
const { readdirSync, statSync } = require("node:fs");
const { join } = require("node:path");
const { workerData, parentPort } = require("node:worker_threads");
const { dirs, shared } = workerData;
const state = new Int32Array(shared);
const sizes = (dir) => {
  let sum = 0;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try { sum += entry.isDirectory() ? sizes(path) : statSync(path).size; } catch { continue; }
  }
  return sum;
};
parentPort.postMessage("ready");
while (Atomics.load(state, 0) === 0) {
  const now = Math.ceil(dirs.reduce((sum, dir) => sum + sizes(dir), 0) / 1024);
  Atomics.store(state, 1, now);
  if (now > Atomics.load(state, 2)) Atomics.store(state, 2, now);
  Atomics.add(state, 3, 1);
  Atomics.wait(state, 0, 0, 1);
}
`;

/** What {@link watchDisk} saw of the watched folders, in bytes. */
export interface DiskWatch {
  /** The most they held at once since the last call. */
  peak(): number;
  stop(): Promise<void>;
}

/** Adds up the files below `dirs` about every millisecond on a thread of its own, so the files of a call that blocks this one count too. */
export async function watchDisk(dirs: readonly string[]): Promise<DiskWatch> {
  const shared = new SharedArrayBuffer(16);
  const state = new Int32Array(shared);
  const worker = new Worker(WATCHER, { eval: true, workerData: { dirs, shared } });
  await once(worker, "message");
  return {
    peak() {
      const round = Atomics.load(state, 3);
      while (Atomics.load(state, 3) < round + 2) Atomics.wait(state, 3, Atomics.load(state, 3), 1);
      return Atomics.exchange(state, 2, Atomics.load(state, 1)) * 1024;
    },
    async stop() {
      const ended = once(worker, "exit");
      Atomics.store(state, 0, 1);
      Atomics.notify(state, 0);
      await ended;
    },
  };
}
