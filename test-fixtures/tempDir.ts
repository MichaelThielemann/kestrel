import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];

/** A new empty directory below `parent`, removed again after the test file that asked for it, or at the latest when the process ends. */
export function tempDir(prefix: string, parent: string = tmpdir()): string {
  const dir = mkdtempSync(join(parent, prefix));
  made.push(dir);
  return dir;
}

function unlock(dir: string): void {
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(dir, entry.name));
}

function remove(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    if (lstatSync(dir).isDirectory()) unlock(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

export function removeTempDirs(): void {
  const failures: unknown[] = [];
  for (const dir of made.splice(0)) {
    try {
      remove(dir);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}

process.once("exit", removeTempDirs);
