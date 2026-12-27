import type * as Crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listBackups } from "./backup.ts";
import { createHarness, LOCATION, type Harness } from "./harness.fixture.ts";
import { keys, unusedBackupId } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";

const drawn = vi.hoisted(() => ({ suffixes: [] as string[] }));
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof Crypto>();
  return {
    ...real,
    randomBytes: (size: number) =>
      size === 2 && drawn.suffixes.length > 0
        ? Buffer.from(drawn.suffixes.shift() ?? "", "hex")
        : real.randomBytes(size),
  };
});

const harnesses: Harness[] = [];
afterEach(async () => {
  drawn.suffixes = [];
  vi.useRealTimers();
  for (const h of harnesses.splice(0)) await h.dispose();
});

const NOW = Date.UTC(2026, 0, 5, 10);

describe("the id of a backup written in the same second as another one of its kind", () => {
  it("is drawn again while the backup location holds that id, whatever of the other backup is there", async () => {
    const store = memoryStore(new MemoryBucket("ids"));
    const taken = "prod-20260105T100000Z-manual-abcd";
    await store.put(LOCATION + keys.pin(taken, "other-run"), new Uint8Array());
    drawn.suffixes = ["abcd", "abcd", "abce"];
    expect(await unusedBackupId(store, LOCATION, "prod", NOW, "manual")).toBe("prod-20260105T100000Z-manual-abce");
    drawn.suffixes = ["abcd"];
    expect(await unusedBackupId(store, LOCATION, "prod", NOW, "pre-restore")).toBe(
      "prod-20260105T100000Z-pre-restore-abcd",
    );
    drawn.suffixes = ["abcd"];
    expect(await unusedBackupId(store, LOCATION, "prod", NOW + 1000, "manual")).toBe(
      "prod-20260105T100001Z-manual-abcd",
    );
  });

  it("does not make the second backup fail", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const h = createHarness({ store: memoryStore(new MemoryBucket("same-second")) });
    harnesses.push(h);
    await h.app.start();
    await h.app.seed();
    const first = await h.run(["backup", "create", "--json"]);
    expect(first.code, first.stderr).toBe(0);
    const suffix = String(first.json.id).slice(-4);
    drawn.suffixes = Array.from({ length: 6 }, () => suffix);
    const second = await h.run(["backup", "create", "--json"]);
    drawn.suffixes = [];
    expect(second.code, second.stderr).toBe(0);
    const ids = (await listBackups({ envName: "prod", backups: h.store, location: LOCATION })).map((b) => b.id);
    expect(ids).toHaveLength(2);
    expect(ids).toEqual(expect.arrayContaining([first.json.id, second.json.id]));
  });
});
