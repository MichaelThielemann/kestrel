import { describe, expect, it } from "vitest";
import {
  checkStorage,
  diffShapes,
  nextLock,
  parseLock,
  serializeLock,
  type CheckInput,
  type RecordedCollection,
  type Recording,
  type StorageLock,
} from "./storageShapes.ts";

function collection(owner: string, fields: Record<string, { type: string; unique?: boolean }>): RecordedCollection {
  const column = (type: string) => ({
    type: type === "number" ? "REAL" : type === "boolean" ? "INTEGER" : "TEXT",
    notNull: false,
    primaryKey: false,
  });
  const unique: Record<string, string[]> = {};
  for (const [field, def] of Object.entries(fields)) if (def.unique === true) unique[`${field}_unique`] = [field];
  return {
    package: owner,
    schema: Object.fromEntries(
      Object.entries(fields).map(([field, def]) => [field, { type: def.type, unique: def.unique === true }]),
    ),
    columns: {
      id: { type: "TEXT", notNull: false, primaryKey: true },
      ...Object.fromEntries(Object.entries(fields).map(([field, def]) => [field, column(def.type)])),
    },
    unique: { auto_id: ["id"], ...unique },
  };
}

const LOCKED: Recording = {
  things: collection("things-default", { name: { type: "string", unique: true }, size: { type: "number" } }),
  others: collection("others-default", { label: { type: "string" } }),
};

function input(
  recording: Recording,
  overrides: Partial<StorageLock> = {},
  extra: Partial<CheckInput> = {},
): CheckInput {
  return {
    lock: { version: "6.0.1", collections: LOCKED, additive: [], migrated: [], ...overrides },
    recording,
    workspaceVersion: "6.0.1",
    migrations: {},
    ...extra,
  };
}

describe("diffShapes", () => {
  it("finds nothing between equal recordings", () => {
    expect(diffShapes(LOCKED, structuredClone(LOCKED))).toEqual([]);
  });

  it("names each kind of change once", () => {
    const current: Recording = {
      things: collection("things-default", {
        name: { type: "string" },
        size: { type: "string" },
        color: { type: "string" },
      }),
      fresh: collection("fresh-default", { a: { type: "string" } }),
    };
    expect(diffShapes(LOCKED, current).map((c) => [c.collection, c.kind, c.field])).toEqual([
      ["fresh", "added collection", undefined],
      ["others", "removed collection", undefined],
      ["things", "added field", "color"],
      ["things", "changed uniqueness", "name"],
      ["things", "changed type", "size"],
    ]);
  });

  it("reports a removed field and a unique index that no field explains", () => {
    const current = structuredClone(LOCKED);
    delete current.things!.schema.size;
    delete current.things!.columns.size;
    current.things!.unique.pair = ["name", "id"];
    expect(diffShapes(LOCKED, current).map((c) => [c.kind, c.field ?? c.detail])).toEqual([
      ["removed field", "size"],
      ["changed uniqueness", "unique index pair: none -> (name, id)"],
    ]);
  });

  it("reports a changed nullability as a changed type", () => {
    const current = structuredClone(LOCKED);
    current.others!.columns.label = { type: "TEXT", notNull: true, primaryKey: false };
    expect(diffShapes(LOCKED, current)).toEqual([
      {
        collection: "others",
        package: "others-default",
        kind: "changed type",
        field: "label",
        detail: "string, TEXT -> string, TEXT NOT NULL",
      },
    ]);
  });
});

describe("checkStorage", () => {
  const added = (): Recording => ({
    ...structuredClone(LOCKED),
    things: collection("things-default", {
      name: { type: "string", unique: true },
      size: { type: "number" },
      color: { type: "string" },
    }),
  });
  const retyped = (): Recording => ({
    ...structuredClone(LOCKED),
    things: collection("things-default", { name: { type: "string", unique: true }, size: { type: "string" } }),
  });

  it("passes an unchanged recording", () => {
    expect(checkStorage(input(structuredClone(LOCKED)))).toMatchObject({ ok: true, problems: [], justified: [] });
  });

  it("fails an added field without a migration or an additive entry, naming the collection, the change and both remedies", () => {
    const result = checkStorage(input(added()));
    expect(result.ok).toBe(false);
    expect(result.unjustified).toHaveLength(1);
    expect(result.unjustified[0]).toContain('collection "things" (things-default): added field "color"');
    expect(result.unjustified[0]).toContain(
      "storage migration to the ./storage export of things-default whose introducedIn is newer than 6.0.1",
    );
    expect(result.unjustified[0]).toContain('{ "collection": "things", "fields": ["color"], "note": "..." }');
  });

  it("passes an added field with an additive entry naming it", () => {
    const result = checkStorage(
      input(added(), { additive: [{ collection: "things", fields: ["color"], note: "optional color" }] }),
    );
    expect(result).toMatchObject({
      ok: true,
      justified: [
        { collection: "things", kind: "added field", field: "color", justifiedBy: "additive entry: optional color" },
      ],
    });
  });

  it("does not let an additive entry justify a type change", () => {
    const result = checkStorage(
      input(retyped(), { additive: [{ collection: "things", fields: ["size"], note: "x" }] }),
    );
    expect(result.ok).toBe(false);
    expect(result.unjustified[0]).toContain('changed type "size"');
    expect(result.unjustified[0]).toContain("covers only added fields and new collections");
    expect(result.problems).toContain(
      'the additive entry for collection "things" names field "size", which covers no change; remove it from fixtures/storage-shapes.json',
    );
  });

  it("justifies a change only by a migrated entry naming a migration of the owning package newer than the lock", () => {
    const sizes = { migrations: { "things-default": [{ id: "things-default:sizes", introducedIn: "6.1.0" }] } };
    const newer = checkStorage(
      input(retyped(), { migrated: [{ collection: "things", migration: "things-default:sizes" }] }, sizes),
    );
    expect(newer).toMatchObject({
      ok: true,
      justified: [
        { kind: "changed type", justifiedBy: "storage migration things-default:sizes (introduced in 6.1.0)" },
      ],
    });
    expect(checkStorage(input(retyped(), {}, sizes)).ok).toBe(false);
    const old = checkStorage(
      input(
        retyped(),
        { migrated: [{ collection: "things", migration: "things-default:old" }] },
        { migrations: { "things-default": [{ id: "things-default:old", introducedIn: "6.0.1" }] } },
      ),
    );
    expect(old.ok).toBe(false);
    expect(old.problems).toContain(
      'the migrated entry for collection "things" names "things-default:old", introduced in 6.0.1, not newer than the lock\'s 6.0.1; remove it from fixtures/storage-shapes.json',
    );
    const foreign = checkStorage(
      input(
        retyped(),
        { migrated: [{ collection: "things", migration: "others-default:x" }] },
        { migrations: { "others-default": [{ id: "others-default:x", introducedIn: "7.0.0" }] } },
      ),
    );
    expect(foreign.ok).toBe(false);
    expect(foreign.problems).toContain(
      'the migrated entry for collection "things" names "others-default:x", which is not a storage migration of things-default; fix or remove it in fixtures/storage-shapes.json',
    );
  });

  it("does not let a migration for one collection justify a change of another collection of the same package", () => {
    const current: Recording = { ...retyped(), extra: collection("things-default", { a: { type: "string" } }) };
    const lock: Recording = {
      ...structuredClone(LOCKED),
      extra: collection("things-default", { a: { type: "string" }, b: { type: "string" } }),
    };
    const result = checkStorage({
      ...input(
        current,
        { collections: lock, migrated: [{ collection: "things", migration: "things-default:sizes" }] },
        { migrations: { "things-default": [{ id: "things-default:sizes", introducedIn: "6.1.0" }] } },
      ),
    });
    expect(result.ok).toBe(false);
    expect(result.unjustified).toEqual([
      expect.stringContaining('collection "extra" (things-default): removed field "b"'),
    ]);
  });

  it("fails on a migrated entry that covers no change", () => {
    const result = checkStorage(
      input(
        structuredClone(LOCKED),
        { migrated: [{ collection: "things", migration: "things-default:sizes" }] },
        { migrations: { "things-default": [{ id: "things-default:sizes", introducedIn: "6.1.0" }] } },
      ),
    );
    expect(result.problems).toEqual([
      'the migrated entry for collection "things" covers no change; remove it from fixtures/storage-shapes.json',
    ]);
  });

  it("justifies a new collection by an additive entry without fields, and a removed one only by a migration", () => {
    const current: Recording = {
      ...structuredClone(LOCKED),
      fresh: collection("fresh-default", { a: { type: "string" } }),
    };
    expect(checkStorage(input(current, { additive: [{ collection: "fresh", note: "new" }] })).ok).toBe(true);
    expect(checkStorage(input(current, { additive: [{ collection: "fresh", fields: ["a"], note: "new" }] })).ok).toBe(
      false,
    );
    const removed: Recording = { things: structuredClone(LOCKED.things!) };
    expect(checkStorage(input(removed, { additive: [{ collection: "others", note: "gone" }] })).ok).toBe(false);
    expect(
      checkStorage(
        input(
          removed,
          { migrated: [{ collection: "others", migration: "others-default:drop" }] },
          { migrations: { "others-default": [{ id: "others-default:drop", introducedIn: "6.0.2" }] } },
        ),
      ).ok,
    ).toBe(true);
  });

  it("fails on an additive entry that covers nothing", () => {
    expect(
      checkStorage(
        input(structuredClone(LOCKED), { additive: [{ collection: "things", fields: ["color"], note: "x" }] }),
      ).problems,
    ).toEqual([
      'the additive entry for collection "things" names field "color", which covers no change; remove it from fixtures/storage-shapes.json',
    ]);
    expect(
      checkStorage(input(structuredClone(LOCKED), { additive: [{ collection: "things", note: "x" }] })).problems,
    ).toEqual([
      'the additive entry for collection "things" covers no change; remove it from fixtures/storage-shapes.json',
    ]);
    expect(
      checkStorage(input(structuredClone(LOCKED), { additive: [{ collection: "things", fields: [], note: "x" }] })).ok,
    ).toBe(false);
  });

  it("fails when the workspace is newer than the lock", () => {
    expect(checkStorage(input(structuredClone(LOCKED), {}, { workspaceVersion: "6.1.0" })).problems).toEqual([
      "the lock was written for 6.0.1, the workspace is at 6.1.0; run pnpm storage:check --write",
    ]);
  });

  it("fails when a collection moved to another package", () => {
    const moved = structuredClone(LOCKED);
    moved.others!.package = "elsewhere";
    expect(checkStorage(input(moved)).problems).toEqual([
      'collection "others" belongs to elsewhere, the lock names others-default; run pnpm storage:check --write',
    ]);
  });
});

describe("nextLock", () => {
  it("refuses while a change is unjustified", () => {
    expect(
      nextLock(
        input(structuredClone({ ...LOCKED, others: collection("others-default", { label: { type: "number" } }) })),
      ),
    ).toEqual({ refused: [expect.stringContaining('collection "others" (others-default): changed type "label"')] });
  });

  it("refuses a justified change while the workspace is still at the lock's version, naming the change and the way out", () => {
    const current: Recording = { ...structuredClone(LOCKED), fresh: collection("fresh-default", {}) };
    const next = nextLock(input(current, { additive: [{ collection: "fresh", note: "new" }] }));
    expect(next).toEqual({
      refused: [
        expect.stringContaining('collection "fresh" (fresh-default): added collection'),
        expect.stringContaining("until the version is bumped"),
      ],
    });
  });

  it("writes an unchanged recording at the lock's version", () => {
    expect(nextLock(input(structuredClone(LOCKED)))).toEqual({
      lock: { version: "6.0.1", collections: LOCKED, additive: [], migrated: [] },
    });
  });

  it("writes the recording at the workspace version with no additive or migrated entries", () => {
    const current: Recording = { ...structuredClone(LOCKED), fresh: collection("fresh-default", {}) };
    const next = nextLock(
      input(current, { additive: [{ collection: "fresh", note: "new" }] }, { workspaceVersion: "6.1.0" }),
    );
    expect(next).toEqual({ lock: { version: "6.1.0", collections: current, additive: [], migrated: [] } });
    expect(Object.keys("lock" in next ? next.lock.collections : {})).toEqual(["fresh", "others", "things"]);
  });
});

describe("serializeLock and parseLock", () => {
  it("writes sorted keys and reads back what it wrote", () => {
    const lock: StorageLock = {
      version: "6.0.1",
      collections: { b: LOCKED.things!, a: LOCKED.others! },
      additive: [{ note: "n", collection: "a", fields: ["z", "y"] }],
      migrated: [{ migration: "a-default:m", collection: "a" }],
    };
    const text = serializeLock(lock);
    expect(text.endsWith("}\n")).toBe(true);
    expect(text.indexOf('"additive"')).toBeLessThan(text.indexOf('"collections"'));
    expect(text.indexOf('"a"')).toBeLessThan(text.indexOf('"b"'));
    expect(text).toContain('"fields": [\n        "z",\n        "y"\n      ]');
    expect(parseLock(text)).toEqual(lock);
    expect(serializeLock(parseLock(text))).toBe(text);
  });

  it("refuses text that is no lock", () => {
    expect(() => parseLock('{"version":"6.0.1","collections":{"a":{"package":"p"}},"additive":[]}')).toThrow(
      "is not a storage-shape lock",
    );
    expect(() => parseLock('{"version":"6.0.1","collections":{},"additive":[{"collection":"a"}]}')).toThrow(
      "is not a storage-shape lock",
    );
  });
});
