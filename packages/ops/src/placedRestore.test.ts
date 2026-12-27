import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { markerKey, type Applied, type Origin } from "@michaelthielemann/kestrel-replication-sqlite/impl";
import { createHarness, PREFIXES } from "./harness.fixture.ts";
import { FAKE_SITE_ID } from "./fakeApp.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";

const readJson = <T>(bucket: MemoryBucket, key: string): T | null => {
  const data = bucket.objects.get(key)?.data;
  return data === undefined ? null : boundaryCast<T>(JSON.parse(new TextDecoder().decode(data)), "json");
};

describe("restore onto a runtime that understands origin.json", () => {
  it("is reported by replication.checkRestored, makes delivery.checkBuild render every output again and is acknowledged with applied.json naming the generation and nonce", async () => {
    const bucket = new MemoryBucket("placed");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      await h.app.start();
      expect(h.app.lastBoot).toMatchObject({ databaseRestoredAt: null, checkBuild: { restored: false } });
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      h.app.run(`UPDATE pages SET "title" = 'Changed' WHERE "id" = 'home'`);
      await h.app.sync();

      const restored = await h.run([
        "restore",
        "--backup",
        String(backup.json.id),
        "--yes",
        "--answers",
        h.answers({ "access-changes": "accept" }),
        "--json",
      ]);
      expect(restored.stderr).toBe("");
      expect(restored.code).toBe(0);
      expect(restored.json).toMatchObject({ acknowledgement: "applied" });
      const promoted = String(boundaryCast<{ generation: string }>(restored.json.promoted, "json").generation);
      const origin = readJson<Origin>(bucket, markerKey(PREFIXES.replica, promoted, "origin"));
      expect(origin).toMatchObject({ kind: "restore", source: backup.json.id });

      const boot = h.app.lastBoot;
      expect(boot?.databaseRestoredAt).toEqual(expect.any(Number));
      expect(boot?.checkBuild.restored).toBe(true);
      expect(boot?.checkBuild.marked).toBe(3);
      expect(readJson<Applied>(bucket, markerKey(PREFIXES.replica, promoted, "applied"))).toEqual({
        generation: promoted,
        nonce: origin?.nonce,
        restoredAt: boot?.databaseRestoredAt,
        kestrelVersion: "6.0.0",
      });
      expect(h.app.rows("pages")).toContainEqual({ id: "home", title: "Home", body: "Welcome" });

      await h.app.stop();
      await h.app.start();
      expect(h.app.lastBoot).toMatchObject({ checkBuild: { restored: false, marked: 0 } });
    } finally {
      await h.dispose();
    }
  });

  it("renders once more on the next start when the first start wrote no acknowledgement, and reports the restore as unconfirmed", async () => {
    const bucket = new MemoryBucket("unacknowledged");
    const h = createHarness({ store: memoryStore(bucket), update: { syncWindowSeconds: 1 } });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      h.app.run(`UPDATE pages SET "title" = 'Changed' WHERE "id" = 'home'`);
      await h.app.sync();
      h.app.failNextBoot = true;
      const restored = await h.run([
        "restore",
        "--backup",
        String(backup.json.id),
        "--yes",
        "--answers",
        h.answers({ "access-changes": "accept" }),
        "--json",
      ]);
      expect(restored.code).toBe(0);
      expect(restored.json).toMatchObject({ acknowledgement: "unconfirmed" });
      const promoted = String(boundaryCast<{ generation: string }>(restored.json.promoted, "json").generation);
      expect(h.app.lastBoot?.checkBuild.restored).toBe(true);
      expect(bucket.objects.has(markerKey(PREFIXES.replica, promoted, "applied"))).toBe(false);

      await h.app.stop();
      await h.app.start();
      expect(h.app.lastBoot?.checkBuild.restored).toBe(true);
      const nonce = readJson<Origin>(bucket, markerKey(PREFIXES.replica, promoted, "origin"))?.nonce;
      const acknowledged = [...bucket.objects.keys()]
        .filter((key) => key.endsWith("/applied.json"))
        .map((key) => readJson<Applied>(bucket, key));
      expect(acknowledged.length).toBeGreaterThan(0);
      expect(acknowledged.every((applied) => applied?.nonce === nonce)).toBe(true);

      await h.app.stop();
      await h.app.start();
      expect(h.app.lastBoot?.checkBuild.restored).toBe(false);
    } finally {
      await h.dispose();
    }
  });
});

describe("restore and the replica.json marker", () => {
  it("leaves a replica.json next to gen/ as it was and writes no key beside gen/", async () => {
    const bucket = new MemoryBucket("marker");
    const store = memoryStore(bucket);
    const h = createHarness({ store });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      const marker = new TextEncoder().encode(JSON.stringify({ siteId: FAKE_SITE_ID }));
      await store.put(`${PREFIXES.replica}replica.json`, marker);
      const before = [...bucket.objects.keys()].filter((key) => !key.startsWith(`${PREFIXES.replica}gen/`)).sort();
      const written = bucket.writes.length;

      const restored = await h.run([
        "restore",
        "--backup",
        String(backup.json.id),
        "--yes",
        "--answers",
        h.answers({ "access-changes": "accept" }),
        "--json",
      ]);
      expect(restored.code).toBe(0);

      expect(
        Buffer.from(bucket.objects.get(`${PREFIXES.replica}replica.json`)?.data ?? new Uint8Array()).equals(
          Buffer.from(marker),
        ),
      ).toBe(true);
      const beside = [...bucket.objects.keys()].filter(
        (key) => key.startsWith(PREFIXES.replica) && !key.startsWith(`${PREFIXES.replica}gen/`),
      );
      expect(beside).toEqual([`${PREFIXES.replica}replica.json`]);
      expect(before.filter((key) => key.startsWith(PREFIXES.replica))).toEqual(beside);
      expect(
        bucket.writes
          .slice(written)
          .filter((write) => write.key === `${PREFIXES.replica}replica.json` && write.existed),
      ).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  describe("against the siteId a backup records", () => {
    const markerKeyOf = `${PREFIXES.replica}replica.json`;
    const text = (value: string): Uint8Array => new TextEncoder().encode(value);

    async function prepared(name: string, options: { markerAtBackup: boolean }) {
      const bucket = new MemoryBucket(name);
      const store = memoryStore(bucket);
      const h = createHarness({ store });
      await h.app.start();
      await h.app.seed();
      if (!options.markerAtBackup) bucket.objects.delete(markerKeyOf);
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      const generations = () =>
        [...bucket.objects.keys()]
          .filter((key) => key.startsWith(`${PREFIXES.replica}gen/`) && key.endsWith("/snapshot.db"))
          .sort();
      const restore = () =>
        h.run([
          "restore",
          "--backup",
          String(backup.json.id),
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept" }),
          "--json",
        ]);
      return { bucket, store, h, generations, restore, id: String(backup.json.id) };
    }

    it("records the siteId of the marker in the manifest and places under the same site", async () => {
      const { bucket, h, generations, restore, id } = await prepared("site-same", { markerAtBackup: true });
      try {
        expect(readJson<{ siteId?: string }>(bucket, `kestrel-backups/backups/${id}/manifest.json`)?.siteId).toBe(
          FAKE_SITE_ID,
        );
        const before = generations();
        expect((await restore()).code).toBe(0);
        expect(generations().length).toBe(before.length + 1);
      } finally {
        await h.dispose();
      }
    });

    it("refuses before it stops the app when the marker names another site, naming both values, the backup and the key", async () => {
      const { store, h, generations, restore, id } = await prepared("site-other", { markerAtBackup: true });
      try {
        await store.put(markerKeyOf, text(JSON.stringify({ siteId: "https://other.example" })));
        const before = generations();
        const refused = await restore();
        expect(refused.code).toBe(1);
        for (const part of ["https://other.example", FAKE_SITE_ID, id, markerKeyOf])
          expect(refused.stderr).toContain(part);
        expect(refused.stderr).not.toContain("starting the app again");
        expect(generations()).toEqual(before);
      } finally {
        await h.dispose();
      }
    });

    it("refuses a marker that holds no readable siteId", async () => {
      const { store, h, generations, restore } = await prepared("site-unreadable", { markerAtBackup: true });
      try {
        await store.put(markerKeyOf, text("{not json"));
        const before = generations();
        const refused = await restore();
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("holds no readable siteId");
        expect(generations()).toEqual(before);
      } finally {
        await h.dispose();
      }
    });

    it("warns and proceeds when the backup records no siteId and the replica has a marker", async () => {
      const { store, h, restore } = await prepared("site-unrecorded", { markerAtBackup: false });
      try {
        await store.put(markerKeyOf, text(JSON.stringify({ siteId: FAKE_SITE_ID })));
        const outcome = await restore();
        expect(outcome.code).toBe(0);
        expect(outcome.stderr).toContain("records no siteId");
      } finally {
        await h.dispose();
      }
    });

    it("says so and proceeds when the backup records a siteId and the replica has no marker", async () => {
      const { bucket, h, restore } = await prepared("site-absent", { markerAtBackup: true });
      try {
        bucket.objects.delete(markerKeyOf);
        const outcome = await restore();
        expect(outcome.code).toBe(0);
        expect(outcome.stdout + outcome.stderr).toContain(`was taken from siteId ${JSON.stringify(FAKE_SITE_ID)}`);
      } finally {
        await h.dispose();
      }
    });

    it("proceeds as before when neither the backup nor the replica names a site", async () => {
      const { bucket, h, restore } = await prepared("site-none", { markerAtBackup: false });
      try {
        bucket.objects.delete(markerKeyOf);
        const outcome = await restore();
        expect(outcome.code).toBe(0);
        expect(outcome.stdout + outcome.stderr).not.toContain("siteId");
      } finally {
        await h.dispose();
      }
    });
  });
});
