import { rmSync } from "node:fs";
import type * as FsModule from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { ModuleHealth } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok, type Result } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, type Replication } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const unmeasurable = vi.hoisted(() => ({ file: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  const statSync = (path: string, options?: { bigint?: boolean }): unknown => {
    if (path === unmeasurable.file && options?.bigint !== true) throw new Error("EIO: stat failed");
    return actual.statSync(path, options);
  };
  return { ...actual, statSync };
});

interface LogLine {
  level: "warn" | "info";
  message: string;
  data: Record<string, unknown> | undefined;
}

type Mode = "working" | "failing" | "stalled";

function switchableBlobs(): Blobstore & { mode: Mode } {
  const blobs = new Map<string, Uint8Array>();
  const state = { mode: "working" as Mode };
  const gate = async <T>(run: () => T): Promise<Result<T, BlobstoreError>> => {
    if (state.mode === "failing") return err(failure("TRANSIENT", "store answered 503 Slow Down"));
    if (state.mode === "stalled") return new Promise(() => undefined);
    return ok(run());
  };
  return {
    get mode() {
      return state.mode;
    },
    set mode(value: Mode) {
      state.mode = value;
    },
    put: (key, data) => gate(() => void blobs.set(key, new Uint8Array(data))),
    get: (key) => gate(() => blobs.get(key) ?? null),
    remove: (key) => gate(() => void blobs.delete(key)),
    move: (from, to) =>
      gate(() => {
        const value = blobs.get(from);
        if (value !== undefined) blobs.set(to, value);
        blobs.delete(from);
      }),
    list: (prefix) =>
      gate(() =>
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, size: value.byteLength })),
      ),
  };
}

const dirs: string[] = [];
const open: Array<Replication | DatabaseSync> = [];

afterEach(() => {
  for (const item of open.splice(0)) item.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(overrides: { databaseSizeNoteBytes?: number } = {}) {
  const dir = tempDir("kestrel-repl-health-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  let t = Date.UTC(2026, 0, 1);
  const blobs = switchableBlobs();
  const lines: LogLine[] = [];
  const logger = {
    ...silentLogger,
    warn: (message: string, data?: Record<string, unknown>) => lines.push({ level: "warn", message, data }),
    info: (message: string, data?: Record<string, unknown>) => lines.push({ level: "info", message, data }),
  };
  const repl = createReplicationSqlite(
    {
      file,
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: true,
      ...overrides,
    },
    blobs,
    () => t,
    { logger, checkIntervalMs: 5 },
  );
  open.push(repl, app);
  const insert = () => app.prepare("INSERT INTO t (v) VALUES ('x')").run();
  const advance = (ms: number) => {
    t += ms;
  };
  const lagLines = () =>
    lines.filter(
      (line) =>
        line.message.startsWith("replication/sqlite: no sync has succeeded") ||
        line.message.startsWith("replication/sqlite: syncs succeed again"),
    );
  return { repl, blobs, insert, advance, lagLines, file };
}

const MINUTE = 60_000;

function noteOf(health: ModuleHealth): string {
  if (!health.ok) throw new Error(`expected ok health, got ${health.reason}`);
  return health.note ?? "";
}

describe("replication/sqlite health while syncs do not succeed", () => {
  it("adds a note once no sync has succeeded for a few sync intervals, names the last error and stays ok", async () => {
    const { repl, blobs, insert, advance } = setup();
    insert();
    expectOk(await repl.sync());
    advance(MINUTE);
    expectOk(await repl.sync());
    expect(repl.health()).toEqual({ ok: true });
    blobs.mode = "failing";
    for (let i = 0; i < 2; i++) {
      advance(MINUTE);
      insert();
      expectErr(await repl.sync(), "TRANSIENT");
    }
    expect(repl.health()).toEqual({ ok: true });
    advance(MINUTE);
    expectErr(await repl.sync(), "TRANSIENT");
    const note = noteOf(repl.health());
    expect(note).toContain("no sync has succeeded since 2026-01-01T00:01:00.000Z");
    expect(note).toContain("503 Slow Down");
    blobs.mode = "working";
    advance(MINUTE);
    expectOk(await repl.sync());
    expect(repl.health()).toEqual({ ok: true });
  });

  it("adds the note while a sync hangs and later syncs queue behind it", async () => {
    const { repl, blobs, insert, advance } = setup();
    insert();
    expectOk(await repl.sync());
    advance(MINUTE);
    expectOk(await repl.sync());
    blobs.mode = "stalled";
    for (let i = 0; i < 4; i++) {
      advance(MINUTE);
      insert();
      void repl.sync();
      await new Promise((resolve) => setImmediate(resolve));
    }
    const note = noteOf(repl.health());
    expect(note).toContain("no sync has succeeded since 2026-01-01T00:01:00.000Z");
    expect(note).toContain("a sync is still running");
  });

  it.each([5, 900, 20_000])(
    "counts syncs %i ms apart as a sync every minute, so a manual one after another starts no warning",
    async (apart) => {
      const { repl, blobs, insert, advance, lagLines } = setup();
      insert();
      expectOk(await repl.sync());
      advance(apart);
      expectOk(await repl.sync());
      blobs.mode = "failing";
      for (let elapsed = 0; elapsed < 3 * MINUTE; elapsed += MINUTE / 2) {
        expect(repl.health()).toEqual({ ok: true });
        await timerTicks();
        advance(MINUTE / 2);
      }
      expect(noteOf(repl.health())).toContain("no sync has succeeded since 2026-01-01T00:00:");
      expect(noteOf(repl.health())).not.toContain("every 0 s");
      await timerTicks();
      expect(lagLines()).toHaveLength(1);
    },
  );

  it("adds no note before the first two syncs show how often syncs run", async () => {
    const { repl, advance } = setup();
    advance(60 * MINUTE);
    expect(repl.health()).toEqual({ ok: true });
  });
});

const timerTicks = () => new Promise((resolve) => setTimeout(resolve, 40));

describe("replication/sqlite log lines when syncs fall behind", () => {
  it("logs one warning when syncs start failing for several intervals and one line when they succeed again", async () => {
    const { repl, blobs, insert, advance, lagLines } = setup();
    insert();
    expectOk(await repl.sync());
    advance(MINUTE);
    expectOk(await repl.sync());
    blobs.mode = "failing";
    for (let i = 0; i < 5; i++) {
      advance(MINUTE);
      insert();
      expectErr(await repl.sync(), "TRANSIENT");
    }
    await timerTicks();
    expect(lagLines()).toEqual([
      {
        level: "warn",
        message: expect.stringContaining("no sync has succeeded") as unknown,
        data: {
          since: "2026-01-01T00:01:00.000Z",
          lastSyncError: "store answered 503 Slow Down",
          error: "store answered 503 Slow Down",
          code: "TRANSIENT",
        },
      },
    ]);
    blobs.mode = "working";
    advance(MINUTE);
    expectOk(await repl.sync());
    await timerTicks();
    expect(lagLines().map((line) => [line.level, line.message])).toEqual([
      ["warn", expect.stringContaining("no sync has succeeded") as unknown],
      ["info", "replication/sqlite: syncs succeed again"],
    ]);
    expect(lagLines()[1]?.data).toEqual({ since: "2026-01-01T00:01:00.000Z" });
  });

  it("logs the warning while a sync hangs and no further sync is called", async () => {
    const { repl, blobs, insert, advance, lagLines } = setup();
    insert();
    expectOk(await repl.sync());
    advance(MINUTE);
    expectOk(await repl.sync());
    blobs.mode = "stalled";
    advance(MINUTE);
    insert();
    void repl.sync();
    await timerTicks();
    expect(lagLines()).toEqual([]);
    advance(10 * MINUTE);
    await timerTicks();
    await timerTicks();
    expect(lagLines()).toHaveLength(1);
    expect(lagLines()[0]).toMatchObject({
      level: "warn",
      data: { since: "2026-01-01T00:01:00.000Z", lastSyncError: null },
    });
  });

  it("logs the warning before the first sync of the process has succeeded", async () => {
    const { repl, blobs, insert, advance, lagLines } = setup();
    blobs.mode = "failing";
    insert();
    expectErr(await repl.sync(), "TRANSIENT");
    advance(MINUTE);
    expectErr(await repl.sync(), "TRANSIENT");
    expect(lagLines()).toEqual([]);
    advance(5 * MINUTE);
    await timerTicks();
    expect(lagLines()).toHaveLength(1);
    expect(lagLines()[0]).toMatchObject({
      level: "warn",
      data: { since: "2026-01-01T00:00:00.000Z", lastSyncError: "store answered 503 Slow Down" },
    });
    blobs.mode = "working";
    expectOk(await repl.sync());
    expect(lagLines().map((line) => line.level)).toEqual(["warn", "info"]);
  });

  it("logs nothing while syncs keep succeeding", async () => {
    const { repl, insert, advance, lagLines } = setup();
    for (let i = 0; i < 6; i++) {
      insert();
      expectOk(await repl.sync());
      advance(MINUTE);
    }
    await timerTicks();
    expect(lagLines()).toEqual([]);
  });
});

describe("replication/sqlite note codes for syncs and the database size", () => {
  it("codes the note about syncs that have fallen behind as sync-behind and drops it once a sync succeeds", async () => {
    const { repl, blobs, insert, advance } = setup();
    insert();
    expectOk(await repl.sync());
    advance(MINUTE);
    expectOk(await repl.sync());
    expect(repl.notes()).toEqual([]);
    blobs.mode = "failing";
    for (let i = 0; i < 3; i++) {
      advance(MINUTE);
      insert();
      expectErr(await repl.sync(), "TRANSIENT");
    }
    expect(repl.notes()).toEqual([{ code: "sync-behind", text: noteOf(repl.health()) }]);
    blobs.mode = "working";
    advance(MINUTE);
    expectOk(await repl.sync());
    expect(repl.notes()).toEqual([]);
  });

  it("codes the note about a database above the limit as database-size and joins it with sync-behind in the health note", async () => {
    const { repl, blobs, insert, advance } = setup({ databaseSizeNoteBytes: 1 });
    insert();
    expectOk(await repl.sync());
    expect(repl.notes().map((note) => note.code)).toEqual(["database-size"]);
    advance(MINUTE);
    expectOk(await repl.sync());
    blobs.mode = "failing";
    for (let i = 0; i < 3; i++) {
      advance(MINUTE);
      insert();
      expectErr(await repl.sync(), "TRANSIENT");
    }
    const notes = repl.notes();
    expect(notes.map((note) => note.code)).toEqual(["sync-behind", "database-size"]);
    expect(noteOf(repl.health())).toBe(notes.map((note) => note.text).join("; "));
  });
});

describe("replication/sqlite health for the size of the database", () => {
  it("adds a note at ok once a successful sync measures a database file above the limit", async () => {
    const { repl, insert } = setup({ databaseSizeNoteBytes: 1 });
    insert();
    expect(repl.health()).toEqual({ ok: true });
    expectOk(await repl.sync());
    const note = noteOf(repl.health());
    expect(note).toMatch(
      /^replication\/sqlite: the database is \d+ bytes, above databaseSizeNoteBytes \(1\); every snapshot holds a full copy in memory$/,
    );
  });

  it("adds no note while the database file is below the limit", async () => {
    const { repl, insert } = setup({ databaseSizeNoteBytes: 1024 * 1024 * 1024 });
    insert();
    expectOk(await repl.sync());
    expect(repl.health()).toEqual({ ok: true });
  });

  it("measures nothing and adds no note without the limit", async () => {
    const { repl, insert } = setup();
    insert();
    expectOk(await repl.sync());
    expect(repl.health()).toEqual({ ok: true });
  });

  it("keeps the last measured size and the successful sync when the database file cannot be measured", async () => {
    const { repl, insert, file } = setup({ databaseSizeNoteBytes: 1 });
    insert();
    expectOk(await repl.sync());
    const note = noteOf(repl.health());
    unmeasurable.file = file;
    expectOk(await repl.sync());
    expect(noteOf(repl.health())).toBe(note);
  });

  it("joins the size note with the note about syncs that have fallen behind", async () => {
    const { repl, blobs, insert, advance } = setup({ databaseSizeNoteBytes: 1 });
    insert();
    expectOk(await repl.sync());
    advance(MINUTE);
    expectOk(await repl.sync());
    blobs.mode = "failing";
    for (let i = 0; i < 3; i++) {
      advance(MINUTE);
      insert();
      expectErr(await repl.sync(), "TRANSIENT");
    }
    const note = noteOf(repl.health());
    expect(note).toContain("no sync has succeeded since");
    expect(note).toContain("above databaseSizeNoteBytes (1)");
  });
});
