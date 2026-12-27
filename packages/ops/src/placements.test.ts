import { describe, expect, it } from "vitest";
import { LOCATION, PREFIXES } from "./harness.fixture.ts";
import { jsonBytes, keys } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { placedSince } from "./placements.ts";
import { listGenerations } from "./replica.ts";

interface Placed {
  origin?: { kind: "upgrade" | "restore"; source: string };
  recordedBy?: string;
  segment?: boolean;
  supersedes?: boolean;
  snapshot?: false;
}

const RUN = { runId: "run1", cutoverBackup: "prod-cutover" };
const EARLIER = "20261224T100000Z";
const SOURCE = "20261224T110000Z";
const LATER = "20261224T120000Z";
const LATEST = "20261224T130000Z";
const BY_RUNTIME = "20261224T140000Z-01a2a8cf0f4e01a2a8cf0f4eb93a5446";
const PROMOTED: Placed = { origin: { kind: "upgrade", source: "prod-cutover" } };
const CUTOVER_AGAIN: Placed = { origin: { kind: "restore", source: "prod-cutover" } };

async function placed(generations: Record<string, Placed>): Promise<"whole" | "cut-off" | null> {
  const store = memoryStore(new MemoryBucket("kestrel-test"));
  for (const [name, { origin, recordedBy, segment, supersedes, snapshot }] of Object.entries<Placed>({
    [SOURCE]: PROMOTED,
    ...generations,
  })) {
    const base = `${PREFIXES.replica}gen/${name}/`;
    if (supersedes === true) await store.put(`${base}supersedes.json`, jsonBytes({ generation: SOURCE, sealedAt: 1 }));
    if (snapshot !== false) await store.put(`${base}snapshot.db`, new Uint8Array([1]));
    if (origin !== undefined) await store.put(`${base}origin.json`, jsonBytes(origin));
    if (segment === true) await store.put(`${base}wal/000001-000001-${name.slice(0, 16)}.wal`, new Uint8Array([1]));
    if (recordedBy !== undefined) await store.put(LOCATION + keys.placement("prod", name, recordedBy), jsonBytes({}));
  }
  return placedSince(
    {
      app: store,
      backups: store,
      env: { app: { replicaPrefix: PREFIXES.replica } },
      envName: "prod",
      location: LOCATION,
      poll: { delayMs: 1 },
    },
    RUN,
    SOURCE,
    await listGenerations(store, PREFIXES.replica),
  );
}

describe("what an update run placed since its cutover", () => {
  it("is the release it promoted or its cutover backup again, by its own record or without one", async () => {
    expect(await placed({ [LATER]: { ...PROMOTED, recordedBy: "run1" } })).toBe("whole");
    expect(await placed({ [LATER]: PROMOTED })).toBe("whole");
    expect(await placed({ [LATER]: CUTOVER_AGAIN })).toBe("whole");
    expect(await placed({ [LATER]: CUTOVER_AGAIN, [BY_RUNTIME]: { segment: true } })).toBe("whole");
  });

  it("is nothing before the cutover, nothing a runtime wrote, also one before 6, and nothing a restore by hand placed", async () => {
    expect(await placed({ [EARLIER]: PROMOTED })).toBeNull();
    expect(await placed({ [BY_RUNTIME]: { segment: true } })).toBeNull();
    expect(await placed({ [LATER]: { segment: true } })).toBeNull();
    expect(await placed({ [LATER]: { origin: { kind: "restore", source: "prod-other" } } })).toBeNull();
    expect(await placed({ [LATER]: { ...CUTOVER_AGAIN, recordedBy: "restore1" } })).toBeNull();
    expect(await placed({ [LATER]: { recordedBy: "restore1" } })).toBeNull();
  });

  it("is cut off only while a placement of the run without its origin.json is the newest generation", async () => {
    expect(await placed({ [LATER]: { recordedBy: "run1" } })).toBe("cut-off");
    expect(await placed({ [LATER]: PROMOTED, [LATEST]: {} })).toBe("cut-off");
    expect(
      await placed({ [LATER]: { recordedBy: "run1" }, [LATEST]: { ...CUTOVER_AGAIN, recordedBy: "restore1" } }),
    ).toBeNull();
    expect(await placed({ [LATER]: { recordedBy: "run1" }, [LATEST]: PROMOTED })).toBe("whole");
  });

  it("does not depend on a snapshot that a process wrote over the generation of another one, nor on one whose upload was cut off", async () => {
    const over: Placed = { supersedes: true, segment: true };
    expect(await placed({ [BY_RUNTIME]: over })).toBeNull();
    expect(await placed({ [LATER]: PROMOTED, [BY_RUNTIME]: over })).toBe("whole");
    expect(await placed({ [LATER]: { ...CUTOVER_AGAIN, recordedBy: "restore1" }, [BY_RUNTIME]: over })).toBeNull();
    expect(
      await placed({ [`${LATER}-01a2a8cf0f4e01a2a8cf0f4eb93a5446`]: over, [LATEST]: { recordedBy: "run1" } }),
    ).toBe("cut-off");
    expect(await placed({ [LATER]: { recordedBy: "run1" }, [BY_RUNTIME]: over })).toBeNull();
    expect(await placed({ [LATER]: { recordedBy: "run1" }, [BY_RUNTIME]: { supersedes: true, snapshot: false } })).toBe(
      "cut-off",
    );
  });
});
