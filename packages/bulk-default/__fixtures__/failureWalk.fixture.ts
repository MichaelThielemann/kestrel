import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { walkFailures, type FailureWalk, type WalkReport } from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { createStoreFaults, type FaultKind, type StoreFaults } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import type { BulkJobDetail } from "../control.ts";
import { bootSite, type Site } from "./site.ts";

interface Entry {
  id: string;
  updatedAt?: number;
}

/** What a job is to do, and whether it was done to an entry. */
export interface Task {
  pipeline: string;
  prepare: (site: Site) => Promise<{ ids: string[]; entries: Entry[] }>;
  isDone: (site: Site, id: string) => Promise<boolean>;
}

const TITLES = ["a", "b"];

export const TASKS = {
  "a publication of pages": {
    pipeline: "startPublishPages",
    prepare: async (site) => {
      const entries = await site.addPages(TITLES);
      return { ids: entries.map(({ id }) => id), entries };
    },
    isDone: async (site, id) => (await site.page(id))?.status === "published",
  },
  "a return of notes from the trash": {
    pipeline: "startRestoreNotes",
    prepare: async (site) => {
      const ids: string[] = [];
      for (const title of TITLES) {
        const { id } = await site.answered<{ id: string }>("createNote", "owner", { body: { title, status: "draft" }, query: { locale: "en" } });
        await site.answered("updateNote", "owner", { params: { id }, body: { title: `${title}-de` }, query: { locale: "de" } });
        await site.answered("deleteNote", "owner", { params: { id } });
        ids.push(id);
      }
      const { items } = await site.answered<{ items: Array<{ id: string; kind: string }> }>("listNotesTrash", "owner");
      return { ids, entries: items.filter(({ kind }) => kind === "document").map(({ id }) => ({ id })) };
    },
    isDone: async (site, id) =>
      (await site.note(id, "en")) !== null && String((await site.note(id, "de"))?.title).endsWith("-de"),
  },
} satisfies Record<string, Task>;

const ENDED = ["finished", "stopped", "cancelled"];
const ROUNDS = 12;
const QUIET_TURNS = 5;

async function settled(faults: StoreFaults): Promise<void> {
  let seen = -1;
  for (let quiet = 0; quiet < QUIET_TURNS; quiet++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (faults.calls.length !== seen) quiet = 0;
    seen = faults.calls.length;
  }
}

interface World {
  site: Site;
  ids: string[];
  jobId: string;
  early: string[];
  restart: () => Promise<Site>;
  request: (site: Site) => Promise<BulkJobDetail | null>;
  settle: () => Promise<void>;
  isOver: () => boolean;
}

async function carryOut(world: World): Promise<BulkJobDetail | null> {
  const { site, settle } = world;
  if (world.jobId === "") {
    const started = await world.request(site);
    if (started === null) return null;
    world.jobId = started.id;
  }
  for (let round = 1; round <= ROUNDS; round++) {
    await settle();
    const read = await site.run("bulkJob", "owner", { params: { id: world.jobId }, query: { limit: "100" } });
    const job = read.status === 200 ? boundaryCast<BulkJobDetail>(read.result, "json") : null;
    if (job !== null && ENDED.includes(job.state)) return job;
    await site.advance();
    if (round % 3 === 0) await site.age().catch(() => undefined);
  }
  return null;
}

async function misreported({ site, jobId }: World, { isDone }: Task, when: string): Promise<string[]> {
  const found: string[] = [];
  for (const { state, targetId, documentId, failure } of await site.entryRows(jobId)) {
    const id = documentId ?? targetId;
    const isThere = id !== "" && (await isDone(site, id));
    if (state === "done" && !isThere) found.push(`${when}: an entry is done and its change is not stored`);
    if (state === "failed" && isThere && failure?.written !== true && failure?.writtenUnknown !== true)
      found.push(`${when}: an entry failed as not written and its change is stored`);
    if (state !== "done" && state !== "failed") found.push(`${when}: an entry is ${state} in a job that ended`);
  }
  return found;
}

const isWhole = (job: BulkJobDetail | null): boolean => job?.state === "finished" && job.retryable === 0 && job.open === 0;

/**
 * Fails each call to the database once while a job is started and carried out. The repair sends the same request again when
 * no job is known, lets the cron job finish it, and retries the entries that failed.
 */
export function walkJob(task: Task, kinds: readonly FaultKind[], only?: FailureWalk<never>["only"]): Promise<WalkReport> {
  return walkFailures<World>({
    kinds,
    ...(only === undefined ? {} : { only }),
    setUp: async (faults) => {
      const db = createFakePersistence();
      const blobs = createFakeBlobstore();
      const start = (by: StoreFaults): Promise<Site> => bootSite({ store: by.persistence<Persistence>(db), blobs });
      faults.arm();
      const site = await start(faults);
      await settled(faults);
      const { ids, entries } = await task.prepare(site);
      return {
        site,
        ids,
        jobId: "",
        early: [],
        restart: () => start(createStoreFaults()),
        request: async (to) => {
          const started = await to.run(task.pipeline, "owner", { body: { requestKey: "walk", selection: { kind: "entries", entries } } });
          return started.status === 200 ? boundaryCast<BulkJobDetail>(started.result, "json") : null;
        },
        settle: () => settled(faults),
        isOver: () => faults.dead,
      };
    },
    operation: async (world) => ({ ok: isWhole(await carryOut(world)) }),
    repair: async (world, { dead }) => {
      if (dead) {
        world.site = await world.restart();
        world.isOver = () => false;
        world.settle = async () => void (await new Promise((resolve) => setTimeout(resolve, 3)));
      }
      await world.site.age();
      const job = await carryOut(world);
      if (job?.state !== "finished") {
        world.early.push(`the job ${job === null ? "did not end" : `is ${job.state}`}`);
        return;
      }
      world.early.push(...(await misreported(world, task, "before the retry")));
      if (isWhole(job)) return;
      await world.site.answered("retryBulkJob", "owner", { params: { id: world.jobId } });
      const retried = await carryOut(world);
      if (!isWhole(retried)) world.early.push("entries are left after the retry");
    },
    problems: async (world) => {
      const missing: string[] = [];
      for (const id of world.ids) if (!(await task.isDone(world.site, id))) missing.push("a change is not stored");
      return [...world.early, ...missing, ...(world.jobId === "" ? [] : await misreported(world, task, "at the end"))];
    },
    tearDown: async ({ site, isOver }) => {
      if (!isOver()) await site.stop();
    },
  });
}
