import { describe, expect, it } from "vitest";
import { createLocalBackup } from "./localStart.ts";

describe("the backup of a local start", () => {
  it("refuses every call that would reach the backups, with the reason and a hint", async () => {
    const backup = createLocalBackup({ key: "backups/data.db" });
    for (const refused of [await backup.backup(), await backup.prepareRestore(), await backup.versions()]) {
      expect(refused).toMatchObject({
        ok: false,
        error: {
          code: "TRANSIENT",
          status: 503,
          retryable: false,
          details: { reason: "local-start" },
          hint: "start the deployed app without KESTREL_LOCAL_START",
        },
      });
    }
  });

  it("restores no missing file", async () => {
    expect(await createLocalBackup({ key: "backups/data.db" }).restoreWhenMissing()).toEqual({
      restored: false,
      key: "backups/data.db",
      size: 0,
    });
  });
});
