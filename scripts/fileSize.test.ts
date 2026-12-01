import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MAX_LINES = 600;

const OVER_LIMIT: Readonly<Record<string, number>> = {
  "packages/core/src/boot.ts": 841,
  "packages/core/src/instanceLock.ts": 797,
  "packages/core/src/triggers/http.ts": 842,
  "packages/core/src/zodSchema.ts": 744,
  "packages/delivery-static/impl.ts": 2094,
  "packages/events-queue/impl.ts": 783,
  "packages/images-default/impl.ts": 2483,
  "packages/media-default/impl.ts": 1821,
  "packages/ops/src/backup.ts": 664,
  "packages/ops/src/restore.ts": 628,
  "packages/ops/src/update/rollback.ts": 618,
  "packages/persistence-sqlite/impl.ts": 634,
  "packages/replication-sqlite/impl.ts": 1344,
  "packages/site-default/paths.ts": 827,
  "packages/upgrade/src/cli-run.ts": 1066,
  "packages/upgrade/src/data.ts": 729,
  "packages/upgrade/src/edits.ts": 1021,
  "packages/upgrade/src/ruleMedia.ts": 634,
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

function lineCount(file: string): number {
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

function lineCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of sourceFiles(join(root, "packages"))) counts.set(file.slice(root.length + 1), lineCount(file));
  return counts;
}

describe("source file size", () => {
  const counts = lineCounts();

  it(`keeps every source file under packages/ at ${MAX_LINES} lines or fewer, except the files listed, which have exactly the line count of their entry`, () => {
    const off = [...counts]
      .filter(([file, lines]) => lines !== (OVER_LIMIT[file] ?? Math.min(lines, MAX_LINES)))
      .map(([file, lines]) => `${file}: ${lines} lines, ${OVER_LIMIT[file] === undefined ? `limit ${MAX_LINES}` : `entry ${OVER_LIMIT[file]}`}`);
    expect(off).toEqual([]);
  });

  it(`lists only files that exist and are over ${MAX_LINES} lines, so a file that shrank leaves the list`, () => {
    const stale = Object.entries(OVER_LIMIT)
      .filter(([file]) => (counts.get(file) ?? 0) <= MAX_LINES)
      .map(([file]) => `${file}: ${counts.get(file) ?? "missing"}`);
    expect(stale).toEqual([]);
  });
});
