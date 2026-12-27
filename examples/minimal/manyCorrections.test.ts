import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { CORRECTIONS_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const FIXTURE = fileURLToPath(new URL("./manyCorrections.fixture.ts", import.meta.url));
const CPU_MILLISECONDS_PER_MEGABYTE = 2000;

describe("a write that corrects as many texts as its body holds", { timeout: 600_000 }, () => {
  it.each([
    ["copy", "a working copy with 60 undeclared members of long names", 1_000_000],
    ["provenance", "the provenance of an upload, a JSON text of the form, under a long name", 1_000_000],
    ["field", "a field without a schema under a long name", 1_000_000],
    ["objects", "a field with the most objects a body holds", 1_000_000],
    ["field", "a field without a schema under a long name, as large as an entry of an import", 8_000_000],
    ["objects", "a field with the most objects an entry of an import holds", 8_000_000],
    ["lists", "a field with the most lists inside a list an entry of an import holds", 8_000_000],
  ])(
    "is stored in bounded time and 512 MB of memory, names the first ones and counts all (%s: %s, %i bytes)",
    (kind, _what, bytes) => {
      const run = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          "--expose-gc",
          "--max-old-space-size=512",
          FIXTURE,
          tempDir("kestrel-many-corrections-"),
          kind,
          String(bytes),
        ],
        { timeout: 300_000, killSignal: "SIGKILL", encoding: "utf8" },
      );
      expect(run.status, `${String(run.signal)} ${run.stderr.slice(-2000)}`).toBe(0);
      const { status, error, ms, total, named, longestPath } = boundaryCast<{
        status: number;
        error?: string;
        ms: number;
        total?: number;
        named?: number;
        longestPath: number;
      }>(JSON.parse(run.stdout), "json");
      expect([status, error]).toEqual([200, undefined]);
      expect(ms).toBeLessThan((bytes / 1_000_000) * CPU_MILLISECONDS_PER_MEGABYTE);
      expect(total).toBeGreaterThan(50_000);
      expect(named).toBe(CORRECTIONS_LIMIT);
      expect(longestPath).toBeLessThanOrEqual(1025);
    },
  );
});
