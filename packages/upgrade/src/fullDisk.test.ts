import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as ScratchModule from "./scratch.ts";
import { quotaError } from "../../../test-fixtures/quotaError.ts";

const refusal = vi.hoisted<{ error: Error | undefined }>(() => ({ error: undefined }));

vi.mock("./scratch.ts", async () => {
  const actual = await vi.importActual<typeof ScratchModule>("./scratch.ts");
  return {
    ...actual,
    createScratchCopy: (root: string) =>
      refusal.error === undefined ? actual.createScratchCopy(root) : Promise.reject(refusal.error),
  };
});

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "minimal-6.0");

afterEach(() => {
  refusal.error = undefined;
});

describe("a command that cannot write its scratch copy", () => {
  it.each([
    [
      "a full disk",
      Object.assign(new Error("ENOSPC: no space left on device, copyfile"), { code: "ENOSPC" }),
      ["check failed: ENOSPC: no space left on device, copyfile", "hint: free space or raise the quota"],
    ],
    [
      "an exhausted quota",
      quotaError("UNKNOWN", "copyfile"),
      ["check failed: no space left (UNKNOWN: unknown error, copyfile)", "hint: free space or raise the quota"],
    ],
    ["any other cause", new Error("boom"), ["check failed: boom"]],
  ])("ends with exit code 2 and names the cause and the fix for %s", async (_name, error, lines) => {
    const { runUpgradeCli } = await import("./plugin.ts");
    refusal.error = error;
    const errored: string[] = [];
    const code = await runUpgradeCli(["check", "--root", FIXTURE], {
      stdout: () => undefined,
      stderr: (line) => errored.push(line),
    });
    expect(code).toBe(2);
    expect(errored.join("\n").split("\n")).toEqual(lines);
  });
});
