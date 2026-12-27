import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, failure, ok, type Result } from "../errors.ts";
import type { Content, ContentDocument } from "../content.ts";
import type { Filter, FindManyOptions, Persistence } from "../persistence2.ts";
import { matchesFilter } from "../testing/fakePersistence.ts";
import { expectErr, expectOk } from "../testing/result.ts";
import {
  createBesideWork,
  createEntryTurns,
  createPacer,
  eachEntryPage,
  eachRowPage,
  progressText,
  runAtOnce,
  runPaced,
} from "./background-work.ts";

const idOf = (n: number): string => String(n).padStart(4, "0");

function entries(count: number) {
  const ids = Array.from({ length: count }, (_, n) => idOf(n));
  const list: Content["list"] = async (_type, filter = {}, options = {}) => {
    const matching = [...ids].sort().filter((id) => matchesFilter({ id }, filter));
    return ok({
      items: matching.slice(0, options.limit).map((id): ContentDocument => ({ id, createdAt: 0, updatedAt: 0 })),
      total: matching.length,
    });
  };
  return { ids, list };
}

describe("eachEntryPage", () => {
  it("visits every entry once, also when others are created and deleted meanwhile", async () => {
    const { ids, list } = entries(300);
    const seen: string[] = [];
    expectOk(
      await eachEntryPage({ list }, "pages", { pace: createPacer() }, async (page) => {
        seen.push(...page.map(({ id }) => id));
        ids.splice(ids.indexOf(seen[0] ?? ""), 1);
        ids.push(`${seen.at(-1)}-new`);
        return ok();
      }),
    );
    expect(seen.filter((id) => !id.endsWith("-new"))).toEqual(Array.from({ length: 300 }, (_, n) => idOf(n)));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("visits only the entries its filter names, on every page, and refuses a filter that names the id", async () => {
    const { list } = entries(300);
    const filters: unknown[] = [];
    const watched: typeof list = async (type, { status, ...cursor } = {}, options) => {
      filters.push(status);
      return list(type, cursor, options);
    };
    expectOk(
      await eachEntryPage(
        { list: watched },
        "pages",
        { pace: createPacer(), filter: { status: "published" } },
        async () => ok(),
      ),
    );
    expect(filters.length).toBeGreaterThan(1);
    expect(new Set(filters)).toEqual(new Set(["published"]));
    let visited = 0;
    const refused = await eachEntryPage(
      { list },
      "pages",
      { pace: createPacer(), filter: { id: { gt: "a" } } },
      async () => ok(void visited++),
    );
    expect(expectErr(refused, "VALIDATION").message).toBe(
      "eachEntryPage: the filter must not name id, which pages the walk",
    );
    expect(visited).toBe(0);
  });

  it("reads a hundred entries at a time with a filter, however long the count of the rest takes", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const { list } = entries(1000);
      const reads: unknown[] = [];
      const counting: typeof list = async (type, { status, ...cursor } = {}, options) => {
        reads.push([status, options?.limit]);
        vi.advanceTimersByTime(50);
        return list(type, cursor, options);
      };
      let visited = 0;
      expectOk(
        await eachEntryPage(
          { list: counting },
          "pages",
          { pace: async () => undefined, filter: { status: "published" } },
          async (page) => ok(void (visited += page.length)),
        ),
      );
      expect(visited).toBe(1000);
      expect(reads).toEqual(Array.from({ length: 11 }, () => ["published", 100]));
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends early with "stop", and with an error of the store or of the visitor', async () => {
    const { list } = entries(300);
    let pages = 0;
    expectOk(
      await eachEntryPage({ list }, "pages", { pace: createPacer() }, async () =>
        ok(++pages === 2 ? "stop" : undefined),
      ),
    );
    expect(pages).toBe(2);
    const busy = failure("TRANSIENT", "busy");
    expect(
      expectErr(await eachEntryPage({ list }, "pages", { pace: createPacer() }, async () => err(busy)), "TRANSIENT"),
    ).toBe(busy);
    expect(
      expectErr(
        await eachEntryPage({ list: async () => err(busy) }, "pages", { pace: createPacer() }, async () => ok()),
        "TRANSIENT",
      ),
    ).toBe(busy);
  });
});

describe("eachRowPage", () => {
  const store = (count: number, readMs: number) => {
    const { ids } = entries(count);
    const limits: number[] = [];
    const findMany = boundaryCast<Persistence["findMany"]>(
      async (_collection: string, filter: Filter, { limit = 0 }: FindManyOptions) => {
        limits.push(limit);
        vi.advanceTimersByTime(readMs);
        return ok({
          items: ids
            .filter((id) => matchesFilter({ id }, filter))
            .slice(0, limit)
            .map((id) => ({ id })),
          total: count,
        });
      },
      "host",
    );
    return { ids, limits, findMany };
  };
  const now = async (): Promise<void> => {};

  beforeEach(() => void vi.useFakeTimers({ toFake: ["performance"] }));
  afterEach(() => void vi.useRealTimers());

  it("starts with ten rows and reads up to a hundred at a time while the reads are quick", async () => {
    const db = store(400, 1);
    const seen: string[] = [];
    expectOk(
      await eachRowPage(db, "pages", { pace: now }, async (rows) => ok(void seen.push(...rows.map(({ id }) => id)))),
    );
    expect(seen).toEqual(db.ids);
    expect(db.limits).toEqual([10, 20, 40, 80, 100, 100, 100]);
  });

  it("reads half as many rows after a slow read, down to one", async () => {
    const db = store(22, 50);
    const seen: string[] = [];
    expectOk(
      await eachRowPage(db, "pages", { pace: now }, async (rows) => ok(void seen.push(...rows.map(({ id }) => id)))),
    );
    expect(seen).toEqual(db.ids);
    expect(db.limits).toEqual([10, 5, 2, 1, 1, 1, 1, 1, 1]);
  });
});

describe("runPaced and runAtOnce", () => {
  function* sum(count: number): Generator<void, number, void> {
    let total = 0;
    for (let n = 1; n <= count; n++) {
      total += n;
      yield;
    }
    return total;
  }

  it("answer the same, one of them with a pause at every part", async () => {
    let pauses = 0;
    expect(await runPaced(sum(4), async () => void (pauses += 1))).toBe(10);
    expect(pauses).toBe(4);
    expect(runAtOnce(sum(4))).toBe(10);
  });
});

describe("createEntryTurns", () => {
  it("runs a save at once and the walk after it, and again when a save overtook the walk", async () => {
    const turns = createEntryTurns();
    const order: string[] = [];
    let finish = (): void => {};
    const first = turns.saving(
      "pages",
      "a",
      () => new Promise<void>((resolve) => (finish = () => resolve(void order.push("save")))),
    );
    let writes = 0;
    const walk = turns.walking("pages", "a", async () => {
      writes += 1;
      order.push(`walk ${writes}`);
      if (writes === 1) await turns.saving("pages", "a", async () => void order.push("overtaking save"));
      return ok(writes);
    });
    await turns.saving("pages", "b", async () => void order.push("other entry"));
    finish();
    await first;
    expect(expectOk(await walk)).toBe(2);
    expect(order).toEqual(["other entry", "save", "walk 1", "overtaking save", "walk 2"]);
  });
});

describe("createBesideWork", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const working = (again: () => Promise<Result<string, unknown>> = async () => ok("again")) => {
    const done: string[] = [];
    const waits: unknown[] = [];
    const logger = {
      ...silentLogger,
      error: (_message: string, data?: Record<string, unknown>) => void waits.push(data?.retryInMs),
    };
    return {
      done,
      waits,
      work: createBesideWork<string>({ again, done: (value) => void done.push(value), failed: "failed", logger }),
    };
  };
  const refused = (): Error => new Error("refused");

  it("a start waits for short work and not for long work", async () => {
    const { done, work } = working();
    const late = vi.fn();
    await work.start(async () => ok("short"), { late, refused });
    expect([done, late.mock.calls.length]).toEqual([["short"], 0]);
    let finish: (value: Result<string, never>) => void = () => {};
    const started = work.start(() => new Promise<Result<string, never>>((resolve) => (finish = resolve)), {
      late,
      refused,
    });
    await vi.advanceTimersByTimeAsync(1000);
    await started;
    expect([done, late.mock.calls.length]).toEqual([["short"], 1]);
    finish(ok("long"));
    await work.idle();
    expect(done).toEqual(["short", "long"]);
  });

  it("work that fails while the start waits fails the start", async () => {
    const { work } = working();
    await expect(work.start(async () => err("broken"), { late: () => {}, refused })).rejects.toThrow("refused");
  });

  it("tries failed work again after a growing pause of at most five minutes, until it succeeds", async () => {
    let attempts = 0;
    const { done, waits, work } = working(async () =>
      ++attempts < 8 ? err(failure("TRANSIENT", "busy")) : ok("at last"),
    );
    work.follow(async () => err(failure("TRANSIENT", "busy")));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(waits).toEqual([5000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
    expect(done).toEqual(["at last"]);
  });

  it("is settled once it succeeded, and rejects with the cause while a failed attempt waits for the next one, where idle resolves", async () => {
    let attempts = 0;
    const { done, work } = working(async () =>
      ++attempts < 2 ? err(failure("TRANSIENT", "still busy")) : ok("at last"),
    );
    await work.settled();
    work.follow(async () => err(failure("TRANSIENT", "busy")));
    await work.idle();
    await expect(work.settled()).rejects.toThrow(/^busy$/);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(work.settled()).rejects.toThrow(/^still busy$/);
    await vi.advanceTimersByTimeAsync(10_000);
    await work.settled();
    expect(done).toEqual(["at last"]);
  });

  it("is not settled when it was ended before it was done", async () => {
    const { done, work } = working();
    let cutOff: (value: Result<string, unknown>) => void = () => {};
    work.follow(() => new Promise((resolve) => (cutOff = resolve)));
    const settled = work.settled();
    const ended = work.end(() => cutOff(err(failure("TRANSIENT", "ended"))));
    await expect(settled).rejects.toThrow(/^ended$/);
    await ended;
    expect(done).toEqual([]);
  });

  it("makes no further attempt once it has ended", async () => {
    let attempts = 0;
    const { work } = working(async () => ok(String(++attempts)));
    work.retry(failure("TRANSIENT", "busy"));
    await work.end(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts).toBe(0);
  });
});

it("progressText says how far a build is", () => {
  expect(progressText("the index", { done: 0, total: 0, failed: false })).toBe("the index is being built");
  expect(progressText("the index", { done: 3, total: 9, failed: false })).toBe(
    "the index is being built, 3 of 9 entries are done",
  );
  expect(progressText("the index", { done: 3, total: 9, failed: true })).toBe(
    "the index could not be built, and the next attempt follows",
  );
});
