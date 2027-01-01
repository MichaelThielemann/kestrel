import { randomUUID } from "node:crypto";
import { runAtOnce } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { claimedConcurrently } from "./blockers.ts";
import type { Move } from "./routes.ts";
import { mergedMoves, runParts, type Diff, type RunContent } from "./runs.ts";
import { Abort, chunks, need } from "./store.ts";
import { DOCS, META, PATHS, RUNS, type Formatter, type MetaRow, type RunRow } from "./table.ts";

/** Writes changed path rows and the run that names them. */
export interface PathWriter {
  /** The number of the newest run. */
  readSeq(): Promise<number>;
  takeSeq(): Promise<number>;
  /** Replaces the claims and rows `change` names; `between` is awaited before each statement. */
  replace(change: Diff, between?: () => Promise<void>): Promise<void>;
  /** Stores `change` with its run inside the caller's atomic group and answers the moves; without `recordMoves` the run names none. */
  apply(change: Diff, runId: string | null, recordMoves: boolean): Promise<Move[]>;
}

export function createPathWriter({
  db,
  format,
  now,
}: {
  db: Persistence;
  format: Formatter;
  now: () => number;
}): PathWriter {
  async function replaceRows<T extends Document>(
    collection: string,
    removed: readonly string[],
    created: readonly T[],
    between: () => Promise<void>,
  ): Promise<void> {
    for (const part of chunks(removed)) {
      await between();
      need(await db.deleteMany(collection, { id: { in: part } }), "persistence@2");
    }
    for (const part of chunks(created)) {
      await between();
      const written = await db.createMany<T>(collection, part);
      if (!written.ok && written.error.code === "CONFLICT")
        throw new Abort(claimedConcurrently(format, part, written.error));
      need(written, "persistence@2");
    }
  }

  async function readSeq(): Promise<number> {
    return need(await db.findOne<MetaRow>(META, { id: "seq" }), "persistence@2")?.value ?? 0;
  }

  async function takeSeq(): Promise<number> {
    for (;;) {
      const row = need(await db.findOne<MetaRow>(META, { id: "seq" }), "persistence@2");
      const value = (row?.value ?? 0) + 1;
      if (row !== null) {
        const taken = await db.updateMany<MetaRow>(META, { id: "seq", value: row.value }, { value });
        if (need(taken, "persistence@2") === 1) return value;
      } else {
        const created = await db.createOne<MetaRow>(META, { id: "seq", hash: null, value, ref: null });
        if (created.ok) return value;
        if (created.error.code !== "CONFLICT") need(created, "persistence@2");
      }
    }
  }

  async function writeRun(runId: string | null, { touched, moves }: RunContent, seq: number): Promise<void> {
    const id = runId ?? randomUUID();
    const existing = runId === null ? null : need(await db.findOne<RunRow>(RUNS, { id }), "persistence@2");
    if (existing)
      need(
        await db.updateOne<RunRow>(RUNS, id, {
          seq,
          touched: [...new Set([...existing.touched, ...touched])],
          moves: mergedMoves(existing.moves, moves, seq),
          announced: false,
        }),
        "persistence@2",
      );
    else
      need(
        await db.createOne<RunRow>(RUNS, { id, runId, seq, touched: [...touched], moves, announced: false, at: now() }),
        "persistence@2",
      );
  }

  async function replace(change: Diff, between: () => Promise<void> = async () => {}): Promise<void> {
    await replaceRows(PATHS, change.removedClaims, change.createdClaims, between);
    await replaceRows(
      DOCS,
      change.changed.flatMap(({ before }) => (before ? [before.id] : [])),
      change.changed.flatMap(({ after }) => (after ? [after] : [])),
      between,
    );
  }

  return {
    readSeq,
    takeSeq,
    replace,
    async apply(change, runId, recordMoves) {
      await replace(change);
      const seq = await takeSeq();
      const run = runAtOnce(runParts(format, change, seq));
      if (!recordMoves) run.moves = [];
      await writeRun(runId, run, seq);
      return run.moves;
    },
  };
}
