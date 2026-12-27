import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import {
  createBesideWork,
  createEntryTurns,
  createPacer,
  dropRowsOfMissing,
  eachEntryPage,
  progressText,
  RETRY_AFTER_SECONDS,
  type Building,
  type Pace,
} from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { PendingMigration } from "@michaelthielemann/kestrel-contracts/migrations";
import { isShared, type Store, type Written } from "@michaelthielemann/kestrel-contracts/helpers/entry-rows";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import type { Doubt, IndexOwner } from "./owner.ts";

export const INDEX = "references_index";

/** `details.reason` of the refusal every read of the index answers with while the index is not complete. */
export const INDEX_BUILDING = "reference-index-building";

/** `details.reason` of the refusal while a migration is not applied, which only applying it ends. */
export const INDEX_MIGRATION_PENDING = "reference-index-migration-pending";

/** `details.reason` of a rebuild that was given up, because another process has taken the index over meanwhile. */
export const INDEX_TAKEN_OVER = "reference-index-taken-over";

type RebuildError = KestrelError<"VALIDATION" | "NOT_FOUND" | "CONFLICT" | "TRANSIENT" | "INTERNAL">;

export interface Rebuilt {
  documents: number;
  entries: number;
}

function buildingRefusal(building: Building): KestrelError<"TRANSIENT"> {
  const { failed, ...progress } = building;
  return failure(
    "TRANSIENT",
    `references/default: the reference index cannot be read: ${progressText("it", building)}`,
    {
      details: {
        reason: INDEX_BUILDING,
        ...progress,
        ...(failed ? { failed } : {}),
        retryAfterSeconds: RETRY_AFTER_SECONDS,
      },
      hint: failed
        ? 'remove the cause the log line "references/default: the reference index could not be built" names; the next attempt starts by itself'
        : "wait until the index is built and send the request again; `kestrel status` shows how far it is",
    },
  );
}

const RUN_ONE_CONFIGURATION =
  "end the processes that still run with another configuration or release; until then each of them builds the index for itself before it reads it";

const DOUBTS: Readonly<Record<Doubt, { text: string; hint: string }>> = {
  "other-process": {
    text: "another process is building it",
    hint: "wait until it is built and send the request again",
  },
  "stopped-halfway": {
    text: "the process that built it stopped halfway, so it is built anew",
    hint: "wait until it is built and send the request again",
  },
  "other-configuration": {
    text: "a process with another configuration has built it, so it is built anew",
    hint: RUN_ONE_CONFIGURATION,
  },
  "entries-outdated": {
    text: "a process with another configuration has saved entries, whose references are read again first",
    hint: RUN_ONE_CONFIGURATION,
  },
};

const doubtText = (doubt: Doubt): string => `the reference index cannot be read: ${DOUBTS[doubt].text}`;

function doubtRefusal(doubt: Doubt): KestrelError<"TRANSIENT"> {
  return failure("TRANSIENT", `references/default: ${doubtText(doubt)}`, {
    details: { reason: INDEX_BUILDING, cause: doubt, done: 0, total: 0, retryAfterSeconds: RETRY_AFTER_SECONDS },
    hint: DOUBTS[doubt].hint,
  });
}

const isTakenOver = (error: unknown): boolean =>
  isRecord(error) && isRecord(error.details) && error.details.reason === INDEX_TAKEN_OVER;

const takenOver = (): KestrelError<"TRANSIENT"> =>
  failure(
    "TRANSIENT",
    "references/default: the rebuild of the reference index was given up, because another process has taken it over",
    {
      details: { reason: INDEX_TAKEN_OVER },
      hint: "end the processes that still run with another configuration or release, then run `references.rebuild` again",
    },
  );

const APPLY_HINT =
  'apply the migration: run a pipeline with `migrations.apply`, or start once with `mode: "apply"` in the config of the migrations module';

function pendingRefusal(migrations: readonly PendingMigration[]): KestrelError<"TRANSIENT"> {
  const refused = failure(
    "TRANSIENT",
    `references/default: the reference index cannot be read: ${pendingText(migrations)}`,
    {
      details: { reason: INDEX_MIGRATION_PENDING, migrations: migrations.map(({ id }) => id) },
      hint: APPLY_HINT,
    },
  );
  return { ...refused, retryable: false };
}

export type Reconciled = { rebuilt: false } | ({ rebuilt: true } & Rebuilt);

function missedText(migrations: readonly PendingMigration[]): string {
  const names = migrations.map(({ id, collection }) => `${id} (${collection})`).join(", ");
  return `the references in entries that wait for ${migrations.length === 1 ? "a migration that is" : "migrations that are"} not applied: ${names}`;
}

/** What the index misses while `migrations` are not applied, as the message of a refusal and the note of the health say it. */
export const pendingText = (migrations: readonly PendingMigration[]): string => `it misses ${missedText(migrations)}`;

/** What decides whether the stored index is the complete one, apart from the entries themselves. */
export interface IndexBasis {
  hash: string;
  /** The migrations that are not applied, so entries may hold references where the content model names no field. */
  pending: readonly PendingMigration[];
}

/** What a read of the index may find wrong with it. */
export interface ReadFindings {
  /** The index has to be built anew or in part: a migration was applied after the build, or `doubt` says what another process did. */
  outdated: (doubt?: Doubt) => void;
  /** `migrations` are not applied, so the read is refused. */
  pending: (migrations: readonly PendingMigration[]) => void;
}

export interface RebuildInput {
  db: Store;
  content: Content;
  basisNow: () => Promise<Result<IndexBasis, RebuildError>>;
  /** The types whose entries have rows. */
  types: readonly string[];
  ready: Promise<void>;
  owner: IndexOwner;
  /** Replaces the rows of one entry by what its stored content holds, or notes the entry when the index is another configuration's. */
  write: (type: string, id: string) => Promise<Result<Written, RebuildError>>;
}

/**
 * Builds the index entry by entry while the process goes on serving. The walk pages by id, so an entry that is created
 * or deleted meanwhile moves no other one out of a page. An entry whose rows a save writes at the same moment is read
 * again after it, and the save never waits for the walk, since it may hold the store in an atomic group.
 *
 * From the call of a rebuild the index counts as incomplete: here through `building`, and for the next start and for
 * other processes through a stored state that matches none, written ahead of the first changed row. Only the build of the
 * newest call ends that, and its result is the answer to every call that is still open. A build that finds the index in
 * the hands of another configuration gives up; the next read builds it anew.
 */
export function createRebuild({ db, content, basisNow, types, ready, owner, write }: RebuildInput) {
  const turns = createEntryTurns();
  let building: Building | null = null;
  let pending: readonly PendingMigration[] = [];
  let builtWith: string | null = null;
  let findings: ReadFindings | null = null;
  let asked = 0;
  let newest: Promise<Result<Rebuilt, RebuildError> | null> = Promise.resolve(null);
  let stopping = false;
  let last: Promise<unknown> = Promise.resolve();
  let lastMark: Promise<unknown> = Promise.resolve();

  const stopped = (): RebuildError | null =>
    stopping
      ? failure(
          "TRANSIENT",
          "references/default: the work on the reference index was ended, because the server stops",
          { hint: "run the pipeline again once the server is up" },
        )
      : null;

  const marking = <T>(work: () => Promise<T>): Promise<T> => {
    const run = lastMark.then(work);
    lastMark = run.catch(() => undefined);
    return run;
  };

  const alone = <T>(work: () => Promise<T>): Promise<T> => {
    const run = last.then(work);
    last = run.catch(() => undefined);
    return run;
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

  const walk = async (pace: Pace, indexed: () => void): Promise<Result<Rebuilt, RebuildError>> => {
    let documents = 0;
    let entries = 0;
    for (const type of types) {
      const walked = await eachEntryPage<RebuildError>(content, type, { pace }, async (page) => {
        for (const { id } of page) {
          await pace();
          const end = stopped();
          if (end !== null) return err(end);
          const count = await turns.walking(type, id, () => write(type, id));
          if (isErr(count)) return count;
          if (!count.value.own) return err(takenOver());
          documents += 1;
          entries += count.value.entries;
          indexed();
        }
        return ok();
      });
      if (isErr(walked)) return walked;
    }
    return ok({ documents, entries });
  };

  const leaveTo = (hash: string): void => {
    builtWith = hash;
    building = null;
  };

  const readBasis = async (): Promise<Result<IndexBasis, RebuildError>> => {
    const basis = await basisNow();
    if (!isErr(basis)) pending = basis.value.pending;
    return basis;
  };

  const markUnfinished = (): Promise<Result<void, RebuildError>> =>
    marking(async () => {
      await ready;
      const marked = await owner.claim();
      if (!isErr(marked)) return ok();
      return err(
        failure(
          "TRANSIENT",
          `references/default: the reference index was not rebuilt, and a start before the next attempt may take it for complete, because it could not be marked as unfinished: ${marked.error.message}`,
          { cause: marked.error },
        ),
      );
    });

  const markComplete = (turn: number, hash: string): Promise<Result<void, RebuildError>> =>
    marking(async () => {
      if (turn !== asked) return ok();
      const written = await owner.complete(hash);
      if (isErr(written)) return written;
      if (!written.value) return err(takenOver());
      if (turn === asked) leaveTo(hash);
      return ok();
    });

  const pacer = (): Pace => {
    const turn = createPacer();
    return async () => {
      await turn();
      await owner.pulse();
    };
  };

  const readNoted = (pace: Pace): Promise<Result<boolean, RebuildError>> =>
    owner.eachNoted<RebuildError>(pace, async (type, id) => {
      const end = stopped();
      if (end !== null) return err(end);
      const written = await turns.walking(type, id, () => write(type, id));
      return isErr(written) ? written : ok(written.value.own);
    });

  const stillOwn = async (): Promise<Result<void, RebuildError>> => {
    const own = isShared(db) ? await owner.isOwn() : ok(true);
    if (isErr(own)) return own;
    return own.value ? ok() : err(takenOver());
  };

  const buildAll = async (progress: Building): Promise<Result<Rebuilt, RebuildError>> => {
    const total = await countEntries();
    if (isErr(total)) return total;
    Object.assign(progress, { done: 0, total: total.value, failed: false });
    const pace = pacer();
    const walked = await walk(pace, () => {
      progress.done += 1;
      progress.total = Math.max(progress.total, progress.done);
    });
    if (isErr(walked)) return walked;
    const dropped = await dropRowsOfMissing<RebuildError>(
      { db, index: INDEX, content, types, pace, mayDrop: stillOwn },
      stopped,
    );
    if (isErr(dropped)) return dropped;
    const noted = await readNoted(pace);
    if (isErr(noted)) return noted;
    return noted.value ? walked : err(takenOver());
  };

  const build = async (turn: number, progress: Building): Promise<Result<Rebuilt, RebuildError>> => {
    const basis = await readBasis();
    if (isErr(basis)) return basis;
    const built = await buildAll(progress);
    const complete = isErr(built) ? built : await markComplete(turn, basis.value.hash);
    if (!isErr(complete)) return built;
    if (isTakenOver(complete.error) && turn === asked) leaveTo(basis.value.hash);
    return complete;
  };

  const orFailed = async <T>(
    progress: Building,
    work: () => Promise<Result<T, RebuildError>>,
  ): Promise<Result<T, RebuildError>> => {
    let succeeded = false;
    try {
      const result = await work();
      succeeded = !isErr(result);
      return result;
    } finally {
      if (!succeeded) progress.failed = true;
    }
  };

  const rebuild = async (): Promise<Result<Rebuilt, RebuildError>> => {
    asked += 1;
    const turn = asked;
    const progress = (building ??= { done: 0, total: 0, failed: false });
    const marked = markUnfinished();
    newest = alone(async () => {
      if (turn !== asked) return null;
      return orFailed(progress, async () => {
        const mark = await marked;
        return isErr(mark) ? mark : build(turn, progress);
      });
    });
    for (;;) {
      const awaited = newest;
      const result = await awaited.catch((thrown: unknown) => {
        if (awaited === newest) throw thrown;
        return null;
      });
      if (result !== null && awaited === newest) return result;
    }
  };

  const readable = async (): Promise<Result<void, RebuildError>> => {
    if (building !== null) return err(buildingRefusal(building));
    const basis = await readBasis();
    if (isErr(basis)) return basis;
    if (basis.value.pending.length > 0) {
      findings?.pending(basis.value.pending);
      return err(pendingRefusal(basis.value.pending));
    }
    if (building === null) {
      if (builtWith === null) return ok();
      if (builtWith === basis.value.hash) {
        const doubt = await owner.doubt(builtWith);
        if (isErr(doubt)) return doubt;
        if (doubt.value === null) return ok();
        if (doubt.value !== "other-process" && building === null) findings?.outdated(doubt.value);
        return err(doubtRefusal(doubt.value));
      }
      findings?.outdated();
    }
    return err(buildingRefusal(building ?? { done: 0, total: 0, failed: false }));
  };

  return {
    alone,
    saving: turns.saving,
    rebuild,
    stopped,
    building: (): Building | null => (building === null ? null : { ...building }),
    pending: (): readonly PendingMigration[] => pending,
    watchReads: (found: ReadFindings): void => {
      findings = found;
    },

    /** Ok while the index is complete, else the refusal of a read of it. An index a migration or another process has outdated is brought up to date. */
    readable,

    /**
     * What `work` reads from the index, or the refusal of a read of it. On a store other processes work on it is refused
     * also when the index was no longer known to be complete at the end of `work`.
     */
    reading: async <T>(work: () => Promise<Result<T, RebuildError>>): Promise<Result<T, RebuildError>> => {
      const before = await readable();
      if (isErr(before)) return before;
      const read = await work();
      if (isErr(read) || !isShared(db)) return read;
      const after = await readable();
      return isErr(after) ? after : read;
    },

    reconcile: (): Promise<Result<Reconciled, RebuildError>> => {
      const before = asked;
      const progress = (building ??= { done: 0, total: 0, failed: false });
      return orFailed<Reconciled>(progress, async () => {
        const current = await marking(async () => {
          await ready;
          const basis = await readBasis();
          if (isErr(basis)) return basis;
          const matches = await owner.isBuiltWith(basis.value.hash);
          return isErr(matches) ? matches : ok(matches.value ? basis.value.hash : null);
        });
        if (isErr(current)) return current;
        if (current.value !== null) {
          const noted = await alone(() => readNoted(pacer()));
          if (isErr(noted)) return noted;
          if (asked === before) leaveTo(current.value);
          return ok({ rebuilt: false });
        }
        const built = await rebuild();
        if (isErr(built)) return isTakenOver(built.error) ? ok({ rebuilt: false }) : built;
        return ok({ rebuilt: true, ...built.value });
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
  rebuild(): Promise<Result<Rebuilt, RebuildError>>;
  building(): Building | null;
  watchReads(found: ReadFindings): void;
  stop(): Promise<void>;
}

/** The work on the index a module started and has to end. */
export interface Upkeep {
  /** Logs `error`, with which a rebuild failed, and tries again after a growing pause until the index is complete. One that another process has taken over is not tried again: the next read builds the index anew when it has to. */
  retry: (error: unknown) => void;
  /** Ends the build and the attempts. */
  end: () => Promise<void>;
}

/**
 * Brings the index to the running configuration. It answers once that is done, or after a second while the build goes on
 * beside the server. A build that fails within that time fails the start; after a later failure it is tried again.
 */
export async function keepBuilt(refs: Startable, logger: Logger): Promise<Upkeep> {
  const gaveUp = (error: unknown): boolean => {
    if (!isTakenOver(error)) return false;
    const { message, hint } = takenOver();
    logWarn(
      logger,
      `${message}; the next request that reads it builds it anew if it does not follow this configuration then`,
      { reason: INDEX_TAKEN_OVER, hint },
    );
    return true;
  };
  const beside = createBesideWork<Reconciled | Rebuilt>({
    again: async () => {
      const rebuilt = await refs.rebuild();
      return isErr(rebuilt) && gaveUp(rebuilt.error) ? ok({ rebuilt: false }) : rebuilt;
    },
    due: () => refs.building()?.failed === true,
    done: (result) => {
      if ("documents" in result)
        logger.info("references/default: index rebuilt", { documents: result.documents, entries: result.entries });
    },
    failed:
      "references/default: the reference index could not be built, so what reads it is refused until an attempt succeeds",
    logger,
  });
  let said = false;
  refs.watchReads({
    outdated: (doubt) => {
      if (doubt !== undefined)
        logWarn(logger, `references/default: ${doubtText(doubt)}`, { cause: doubt, hint: DOUBTS[doubt].hint });
      beside.follow(() => refs.reconcile());
    },
    pending: (migrations) => {
      if (said) return;
      said = true;
      logWarn(
        logger,
        `references/default: deletes, usage lists and the report of missing targets are refused with 503, because the reference index misses ${missedText(migrations)}`,
        { hint: APPLY_HINT },
      );
    },
  });
  await beside.start(() => refs.reconcile(), {
    late: () =>
      logWarn(
        logger,
        "references/default: the reference index is still being built, so deletes, usage lists and the report of missing targets are refused with 503 until it is complete",
        { hint: 'wait for the line "references/default: index rebuilt"; `kestrel status` shows how far it is' },
      ),
    refused: (error) => new Error(`references/default: the reference index could not be rebuilt: ${error.message}`),
  });
  const retry = (error: unknown): void => {
    if (!gaveUp(error)) beside.retry(error);
  };
  return { retry, end: () => beside.end(() => refs.stop()) };
}
