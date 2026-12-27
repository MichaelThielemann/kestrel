import { createHash } from "node:crypto";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { KEPT_CHANGING_HINT } from "./hints.ts";
import { createReadIds, eachHeldId } from "./readIds.ts";
import type { ExportPlan, ExportRound, ExportTask, Refusal } from "./store.ts";

/** How often an export reads the entries of one member at most, the first time included. */
export const MAX_ROUNDS = 5;

/** What the read pipeline answered for one chunk. */
export interface ReadChunk {
  ids: readonly unknown[];
  /** The ids of media that were not there any more when their file was to be read. */
  gone: ReadonlySet<string>;
  total: number | null;
  /** The size of the chunk; `null` for a pipeline that answers everything at once. */
  size: number | null;
}

const isSameMember = (a: ExportTask | undefined, b: ExportTask | undefined): boolean =>
  a?.area === b?.area && a?.collection === b?.collection;

function firstTaskOf({ tasks, task }: ExportPlan): number {
  let first = task;
  while (first > 0 && isSameMember(tasks[first - 1], tasks[task])) first -= 1;
  return first;
}

/** Why an export is given up whose entries of `member` changed during every round. */
export function keptChanging(member: string): Refusal {
  return {
    reason: "kept-changing",
    message: `${member} was read ${MAX_ROUNDS} times, and entries were created, changed or deleted during each of them, so no file was made; ${KEPT_CHANGING_HINT}`,
    member,
  };
}

/**
 * Decides whether an export has read every entry of a member. The read pipelines know only `limit` and `offset`, so an
 * entry that is created, moved or deleted between two chunks can move another one past the reader. A round reads all
 * tasks of a member. It is the last one when it was one read, when it answered chunk by chunk what the round before it
 * did, when the store held the same entries unchanged from its start to its end, or when every id the store held before
 * the first round was read by each task in one of the rounds, or is gone. The last rule does not hold for a pipeline that
 * hides an entry, since nobody can tell a hidden entry from a missed one. Entries that came or went meanwhile and that only
 * some of the tasks read are taken out, so that the file holds none without one of its languages.
 */
export function createRounds(deps: {
  db: Persistence;
  content?: Content | undefined;
  media?: MediaFiles | undefined;
  now: () => number;
}) {
  const { content, now } = deps;
  const readIds = createReadIds(deps);

  const heldBy = async (
    task: ExportTask,
    walk: (visit: (ids: string[]) => void) => Promise<Result<void, KestrelError>>,
  ): Promise<Result<string | null, KestrelError>> => {
    if (task.area === "users") return ok(null);
    const hash = createHash("sha256");
    let count = 0;
    const walked = await walk((ids) => {
      count += ids.length;
      if (task.area === "media") hash.update(ids.join("\n")).update("\n");
    });
    return isErr(walked) ? walked : ok(task.area === "media" ? hash.digest("hex") : String(count));
  };

  const isUnchanged = async (task: ExportTask, round: ExportRound): Promise<Result<boolean, KestrelError>> => {
    if (round.held === null || round.moved) return ok(false);
    if (task.area === "content" && task.collection !== null && content !== undefined) {
      const written = await content.list(task.collection, { updatedAt: { gte: round.since } }, { limit: 1 });
      if (isErr(written)) return written;
      if (written.value.total > 0) return ok(false);
      const stored = await content.list(task.collection, {}, { limit: 1 });
      return isErr(stored) ? stored : ok(String(stored.value.total) === round.held);
    }
    const holds = await heldBy(task, (visit) => eachHeldId(deps, task, async (ids) => ok(visit(ids))));
    return isErr(holds) ? holds : ok(holds.value === round.held);
  };

  return {
    /** The round the next chunk of `plan` begins, with what the store holds before it; `null` for a chunk within a round. */
    async begin(
      jobId: string,
      plan: ExportPlan,
      size: number | null,
    ): Promise<Result<ExportRound | null, KestrelError>> {
      const task = plan.tasks[plan.task];
      const first = firstTaskOf(plan);
      if (task === undefined || plan.offset > 0 || plan.task > first) return ok(null);
      const fresh: ExportRound = {
        number: plan.round?.number ?? 1,
        since: now(),
        held: null,
        reads: 0,
        total: null,
        moved: false,
        trace: "",
        before: plan.round?.before ?? null,
        noted: plan.round?.noted ?? false,
      };
      if (size === null && !isSameMember(task, plan.tasks[first + 1])) return ok(fresh);
      const holds = await heldBy(task, (visit) =>
        fresh.noted ? eachHeldId(deps, task, async (ids) => ok(visit(ids))) : readIds.noteHeld(jobId, task, visit),
      );
      return isErr(holds) ? holds : ok({ ...fresh, held: holds.value, noted: holds.value !== null });
    },

    /** Where the export goes on after `chunk`: to the next chunk, the next task, the next member or another round. */
    async next(
      jobId: string,
      plan: ExportPlan,
      { ids, gone, total, size }: ReadChunk,
    ): Promise<Result<Pick<ExportPlan, "task" | "offset" | "round">, KestrelError>> {
      const task = plan.tasks[plan.task];
      const {
        number,
        since,
        held: holds,
        reads,
        total: earlier,
        moved,
        trace,
        before,
        noted,
      } = plan.round ?? {
        number: 1,
        since: 0,
        held: null,
        reads: plan.offset > 0 || plan.task > firstTaskOf(plan) ? 1 : 0,
        total: null,
        moved: false,
        trace: "",
        before: null,
        noted: false,
      };
      const read: ExportRound = {
        number,
        since,
        held: holds,
        reads: reads + 1,
        total,
        moved: moved || gone.size > 0 || (plan.offset > 0 && earlier !== null && total !== earlier),
        trace: createHash("sha256")
          .update(JSON.stringify([trace, plan.task, plan.offset, total, ids]))
          .digest("hex"),
        before,
        noted,
      };
      const hasMore = size !== null && total !== null && plan.offset + size < total;
      const isLast = !hasMore && !isSameMember(task, plan.tasks[plan.task + 1]);
      if (task === undefined) return ok({ task: plan.task + 1, offset: 0, round: null });
      let isDone = false;
      if (isLast) {
        const counts =
          (read.reads === 1 && !read.moved) || read.trace === before ? ok(true) : await isUnchanged(task, read);
        if (isErr(counts)) return counts;
        isDone = counts.value;
      }
      if (isDone && (number === 1 || !noted)) return ok({ task: plan.task + 1, offset: 0, round: null });
      if (noted) {
        const kept = await readIds.noteRead(
          jobId,
          task,
          ids.filter((id): id is string => typeof id === "string" && !gone.has(id)),
        );
        if (isErr(kept)) return kept;
      }
      if (hasMore) return ok({ task: plan.task, offset: plan.offset + size, round: read });
      if (!isLast) return ok({ task: plan.task + 1, offset: 0, round: read });
      const first = firstTaskOf(plan);
      if (noted) {
        const judged = await readIds.judge(jobId, plan.tasks.slice(first, plan.task + 1));
        if (isErr(judged)) return judged;
        if (isDone || judged.value.isWhole) {
          const dropped = await readIds.drop(jobId, task, judged.value.partial);
          return isErr(dropped) ? dropped : ok({ task: plan.task + 1, offset: 0, round: null });
        }
      }
      return ok({
        task: first,
        offset: 0,
        round: { ...read, number: number + 1, reads: 0, trace: "", before: read.trace },
      });
    },
  };
}
