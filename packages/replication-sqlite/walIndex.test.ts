import { readFileSync, rmSync } from "node:fs";
import { endianness } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { headOf } from "./logTail.ts";
import { frameSize, walChecksum, WAL_HEADER_SIZE, type WalChecksum } from "./wal.ts";
import { parseWalIndex, WAL_INDEX_HEADER_SIZE } from "./walIndex.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const COPY_BYTES = 48;
const COPY_CHECKSUM = 40;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function database() {
  const dir = tempDir("kestrel-repl-index-");
  const file = join(dir, "live.db");
  const db = new DatabaseSync(file);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => db.close());
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v TEXT)");
  const index = () => new Uint8Array(readFileSync(`${file}-shm`).subarray(0, WAL_INDEX_HEADER_SIZE));
  return { db, index, log: () => new Uint8Array(readFileSync(`${file}-wal`)) };
}

function signed(index: Uint8Array): Uint8Array {
  const view = new DataView(index.buffer, index.byteOffset);
  const little = endianness() === "LE";
  walChecksum(little ? 0 : 1, index.subarray(0, COPY_CHECKSUM), [0, 0]).forEach((sum, i) =>
    view.setUint32(COPY_CHECKSUM + 4 * i, sum, little),
  );
  return index.copyWithin(COPY_BYTES, 0, COPY_BYTES);
}

describe("replication/sqlite parseWalIndex", () => {
  it("answers the committed frames, their checksum and the log they are in, as SQLite does", () => {
    const { db, index, log } = database();
    for (let i = 0; i < 5; i++) {
      db.exec(`INSERT INTO t VALUES ('${"x".repeat(3000)}')`);
      const committed = parseWalIndex(index());
      const frames = Number(db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get()?.["log"]);
      const wal = log();
      const head = headOf(wal);
      const last = new DataView(
        wal.buffer,
        wal.byteOffset + WAL_HEADER_SIZE + (frames - 1) * frameSize(head?.header.pageSize ?? 0),
      );
      const checksum: WalChecksum = [last.getUint32(16), last.getUint32(20)];
      expect(committed).toEqual({ frames, checksum, salt1: head?.header.salt1, salt2: head?.header.salt2 });
      expect(frames).toBeGreaterThan(0);
    }
  });

  it("answers 0 frames once the log is emptied", () => {
    const { db, index } = database();
    db.exec("INSERT INTO t VALUES ('x'); PRAGMA wal_checkpoint(TRUNCATE)");
    expect(parseWalIndex(index())).toMatchObject({ frames: 0 });
  });

  it("answers why for a header that is short, not set up, half written or damaged", () => {
    const whole = database().index();
    const changed = (change: (index: Uint8Array) => Uint8Array) => parseWalIndex(change(whole.slice()));
    const flip = (index: Uint8Array, at: number) => {
      index[at] = (index[at] ?? 0) ^ 1;
      return index;
    };
    expect(parseWalIndex(signed(whole.slice()))).toEqual(parseWalIndex(whole));
    expect(changed((index) => index.subarray(0, WAL_INDEX_HEADER_SIZE - 1))).toBe("it is shorter than its header");
    expect(changed((index) => index.fill(0))).toBe("it was never set up");
    expect(
      changed((index) => {
        index[12] = 0;
        return signed(index);
      }),
    ).toBe("it was never set up");
    expect(changed((index) => flip(index, 16))).toBe("the two copies of its header differ");
    expect(changed((index) => flip(index, COPY_BYTES + 16))).toBe("the two copies of its header differ");
    expect(changed((index) => flip(flip(index, 16), COPY_BYTES + 16))).toBe("the checksum of its header does not fit");
  });
});
