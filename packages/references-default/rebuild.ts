import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";

export const INDEX = "references_index";
export const META = "references_meta";

/** `details.reason` of the refusal every read of the index answers with while the index is not complete. */
export const INDEX_BUILDING = "reference-index-building";

const EXTRACTION = "extraction";
const UNFINISHED = "";
const STEP_MS = 10;
const FIRST_PAGE = 10;
const PAGE = 100;
const RETRY_AFTER_SECONDS = 5;
const BOOT_WAIT_MS = 1000;
const FIRST_RETRY_MS = 5000;
const LAST_RETRY_MS = 5 * 60_000;

type RebuildError = KestrelError<"VALIDATION" | "NOT_FOUND" | "CONFLICT" | "TRANSIENT">;

/** How far the build of an index that is not complete yet is, in entries of the content model. */
export interface Building {
  done: number;
  total: number;
  /** The last attempt failed, and another one follows. */
  failed: boolean;
}

export interface Rebuilt {
  documents: number;
  entries: number;
}

export type Reconciled = { rebuilt: false } | ({ rebuilt: true } & Rebuilt);

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Answers a function that gives the event loop its turn once the work since the last turn took {@link STEP_MS}, and returns at once before that. */
export function createPacer(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < STEP_MS) return;
    await nextTurn();
    since = performance.now();
  };
}

const keyOf = (type: string, id: string): string => `${type}\u0000${id}`;

/** How far a build is, as the message of a refusal and the note of the health say it of `subject`. */
export function progressText(subject: string, { done, total, failed }: Building): string {
  if (failed) return `${subject} could not be built, and the next attempt follows`;
  return total === 0 ? `${subject} is being built` : `${subject} is being built, ${done} of ${total} entries are done`;
}

export interface RebuildInput {
  db: Persistence;
  content: Content;
  /** The hash of what the index extracts under the running configuration. */
  hash: string;
  /** The types whose entries have rows. */
  types: readonly string[];
  ready: Promise<void>;
  /** Replaces the rows of one entry by what its stored content holds. */
  write: (type: string, id: string) => Promise<Result<number, RebuildError>>;
}

/**
 * Builds the index entry by entry while the process goes on serving. The walk pages by id, so an entry that is created
 * or deleted meanwhile moves no other one out of a page. An entry whose rows a save writes at the same moment is read
 * again after it, and the save never waits for the walk, since it may hold the store in an atomic group.
 */
export function createRebuild({ db, content, hash, types, ready, write }: RebuildInput) {
  const saves = new Map<string, Promise<void>>();
  let own: { key: string; overtaken: boolean } | null = null;
  let building: Building | null = null;
  let complete = false;
  let stopping = false;
  let last: Promise<unknown> = Promise.resolve();

  const stopped = (): RebuildError | null => (stopping ? failure("TRANSIENT", "references/default: the work on the reference index was ended, because the server stops", { hint: "run the pipeline again once the server is up" }) : null);

  const alone = <T>(work: () => Promise<T>): Promise<T> => {
    const run = last.then(work);
    last = run.catch(() => undefined);
    return run;
  };

  const saving = <T>(type: string, id: string, work: () => Promise<T>): Promise<T> => {
    const key = keyOf(type, id);
    if (own?.key === key) own.overtaken = true;
    const run = work();
    const settled: Promise<void> = Promise.allSettled([saves.get(key), run]).then(() => {
      if (saves.get(key) === settled) saves.delete(key);
    });
    saves.set(key, settled);
    return run;
  };

  const reindex = async (type: string, id: string): Promise<Result<number, RebuildError>> => {
    const key = keyOf(type, id);
    for (;;) {
      for (let save = saves.get(key); save !== undefined; save = saves.get(key)) await save;
      const mine = { key, overtaken: false };
      own = mine;
      const count = await write(type, id);
      if (isErr(count) || !mine.overtaken) return count;
    }
  };

  const countEntries = async (): Promise<Result<number, RebuildError>> => {
    let total = 0;
    for (const type of types) {
      const page = await content.list(type, {}, { limit: 1 });
      if (isErr(page)) return page;
      total += page.value.total;
    }
    return ok(total);
  };

  const walk = async (pace: () => Promise<void>, indexed: () => void): Promise<Result<Rebuilt, RebuildError>> => {
    let documents = 0;
    let entries = 0;
    for (const type of types) {
      let after: string | undefined;
      for (let limit = FIRST_PAGE; ; ) {
        await pace();
        const asked = performance.now();
        const page = await content.list(type, after === undefined ? {} : { id: { gt: after } }, { sort: { id: "asc" }, limit });
        if (isErr(page)) return page;
        const took = performance.now() - asked;
        for (const { id } of page.value.items) {
          await pace();
          const end = stopped();
          if (end !== null) return err(end);
          const count = await reindex(type, id);
          if (isErr(count)) return count;
          documents += 1;
          entries += count.value;
          indexed();
        }
        after = page.value.items.at(-1)?.id;
        if (after === undefined || page.value.items.length < limit) break;
        limit = took > STEP_MS ? Math.max(1, Math.floor(limit / 2)) : Math.min(PAGE, limit * 2);
      }
    }
    return ok({ documents, entries });
  };

  const dropOrphans = async (pace: () => Promise<void>): Promise<Result<void, RebuildError>> => {
    const stored = new Set<string>();
    return eachPage<Document & { fromType: string; fromId: string }, RebuildError>(db, INDEX, { pageSize: PAGE }, async (rows) => {
      const orphans: string[] = [];
      const missing = new Set<string>();
      for (const { id, fromType, fromId } of rows) {
        const key = keyOf(fromType, fromId);
        if (!stored.has(key) && !missing.has(key)) {
          await pace();
          const end = stopped();
          if (end !== null) return err(end);
          const doc = types.includes(fromType) ? await content.get(fromType, fromId) : ok(null);
          if (isErr(doc)) return doc;
          (doc.value?.id === fromId ? stored : missing).add(key);
        }
        if (missing.has(key)) orphans.push(id);
      }
      if (orphans.length === 0) return ok();
      const deleted = await db.deleteMany(INDEX, { id: { in: orphans } });
      return isErr(deleted) ? deleted : ok();
    });
  };

  const readHash = async (): Promise<Result<string | null, RebuildError>> => {
    const row = await db.findOne<Document & { hash: string }>(META, { id: EXTRACTION });
    return isErr(row) ? row : ok(row.value?.hash ?? null);
  };

  const writeHash = async (value: string): Promise<Result<void, RebuildError>> => {
    const stored = await readHash();
    if (isErr(stored)) return stored;
    const written = stored.value === null ? await db.createOne(META, { id: EXTRACTION, hash: value }) : await db.updateOne(META, EXTRACTION, { hash: value });
    return isErr(written) ? written : ok();
  };

  const build = async (): Promise<Result<Rebuilt, RebuildError>> => {
    const progress = building;
    if (progress !== null) {
      const total = await countEntries();
      if (isErr(total)) return total;
      Object.assign(progress, { done: 0, total: total.value, failed: false });
    }
    const pace = createPacer();
    const walked = await walk(pace, () => {
      if (progress === null) return;
      progress.done += 1;
      progress.total = Math.max(progress.total, progress.done);
    });
    if (isErr(walked)) return walked;
    const dropped = await dropOrphans(pace);
    if (isErr(dropped)) return dropped;
    const written = await writeHash(hash);
    if (isErr(written)) return written;
    building = null;
    complete = true;
    return walked;
  };

  const orFailed = async <T>(work: () => Promise<Result<T, RebuildError>>): Promise<Result<T, RebuildError>> => {
    let succeeded = false;
    try {
      const result = await work();
      succeeded = !isErr(result);
      return result;
    } finally {
      if (!succeeded && building !== null) building.failed = true;
    }
  };

  const rebuild = (): Promise<Result<Rebuilt, RebuildError>> =>
    alone(() =>
      orFailed(async () => {
        await ready;
        return build();
      }),
    );

  return {
    alone,
    saving,
    rebuild,
    stopped,
    building: (): Building | null => (building === null ? null : { ...building }),

    /** The refusal of a read of the index while it is not complete, else `null`. */
    refusal: (): KestrelError<"TRANSIENT"> | null => {
      if (building === null) return null;
      const { failed, ...progress } = building;
      return failure("TRANSIENT", `references/default: the reference index cannot be read: ${progressText("it", building)}`, {
        details: { reason: INDEX_BUILDING, ...progress, ...(failed ? { failed } : {}), retryAfterSeconds: RETRY_AFTER_SECONDS },
        hint: failed ? "remove the cause the log line \"references/default: the reference index could not be built\" names; the next attempt starts by itself" : "wait until the index is built and send the request again; `kestrel status` shows how far it is",
      });
    },

    reconcile: async (): Promise<Result<Reconciled, RebuildError>> => {
      if (complete) return ok({ rebuilt: false });
      building ??= { done: 0, total: 0, failed: false };
      return orFailed<Reconciled>(async () => {
        await ready;
        const stored = await readHash();
        if (isErr(stored)) return stored;
        if (stored.value === hash) {
          building = null;
          complete = true;
          return ok({ rebuilt: false });
        }
        const marked = stored.value === null ? ok() : await writeHash(UNFINISHED);
        if (isErr(marked)) return marked;
        const built = await rebuild();
        return isErr(built) ? built : ok({ rebuilt: true, ...built.value });
      });
    },

    /** Ends the work on the index after the entry it is at; an index that is not complete is built anew at the next start. */
    stop: async (): Promise<void> => {
      stopping = true;
      await last;
    },
  };
}

interface Startable {
  reconcile(): Promise<Result<Reconciled, RebuildError>>;
  stop(): Promise<void>;
}

/**
 * Brings the index to the running configuration. It answers once that is done, or after {@link BOOT_WAIT_MS} while the
 * build goes on beside the server. A build that fails within that time fails the start; a later failure is logged and
 * tried again after a growing pause. The answered function ends the build and the attempts.
 */
export async function buildAtStart(refs: Startable, logger: Logger): Promise<() => Promise<void>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake = (): void => {};
  let ended = false;
  const sleep = (ms: number): Promise<null> =>
    new Promise((resolve) => {
      wake = () => resolve(null);
      timer = setTimeout(wake, ms);
    });

  const logged = (built: Reconciled): void => {
    if (built.rebuilt) logger.info("references/default: index rebuilt", { documents: built.documents, entries: built.entries });
  };

  const goOn = async (first: Promise<Result<Reconciled, RebuildError>>): Promise<void> => {
    let attempt = first;
    for (let wait = FIRST_RETRY_MS; ; wait = Math.min(wait * 2, LAST_RETRY_MS)) {
      const built = await attempt.catch((error: unknown) => err(error));
      if (built.ok) return logged(built.value);
      if (ended) return;
      logger.error("references/default: the reference index could not be built, so what reads it is refused until an attempt succeeds", { ...errorData(built.error), retryInMs: wait });
      const slept = sleep(wait);
      timer?.unref();
      await slept;
      if (ended) return;
      attempt = refs.reconcile();
    }
  };

  const first = refs.reconcile();
  const built = await Promise.race([first, sleep(BOOT_WAIT_MS)]).finally(() => clearTimeout(timer));
  let going: Promise<void> | undefined;
  if (built === null) {
    logWarn(logger, "references/default: the reference index is still being built, so deletes, usage lists and the report of missing targets are refused with 503 until it is complete", { hint: "wait for the line \"references/default: index rebuilt\"; `kestrel status` shows how far it is" });
    going = goOn(first);
  } else if (isErr(built)) {
    throw new Error(`references/default: the reference index could not be rebuilt: ${built.error.message}`);
  } else {
    logged(built.value);
  }
  return async () => {
    ended = true;
    clearTimeout(timer);
    wake();
    await refs.stop();
    await going;
  };
}
