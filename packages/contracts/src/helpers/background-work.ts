import { AsyncResource } from "node:async_hooks";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";
import type { Content, ContentDocument, ContentError } from "../content.ts";
import { err, failure, isErr, ok, type KestrelError, type Result } from "../errors.ts";
import type { Document, Filter, Persistence, PersistenceError } from "../persistence2.ts";
import { eachPage } from "./paging.ts";

const STEP_MS = 10;
const FIRST_PAGE = 10;
const PAGE = 100;
const START_WAIT_MS = 1000;
const FIRST_RETRY_MS = 5000;
const LAST_RETRY_MS = 5 * 60_000;

/** The seconds a caller waits before it sends a request again that such a work refused. */
export const RETRY_AFTER_SECONDS = 5;

/** How far a build that is not complete yet is, in entries of the content model. */
export interface Building {
  done: number;
  total: number;
  /** The last attempt failed, and another one follows. */
  failed: boolean;
}

/** How far a build is, as the message of a refusal and the note of the health say it of `subject`. */
export function progressText(subject: string, { done, total, failed }: Building): string {
  if (failed) return `${subject} could not be built, and the next attempt follows`;
  return total === 0 ? `${subject} is being built` : `${subject} is being built, ${done} of ${total} entries are done`;
}

/** Awaited between the parts of a long work, so that the process answers requests meanwhile. */
export type Pace = () => Promise<void>;

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Answers a function that gives the event loop its turn once the work since the last turn took 10 ms, and returns at once before that. */
export function createPacer(): Pace {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < STEP_MS) return;
    await nextTurn();
    since = performance.now();
  };
}

/** Runs a computation that yields between its parts to its end, with `pace` at each of them. */
export async function runPaced<T>(work: Generator<void, T, void>, pace: Pace): Promise<T> {
  for (;;) {
    const part = work.next();
    if (part.done === true) return part.value;
    await pace();
  }
}

/** Runs a computation that yields between its parts to its end without a pause. */
export function runAtOnce<T>(work: Generator<void, T, void>): T {
  for (;;) {
    const part = work.next();
    if (part.done === true) return part.value;
  }
}

async function eachGrowingPage<T extends { id: string }, R, E>(
  read: (filter: Filter, options: { sort: { id: "asc" }; limit: number }) => Promise<Result<{ items: T[] }, R>>,
  { pace, adapts = true }: { pace: Pace; adapts?: boolean },
  visit: (items: T[]) => Promise<Result<"stop" | void, E>>,
): Promise<Result<void, R | E>> {
  let after: string | undefined;
  for (let limit = adapts ? FIRST_PAGE : PAGE; ;) {
    await pace();
    const asked = performance.now();
    const page = await read(after === undefined ? {} : { id: { gt: after } }, { sort: { id: "asc" }, limit });
    if (isErr(page)) return page;
    const took = performance.now() - asked;
    const visited = await visit(page.value.items);
    if (isErr(visited)) return visited;
    after = page.value.items.at(-1)?.id;
    if (visited.value === "stop" || after === undefined || page.value.items.length < limit) return ok();
    if (adapts) limit = took > STEP_MS ? Math.max(1, Math.floor(limit / 2)) : Math.min(PAGE, limit * 2);
  }
}

/**
 * Visits the entries of `type` in the order of their ids, in pages that grow and shrink with the time a read takes. The
 * walk goes on behind the last id it read, so an entry that is created or deleted meanwhile moves no other one out of a
 * page. `filter` narrows the entries, a hundred per page then, because `list` counts every match left with each page and a
 * smaller page takes no less time; one that names `id` is refused with `VALIDATION`, because the walk uses `id` as the
 * cursor. `visit` answers `"stop"` to end it early; an error of the store, or one `visit` answers, ends it and comes back
 * unchanged.
 */
export async function eachEntryPage<E = never>(
  content: Pick<Content, "list">,
  type: string,
  { pace, locale, filter = {} }: { pace: Pace; locale?: string | undefined; filter?: Filter },
  visit: (entries: ContentDocument[]) => Promise<Result<"stop" | void, E>>,
): Promise<Result<void, ContentError | E>> {
  if ("id" in filter)
    return err(failure("VALIDATION", "eachEntryPage: the filter must not name id, which pages the walk"));
  return eachGrowingPage(
    (behind, options) =>
      content.list(type, { ...filter, ...behind }, { ...(locale === undefined ? {} : { locale }), ...options }),
    { pace, adapts: Object.keys(filter).length === 0 },
    visit,
  );
}

/** {@link eachEntryPage} for the stored rows of `collection`. */
export function eachRowPage<E = never>(
  db: Pick<Persistence, "findMany">,
  collection: string,
  { pace }: { pace: Pace },
  visit: (rows: Document[]) => Promise<Result<"stop" | void, E>>,
): Promise<Result<void, PersistenceError | E>> {
  return eachGrowingPage<Document, PersistenceError, E>(
    (filter, options) => db.findMany(collection, filter, options),
    { pace },
    visit,
  );
}

/** Lets a walk over an index and the saves that write to it take turns entry by entry; see {@link createEntryTurns}. */
export interface EntryTurns {
  /** Runs what a save writes for `type/id`, at once. */
  saving: <T>(type: string, id: string, work: () => Promise<T>) => Promise<T>;
  /** Runs what the walk writes for `type/id`, after the saves of that entry and again when one overtook it. */
  walking: <T, E>(type: string, id: string, work: () => Promise<Result<T, E>>) => Promise<Result<T, E>>;
}

/**
 * Coordinates one walk that writes the rows of every entry with the saves of single entries. A save never waits for the
 * walk, since it may hold the store in an atomic group; the walk waits for the save and reads the entry again after it.
 */
export function createEntryTurns(): EntryTurns {
  const saves = new Map<string, Promise<void>>();
  let own: { key: string; overtaken: boolean } | null = null;
  const keyOf = (type: string, id: string): string => `${type}\u0000${id}`;
  return {
    saving(type, id, work) {
      const key = keyOf(type, id);
      if (own?.key === key) own.overtaken = true;
      const run = work();
      const settled: Promise<void> = Promise.allSettled([saves.get(key), run]).then(() => {
        if (saves.get(key) === settled) saves.delete(key);
      });
      saves.set(key, settled);
      return run;
    },
    async walking(type, id, work) {
      const key = keyOf(type, id);
      for (;;) {
        for (let save = saves.get(key); save !== undefined; save = saves.get(key)) await save;
        const mine = { key, overtaken: false };
        own = mine;
        const result = await work();
        if (isErr(result) || !mine.overtaken) return result;
      }
    },
  };
}

/** Removes the rows of `index` whose entry, named by `fromType` and `fromId`, is gone or of none of `types`. An error `stopped` answers ends it, and so does one of `mayDrop`, which is asked after the rows were read and ahead of each removal. */
export async function dropRowsOfMissing<E = never>(
  {
    db,
    index,
    content,
    types,
    pace,
    mayDrop,
  }: {
    db: Persistence;
    index: string;
    content: Pick<Content, "get">;
    types: readonly string[];
    pace: Pace;
    mayDrop?: () => Promise<Result<void, E>>;
  },
  stopped: () => E | null = () => null,
): Promise<Result<void, ContentError | PersistenceError | KestrelError<"VALIDATION"> | E>> {
  const stored = new Set<string>();
  return eachPage<Document & { fromType: string; fromId: string }, ContentError | PersistenceError | E>(
    db,
    index,
    { pageSize: PAGE },
    async (rows) => {
      const orphans: string[] = [];
      const missing = new Set<string>();
      for (const { id, fromType, fromId } of rows) {
        const key = `${fromType}\u0000${fromId}`;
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
      const may = await mayDrop?.();
      if (may !== undefined && isErr(may)) return may;
      const deleted = await db.deleteMany(index, { id: { in: orphans } });
      return isErr(deleted) ? deleted : ok();
    },
  );
}

/** Work a start begins and may go on with beside the server; see {@link createBesideWork}. */
export interface BesideWork<T> {
  /**
   * Waits for `first` for at most `waitMs`, one second by default. When it takes longer, `late` is called and the work
   * goes on. A failure within that time is thrown as `refused` words it and so fails the start.
   */
  start: <E>(
    first: () => Promise<Result<T, E>>,
    options: { late: () => void; refused: (error: E) => Error; waitMs?: number },
  ) => Promise<void>;
  /** Runs `work` beside the server, whatever request or atomic group the call comes from. */
  follow: (work: () => Promise<Result<T, unknown>>) => void;
  /** Logs `error`, with which the work failed, and tries it again after a growing pause until it succeeds. */
  retry: (error: unknown) => void;
  /** Resolves once nothing runs beside the server; a failed work that waits for its next attempt does not count. */
  idle: () => Promise<void>;
  /** Resolves once nothing runs beside the server and nothing is left to do, and rejects with the cause while a failed work waits for its next attempt. */
  settled: () => Promise<void>;
  /** Ends the attempts, calls `stop` and waits for what still runs. */
  end: (stop: () => Promise<void> | void) => Promise<void>;
}

/**
 * Runs work a module needs done after a start and must not hold up the server with. A failed one is tried `again` after
 * 5 s, then after twice as long each time up to 5 min, as long as it is `due`; `failed` is the line each failure logs,
 * with its cause and `retryInMs`.
 */
export function createBesideWork<T>({
  again,
  due,
  done,
  failed,
  logger,
}: {
  again: () => Promise<Result<T, unknown>>;
  due?: () => boolean;
  done: (value: T) => void;
  failed: string;
  logger: Logger;
}): BesideWork<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake = (): void => {};
  let ended = false;
  let beside: Promise<void> = Promise.resolve();
  let attempts: Promise<void> | undefined;
  let attempt: Promise<unknown> = Promise.resolve();
  let failure: { cause: unknown } | null = null;
  const sleep = (ms: number): Promise<null> =>
    new Promise((resolve) => {
      wake = () => resolve(null);
      timer = setTimeout(wake, ms);
    });

  const tryAgain = async (cause: unknown): Promise<void> => {
    let error = cause;
    for (let wait = FIRST_RETRY_MS; !ended; wait = Math.min(wait * 2, LAST_RETRY_MS)) {
      failure = { cause: error };
      logger.error(failed, { ...errorData(error), retryInMs: wait });
      const slept = sleep(wait);
      timer?.unref();
      await slept;
      if (ended) return;
      if (due?.() === false) return void (failure = null);
      const running = again().catch((thrown: unknown) => err(thrown));
      attempt = running;
      const result = await running;
      if (result.ok) {
        failure = null;
        return done(result.value);
      }
      error = result.error;
    }
  };

  const retry = AsyncResource.bind((error: unknown): void => {
    failure = { cause: error };
    if (ended) return;
    attempts ??= tryAgain(error).finally(() => {
      attempts = undefined;
    });
  });

  const goOn = (work: Promise<Result<T, unknown>>): void => {
    const before = beside;
    beside = work.then((result) => (result.ok ? done(result.value) : retry(result.error)), retry).then(() => before);
  };
  const follow = AsyncResource.bind((work: () => Promise<Result<T, unknown>>): void => goOn(work()));

  const idle = async (): Promise<void> => {
    await beside;
    await attempt;
  };

  return {
    retry,
    idle,
    follow(work) {
      if (!ended) follow(work);
    },
    async settled() {
      await idle();
      if (failure === null) return;
      const { cause } = failure;
      const message: unknown = Reflect.get(Object(cause), "message");
      throw cause instanceof Error
        ? cause
        : new Error(typeof message === "string" ? message : String(cause), { cause });
    },
    async start(first, { late, refused, waitMs = START_WAIT_MS }) {
      const running = first();
      const result = await (waitMs === Number.POSITIVE_INFINITY
        ? running
        : Promise.race([running, sleep(waitMs)]).finally(() => clearTimeout(timer)));
      if (result === null) {
        late();
        return goOn(running);
      }
      if (!result.ok) throw refused(result.error);
      done(result.value);
    },
    async end(stop) {
      ended = true;
      clearTimeout(timer);
      wake();
      await stop();
      await beside;
      await attempts;
    },
  };
}
