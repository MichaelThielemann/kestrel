import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { isOk } from "@michaelthielemann/kestrel/result";
import { listReplica } from "@michaelthielemann/kestrel-replication-sqlite/impl";
// eslint-disable-next-line no-restricted-imports
import { segmentGapError } from "../../replication-sqlite/segmentGap.ts";
import type { OpsContext } from "./context.ts";
import { stamp } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { buildable, replicaPoint } from "./point.ts";
import { blobstoreOf } from "./replica.ts";

const PREFIX = "database/";
const pad = (value: number): string => String(value).padStart(6, "0");

describe("the time a start names for a gap in an unsealed newest generation", () => {
  it("is a time kestrel-ops restores up to the last segment before the gap", async () => {
    const base = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
    const generation = stamp(base);
    const bucket = new MemoryBucket("gap-agreement");
    const store = memoryStore(bucket);
    const bytes = new Uint8Array([1]);
    await store.put(`${PREFIX}gen/${generation}/snapshot.db`, bytes);
    const missing = 2;
    for (let seq = 0; seq < 5; seq++) {
      if (seq === missing) continue;
      await store.put(
        `${PREFIX}gen/${generation}/wal/${pad(0)}-${pad(seq)}-${stamp(base + (seq + 1) * 10_000)}.wal`,
        bytes,
      );
    }

    const listed = await listReplica(blobstoreOf(store), PREFIX);
    if (!isOk(listed)) throw new Error("the replica did not list");
    const message = segmentGapError("db.sqlite", PREFIX, generation, [missing], listed.value.points);
    const named = /kestrel restore --at (\S+)`/.exec(message)?.[1];
    expect(named).toBeDefined();
    const at = Date.parse(named ?? "");
    expect(Number.isNaN(at)).toBe(false);
    expect(message).toContain("its segments up to number 1");

    const ctx = boundaryCast<OpsContext>(
      {
        app: store,
        backups: store,
        location: "backups/",
        envName: "prod",
        env: { app: { replicaPrefix: PREFIX } },
        poll: { attempts: 2, delayMs: 1, sleep: async () => undefined },
      },
      "host",
    );
    const point = await replicaPoint(ctx, { at });
    expect(point.cut).toEqual([missing]);
    expect(point.generation.name).toBe(generation);
    expect(
      buildable(point).segments.map(
        (info) => info.key.slice(info.key.lastIndexOf("/") + 1, info.key.indexOf(".wal")).split("-")[1],
      ),
    ).toEqual([pad(0), pad(1)]);
  });
});
