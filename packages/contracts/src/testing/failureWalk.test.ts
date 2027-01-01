import { describe, expect, it } from "vitest";
import type { Blobstore } from "../blobstore.ts";
import { ok } from "../errors.ts";
import type { Document, Persistence } from "../persistence2.ts";
import { createFakeBlobstore } from "./fakeBlobstore.ts";
import { createFakePersistence } from "./fakePersistence.ts";
import { describeFindings, walkFailures, type FailureWalk, type Reported } from "./failureWalk.ts";
import { expectOk } from "./result.ts";

interface File extends Document {
  key: string;
}
interface Stores {
  db: Persistence;
  blobs: Blobstore;
}
type Operation = (stores: Stores) => Promise<Reported>;

const ID = "one";
const KEY = "files/one";
const DATA = new Uint8Array([1]);
const FAILED: Reported = { ok: false };

async function world() {
  const raw: Stores = { db: createFakePersistence(), blobs: createFakeBlobstore() };
  expectOk(await raw.db.ensureCollection("files", { key: "string" }));
  return raw;
}

async function unmatched({ db, blobs }: Stores): Promise<string[]> {
  const rows = expectOk(await db.findMany<File>("files", {})).items.map(({ key }) => key);
  const keys = expectOk(await blobs.list("")).map(({ key }) => key);
  return [
    ...keys.filter((key) => !rows.includes(key)).map((key) => `${key} has no row`),
    ...rows.filter((key) => !keys.includes(key)).map((key) => `the row of ${key} has no file`),
    ...(new Set(rows).size < rows.length ? ["two rows name one file"] : []),
  ];
}

const over = (
  operation: Operation,
  repair: Operation,
  more: Partial<FailureWalk<{ raw: Stores; wrapped: Stores }>> = {},
): FailureWalk<{ raw: Stores; wrapped: Stores }> => ({
  setUp: async (faults) => {
    const raw = await world();
    return { raw, wrapped: { db: faults.persistence(raw.db), blobs: faults.blobstore(raw.blobs) } };
  },
  operation: ({ wrapped }) => operation(wrapped),
  repair: async ({ raw }) => {
    await repair(raw);
  },
  problems: ({ raw }) => unmatched(raw),
  ...more,
});

const sweep: Operation = async ({ db, blobs }) => {
  const rows = expectOk(await db.findMany<File>("files", {})).items;
  const keys = expectOk(await blobs.list("")).map(({ key }) => key);
  for (const key of keys) if (!rows.some((row) => row.key === key)) expectOk(await blobs.remove(key));
  for (const { id, key } of rows) if (!keys.includes(key)) expectOk(await db.deleteOne("files", id));
  return ok();
};
const nothing: Operation = async () => ok();

const fileThenRow: Operation = async ({ db, blobs }) => {
  const stored = await blobs.put(KEY, DATA);
  if (!stored.ok) return stored;
  const known = await db.findOne<File>("files", { id: ID });
  return !known.ok || known.value !== null ? known : db.createOne<File>("files", { id: ID, key: KEY });
};

const found = async (operation: Operation, repair: Operation): Promise<string[]> =>
  describeFindings((await walkFailures(over(operation, repair))).findings);

describe("walkFailures", () => {
  it("finds nothing in an operation that reports each failure and a repair that clears what is left", async () => {
    const report = await walkFailures(over(fileThenRow, sweep));
    expect(report.calls.map(({ method }) => method)).toEqual(["put", "findOne", "createOne"]);
    expect(report.findings).toEqual([]);
    expect(report.runs).toBe(3 + 2 + 3 + 2 * 2);
  });

  it("refused: finds an operation that reports success in spite of an error, before the repair hides it", async () => {
    const silent: Operation = async (stores) => {
      await stores.blobs.put(KEY, DATA);
      return stores.db.createOne<File>("files", { id: ID, key: KEY });
    };
    const fillAndSweep: Operation = async (stores) => {
      expectOk(await stores.blobs.put(KEY, DATA));
      return sweep(stores);
    };
    expect(await found(silent, fillAndSweep)).toEqual([
      "call 1 put files/one refused: the row of files/one has no file (right after it reported success)",
      "call 1 put files/one late: the row of files/one has no file (right after it reported success)",
    ]);
  });

  it("kept: finds an operation that stores twice when it is repeated after a lost answer", async () => {
    const unnamed: Operation = async ({ db, blobs }) => {
      const stored = await blobs.put(KEY, DATA);
      return stored.ok ? db.createOne<File>("files", { key: KEY }) : stored;
    };
    const failed = new WeakSet<Stores>();
    const { findings } = await walkFailures(
      over(unnamed, nothing, {
        kinds: ["refused", "kept"],
        operation: async ({ raw, wrapped }) => {
          const answer = await unnamed(wrapped);
          if (!answer.ok) failed.add(raw);
          return answer;
        },
        repair: async ({ raw }) => {
          if (failed.has(raw)) await unnamed(raw);
        },
      }),
    );
    expect(describeFindings(findings)).toEqual([
      "call 2 createOne files kept: two rows name one file (after the repair)",
    ]);
  });

  it("dead: finds an operation that cleans up after an error and leaves the rest when the process ends", async () => {
    const tidy: Operation = async ({ db, blobs }) => {
      const stored = await blobs.put(KEY, DATA);
      if (!stored.ok) {
        await blobs.remove(KEY);
        return FAILED;
      }
      const created = await db.createOne<File>("files", { id: ID, key: KEY });
      if (created.ok) return created;
      await db.deleteOne("files", ID);
      await blobs.remove(KEY);
      return FAILED;
    };
    expect(await found(tidy, nothing)).toEqual([
      "call 2 createOne files dead: files/one has no row (after the repair)",
      "call 1 put files/one late: files/one has no row (after the repair)",
      "call 1 put files/one late: files/one has no row (after it landed late and another repair)",
      "call 2 createOne files late: the row of files/one has no file (after the repair)",
      "call 2 createOne files late: the row of files/one has no file (after it landed late and another repair)",
    ]);
  });

  it("late: finds a repair that forgets a failed upload before it can land", async () => {
    const noted: Operation = async ({ db, blobs }) => {
      const note = await db.createOne<File>("files", { id: ID, key: KEY });
      return note.ok ? blobs.put(KEY, DATA) : note;
    };
    const forgetful: Operation = async ({ db, blobs }) => {
      for (const { id, key } of expectOk(await db.findMany<File>("files", {})).items)
        if (expectOk(await blobs.get(key)) === null) expectOk(await db.deleteOne("files", id));
      return ok();
    };
    expect(await found(noted, forgetful)).toEqual([
      "call 2 put files/one late: files/one has no row (after it landed late and another repair)",
    ]);
  });

  it("finds an operation that throws for a store failure, unless a throw is its way to report one", async () => {
    const throwing: Operation = async ({ blobs, db }) => {
      expectOk(await blobs.put(KEY, DATA));
      return ok(expectOk(await db.createOne<File>("files", { id: ID, key: KEY })));
    };
    const walk = over(throwing, sweep, { kinds: ["refused"] });
    expect((await walkFailures(walk)).findings.map(({ when, at }) => [when, at])).toEqual([
      ["threw", 1],
      ["threw", 2],
    ]);
    expect((await walkFailures({ ...walk, throws: "reported" })).findings).toEqual([]);
  });

  it("fails only the calls that are asked for, and releases each world", async () => {
    let open = 0;
    const report = await walkFailures(
      over(fileThenRow, sweep, {
        kinds: ["dead"],
        only: ({ store }) => store === "blobstore",
        tearDown: async () => void (open += 1),
      }),
    );
    expect([report.runs, open]).toEqual([1, 2]);
  });

  it("only counts the calls when no kind is given", async () => {
    const { calls, runs } = await walkFailures(over(fileThenRow, sweep, { kinds: [] }));
    expect([calls.length, runs]).toEqual([3, 0]);
  });

  it("judges nothing when the walk itself is at fault", async () => {
    await expect(walkFailures(over(async () => FAILED, nothing))).rejects.toThrow(/fails although no call fails/);
    await expect(walkFailures(over(nothing, nothing))).rejects.toThrow(/makes no counted call/);
    let runs = 0;
    const shrinking: Operation = async ({ blobs }) => ((runs += 1) === 1 ? blobs.list("") : ok());
    await expect(walkFailures(over(shrinking, nothing))).rejects.toThrow(/did not reach call 1/);
    await expect(walkFailures(over(fileThenRow, sweep, { only: () => false }))).rejects.toThrow(/no call is failed/);
  });

  it("judges nothing when the call to fail is another one than was counted", async () => {
    let runs = 0;
    const changing: Operation = async ({ db, blobs }) => {
      if ((runs += 1) === 1) return db.findOne<File>("files", { id: ID });
      for (const key of ["a", "b", "c"]) await blobs.put(key, DATA);
      return ok();
    };
    await expect(walkFailures(over(changing, nothing, { problems: async () => [] }))).rejects.toThrow(
      /call 1 is persistence\.findOne when nothing fails and blobstore\.put in the run that fails it/,
    );
  });
});
