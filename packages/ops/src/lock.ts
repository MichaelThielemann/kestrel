import { hostname } from "node:os";
import type { OpsContext } from "./context.ts";
import { OpsError } from "./errors.ts";
import { confirm } from "./questions.ts";
import { jsonBytes, keys } from "./layout.ts";
import { fixedText, literal } from "./redact.ts";
import type { PollOptions } from "./replica.ts";
import type { ObjectStore } from "./store.ts";

/** A held lock as the trace in the backup location shows it. */
export interface HeldLock {
  runId: string;
  command: string;
  host: string;
  pid: number;
  since: number;
  lastBeat: number;
}

/** How long a lock without a heartbeat still counts as held. */
export const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
/** The interval of a lock's heartbeat. */
export const BEAT_MS = 10 * 60 * 1000;

/** Locks whose trace has no release entry and whose last heartbeat is younger than {@link LOCK_STALE_MS}. */
export async function heldLocks(store: ObjectStore, location: string, now: number): Promise<HeldLock[]> {
  return (await lockTrace(store, location, now)).held;
}

async function lockTrace(
  store: ObjectStore,
  location: string,
  now: number,
): Promise<{ held: HeldLock[]; released: Set<string> }> {
  const byRun = new Map<string, { start: string | null; released: boolean; since: number; lastBeat: number }>();
  for (const info of await store.list(`${location}locks/`)) {
    const m = /^locks\/([^/]+)\/\d{8}T\d{6}Z-(start|beat|released)-[0-9a-f]{4}\.json$/.exec(
      info.key.slice(location.length),
    );
    if (!m) continue;
    const runId = m[1] ?? "";
    const entry = byRun.get(runId) ?? {
      start: null,
      released: false,
      since: info.lastModified,
      lastBeat: info.lastModified,
    };
    if (m[2] === "start") entry.start = info.key;
    if (m[2] === "released") entry.released = true;
    entry.since = Math.min(entry.since, info.lastModified);
    entry.lastBeat = Math.max(entry.lastBeat, info.lastModified);
    byRun.set(runId, entry);
  }
  const out: HeldLock[] = [];
  for (const [runId, entry] of byRun) {
    if (entry.released || now - entry.lastBeat >= LOCK_STALE_MS || entry.start === null) continue;
    const data = await store.get(entry.start);
    const parsed: unknown = data === null ? {} : JSON.parse(new TextDecoder().decode(data));
    const field = (name: string): unknown =>
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, name) : undefined;
    const command = field("command");
    const host = field("host");
    const pid = field("pid");
    out.push({
      runId,
      command: typeof command === "string" ? command : "",
      host: typeof host === "string" ? host : "",
      pid: typeof pid === "number" ? pid : 0,
      since: entry.since,
      lastBeat: entry.lastBeat,
    });
  }
  return { held: out, released: new Set([...byRun].filter(([, entry]) => entry.released).map(([runId]) => runId)) };
}

const holder = (lock: HeldLock): string =>
  fixedText`${literal(lock.runId)} (${literal(lock.command)}) on ${lock.host}, pid ${lock.pid}`;

/** A lock this run took. */
export interface Lock {
  release(): Promise<void>;
}

/**
 * Takes the tool's lock for a run. The store offers no conditional write, so the lock is a trace of write-once keys:
 * a start entry, a heartbeat every ten minutes and a release entry. When another run seems to hold one it lists them a
 * second time after a wait, since a listing that lags can show the start of a lock before its release, and refuses
 * unless that listing shows the release of each lock the first one found held; one it lacks altogether counts as held.
 * The hard serialization of runs belongs to whatever starts them (one operator, or an exclusive CI environment).
 */
export async function acquireLock(
  store: ObjectStore,
  location: string,
  runId: string,
  command: string,
  clock: () => number,
  poll: PollOptions = {},
): Promise<Lock> {
  const byOthers = (locks: readonly HeldLock[]): HeldLock[] => locks.filter((lock) => lock.runId !== runId);
  const seen = byOthers(await heldLocks(store, location, clock()));
  let other: HeldLock | undefined;
  if (seen.length > 0) {
    await (poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))))(poll.delayMs ?? 1000);
    const { held, released } = await lockTrace(store, location, clock());
    other = byOthers(held)[0] ?? seen.find((lock) => !released.has(lock.runId));
  }
  if (other)
    throw new OpsError(
      fixedText`another run holds the lock: ${holder(other)}, since ${literal(new Date(other.since).toISOString())}`,
      1,
      "lock",
      {
        hint: fixedText`wait until that process has ended; only when it no longer runs, run the command again with --break-lock and the answer "break-lock": "accept", since two runs at once can mix their states in the store`,
      },
    );
  await store.put(
    location + keys.lock(runId, clock(), "start"),
    jsonBytes({ runId, command, host: hostname(), pid: process.pid, at: clock() }),
    { contentType: "application/json" },
  );
  const timer = setInterval(() => {
    store
      .put(location + keys.lock(runId, clock(), "beat"), jsonBytes({ runId, at: clock() }), {
        contentType: "application/json",
      })
      .catch(() => undefined);
  }, BEAT_MS);
  timer.unref();
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      await store.put(location + keys.lock(runId, clock(), "released"), jsonBytes({ runId, at: clock() }), {
        contentType: "application/json",
      });
    },
  };
}

/** Releases the locks other runs hold, after the `break-lock` answer, for a run that ended without releasing its lock. */
export async function breakLocks(
  ctx: Pick<OpsContext, "backups" | "location" | "clock" | "answers" | "journal">,
  runId: string,
): Promise<string[]> {
  const others = (await heldLocks(ctx.backups, ctx.location, ctx.clock())).filter((l) => l.runId !== runId);
  for (const other of others) {
    await confirm(
      ctx.answers,
      "break-lock",
      fixedText`release the lock of run ${holder(other)}, last heartbeat ${literal(new Date(other.lastBeat).toISOString())}; only when that run is no longer running`,
    );
    await ctx.backups.put(
      ctx.location + keys.lock(other.runId, ctx.clock(), "released"),
      jsonBytes({ runId: other.runId, brokenBy: runId, at: ctx.clock() }),
      { contentType: "application/json" },
    );
    await ctx.journal.record("break-lock", "done", { runId: other.runId });
  }
  return others.map((l) => l.runId);
}
