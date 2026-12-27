import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";

const FIXTURE = fileURLToPath(new URL("./perEntry.fixture.ts", import.meta.url));

interface Line {
  work: string;
  found: unknown;
  ms: number;
}

function run(kind: string, places: number, maxNodes: number, works: readonly string[]): Line[] {
  const { status, signal, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--no-warnings",
      "--expose-gc",
      "--max-old-space-size=512",
      FIXTURE,
      kind,
      String(places),
      String(maxNodes),
      ...works,
    ],
    { timeout: 180_000, killSignal: "SIGKILL", encoding: "utf8" },
  );
  expect(status, `${String(signal)} after ${stdout} ${stderr.slice(-1500)}`).toBe(0);
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => boundaryCast<Line>(JSON.parse(line), "json"));
}

const REFUSED = {
  save: 400,
  restore: "refused",
  check: false,
  omissions: [{ field: "list", reason: "value-mismatch" }],
  gaps: { paths: [], total: 0 },
};
const GONE = (places: number) => ({
  save: 400,
  restore: places,
  check: false,
  omissions: [],
  gaps: { paths: [], total: 0 },
});
const EMPTY = (places: number) => ({
  save: 200,
  restore: 0,
  check: true,
  omissions: [],
  gaps: { paths: ["/0/member0", "/0/member1"], total: 100 * places },
});

const KINDS: ReadonlyArray<[string, string, number, (places: number) => Record<string, unknown>]> = [
  ["anyOf", "none of 15 branches", 1, () => REFUSED],
  ["required", "100 members missing", 1, () => REFUSED],
  ["dependent", "100 members another one asks for missing", 2, () => REFUSED],
  ["additional", "two members none of 15 branches knows", 3, () => REFUSED],
  ["nested", "a union inside a union, three levels deep", 3, () => REFUSED],
  ["rules", "100 rules for one member broken", 2, () => REFUSED],
  ["choice", "an option that is not offered any more", 2, GONE],
  ["filled", "100 required places empty", 1, EMPTY],
];

describe("a list whose every entry breaks its schema many times", { timeout: 900_000 }, () => {
  it.each(KINDS)(
    "is judged in 512 MB, with the entries the default limits allow (%s: %s)",
    (kind, _what, values, expected) => {
      const places = Math.floor(19_000 / values);
      const lines = run(kind, places, 20_000, ["save", "restore", "check", "omissions", "gaps"]);
      expect(Object.fromEntries(lines.map(({ work, found }) => [work, found]))).toEqual(expected(places));
      expect(lines.filter(({ ms }) => ms > 10_000)).toEqual([]);
    },
  );

  it.each(KINDS)(
    "is judged in 512 MB, with as many entries as a body of 1 MB holds under a raised maxNodes (%s: %s)",
    (kind, _what, values, expected) => {
      const places = Math.floor(333_000 / values);
      const { save, restore, gaps } = expected(places);
      const lines = run(kind, places, 1_000_000, ["save", "restore", "gaps"]);
      expect(Object.fromEntries(lines.map(({ work, found }) => [work, found]))).toEqual({ save, restore, gaps });
      expect(lines.filter(({ ms }) => ms > 40_000)).toEqual([]);
    },
  );
});
