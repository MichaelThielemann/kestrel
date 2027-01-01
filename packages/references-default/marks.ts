import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { createExistence, TargetId } from "./existence.ts";
import type { IndexEntry, ReferencesError } from "./impl.ts";
import { INDEX } from "./rebuild.ts";

const PAGE = 100;

export interface MarkSources {
  db: Pick<Persistence, "findOne" | "updateMany" | "updateOne">;
  existingOf: ReturnType<typeof createExistence>["existingOf"];
  now: () => number;
}

type Exists = (ref: TargetId) => boolean;

/**
 * The marks on the rows of the index that say whether their target is there. Who writes a mark from an answer asks
 * again afterwards and corrects the rows until the answer holds: a change that comes after the last question is
 * marked by its own recheck, which comes after the write.
 */
export function createMarks({ db, existingOf, now }: MarkSources) {
  const mark = async (
    targets: readonly string[],
    ids: readonly string[],
    broken: boolean,
  ): Promise<Result<number, ReferencesError>> => {
    let changed = 0;
    for (let from = 0; targets.length > 0 && from < ids.length; from += PAGE) {
      const due = { toTarget: { in: [...targets] }, toId: { in: ids.slice(from, from + PAGE) }, broken: !broken };
      const any = await db.findOne<IndexEntry>(INDEX, due);
      if (isErr(any)) return any;
      if (any.value === null) continue;
      const marked = await db.updateMany<IndexEntry>(INDEX, due, { broken, checkedAt: now() });
      if (isErr(marked)) return marked;
      changed += marked.value;
    }
    return ok(changed);
  };

  const settle = async (
    refs: readonly TargetId[],
    write: (exists: Exists) => Promise<Result<number, ReferencesError>>,
  ): Promise<Result<{ changed: number; exists: Exists }, ReferencesError>> => {
    let answer = await existingOf(refs);
    if (isErr(answer)) return answer;
    let changed = 0;
    for (;;) {
      const exists = answer.value;
      const written = await write(exists);
      if (isErr(written)) return written;
      changed += written.value;
      if (written.value === 0) return ok({ changed, exists });
      answer = await existingOf(refs);
      if (isErr(answer)) return answer;
      const next = answer.value;
      if (refs.every((ref) => next(ref) === exists(ref))) return ok({ changed, exists: next });
    }
  };

  const recheck = async (target: string, ids: readonly string[]): Promise<Result<number, ReferencesError>> => {
    const wanted = [...new Set(ids)];
    const settled = await settle(
      wanted.map((id) => ({ toTarget: target, toId: id })),
      async (exists) => {
        const there = (id: string): boolean => exists({ toTarget: target, toId: id });
        const healed = await mark([target], wanted.filter(there), false);
        if (isErr(healed)) return healed;
        const broken = await mark(
          [target],
          wanted.filter((id) => !there(id)),
          true,
        );
        return isErr(broken) ? broken : ok(healed.value + broken.value);
      },
    );
    return isErr(settled) ? settled : ok(settled.value.changed);
  };

  const correct = async (
    rows: readonly IndexEntry[],
    stopped: () => ReferencesError | null,
  ): Promise<Result<Exists, ReferencesError>> => {
    const held = [...rows];
    const settled = await settle(held, async (exists) => {
      const end = stopped();
      if (end !== null) return err(end);
      let written = 0;
      for (const [at, row] of held.entries()) {
        const broken = !exists(row);
        if (row.broken === broken && row.checkedAt !== null) continue;
        const updated = await db.updateOne<IndexEntry>(INDEX, row.id, { broken, checkedAt: now() });
        if (isErr(updated)) {
          if (updated.error.code === "NOT_FOUND") continue;
          return updated;
        }
        held[at] = updated.value;
        written += 1;
      }
      return ok(written);
    });
    return isErr(settled) ? settled : ok(settled.value.exists);
  };

  return { mark, recheck, correct };
}
