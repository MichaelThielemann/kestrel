import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MAX_LINES = 600;

const OVER_LIMIT: Readonly<Record<string, number>> = {
  "packages/authn-multi/impl.ts": 736,
  "packages/authn-multi/module.ts": 911,
  "packages/authz-roles/impl.ts": 706,
  "packages/blobstore-s3/admin.ts": 702,
  "packages/bulk-default/control.ts": 849,
  "packages/bulk-default/module.ts": 610,
  "packages/bulk-default/runs.ts": 627,
  "packages/content-default/impl.ts": 1019,
  "packages/content-default/module.ts": 1061,
  "packages/content-default/trash.steps.ts": 661,
  "packages/content-default/trash.ts": 672,
  "packages/contracts/src/helpers/schema-walk.ts": 735,
  "packages/contracts/src/helpers/shape-migrations.ts": 635,
  "packages/contracts/src/testing/fakePersistence.ts": 663,
  "packages/contracts/src/testing/inputFields.ts": 644,
  "packages/core/src/boot.ts": 1073,
  "packages/core/src/runner.ts": 710,
  "packages/core/src/schema.ts": 623,
  "packages/core/src/triggers/http.ts": 913,
  "packages/core/src/zodSchema.ts": 898,
  "packages/delivery-static/datafiles.ts": 637,
  "packages/delivery-static/indexes.ts": 719,
  "packages/delivery-static/module.ts": 867,
  "packages/events-queue/impl.ts": 1141,
  "packages/images-default/module.ts": 1128,
  "packages/media-default/module.ts": 1273,
  "packages/mfa-totp/impl.ts": 668,
  "packages/ops/src/backup.ts": 878,
  "packages/ops/src/replica.ts": 923,
  "packages/ops/src/restore.ts": 920,
  "packages/ops/src/run.ts": 834,
  "packages/ops/src/update/cloudFoundryRun.fixture.ts": 659,
  "packages/ops/src/update/deploy.ts": 634,
  "packages/ops/src/update/guard.ts": 647,
  "packages/ops/src/update/rollback.ts": 739,
  "packages/persistence-sqlite/impl.ts": 767,
  "packages/redirects-default/impl.ts": 667,
  "packages/references-default/impl.ts": 810,
  "packages/references-default/module.ts": 952,
  "packages/replication-sqlite/impl.ts": 1647,
  "packages/replication-sqlite/module.ts": 781,
  "packages/revisions-default/copies.steps.ts": 609,
  "packages/revisions-default/module.ts": 857,
  "packages/site-default/module.ts": 912,
  "packages/site-default/paths.ts": 973,
  "packages/site-default/rebuild.ts": 647,
  "packages/site-default/table.ts": 647,
  "packages/transfer-default/exports.ts": 894,
  "packages/transfer-default/impl.ts": 697,
  "packages/transfer-default/jobs.ts": 886,
  "packages/transfer-default/module.ts": 888,
  "packages/transfer-default/plan.ts": 772,
  "packages/upgrade/src/cli-run.ts": 1385,
  "packages/upgrade/src/data.ts": 705,
  "packages/upgrade/src/edits.ts": 1172,
  "packages/validate-jsonschema/impl.ts": 709,
  "packages/workflow-default/impl.ts": 814,
  "packages/workflow-default/module.ts": 680,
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
      .map(
        ([file, lines]) =>
          `${file}: ${lines} lines, ${OVER_LIMIT[file] === undefined ? `limit ${MAX_LINES}` : `entry ${OVER_LIMIT[file]}`}`,
      );
    expect(off).toEqual([]);
  });

  it(`lists only files that exist and are over ${MAX_LINES} lines, so a file that shrank leaves the list`, () => {
    const stale = Object.entries(OVER_LIMIT)
      .filter(([file]) => (counts.get(file) ?? 0) <= MAX_LINES)
      .map(([file]) => `${file}: ${counts.get(file) ?? "missing"}`);
    expect(stale).toEqual([]);
  });
});
