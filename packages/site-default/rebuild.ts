import { randomUUID } from "node:crypto";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { failure, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import {
  createBesideWork,
  createPacer,
  eachEntryPage,
  progressText,
  RETRY_AFTER_SECONDS,
  runPaced,
  type Building,
  type Pace,
} from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { LockLost, type BuildLock } from "./buildLock.ts";
import type { SiteReason } from "./reasons.ts";
import { servingHash, type Mounts, type Move } from "./routes.ts";
import { diffParts, mergedMoves, runParts, type Diff } from "./runs.ts";
import type { PathSources } from "./sources.ts";
import { isForeignTo, ROUTES_ID, type PathStock } from "./stock.ts";
import { Abort, byIds, chunks, CHUNK, createQueue, guarded, need, type PathsError } from "./store.ts";
import {
  claimOf,
  deriveParts,
  docKey,
  DOCS,
  eachInParts,
  META,
  PATHS,
  PathTable,
  reachablePath,
  rowId,
  RUNS,
  splitKey,
  type Base,
  type ClaimRow,
  type Derived,
  type DocRow,
  type Formatter,
  type MetaRow,
  type RebuildConflict,
  type RunRow,
} from "./table.ts";
import type { PathWriter } from "./writer.ts";

const REPLANNED_ONE_BY_ONE = 500;
const RUN_DOCUMENTS = 2_000;
const STORED_IN_GROUP = 1_000;
const SETTLING_ROUNDS = 3;
const BUILDING = "site-paths-building" satisfies SiteReason;
const OTHER_ROUTES = "site-routes-differ" satisfies SiteReason;
const OUTDATED = "rebuild-outdated" satisfies SiteReason;

const withoutTurns: Pace = () => Promise.resolve();

/** Everything a rebuild computes outside the write group. */
export interface RebuildPlan {
  /** The newest run the plan reflects. */
  baseSeq: number;
  /** Whether paths were stored before, so that a difference is a move. */
  previous: boolean;
  bases: Base[];
  docs: DocRow[];
  claims: ClaimRow[];
  mounts: Mounts;
  derived: Derived;
  /** How many documents hold a row. */
  indexed: number;
  change: Diff;
}

export interface RebuildReport {
  indexed: number;
  conflicts: RebuildConflict[];
}

export interface PathRebuildDeps {
  db: Persistence;
  content: Content;
  format: Formatter;
  locales: readonly string[];
  sources: PathSources;
  stock: PathStock;
  /** The hash of the routes this process runs with. */
  wanted: string;
  table: PathTable;
  writer: PathWriter;
  lock: BuildLock;
  logger: Logger;
  now: () => number;
}

/** Keeps the stored paths what the content and the configuration give, beside the server when that takes longer than a start may. */
export interface PathRebuild {
  /** Loads the stored paths, compares them with the content and brings them up to date. */
  start(): Promise<void>;
  /**
   * Computes the paths beside the server. A difference too large for one short atomic group is stored at once, in small
   * groups under the lock, and the plan then holds what is left to store.
   */
  plan(): Promise<RebuildPlan>;
  /** Stores `plan` inside the caller's atomic group without a pause, computed again for the documents a later run names. */
  apply(plan: RebuildPlan, runId: string | null): Promise<RebuildReport>;
  /** Throws the refusal of a save while the paths are replaced or belong to another configuration. */
  refuseSave(): void;
  /** The refusal of a save while another process replaces the stored paths. */
  heldElsewhere(): Abort;
  /** The refusal to store a path while the stored ones are those of other routes. */
  otherRoutes(): Abort;
  building(): Building | null;
  /** Whether the stored paths are being compared with the content, which refuses nothing, and whether the last attempt failed. */
  comparing(): { failed: boolean } | null;
  end(): Promise<void>;
}

/**
 * A rebuild plans beside the server and stores the difference in small groups under `lock`. It takes the number of its
 * run first and empties the stored configuration, stores its runs, which count only from the end on, and then the rows,
 * so a process that stops halfway leaves a state the next one recognises, with the paths that had moved. Only a start
 * replaces the paths of other routes; a process whose own ones were stored before leaves them alone.
 */
export function createPathRebuild({
  db,
  content,
  format,
  locales,
  sources,
  stock,
  wanted,
  table,
  writer,
  lock,
  logger,
  now,
}: PathRebuildDeps): PathRebuild {
  const { config } = format;
  const model = content.model();
  const serving = servingHash(config, model);
  const inTurn = createQueue();
  let building: Building | null = null;
  let comparing: { failed: boolean } | null = null;
  let isIncomplete = false;
  let replacesOthers = false;
  let isHolder = false;
  let isEnding = false;

  const pause = (): void => {
    if (isEnding)
      throw new Abort(
        failure(
          "TRANSIENT",
          "site/default: the process ends before the paths are computed; the next start computes them",
        ),
      );
  };
  const walkPace = (): Pace => {
    const turn = createPacer();
    return () => {
      pause();
      return turn();
    };
  };

  async function every<T extends Document>(collection: string, pace: Pace): Promise<T[]> {
    const out: T[] = [];
    const walked = await eachPage<T>(db, collection, { pageSize: CHUNK }, async (rows) => {
      out.push(...rows);
      await pace();
      return ok();
    });
    need(walked, "persistence@2");
    return out;
  }

  const readRoutes = async (): Promise<MetaRow | null> =>
    need(await db.findOne<MetaRow>(META, { id: ROUTES_ID }), "persistence@2");

  async function writeRoutes(hash: string | null): Promise<void> {
    const ref = hash === null ? null : serving;
    if (await readRoutes()) need(await db.updateOne<MetaRow>(META, ROUTES_ID, { hash, ref }), "persistence@2");
    else if (hash !== null)
      need(await db.createOne<MetaRow>(META, { id: ROUTES_ID, hash, value: null, ref }), "persistence@2");
  }

  async function derived(input: Omit<RebuildPlan, "derived" | "indexed" | "change">, pace: Pace): Promise<RebuildPlan> {
    const rows = await runPaced(deriveParts(format, input.bases, input.docs, input.mounts), pace);
    const documents = new Set<string>();
    await runPaced(
      eachInParts(rows.rows, (row) => void documents.add(docKey(row.type, row.docId))),
      pace,
    );
    return {
      ...input,
      derived: rows,
      indexed: documents.size,
      change: await runPaced(diffParts(input.docs, input.claims, rows.rows), pace),
    };
  }

  async function settledSeq(): Promise<number> {
    for (;;) {
      const isSettled = isHolder || (await lock.settled());
      const seq = await writer.readSeq();
      if (isHolder || !isSettled || !(await lock.isHeld())) return seq;
    }
  }

  async function plan(pace: Pace, read: (documents: number) => void = () => {}): Promise<RebuildPlan> {
    const baseSeq = await settledSeq();
    const docs = await every<DocRow>(DOCS, pace);
    const claims = await every<ClaimRow>(PATHS, pace);
    const previous = (await readRoutes()) !== null;
    const bases = await sources.readAllBases(pace, read);
    const mounts = sources.contentMounts(await sources.storedMounts());
    return derived({ baseSeq, previous, bases, docs, claims, mounts }, pace);
  }

  async function touchedSince(seq: number): Promise<Set<string>> {
    return new Set(
      need(await db.findMany<RunRow>(RUNS, { seq: { gt: seq } }), "persistence@2").items.flatMap((run) => run.touched),
    );
  }

  async function replan(
    stale: RebuildPlan,
    baseSeq: number,
    keys: ReadonlySet<string>,
    pace: Pace,
  ): Promise<RebuildPlan> {
    const isKept = (type: string, docId: string): boolean => !keys.has(docKey(type, docId));
    const bases = stale.bases.filter((base) => isKept(base.type, base.docId));
    for (const key of keys) {
      await pace();
      const { type, id } = splitKey(key);
      if (config.routes[type]) bases.push(...((await sources.readBases(type, id)) ?? []));
    }
    const docs = [
      ...stale.docs.filter((row) => isKept(row.type, row.docId)),
      ...(await byIds<DocRow>(
        db,
        DOCS,
        [...keys].flatMap((key) => locales.map((locale) => `${key}/${locale}`)),
      )),
    ];
    const claims = stale.claims.filter((claim) => isKept(claim.type, claim.docId));
    for (const part of chunks([...new Set([...keys].map((key) => splitKey(key).id))])) {
      claims.push(
        ...need(await db.findMany<ClaimRow>(PATHS, { docId: { in: part } }), "persistence@2").items.filter(
          (claim) => !isKept(claim.type, claim.docId),
        ),
      );
    }
    return derived(
      {
        baseSeq,
        previous: stale.previous,
        bases,
        docs,
        claims,
        mounts: sources.contentMounts(await sources.storedMounts()),
      },
      pace,
    );
  }

  async function upToDate(stale: RebuildPlan, pace: Pace): Promise<RebuildPlan> {
    const seq = await settledSeq();
    if (seq === stale.baseSeq) return stale;
    const keys = await touchedSince(stale.baseSeq);
    return keys.size > REPLANNED_ONE_BY_ONE ? plan(pace) : replan(stale, seq, keys, pace);
  }

  const reportOf = ({ indexed, derived: { conflicts } }: RebuildPlan): RebuildReport => ({ indexed, conflicts });

  async function changesNothing({ change, mounts }: RebuildPlan): Promise<boolean> {
    if (change.changed.length + change.createdClaims.length + change.removedClaims.length > 0) return false;
    const kept = await sources.readMounts();
    return Object.keys(mounts).every((type) => mounts[type] === kept[type]);
  }

  async function interruptedRuns(): Promise<RunRow[]> {
    return need(await db.findMany<RunRow>(RUNS, { seq: 0 }, { sort: { at: "asc" } }), "persistence@2").items;
  }

  async function storeRuns(current: RebuildPlan, seq: number, pace: Pace): Promise<string[]> {
    const interrupted = await interruptedRuns();
    const run = await runPaced(runParts(format, current.change, seq), pace);
    if (interrupted.length > 0) {
      const byId = new Map(current.derived.rows.map((row) => [row.id, row]));
      const earlier = interrupted
        .flatMap(({ moves }) => moves)
        .map((move) => ({ ...move, to: reachablePath(format, byId.get(rowId(move.type, move.id, move.locale))) }));
      run.moves = mergedMoves(earlier, run.moves, seq);
      for (const { touched } of interrupted) for (const key of touched) run.touched.add(key);
    }
    const moves = new Map<string, Move[]>();
    await runPaced(
      eachInParts(current.previous ? run.moves : [], (move) => {
        const key = docKey(move.type, move.id);
        const known = moves.get(key);
        if (known === undefined) moves.set(key, [move]);
        else known.push(move);
      }),
      pace,
    );
    const ids: string[] = [];
    const keys = [...run.touched];
    for (let from = 0; from === 0 || from < keys.length; from += RUN_DOCUMENTS) {
      await pace();
      const touched = keys.slice(from, from + RUN_DOCUMENTS);
      const id = randomUUID();
      need(
        await db.createOne<RunRow>(RUNS, {
          id,
          runId: null,
          seq: 0,
          touched,
          moves: touched.flatMap((key) => moves.get(key) ?? []),
          announced: true,
          at: now(),
        }),
        "persistence@2",
      );
      ids.push(id);
    }
    if (interrupted.length > 0)
      need(await db.deleteMany(RUNS, { id: { in: interrupted.map(({ id }) => id) } }), "persistence@2");
    return ids;
  }

  async function replace(current: RebuildPlan, pace: Pace): Promise<RebuildPlan> {
    isIncomplete = true;
    const seq = await writer.takeSeq();
    await writeRoutes(null);
    const runs = await storeRuns(current, seq, pace);
    await writer.replace(current.change, pace);
    await sources.writeMounts(current.mounts);
    const rows = new PathTable();
    for (const part of chunks(current.derived.rows)) {
      await pace();
      rows.add(part);
    }
    rows.mounts = current.mounts;
    await lock.beat();
    need(await db.updateMany<RunRow>(RUNS, { id: { in: runs } }, { seq, announced: false }), "persistence@2");
    await writeRoutes(wanted);
    await release();
    await stock.adopt(rows, seq);
    const claims: ClaimRow[] = [];
    await runPaced(
      eachInParts(current.derived.rows, (row) => {
        const claim = claimOf(row);
        if (claim !== null) claims.push(claim);
      }),
      createPacer(),
    );
    return {
      ...current,
      baseSeq: seq,
      previous: true,
      docs: current.derived.rows,
      claims,
      change: { changed: [], removedClaims: [], createdClaims: [] },
    };
  }

  async function release(): Promise<void> {
    await lock.release();
    isHolder = false;
  }

  async function rebuild(planned?: RebuildPlan): Promise<RebuildPlan | null> {
    const pace = walkPace();
    const progress: Building = {
      done: 0,
      total: planned === undefined ? await sources.countDocuments() : 0,
      failed: false,
    };
    building = progress;
    let current =
      planned ??
      (await plan(pace, (documents) => {
        progress.done += documents;
        progress.total = Math.max(progress.total, progress.done);
      }));
    const turn = createPacer();
    const heldPace: Pace = async () => {
      await turn();
      await lock.beat();
    };
    for (;;) {
      current = await upToDate(current, pace);
      await lock.acquire(pause);
      isHolder = true;
      let isUntouched = true;
      try {
        const routes = await readRoutes();
        const isStored = isIncomplete && routes?.hash === wanted;
        if (isStored || (!replacesOthers && isForeignTo(wanted, routes))) {
          await release();
          if (await stock.load(pace)) return null;
          continue;
        }
        if ((await touchedSince(current.baseSeq)).size > REPLANNED_ONE_BY_ONE) {
          await release();
          continue;
        }
        await stock.catchUp(heldPace, { isHolder: true });
        current = await upToDate(current, heldPace);
        if (isIncomplete || !(await changesNothing(current))) {
          isUntouched = false;
          return await replace(current, heldPace);
        }
        await release();
        return current;
      } catch (error) {
        if (error instanceof LockLost) {
          isHolder = false;
          continue;
        }
        if (isUntouched) await giveBack();
        throw error;
      }
    }
  }

  async function giveBack(): Promise<void> {
    try {
      await release();
    } catch (error) {
      if (error instanceof LockLost) isHolder = false;
      else if (!(error instanceof Abort)) throw error;
    }
  }

  async function hasDrifted(type: string, id: string): Promise<boolean> {
    const stamps = async (): Promise<string> => {
      const rows = await byIds<DocRow>(
        db,
        DOCS,
        locales.map((locale) => rowId(type, id, locale)),
      );
      return JSON.stringify([...new Set(rows.map((row) => row.updatedAt))]);
    };
    for (;;) {
      const before = await stamps();
      const doc = config.routes[type] ? need(await content.get(type, id), "content@1") : null;
      if ((await stamps()) === before) return before !== JSON.stringify(doc === null ? [] : [doc.updatedAt]);
    }
  }

  async function drifted(pace: Pace): Promise<boolean> {
    const seen = new Set<string>();
    let found = false;
    for (const type of Object.keys(config.routes)) {
      const walked = await eachEntryPage(content, type, { pace }, async (page) => {
        for (const { id, updatedAt } of page) {
          seen.add(docKey(type, id));
          if (table.rowsOf(type, id)[0]?.updatedAt !== updatedAt) found ||= await hasDrifted(type, id);
        }
        return ok(found ? "stop" : undefined);
      });
      need(walked, "content@1");
      if (found) return true;
    }
    const unseen: string[] = [];
    await runPaced(
      eachInParts(table.documentTimes(), ([key]) => void (seen.has(key) || unseen.push(key))),
      pace,
    );
    for (const key of new Set(unseen)) {
      await pace();
      const { type, id } = splitKey(key);
      if (await hasDrifted(type, id)) return true;
    }
    const mounts = sources.contentMounts(await sources.storedMounts());
    const kept = await sources.readMounts();
    return Object.keys(mounts).some((type) => mounts[type] !== kept[type]);
  }

  async function bringUpToDate(planned?: RebuildPlan): Promise<RebuildPlan | null> {
    try {
      if (isHolder && !isIncomplete) await giveBack();
      let rebuilt = isIncomplete || planned !== undefined ? await rebuild(planned) : null;
      isIncomplete = false;
      building = null;
      if (rebuilt === null) {
        comparing = { failed: false };
        if (await drifted(walkPace())) rebuilt = await rebuild();
      }
      isIncomplete = false;
      replacesOthers = false;
      building = null;
      comparing = null;
      return rebuilt;
    } catch (error) {
      if (building !== null) building = { ...building, failed: true };
      else if (comparing !== null) comparing = { failed: true };
      throw error;
    }
  }

  const work = (planned?: RebuildPlan): Promise<Result<RebuildPlan | null, PathsError>> =>
    inTurn(() => guarded(() => bringUpToDate(planned)));

  const beside = createBesideWork<RebuildPlan | null>({
    again: () => work(),
    done: (rebuilt) => {
      if (rebuilt === null) return;
      const report = reportOf(rebuilt);
      if (report.conflicts.length > 0)
        logger.error(
          "site/default: paths rebuilt with conflicts; each losing document keeps no path until its slug changes",
          { conflicts: report.conflicts },
        );
      else logger.info("site/default: paths rebuilt", { indexed: report.indexed });
    },
    failed:
      "site/default: the paths could not be computed again, so the ones before stay in use until an attempt succeeds",
    logger,
  });

  function storeBeside(planned: RebuildPlan): Promise<RebuildPlan | null> {
    return new Promise((resolve, reject) => {
      pause();
      beside.follow(() => {
        const running = work(planned);
        running.then((stored) => (stored.ok ? resolve(stored.value) : reject(new Abort(stored.error))), reject);
        return running;
      });
    });
  }

  function refuseSave(): void {
    if (!isIncomplete && !isHolder) return;
    const { failed, ...progress } = building ?? { done: 0, total: 0, failed: false };
    throw new Abort(
      failure(
        "TRANSIENT",
        `site/default: the path of the entry cannot be stored: ${progressText("the path index", { failed, ...progress })}`,
        {
          details: {
            reason: BUILDING,
            ...progress,
            ...(failed ? { failed } : {}),
            retryAfterSeconds: RETRY_AFTER_SECONDS,
          },
          hint: failed
            ? 'remove the cause the log line "site/default: the paths could not be computed again" names; the next attempt starts by itself'
            : "wait until the path index is built and save again; `kestrel status` shows how far it is",
        },
      ),
    );
  }

  const heldElsewhere = (): Abort =>
    new Abort(
      failure(
        "TRANSIENT",
        "site/default: the path of the entry cannot be stored: another process of this database is replacing the stored paths",
        {
          details: { reason: BUILDING, retryAfterSeconds: RETRY_AFTER_SECONDS },
          hint: "save again in a few seconds; when the other process has stopped before it was done, start it again, or restart this one",
        },
      ),
    );

  const otherRoutes = (): Abort =>
    new Abort(
      failure(
        "TRANSIENT",
        "site/default: no path can be stored: this process runs with other routes than the one that stored the paths",
        {
          details: { reason: OTHER_ROUTES },
          hint: "finish the update, so that only processes with the routes of the stored paths run, and save there; when this process is the one to stay, restart it",
        },
      ),
    );

  async function refuseForeign(): Promise<void> {
    if (isForeignTo(wanted, await readRoutes())) throw otherRoutes();
  }

  return {
    async start() {
      let isCurrent: boolean;
      let isServed: boolean;
      let isLoaded: boolean;
      do {
        const isSettled = await lock.settled();
        const routes = await readRoutes();
        isCurrent = isSettled && routes?.hash === wanted;
        isServed = isCurrent || (isSettled && routes !== null && routes.hash !== null && routes.ref === serving);
        isLoaded = isServed && (await stock.load(createPacer()));
      } while (isServed && !isLoaded);
      isIncomplete = !isCurrent;
      replacesOthers = !isCurrent;
      await beside.start(() => work(), {
        ...(isServed ? {} : { waitMs: Number.POSITIVE_INFINITY }),
        late: () => {
          if (isIncomplete)
            logWarn(
              logger,
              "site/default: the paths are being computed for the changed configuration, so the ones before stay in use and every save of a routed entry is refused with 503 until they are complete",
              { hint: 'wait for the line "site/default: paths rebuilt"; `kestrel status` shows how far it is' },
            );
        },
        refused: (error) => new Error(`site/default: the path index could not be loaded: ${error.message}`),
      });
      if (isCurrent)
        need(await db.updateMany<MetaRow>(META, { id: ROUTES_ID, hash: wanted }, { ref: serving }), "persistence@2");
    },

    async plan() {
      await beside.idle();
      refuseSave();
      await refuseForeign();
      const pace = walkPace();
      let planned = await plan(pace);
      for (let round = 0; round < SETTLING_ROUNDS; round++) {
        const settled = await upToDate(planned, pace);
        if (settled === planned) break;
        planned = settled;
      }
      if (planned.change.changed.length <= STORED_IN_GROUP) return planned;
      const stored = await storeBeside(planned);
      if (stored !== null) return stored;
      await refuseForeign();
      return plan(pace);
    },

    async apply(stale, runId) {
      refuseSave();
      if (await lock.isHeld()) throw heldElsewhere();
      await refuseForeign();
      if ((await touchedSince(stale.baseSeq)).size > REPLANNED_ONE_BY_ONE) {
        throw new Abort(
          failure(
            "TRANSIENT",
            `site/default: no path was stored: more than ${REPLANNED_ONE_BY_ONE} entries were saved since site.planRebuild computed the paths`,
            {
              details: { reason: OUTDATED, retryAfterSeconds: RETRY_AFTER_SECONDS },
              hint: "run the pipeline again once the entries are saved",
            },
          ),
        );
      }
      const current = await upToDate(stale, withoutTurns);
      await sources.writeMounts(current.mounts);
      await writer.apply(current.change, runId, current.previous);
      await writeRoutes(wanted);
      return reportOf(current);
    },

    refuseSave,
    heldElsewhere,
    otherRoutes,
    building: () => (building === null ? null : { ...building }),
    comparing: () => comparing,

    async end() {
      await beside.end(() => {
        isEnding = true;
      });
      if (building !== null)
        logWarn(
          logger,
          "site/default: the process ended before the paths were computed again, so the pages keep the addresses from before",
          {
            hint: 'start it again and let it run until the line "site/default: paths rebuilt"; a script waits for that before it ends',
          },
        );
      else if (comparing !== null)
        logger.info(
          "site/default: the process ended before the stored paths were compared with the entries; the next start compares them again",
        );
    },
  };
}
