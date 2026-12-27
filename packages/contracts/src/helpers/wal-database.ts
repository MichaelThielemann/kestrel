import { DatabaseSync } from "node:sqlite";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";

const PROBE_MS = 10;
const SQLITE_BUSY = 5;

const isBusy = (thrown: unknown): boolean =>
  thrown instanceof Error &&
  "errcode" in thrown &&
  typeof thrown.errcode === "number" &&
  (thrown.errcode & 0xff) === SQLITE_BUSY;

/** How {@link openWalDatabase} opens a file. */
export interface OpenWalOptions {
  /** The module the error of a file that stays locked names. */
  module: string;
  /** How long the opening waits for another process. */
  waitMs: number;
  /** How long each later statement of the connection waits for one. */
  statementWaitMs: number;
  /** The setting that prolongs `waitMs`, for the error. */
  setting?: string;
}

/**
 * Opens the database `file` in WAL mode and blocks until another process that is opening, restoring or writing it lets
 * go. After `waitMs` it throws a `KestrelBootError` with the code `database-locked`; any other error of SQLite comes
 * back unchanged.
 *
 * `busy_timeout` alone does not cover this: SQLite gives up at once while another connection writes to a file that is
 * not in WAL mode yet, as a new or a restored one is.
 */
export function openWalDatabase(
  file: string,
  { module, waitMs, statementWaitMs, setting }: OpenWalOptions,
): DatabaseSync {
  const db = new DatabaseSync(file);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(deadline - performance.now()))}`);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(`PRAGMA busy_timeout = ${Math.trunc(statementWaitMs)}`);
      return db;
    } catch (thrown) {
      if (isBusy(thrown) && performance.now() < deadline) {
        Atomics.wait(pause, 0, 0, PROBE_MS);
        continue;
      }
      db.close();
      if (!isBusy(thrown)) throw thrown;
      const longer = setting === undefined ? "" : `, or raise ${setting}`;
      throw new KestrelBootError(
        module,
        `${file} could not be opened, because another process kept it locked for ${waitMs} ms; start again once that process has finished its start, its restore or its backup${longer}`,
        "database-locked",
        { cause: thrown },
      );
    }
  }
}
