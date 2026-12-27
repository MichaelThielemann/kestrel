import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { storageReasonOf, type StorageReason } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { errorText, isRecord } from "./guards.ts";

const UNREADABLE_CODES = new Set([3, 5, 6, 8, 10, 13, 14]);
const UNREADABLE_REASONS: ReadonlySet<StorageReason> = new Set([
  "storage-full",
  "storage-access-denied",
  "storage-read-only",
]);
const REPORTED_ROWS = 3;

/** The fix for a copy of a database that SQLite finds damaged. */
export const CONSISTENT_COPY_HINT =
  'take the copy again: a replication snapshot of a running server, or "sqlite3 <db> .backup <copy>" of a stopped one; opening the database of a running 6.x server can lose what it saved';

/** The fix for a copy that finds no room in the folder for temporary files. */
export function copySpaceHint(): string {
  return `free space in ${tmpdir()}, where the copy is written, or set TMPDIR to a directory with room`;
}

function unreadable(thrown: unknown): boolean {
  if (!isRecord(thrown)) return false;
  if (typeof thrown.errcode === "number") return UNREADABLE_CODES.has(thrown.errcode & 0xff);
  return UNREADABLE_REASONS.has(storageReasonOf(thrown));
}

/** The answer of `PRAGMA quick_check`; `unreadable` tells a file SQLite could not open from one it found damaged. */
export type QuickCheck = { ok: true } | { ok: false; unreadable: boolean; reason: string };

/** Runs `PRAGMA quick_check` on the database at `file`; the reason of a failure names the first rows it answered. */
export function quickCheck(file: string): QuickCheck {
  const failed = (thrown: unknown): QuickCheck => ({
    ok: false,
    unreadable: unreadable(thrown),
    reason: errorText(thrown),
  });
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (thrown) {
    return failed(thrown);
  }
  try {
    const rows = boundaryCast<Array<Record<string, unknown>>>(db.prepare("PRAGMA quick_check").all(), "host").map(
      (row) => String(Object.values(row)[0]),
    );
    if (rows.length === 1 && rows[0] === "ok") return { ok: true };
    const more = rows.length > REPORTED_ROWS ? ` and ${rows.length - REPORTED_ROWS} more` : "";
    return { ok: false, unreadable: false, reason: `${rows.slice(0, REPORTED_ROWS).join("; ")}${more}` };
  } catch (thrown) {
    return failed(thrown);
  } finally {
    db.close();
  }
}
