import { OpsError } from "./errors.ts";
import { stamp, unstamp } from "./layout.ts";
import { fixedText, literal } from "./redact.ts";
import type { ObjectInfo, ObjectStore } from "./store.ts";

/** One replica generation as listed: its snapshot, its WAL segments and the side files next to them. */
export interface Generation {
  name: string;
  at: number;
  snapshot: ObjectInfo | null;
  segments: ObjectInfo[];
  files: Record<string, ObjectInfo>;
  /** Time of the newest segment, or of the snapshot when there is none. */
  lastFrameAt: number;
}

const GEN = /^gen\/(\d{8}T\d{6}Z(?:-[0-9a-f]+)?)\/(.+)$/;
export const SEGMENT = /^wal\/\d+-(\d+)-(\d{8}T\d{6}Z)\.wal$/;

async function namedGenerations(store: ObjectStore, prefix: string): Promise<Generation[]> {
  const byName = new Map<string, Generation>();
  for (const info of await store.list(`${prefix}gen/`)) {
    const m = GEN.exec(info.key.slice(prefix.length));
    if (!m) continue;
    const name = m[1] ?? "";
    const rest = m[2] ?? "";
    let gen = byName.get(name);
    if (!gen) {
      gen = {
        name,
        at: unstamp(name.slice(0, 16)),
        snapshot: null,
        segments: [],
        files: {},
        lastFrameAt: unstamp(name.slice(0, 16)),
      };
      byName.set(name, gen);
    }
    const segment = SEGMENT.exec(rest);
    if (rest === "snapshot.db") gen.snapshot = info;
    else if (segment) {
      gen.segments.push(info);
      gen.lastFrameAt = Math.max(gen.lastFrameAt, unstamp(segment[2] ?? ""));
    } else gen.files[rest] = info;
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const isGivenUp = (generation: Generation): boolean => generation.files["abandoned.json"] !== undefined;

/**
 * Generations under `prefix` that hold a snapshot, oldest first by name: the order every runtime restores by. One with
 * `abandoned.json` is left out: the app gave its snapshot up after an upload without an answer and went on in the
 * generation before it, so a snapshot that is there arrived late and lacks what was saved since.
 */
export async function listGenerations(store: ObjectStore, prefix: string): Promise<Generation[]> {
  return (await namedGenerations(store, prefix)).filter((g) => g.snapshot !== null && !isGivenUp(g));
}

const fingerprint = (gens: Generation[]): string => {
  const head = gens.at(-1);
  return head
    ? `${head.name}|${head.segments.map((s) => `${s.key}:${s.etag}`).join(",")}|${Object.keys(head.files).sort().join(",")}`
    : "";
};

/** Polling of a listing that may lag behind writes. */
export interface PollOptions {
  /** Consecutive identical listings needed. Default 2. */
  agree?: number;
  /** Listings at most. Default 30. */
  attempts?: number;
  /** Pause between listings in milliseconds. Default 1000. */
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function settled(list: () => Promise<Generation[]>, prefix: string, options: PollOptions): Promise<Generation[]> {
  const agree = options.agree ?? 2;
  const attempts = options.attempts ?? 30;
  const sleep = options.sleep ?? defaultSleep;
  let last = "";
  let same = 0;
  for (let i = 0; i < attempts; i++) {
    const gens = await list();
    const now = fingerprint(gens);
    same = now === last ? same + 1 : 1;
    last = now;
    if (same >= agree) return gens;
    await sleep(options.delayMs ?? 1000);
  }
  throw new OpsError(
    `the replica listing under ${prefix} did not settle after ${attempts} listings: two in a row never showed the same newest generation`,
    1,
    prefix,
    { hint: fixedText`run the command again; when it stays so, look for a second process that writes to this replica` },
  );
}

/** Lists until `agree` consecutive listings show the same newest generation with the same files, and returns that listing. */
export function stableGenerations(
  store: ObjectStore,
  prefix: string,
  options: PollOptions = {},
): Promise<Generation[]> {
  return settled(() => listGenerations(store, prefix), prefix, options);
}

/**
 * Like {@link stableGenerations}, with every generation that any file under `prefix` names, also one without a snapshot
 * or with `abandoned.json`: the store may still finish its snapshot, so a new generation is named after it. Not for
 * choosing what to read.
 */
export function stableNames(store: ObjectStore, prefix: string, options: PollOptions = {}): Promise<Generation[]> {
  return settled(() => namedGenerations(store, prefix), prefix, options);
}

/** The largest clock difference between this machine and the store that a promotion accepts. */
export const MAX_SKEW_MS = 30_000;

const isReadable = (generation: Generation): boolean => generation.snapshot !== null && !isGivenUp(generation);

const aheadOfStore = (ahead: readonly Generation[], newest: Generation, serverNow: number): OpsError => {
  const stamped = `is stamped ${Math.round((newest.at - serverNow) / 1000)} s after the store's time (limit ${MAX_SKEW_MS / 1000} s)`;
  const passed = fixedText`correct the clock of the machine the app runs on, then wait until the store's time has passed ${literal(new Date(newest.at).toISOString())}`;
  const cause = isReadable(newest)
    ? ` ${stamped}; a runtime whose clock ran ahead wrote it, and a start would still take it for the newest state`
    : isGivenUp(newest)
      ? `, whose snapshot the app gave up after an upload without an answer (abandoned.json), ${stamped}; 6.x does not know abandoned.json, so a start on it would take that snapshot, also one that arrives late, for the newest state`
      : `, which holds no snapshot, ${stamped}; a start would take its snapshot, should an upload the store has not finished still arrive, for the newest state`;
  return new OpsError(`refusing to promote: generation ${newest.name}${cause}`, 1, `gen/${newest.name}`, {
    hint: ahead.some(isReadable)
      ? passed
      : fixedText`${passed}; to promote before that, move every file of ${literal(ahead.map((g) => g.name).join(", "))} out of gen/, which does not help when a snapshot arrives there after that`,
  });
};

/**
 * The name a promotion gives its generation: server time rounded up to the next whole second and at least one second
 * after the newest of `existing`, which is the listing of {@link stableNames}. Refuses when the newest generation is
 * stamped more than {@link MAX_SKEW_MS} after `serverNow`, since the app could only start once the store's time passed
 * the new name.
 */
export function promotionName(existing: readonly Generation[], serverNow: number): { generation: string; at: number } {
  const newest = existing.at(-1);
  const ahead = existing.filter((g) => g.at - serverNow > MAX_SKEW_MS);
  if (newest && ahead.length > 0) throw aheadOfStore(ahead, newest, serverNow);
  const floor = newest ? newest.at + 1000 : 0;
  const at = Math.ceil(Math.max(serverNow, floor) / 1000) * 1000;
  return { generation: stamp(at), at };
}

/** Whether the app gave up the snapshot of generation `name` and left `abandoned.json` there. */
export async function gaveUp(store: ObjectStore, prefix: string, name: string): Promise<boolean> {
  return (await namedGenerations(store, prefix)).some((g) => g.name === name && isGivenUp(g));
}

/** What a replica prefix without a generation holds and what to do about it; `unfinished` names the unfinished placements there. */
export async function emptyReplica(
  store: ObjectStore,
  prefix: string,
  unfinished: readonly string[] = [],
): Promise<{ reason: string; hint: string }> {
  const besides =
    unfinished.length > 0
      ? ` besides the unfinished placement of a restore that failed (${unfinished.join(", ")})`
      : "";
  const finish = unfinished.length > 0 ? fixedText`run that restore again` : null;
  const givenUp = (await namedGenerations(store, prefix)).filter(isGivenUp).map((g) => g.name);
  if (givenUp.length === 0)
    return {
      reason: `the replica under ${prefix} has no generation${besides}`,
      hint: finish ?? fixedText`check that the app replicates and that app.replicaPrefix names the prefix it writes to`,
    };
  return {
    reason: `the replica under ${prefix} has no generation${besides} but ${givenUp.length} whose snapshot the app gave up after an upload without an answer (abandoned.json), the newest ${givenUp.at(-1) ?? ""}`,
    hint:
      finish ??
      fixedText`when the app runs, take a new snapshot there with replication.snapshot, which stores its whole database; without a running app, restore a backup`,
  };
}

/** The refusal of a replica prefix that holds no generation; `unfinished` names the unfinished placements there. */
export async function noGeneration(
  store: ObjectStore,
  prefix: string,
  unfinished: readonly string[] = [],
): Promise<OpsError> {
  const { reason, hint } = await emptyReplica(store, prefix, unfinished);
  return new OpsError(`${reason}, so there is no database to read`, 1, prefix, { hint });
}
