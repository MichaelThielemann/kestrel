import * as fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { messageOf, notesOf } from "./errors.ts";
import { createWorkspace } from "./workspace.ts";
import { QUOTA_ERRNO, quotaMkdirError } from "../../../test-fixtures/quotaError.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, mkdirSync: vi.fn(actual.mkdirSync) };
});

describe("createWorkspace", () => {
  it("creates a folder for the run that only this user can read, and removes it", () => {
    const root = join(tempDir("kestrel-ops-workspace-"), "state", "kestrel");
    const workspace = createWorkspace(root, "r1");
    expect(workspace.dir).toBe(join(root, "runs", "r1"));
    for (const path of [root, join(root, "runs"), workspace.dir])
      expect(fs.statSync(path).mode & 0o777, path).toBe(0o700);
    workspace.dispose();
    expect(fs.existsSync(workspace.dir)).toBe(false);
  });

  it("names an exhausted quota as the cause when it cannot create the folder, with the fix", () => {
    const root = join(tempDir("kestrel-ops-workspace-"), "state");
    vi.mocked(fs.mkdirSync).mockImplementation((path, options) => {
      throw quotaMkdirError(String(path), options);
    });
    let refused: unknown;
    try {
      createWorkspace(root, "r1");
    } catch (cause) {
      refused = cause;
    } finally {
      vi.mocked(fs.mkdirSync).mockReset();
    }
    expect(messageOf(refused)).toBe(
      `no space left (Unknown system error ${QUOTA_ERRNO}: Unknown system error ${QUOTA_ERRNO}, mkdir '${root}')`,
    );
    expect(notesOf(refused)).toEqual({ hint: "free space on this machine, or raise its quota" });
  });
});
