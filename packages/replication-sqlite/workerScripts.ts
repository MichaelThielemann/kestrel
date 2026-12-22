/** The script of the worker that copies the WAL back with one passive checkpoint once it is woken. */
export const COPY_BACK = `
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
const signal = new Int32Array(workerData.signal);
const db = new DatabaseSync(workerData.file);
try {
  const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
  parentPort.postMessage("ready");
  Atomics.wait(signal, 0, 0);
  if (Atomics.load(signal, 0) === 1) {
    Atomics.store(signal, 1, 1);
    Atomics.notify(signal, 1);
    checkpoint.get();
    Atomics.store(signal, 1, 2);
    Atomics.notify(signal, 1);
  }
} finally {
  db.close();
}
`;

/** The script of the worker that retries a restarting checkpoint until it succeeds, is cancelled or its time is up. */
export const RESTART = `
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
const signal = new Int32Array(workerData.signal);
const db = new DatabaseSync(workerData.file);
let restarted = false;
try {
  const restart = db.prepare("PRAGMA wal_checkpoint(RESTART)");
  const until = Date.now() + workerData.ms;
  while (!restarted && Atomics.load(signal, 0) === 0 && Date.now() < until) {
    restarted = restart.get().busy === 0;
    if (!restarted) Atomics.wait(signal, 0, 0, workerData.probeMs);
  }
} finally {
  db.close();
}
parentPort.postMessage(restarted);
`;
