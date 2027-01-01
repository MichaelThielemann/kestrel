import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err } from "@michaelthielemann/kestrel/result";
import { backupTime, checksumKey, createBackupBlobstore, versionKey, type Config } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const KEY = "backups/db";
const START = Date.UTC(2026, 0, 1);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const delegate = (store: Blobstore): Blobstore => ({
  put: store.put.bind(store),
  get: store.get.bind(store),
  remove: store.remove.bind(store),
  list: store.list.bind(store),
  move: store.move.bind(store),
});

function gate() {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

function setUp(fields: Partial<Config> = {}) {
  const dir = tempDir("kestrel-backup-runs-");
  dirs.push(dir);
  const store = createFakeBlobstore();
  const source = join(dir, "snapshot.db");
  const config = { file: join(dir, "live.db"), source, key: KEY, restoreOnStart: true, versions: 3, ...fields };
  const fresh = join(dir, "fresh.db");
  const start = async () => {
    const warnings: string[] = [];
    rmSync(fresh, { force: true });
    const result = await createBackupBlobstore({ ...config, file: fresh }, store, undefined, {
      ...silentLogger,
      warn: (message) => void warnings.push(message),
    })
      .restoreWhenMissing()
      .catch((cause: unknown) => (cause instanceof Error ? cause.message : String(cause)));
    return typeof result === "string"
      ? { refused: result, warnings }
      : { key: result.key, found: readFileSync(fresh, "utf8"), warnings };
  };
  return { store, config, source, start, save: (text: string): void => writeFileSync(source, text) };
}

describe("backup/blobstore runs in one process", () => {
  it("go one after the other, in the order they were called, each with the source as it is at its turn", async () => {
    const s = setUp();
    const turn = gate();
    const order: string[] = [];
    const blobs = delegate(s.store);
    blobs.put = async (key, data, options) => {
      order.push(new TextDecoder().decode(data).startsWith("state") ? key : `checksum ${key}`);
      if (order.length === 1) await turn.opened;
      return s.store.put(key, data, options);
    };
    const backup = createBackupBlobstore(s.config, blobs, () => START);
    s.save("state one");
    const first = backup.backup();
    const second = backup.backup();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toHaveLength(1);
    s.save("state two");
    turn.open();
    expectOk(await first);
    expectOk(await second);
    const run = (at: number): string[] => [
      `checksum ${checksumKey(KEY, versionKey(KEY, at))}`,
      versionKey(KEY, at),
      KEY,
      `checksum ${checksumKey(KEY, KEY)}`,
    ];
    expect(order).toEqual([...run(START), ...run(START + 1)]);
    expect(await s.start()).toEqual({ key: KEY, found: "state two", warnings: [] });
  });

  it("go on after one that failed", async () => {
    const s = setUp();
    const backup = createBackupBlobstore(s.config, s.store, () => START);
    const failed = backup.backup();
    const next = failed.then(() => s.save("state one"));
    expectErr(await failed, "INTERNAL");
    await next;
    expectOk(await backup.backup());
    expect(await s.start()).toMatchObject({ found: "state one" });
  });

  it("write versions whose names rise, also when the clock stands still, goes back or the process starts again", async () => {
    const s = setUp({ versions: 2 });
    let at = START;
    let backup = createBackupBlobstore(s.config, s.store, () => at);
    for (const [text, clock, restarts] of [
      ["one", START, false],
      ["two", START, false],
      ["three", START - 3_600_000, false],
      ["four", START - 7_200_000, true],
    ] as const) {
      at = clock;
      if (restarts) backup = createBackupBlobstore(s.config, s.store, () => at);
      s.save(text);
      const { versions } = expectOk(await backup.backup());
      const newest = await s.store.get(versions[0] ?? "");
      expect(new TextDecoder().decode(expectOk(newest) ?? new Uint8Array())).toBe(text);
    }
  });
});

describe("backup/blobstore runs of two processes at the same time", () => {
  async function overlapping(s: ReturnType<typeof setUp>, starts: readonly [number, number]) {
    const upload = gate();
    const summed = gate();
    const uploading = gate();
    const slow = delegate(s.store);
    slow.put = async (key, data, options) => {
      if (key === KEY) {
        uploading.open();
        await upload.opened;
      }
      const answer = await s.store.put(key, data, options);
      if (key === checksumKey(KEY, KEY)) summed.open();
      return answer;
    };
    const fast = delegate(s.store);
    fast.put = async (key, data, options) => {
      if (key === checksumKey(KEY, KEY)) {
        upload.open();
        await summed.opened;
      }
      return s.store.put(key, data, options);
    };
    s.save("state one");
    const first = createBackupBlobstore(s.config, slow, () => starts[0]).backup();
    await uploading.opened;
    s.save("state two");
    const second = createBackupBlobstore(s.config, fast, () => starts[1]).backup();
    expectOk(await first);
    expectOk(await second);
    expect(new TextDecoder().decode(expectOk(await s.store.get(KEY)) ?? new Uint8Array())).toBe("state one");
  }

  it.each([undefined, "a-signing-key-of-at-least-thirty-two-characters"])(
    "leave a backup the next start restores, from the newer version, with signingKey %s",
    async (signingKey) => {
      const s = setUp({ signingKey });
      await overlapping(s, [START, START + 1000]);
      const version = versionKey(KEY, START + 1000);
      const started = await s.start();
      expect(started).toMatchObject({ key: version, found: "state two" });
      expect(started.warnings).toEqual([expect.stringContaining("the version was restored instead")]);
      expect(await backupTime(s.store, KEY, version)).toBe("2026-01-01T00:00:01.000Z");
    },
  );

  it("leave a backup an older kept version vouches for when the newer one is damaged", async () => {
    const s = setUp();
    await overlapping(s, [START, START + 1000]);
    expectOk(await s.store.put(versionKey(KEY, START + 1000), new TextEncoder().encode("cut")));
    expect(await s.start()).toEqual({ key: KEY, found: "state one", warnings: [] });
  });

  it("are refused at the start with versions: 1, which keeps no version that vouches, and the error names the copy to make", async () => {
    const s = setUp({ versions: 1 });
    await overlapping(s, [START, START + 1000]);
    expect((await s.start()).refused).toContain(`copy the newest version ${KEY}.<time> that matches its checksum`);
  });

  it("stage the newer version as well when the latest backup is asked for", async () => {
    const s = setUp();
    await overlapping(s, [START, START + 1000]);
    const staged = expectOk(await createBackupBlobstore(s.config, s.store).prepareRestore());
    expect(staged.key).toBe(versionKey(KEY, START + 1000));
    expect(readFileSync(staged.file, "utf8")).toBe("state two");
  });
});

describe("backup/blobstore runs of two processes where the slower one also writes its checksum last", () => {
  async function slowerLast(s: ReturnType<typeof setUp>): Promise<void> {
    const upload = gate();
    const uploading = gate();
    const slow = delegate(s.store);
    slow.put = async (key, data, options) => {
      if (key === KEY) {
        uploading.open();
        await upload.opened;
      }
      return s.store.put(key, data, options);
    };
    s.save("state one");
    const first = createBackupBlobstore(s.config, slow, () => START).backup();
    await uploading.opened;
    s.save("state two");
    expectOk(await createBackupBlobstore(s.config, s.store, () => START + 1000).backup());
    upload.open();
    expectOk(await first);
  }

  it("restore the latest backup and warn that the newest version holds another state", async () => {
    const s = setUp();
    await slowerLast(s);
    const started = await s.start();
    expect(started).toMatchObject({ key: KEY, found: "state one" });
    expect(started.warnings).toEqual([expect.stringContaining("the newest kept version holds another state")]);
  });

  it("do not stop a restore whose versions cannot be listed", async () => {
    const s = setUp();
    await slowerLast(s);
    const blobs = delegate(s.store);
    blobs.list = () => Promise.resolve(err(failure("TRANSIENT", "no answer")));
    expect(expectOk(await createBackupBlobstore(s.config, blobs).prepareRestore()).key).toBe(KEY);
  });

  it("are not warned about without versions to compare with", async () => {
    const s = setUp();
    await slowerLast(s);
    s.config.versions = 0;
    expect((await s.start()).warnings).toEqual([]);
  });
});

describe("backup/blobstore version names and the clock", () => {
  async function namesAfter(aheadMs: number): Promise<{ versions: string[]; warnings: string[] }> {
    const s = setUp();
    s.save("state one");
    expectOk(await createBackupBlobstore(s.config, s.store, () => START + aheadMs).backup());
    const warnings: string[] = [];
    const logger = { ...silentLogger, warn: (message: string) => void warnings.push(message) };
    const { versions } = expectOk(await createBackupBlobstore(s.config, s.store, () => START, logger).backup());
    return { versions, warnings };
  }

  it("keep the order and log the cause and the fix when a version in the store is far ahead of the clock", async () => {
    const year = 365 * 86_400_000;
    const { versions, warnings } = await namesAfter(year);
    expect(versions).toEqual([versionKey(KEY, START + year + 1), versionKey(KEY, START + year)]);
    expect(warnings).toEqual([expect.stringMatching(/ahead of the clock of this server.*check the clock/)]);
  });

  it("say nothing when a name is raised by less than a minute", async () => {
    expect((await namesAfter(30_000)).warnings).toEqual([]);
  });
});

describe("backup/blobstore upload that failed without an answer", () => {
  it("does not hide a later backup when it arrives after that one", async () => {
    const s = setUp();
    const late: Array<() => Promise<unknown>> = [];
    const blobs = delegate(s.store);
    blobs.put = async (key, data, options) => {
      if (key !== KEY || late.length > 0) return s.store.put(key, data, options);
      late.push(() => s.store.put(key, data, options));
      return err(failure("TRANSIENT", "no answer"));
    };
    const backup = createBackupBlobstore(s.config, blobs, () => START);
    s.save("state one");
    expectErr(await backup.backup(), "TRANSIENT");
    s.save("state two");
    expectOk(await backup.backup());
    for (const arrive of late) await arrive();
    expect(await s.start()).toMatchObject({ key: versionKey(KEY, START + 1), found: "state two" });
  });
});
