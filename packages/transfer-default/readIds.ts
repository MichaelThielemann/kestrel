import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { createPacer, eachEntryPage } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { ENTRIES, UNSCHEDULED, type EntryRow, type ExportTask } from "./store.ts";

const SCAN_LIMIT = 500;
const IDS_PER_ROW = 1000;
const ROWS_PER_PAGE = 10;
const LOOKED_UP = 100;
const HELD = "held";

/** Visits the ids the store holds of what `task` reads, in their order. */
export async function eachHeldId(
  { content, media }: { content?: Content | undefined; media?: MediaFiles | undefined },
  task: ExportTask,
  visit: (ids: string[]) => Promise<Result<void, KestrelError>>,
): Promise<Result<void, KestrelError>> {
  const pace = createPacer();
  if (task.area === "content" && task.collection !== null && content !== undefined)
    return eachEntryPage(content, task.collection, { pace }, (entries) => visit(entries.map(({ id }) => id)));
  if (task.area !== "media" || media === undefined) return ok();
  let after: string | null = null;
  do {
    await pace();
    const scan: Awaited<ReturnType<MediaFiles["scan"]>> = await media.scan({}, { after, limit: SCAN_LIMIT });
    if (isErr(scan)) return scan;
    const visited = await visit(scan.value.items.map(({ id }) => id));
    if (isErr(visited)) return visited;
    after = scan.value.next;
  } while (after !== null);
  return ok();
}

/** Keeps which ids the store held before an export read a member, and which ones its reads answered, in rows of the job that belong to no entry. */
export function createReadIds(deps: {
  db: Persistence;
  content?: Content | undefined;
  media?: MediaFiles | undefined;
  now: () => number;
}) {
  const { db, content, media, now } = deps;
  const markOf = (task: ExportTask): string => `read:${task.locale ?? ""}`;

  const note = async (
    jobId: string,
    task: ExportTask,
    mark: string,
    ids: readonly string[],
  ): Promise<Result<void, KestrelError>> => {
    if (ids.length === 0) return ok();
    const row: Omit<EntryRow, "id"> = {
      jobId,
      n: 0,
      area: "ids",
      collection: task.collection,
      locale: null,
      sourceId: mark,
      file: null,
      data: { ids },
      state: "settled",
      ...UNSCHEDULED,
      passes: [],
      updatedAt: now(),
    };
    const created = await db.createOne<EntryRow>(ENTRIES, row);
    return isErr(created) ? created : ok();
  };

  const eachNoted = (
    jobId: string,
    task: ExportTask,
    mark: string,
    visit: (id: string) => void,
  ): Promise<Result<void, KestrelError>> => {
    const pace = createPacer();
    return eachPage<EntryRow, KestrelError>(
      db,
      ENTRIES,
      { filter: { jobId, collection: task.collection, sourceId: mark, area: "ids" }, pageSize: ROWS_PER_PAGE },
      async (rows) => {
        for (const { data } of rows)
          if (Array.isArray(data.ids)) for (const id of data.ids) if (typeof id === "string") visit(id);
        await pace();
        return ok();
      },
    );
  };

  const storedOf = async (task: ExportTask, ids: readonly string[]): Promise<Result<Set<string>, KestrelError>> => {
    const stored = new Set<string>();
    const pace = createPacer();
    for (let at = 0; at < ids.length; at += LOOKED_UP) {
      await pace();
      const part = ids.slice(at, at + LOOKED_UP);
      if (task.area === "media") {
        const files = await media?.files(part);
        if (files !== undefined && isErr(files)) return files;
        for (const { id } of files?.value ?? []) stored.add(id);
      } else if (task.collection !== null) {
        const page = await content?.list(task.collection, { id: { in: part } }, { limit: LOOKED_UP });
        if (page !== undefined && isErr(page)) return page;
        for (const { id } of page?.value.items ?? []) stored.add(id);
      }
    }
    return ok(stored);
  };

  return {
    /** Notes the ids the store holds of what `task` reads, handing each page of them to `visit` too. */
    async noteHeld(
      jobId: string,
      task: ExportTask,
      visit: (ids: string[]) => void,
    ): Promise<Result<void, KestrelError>> {
      let waiting: string[] = [];
      const walked = await eachHeldId({ content, media }, task, async (ids) => {
        visit(ids);
        waiting.push(...ids);
        if (waiting.length < IDS_PER_ROW) return ok();
        const full = waiting;
        waiting = [];
        return note(jobId, task, HELD, full);
      });
      return isErr(walked) ? err(walked.error) : note(jobId, task, HELD, waiting);
    },

    noteRead: (jobId: string, task: ExportTask, ids: readonly string[]) => note(jobId, task, markOf(task), ids),

    /**
     * What the reads of `tasks` in all rounds make of the ids of a member. `isWhole`: each task answered every id the
     * store held before the first round and holds now. `partial`: the other ids that some tasks answered and some did not.
     */
    async judge(
      jobId: string,
      tasks: readonly ExportTask[],
    ): Promise<Result<{ isWhole: boolean; partial: string[] }, KestrelError>> {
      const [first] = tasks;
      if (first === undefined) return ok({ isWhole: true, partial: [] });
      const held = new Set<string>();
      const listed = await eachNoted(jobId, first, HELD, (id) => held.add(id));
      if (isErr(listed)) return listed;
      const answers = new Map<string, number>();
      for (const task of tasks) {
        const answered = new Set<string>();
        const read = await eachNoted(jobId, task, markOf(task), (id) => answered.add(id));
        if (isErr(read)) return read;
        for (const id of answered) answers.set(id, (answers.get(id) ?? 0) + 1);
      }
      const open = [...new Set([...held, ...answers.keys()])].filter((id) => (answers.get(id) ?? 0) < tasks.length);
      const kept = await storedOf(
        first,
        open.filter((id) => held.has(id)),
      );
      if (isErr(kept)) return kept;
      return ok({
        isWhole: kept.value.size === 0,
        partial: open.filter((id) => answers.has(id) && !kept.value.has(id)),
      });
    },

    /** Takes the entries `ids` out of what the export has read. */
    async drop(jobId: string, task: ExportTask, ids: readonly string[]): Promise<Result<void, KestrelError>> {
      for (let at = 0; at < ids.length; at += LOOKED_UP) {
        const dropped = await db.deleteMany(ENTRIES, {
          jobId,
          area: task.area,
          collection: task.collection,
          sourceId: { in: ids.slice(at, at + LOOKED_UP) },
        });
        if (isErr(dropped)) return dropped;
      }
      return ok();
    },
  };
}
