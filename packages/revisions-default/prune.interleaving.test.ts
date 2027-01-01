import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createPersistenceSqlite } from "../persistence-sqlite/impl.ts";
import { createRevisionsDefault, ENTRIES, type RevisionsDefault } from "./impl.ts";
import { interrupted, isWrite, type Before, type Call } from "./interrupted.fixture.ts";
import { configSchema } from "./module.ts";
import { keptRevisions, REMOVING, type PrunedRow } from "./prune.ts";

const PAGE = ["pages", "p1", "de"] as const;
const LONG_AFTER = 60 * 60_000;

async function site({ keep = 1 } = {}) {
  const file = join(tempDir("kestrel-revisions-processes-"), "data.db");
  let clock = 0;
  const process = (before?: Before): Promise<RevisionsDefault> => {
    const db = createPersistenceSqlite({ file });
    return createRevisionsDefault(configSchema.parse({ keep, pruneOnWrite: false }), {
      db: before === undefined ? db : interrupted(db, before),
      logger: silentLogger,
      now: () => ++clock,
    });
  };
  const other = await process();
  const looking = createPersistenceSqlite({ file });
  await looking.ensureCollection(ENTRIES, {
    parentId: "string",
    live: "boolean",
    label: "string",
    hold: "string",
    createdAt: "number",
  });
  const rows = async (): Promise<PrunedRow[]> =>
    expectOk(await looking.findMany<PrunedRow>(ENTRIES, {}, { sort: { createdAt: "desc" } })).items;
  const save = async (by: RevisionsDefault, title: string, parentId?: string): Promise<string> =>
    expectOk(
      await by.record({
        collection: "pages",
        documentId: "p1",
        locale: "de",
        fields: { title },
        author: { id: null, name: null },
        kind: parentId === undefined ? "save" : "restore",
        status: "draft",
        ...(parentId === undefined ? {} : { parentId }),
      }),
    ).id;
  return { process, other, rows, save, later: (ms: number) => void (clock += ms) };
}

const orphans = (rows: readonly PrunedRow[]): string[] =>
  rows.filter(({ parentId }) => parentId !== null && !rows.some(({ id }) => id === parentId)).map(({ id }) => id);

const shapeOf = (rows: readonly PrunedRow[]): Record<string, string | null> =>
  Object.fromEntries(rows.map(({ id, parentId }) => [id, parentId]));
async function history(saves: number) {
  let before: Before = async () => {};
  const place = await site();
  const cron = await place.process((call, args) => before(call, args));
  const ids: string[] = [];
  for (let n = 1; n <= saves; n += 1) ids.push(await place.save(place.other, `v${n}`));
  const atFirst = (wanted: Call, run: () => Promise<unknown>): void => {
    before = async (call) => {
      if (call !== wanted) return;
      before = async () => {};
      await run();
    };
  };
  return { ...place, cron, ids, atFirst, onCall: (run: Before) => void (before = run) };
}

describe("revisions/default: pruning beside another process", () => {
  it.each<[string, Call]>([
    ["between the decision and the first write", "updateMany"],
    ["right before the first removal", "deleteMany"],
  ])("keeps a version that is named %s, in its place in the history", async (_when, call) => {
    for (const named of [0, 1, 2, 3]) {
      const { cron, other, ids, rows, atFirst } = await history(5);
      atFirst(call, async () => expectOk(await other.label("pages", "p1", ids[named] ?? "", "Release")));
      expectOk(await cron.prune());
      expect(shapeOf(await rows())).toEqual({ [ids[4] ?? ""]: ids[named], [ids[named] ?? ""]: null });
    }
  });

  it.each<Call>(["updateMany", "deleteMany"])(
    "keeps a version that is restored before the first %s, as the parent of the restored one",
    async (call) => {
      for (const restored of [0, 1, 2, 3]) {
        const { cron, other, ids, save, rows, atFirst } = await history(5);
        let branch = "";
        atFirst(call, async () => (branch = await save(other, `v${restored + 1}`, ids[restored])));
        expectOk(await cron.prune());
        const shape = shapeOf(await rows());
        expect(shape[branch]).toBe(ids[restored]);
        expect(shape).toHaveProperty([ids[restored] ?? ""]);
        expect(orphans(await rows())).toEqual([]);
      }
    },
  );

  it("keeps the version another process is about to branch from, and removes it once that one gave up", async () => {
    const { cron, ids, rows, process, save } = await history(5);
    let insert = (): void => {};
    let arrived = (): void => {};
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    const branching = await process(async (call) => {
      if (call !== "createOne") return;
      arrived();
      await new Promise<void>((resolve) => (insert = resolve));
    });
    const restoring = save(branching, "v3", ids[2]);
    await reached;
    expectOk(await cron.prune());
    expect(shapeOf(await rows())).toEqual({ [ids[4] ?? ""]: ids[2], [ids[2] ?? ""]: null });
    insert();
    const branch = await restoring;
    expect(shapeOf(await rows())[branch]).toBe(ids[2]);

    const second = await history(5);
    const gone = await second.process(async (call) => (call === "createOne" ? "refuse" : undefined));
    expectErr(
      await gone.record({
        collection: "pages",
        documentId: "p1",
        locale: "de",
        fields: {},
        author: { id: null, name: null },
        kind: "restore",
        parentId: second.ids[2] ?? "",
      }),
      "TRANSIENT",
    );
    expectOk(await second.cron.prune());
    expect(await second.rows()).toHaveLength(2);
    second.later(LONG_AFTER);
    expectOk(await second.cron.prune());
    expect(shapeOf(await second.rows())).toEqual({ [second.ids[4] ?? ""]: null });
  });

  it("records a save whose parent is pruned meanwhile below the version that is the newest by then", async () => {
    const { ids, rows, process, save, other, cron } = await history(2);
    let isOvertaken = false;
    const slow = await process(async (call, [collection]) => {
      if (isOvertaken || call !== "findOne" || collection !== ENTRIES) return;
      isOvertaken = true;
      await save(other, "v3");
      expectOk(await cron.prune());
    });
    const saved = await save(slow, "v4");
    expect(orphans(await rows())).toEqual([]);
    expect(shapeOf(await rows())[saved]).not.toBe(ids[1]);
  });

  it("removes as much after a run that failed at any of its writes as an undisturbed run does", async () => {
    const undisturbed = await history(6);
    expectOk(await undisturbed.other.label("pages", "p1", undisturbed.ids[2] ?? "", "Release"));
    let writes = 0;
    undisturbed.onCall(async (call) => void (isWrite(call) && (writes += 1)));
    expect(expectOk(await undisturbed.cron.prune())).toEqual({ inspected: 6, removed: 4 });
    expect(writes).toBeGreaterThan(8);

    for (let failing = 1; failing <= writes; failing += 1) {
      const { cron, other, ids, rows, onCall, later } = await history(6);
      expectOk(await other.label("pages", "p1", ids[2] ?? "", "Release"));
      let count = 0;
      onCall(async (call) => (isWrite(call) && (count += 1) === failing ? "refuse" : undefined));
      expectErr(await cron.prune(), "TRANSIENT");
      expect(orphans(await rows())).toEqual([]);
      onCall(async () => {});
      later(LONG_AFTER);
      expectOk(await cron.prune());
      expect(shapeOf(await rows()), `write ${failing} failed`).toEqual({
        [ids[5] ?? ""]: ids[2],
        [ids[2] ?? ""]: null,
      });
    }
  });
});

describe("revisions/default: three processes that save, restore, name and prune one history in any order", () => {
  const seeded = (seed: number): ((below: number) => number) => {
    let state = seed * 7919 + 1;
    return (below) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return (state >>> 8) % below;
    };
  };

  it("lose no named version and leave none without its parent at any moment, and nothing that stays for good", async () => {
    let removed = 0;
    for (let seed = 0; seed < 60; seed += 1) {
      const pick = seeded(seed);
      const waiting: Array<() => void> = [];
      const place = await site({ keep: 2 });
      const turn: Before = () => new Promise((resolve) => waiting.push(() => resolve()));
      const processes = [await startGated(), await startGated(), await startGated()];
      async function startGated(): Promise<RevisionsDefault> {
        const started = place.process(turn);
        for (let isStarted = false; !isStarted;) {
          waiting.splice(0).forEach((go) => go());
          isStarted = await Promise.race([
            started.then(() => true),
            new Promise<boolean>((r) => setImmediate(r, false)),
          ]);
        }
        return started;
      }
      for (let n = 1; n <= 5; n += 1) await place.save(place.other, `v${n}`);
      const named = new Set<string>();
      let open = 0;
      const begin = (work: () => Promise<unknown>): void => {
        open += 1;
        void work().finally(() => (open -= 1));
      };
      for (let step = 0; step < 300 || open > 0; step += 1) {
        const by = processes[pick(3)] ?? place.other;
        const action = step < 300 ? pick(40) : 99;
        const stored = await place.rows();
        const some = stored[pick(stored.length)]?.id ?? "";
        if (action === 0) begin(() => by.prune());
        else if (action === 1)
          begin(() =>
            by.record({
              collection: "pages",
              documentId: "p1",
              locale: "de",
              fields: { step },
              author: { id: null, name: null },
              kind: pick(2) === 0 ? "save" : "restore",
              ...(pick(2) === 0 ? {} : { parentId: some }),
            }),
          );
        else if (action === 2)
          begin(async () => {
            if ((await by.label(PAGE[0], PAGE[1], some, "Release")).ok) named.add(some);
          });
        else waiting.splice(pick(Math.max(waiting.length, 1)), 1)[0]?.();
        await new Promise((resolve) => setImmediate(resolve));
        const now = await place.rows();
        const known = new Set(now.map(({ id }) => id));
        removed += stored.filter(({ id }) => !known.has(id)).length;
        expect(orphans(now), `seed ${seed}, step ${step}`).toEqual([]);
        expect(
          [...named].filter((id) => !known.has(id)),
          `seed ${seed}, step ${step}`,
        ).toEqual([]);
      }
      place.later(LONG_AFTER);
      expectOk(await place.other.prune());
      const last = await place.rows();
      const head = expectOk(await place.other.head(...PAGE));
      expect(keptRevisions(last, 2, head).size, `seed ${seed}`).toBe(last.length);
      const parents = new Set(last.map(({ parentId }) => parentId));
      expect(
        last.filter(({ id, hold, label }, at) => at >= 2 && hold === REMOVING && label === null && !parents.has(id)),
        `seed ${seed}`,
      ).toEqual([]);
    }
    expect(removed).toBeGreaterThan(200);
  }, 60_000);
});
