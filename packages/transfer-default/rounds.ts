import { createHash } from "node:crypto";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { createPacer } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { ExportPlan, ExportRound, ExportTask, Refusal } from "./store.ts";

/** How often an export reads the entries of one member at most, the first time included. */
export const MAX_ROUNDS = 5;

const SCAN_LIMIT = 500;

/** What the read pipeline answered for one chunk. */
export interface ReadChunk {
  ids: readonly unknown[];
  total: number | null;
  /** The size of the chunk; `null` for a pipeline that answers everything at once. */
  size: number | null;
}

const isSameMember = (a: ExportTask | undefined, b: ExportTask | undefined): boolean => a?.area === b?.area && a?.collection === b?.collection;

function firstTaskOf({ tasks, task }: ExportPlan): number {
  let first = task;
  while (first > 0 && isSameMember(tasks[first - 1], tasks[task])) first -= 1;
  return first;
}

/** Why an export is given up whose entries of `member` changed during every round. */
export function keptChanging(member: string): Refusal {
  return { reason: "kept-changing", message: `${member} was read ${MAX_ROUNDS} times, and entries were created, changed or deleted during each of them, so the file could lack some`, member };
}

/**
 * Decides whether an export has read every entry of a member. The read pipelines know only `limit` and `offset`, so an
 * entry that is created, moved or deleted between two chunks can move another one past the reader. A round reads all
 * tasks of a member; it counts when it was one read, when the store held the same entries unchanged from its start to its
 * end, or when it answered chunk by chunk what the round before it did. Any other round is followed by another one.
 */
export function createRounds({ content, media, now }: { content?: Content | undefined; media?: MediaFiles | undefined; now: () => number }) {
  const held = async ({ area, collection }: ExportTask): Promise<Result<string | null, KestrelError>> => {
    if (area === "content" && collection !== null && content !== undefined) {
      const page = await content.list(collection, {}, { limit: 1 });
      return isErr(page) ? page : ok(String(page.value.total));
    }
    if (area !== "media" || media === undefined) return ok(null);
    const hash = createHash("sha256");
    const pace = createPacer();
    let after: string | null = null;
    do {
      await pace();
      const scan: Awaited<ReturnType<MediaFiles["scan"]>> = await media.scan({}, { after, limit: SCAN_LIMIT });
      if (isErr(scan)) return scan;
      for (const { id } of scan.value.items) hash.update(`${id}\n`);
      after = scan.value.next;
    } while (after !== null);
    return ok(hash.digest("hex"));
  };

  const isUnchanged = async (task: ExportTask, round: ExportRound): Promise<Result<boolean, KestrelError>> => {
    if (round.held === null || round.moved) return ok(false);
    if (task.area === "content" && task.collection !== null && content !== undefined) {
      const written = await content.list(task.collection, { updatedAt: { gte: round.since } }, { limit: 1 });
      if (isErr(written)) return written;
      if (written.value.total > 0) return ok(false);
    }
    const holds = await held(task);
    return isErr(holds) ? holds : ok(holds.value === round.held);
  };

  return {
    /** The round the next chunk of `plan` begins, with what the store holds before it; `null` for a chunk within a round. */
    async begin(plan: ExportPlan, size: number | null): Promise<Result<ExportRound | null, KestrelError>> {
      const task = plan.tasks[plan.task];
      const first = firstTaskOf(plan);
      if (task === undefined || plan.offset > 0 || plan.task > first) return ok(null);
      const fresh: ExportRound = { number: plan.round?.number ?? 1, since: now(), held: null, reads: 0, total: null, moved: false, trace: "", before: plan.round?.before ?? null };
      if (size === null && !isSameMember(task, plan.tasks[first + 1])) return ok(fresh);
      const holds = await held(task);
      return isErr(holds) ? holds : ok({ ...fresh, held: holds.value });
    },

    /** Where the export goes on after `chunk`: to the next chunk, the next task, the next member or another round. */
    async next(plan: ExportPlan, { ids, total, size }: ReadChunk): Promise<Result<Pick<ExportPlan, "task" | "offset" | "round">, KestrelError>> {
      const task = plan.tasks[plan.task];
      const { number, since, held: holds, reads, total: earlier, moved, trace, before } = plan.round ?? { number: 1, since: 0, held: null, reads: plan.offset > 0 || plan.task > firstTaskOf(plan) ? 1 : 0, total: null, moved: false, trace: "", before: null };
      const read: ExportRound = {
        number,
        since,
        held: holds,
        reads: reads + 1,
        total,
        moved: moved || (plan.offset > 0 && earlier !== null && total !== earlier),
        trace: createHash("sha256").update(JSON.stringify([trace, plan.task, plan.offset, total, ids])).digest("hex"),
        before,
      };
      if (size !== null && total !== null && plan.offset + size < total) return ok({ task: plan.task, offset: plan.offset + size, round: read });
      if (task === undefined || isSameMember(task, plan.tasks[plan.task + 1])) return ok({ task: plan.task + 1, offset: 0, round: read });
      const counts = read.reads === 1 || read.trace === before ? ok(true) : await isUnchanged(task, read);
      if (isErr(counts)) return counts;
      if (counts.value) return ok({ task: plan.task + 1, offset: 0, round: null });
      return ok({ task: firstTaskOf(plan), offset: 0, round: { ...read, number: number + 1, reads: 0, trace: "", before: read.trace } });
    },
  };
}
