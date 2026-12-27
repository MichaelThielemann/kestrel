import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";

const FIXTURE = fileURLToPath(new URL("./grid.fixture.ts", import.meta.url));
const MOST_CPU_MILLISECONDS = 10_000;
const MOST_MEGABYTES = 450;

const PLACES = (length: number): number[] => [100, Math.min(19_000, Math.floor(7_500_000 / length)), 60_000];
const CELLS = [100, 1000, 17_000, 400_000].flatMap((length) =>
  [...new Set(PLACES(length))].map((places) => [length, places] as const),
);

describe("every function a write calls, on long names and very many places", () => {
  it.each(["correction", "missing", "type", "gap", "html"])(
    "stays within a ceiling of time and heap (%s)",
    { timeout: 1_800_000 },
    (kind) => {
      const over: string[] = [];
      for (const [length, places] of CELLS) {
        const run = spawnSync(
          process.execPath,
          [
            "--experimental-strip-types",
            "--no-warnings",
            "--expose-gc",
            "--max-old-space-size=512",
            FIXTURE,
            kind,
            String(length),
            String(places),
          ],
          { timeout: 180_000, killSignal: "SIGKILL", encoding: "utf8" },
        );
        const lines = run.stdout.split("\n").filter(Boolean);
        if (run.status !== 0 || lines.length !== 10)
          over.push(
            `name of ${length}, ${places} places: ended after ${lines.length} of 10 steps (${String(run.signal ?? run.status)}) ${run.stderr.slice(0, 300)}`,
          );
        for (const line of lines) {
          const { cell, ms, megabytes } = boundaryCast<{ cell: string; ms: number; megabytes: number }>(
            JSON.parse(line),
            "json",
          );
          if (ms > MOST_CPU_MILLISECONDS || megabytes > MOST_MEGABYTES) over.push(`${cell}: ${ms} ms, ${megabytes} MB`);
        }
      }
      expect(over).toEqual([]);
    },
  );
});
