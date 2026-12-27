import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { snapshotTime } from "@michaelthielemann/kestrel-replication-sqlite/impl";
import { createHarness, LOCATION, PREFIXES } from "./harness.fixture.ts";
import { keys, parseJson } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { listGenerations, type Generation } from "./replica.ts";

type Damage = (bucket: MemoryBucket) => Promise<void>;

const damages: Array<[string, Damage]> = [
  [
    "has no generation",
    async (bucket) => {
      for (const key of [...bucket.objects.keys()]) if (key.startsWith(PREFIXES.replica)) bucket.objects.delete(key);
    },
  ],
  [
    "has a newest generation that cannot be rebuilt",
    async (bucket) => {
      const newest = (await listGenerations(memoryStore(bucket), PREFIXES.replica)).at(-1);
      if (!newest?.snapshot) throw new Error("no generation to damage");
      bucket.tamper(newest.snapshot.key, new TextEncoder().encode("not a database"));
    },
  ],
  [
    "has a sealed newest generation that lacks a segment the seal counts",
    async (bucket) => {
      const newest = (await listGenerations(memoryStore(bucket), PREFIXES.replica)).at(-1);
      const last = newest?.segments.at(-1);
      if (!newest?.files["sealed.json"] || !last) throw new Error("a sealed generation with segments expected");
      bucket.objects.delete(last.key);
    },
  ],
];

describe("restore over a replica that cannot be read", { timeout: 30_000 }, () => {
  for (const [label, damage] of damages) {
    it(`restores a verified backup when the current replica ${label}, only after the unreadable-current answer`, async () => {
      const bucket = new MemoryBucket(`unreadable-${label}`);
      const h = createHarness({ store: memoryStore(bucket) });
      try {
        await h.app.start();
        await h.app.seed();
        const backup = await h.run(["backup", "create", "--freeze", "--json"]);
        expect(backup.code).toBe(0);
        const id = String(backup.json.id);
        h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'after the backup')`);
        await h.app.stop();
        await damage(bucket);

        const refused = await h.run([
          "restore",
          "--backup",
          id,
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept" }),
        ]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("the current database cannot be read");
        expect(refused.stderr).toContain('"unreadable-current" needs an answer');

        const restored = await h.run([
          "restore",
          "--backup",
          id,
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept", "unreadable-current": "accept" }),
          "--json",
        ]);
        expect(restored.stderr).toContain("the current database cannot be read");
        expect(restored.code).toBe(0);
        expect(restored.json).toMatchObject({ loss: null, acknowledgement: "applied" });
        expect(h.app.rows("pages")).toHaveLength(3);

        const safety = String(restored.json.safetyBackup);
        const manifest = parseJson(bucket.objects.get(LOCATION + keys.manifest(safety))?.data ?? new Uint8Array());
        expect(manifest).toMatchObject({ db: null, source: { seal: "unreadable", generation: null } });
        expect(bucket.objects.has(LOCATION + keys.db(safety))).toBe(false);
        expect((await h.run(["backup", "verify", safety])).code).toBe(0);
        const back = await h.run(["restore", "--backup", safety, "--yes"]);
        expect(back.code).toBe(1);
        expect(back.stderr).toContain(`backup ${safety} holds no database`);
        expect((await h.app.status()).state).toBe("started");
      } finally {
        await h.dispose();
      }
    });
  }
});

describe("a copy of the newest generation of a running app that cannot be rebuilt", { timeout: 30_000 }, () => {
  for (const [label, damage, told] of [
    [
      "has a gap",
      (bucket: MemoryBucket, first: string) => void bucket.objects.delete(first),
      /hint: run the command again, since a store may list new keys late; when it stays so and the app runs, take a new snapshot there with replication\.snapshot, which loses nothing; without a running app, restore --at \S+Z goes back to the state before the gap and loses what was saved after it\n/,
    ],
    [
      "is damaged",
      (bucket: MemoryBucket, first: string) => bucket.tamper(first, new TextEncoder().encode("no frames")),
      /hint: when the app runs, take a new snapshot there with replication\.snapshot, which loses nothing; without a running app, a restore to an earlier time or of a backup loses what was saved after it\n/,
    ],
  ] as const) {
    it(`names the new snapshot, which loses nothing, before the way back when it ${label}`, async () => {
      const bucket = new MemoryBucket(`local-${label}`);
      const h = createHarness({ store: memoryStore(bucket) });
      try {
        await h.app.start();
        await h.app.seed();
        h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'saved later')`);
        await h.app.sync();
        damage(bucket, (await listGenerations(h.store, PREFIXES.replica)).at(-1)?.segments[0]?.key ?? "");
        const refused = await h.run(["restore", "--to", "local", join(h.root, "copy"), "--latest"]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toMatch(told);
      } finally {
        await h.dispose();
      }
    });
  }

  it.each([
    ["a point in time", () => ["--at", new Date(Date.now() + 60_000).toISOString()]],
    ["a whole generation", (name: string) => ["--generation", name]],
  ] as const)("names only the time before the gap when %s was asked for", async (_asked, args) => {
    const bucket = new MemoryBucket("local-gap-at");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      await h.app.start();
      await h.app.seed();
      h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'saved later')`);
      await h.app.sync();
      const newest = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
      bucket.objects.delete(newest?.segments[0]?.key ?? "");
      const refused = await h.run(["restore", "--to", "local", join(h.root, "copy"), ...args(newest?.name ?? "")]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(
        /hint: run the command again, since a store may list new keys late; when it stays so, choose --at \S+Z, the last state before the gap, which lacks what was saved after it\n/,
      );
    } finally {
      await h.dispose();
    }
  });
});

describe("a point of the replica that cannot be rebuilt", { timeout: 30_000 }, () => {
  const point = async (
    bucket: MemoryBucket,
    choose: (generation: Generation) => { damaged: string; args: string[] },
  ): Promise<{ stderr: string; generation: Generation }> => {
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      await h.app.start();
      await h.app.seed();
      h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'saved later')`);
      await h.app.sync();
      const generation = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
      if (generation === undefined) throw new Error("a generation expected");
      const { damaged, args } = choose(generation);
      bucket.tamper(damaged, new TextEncoder().encode("neither a database nor frames"));
      const refused = await h.run(["restore", "--to", "local", join(h.root, "copy"), ...args]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(`cannot rebuild generation ${generation.name}: `);
      expect(refused.stderr).not.toContain("replication.snapshot, which loses nothing");
      return { stderr: refused.stderr, generation };
    } finally {
      await h.dispose();
    }
  };
  const later = new Date(Date.now() + 600_000).toISOString();

  it("names the last state before a damaged segment, for a time and for a whole generation", async () => {
    for (const args of [() => ["--at", later], (name: string) => ["--generation", name]]) {
      const { stderr, generation } = await point(new MemoryBucket("point-segment"), (found) => ({
        damaged: found.segments[0]?.key ?? "",
        args: args(found.name),
      }));
      expect(stderr).toContain(
        `hint: choose --at ${new Date(generation.at).toISOString()}, the last state before that segment, which lacks what was saved after it\n`,
      );
    }
  });

  it("names a time before the snapshot when that is damaged", async () => {
    const { stderr, generation } = await point(new MemoryBucket("point-snapshot"), (found) => ({
      damaged: found.snapshot?.key ?? "",
      args: ["--at", later],
    }));
    expect(stderr).toContain(
      `hint: choose a time before ${new Date(snapshotTime(generation.name)).toISOString()}, which an older generation holds, or a backup from before it; either lacks what was saved after it\n`,
    );
  });
});

describe("a backup of the running app over a replica that cannot be read", { timeout: 30_000 }, () => {
  const NEW_SNAPSHOT =
    "hint: the running app may still hold a sound database: take a new snapshot there with replication.snapshot, then run the backup again\n";

  it("names a missing generation and where to look for it", async () => {
    const bucket = new MemoryBucket("live-empty");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      await h.app.start();
      await h.app.seed();
      for (const key of [...bucket.objects.keys()]) if (key.startsWith(PREFIXES.replica)) bucket.objects.delete(key);
      const refused = await h.run(["backup", "create", "--yes"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        `the replica under ${PREFIXES.replica} has no generation, so there is no database to read\nhint: check that the app replicates and that app.replicaPrefix names the prefix it writes to\n`,
      );
    } finally {
      await h.dispose();
    }
  });

  for (const [label, damage] of [
    [
      "a segment is missing",
      (bucket: MemoryBucket, segments: readonly string[]) => void bucket.objects.delete(segments.at(0) ?? ""),
    ],
    [
      "a segment is damaged",
      (bucket: MemoryBucket, segments: readonly string[]) =>
        bucket.tamper(segments.at(0) ?? "", new TextEncoder().encode("no frames")),
    ],
  ] as const) {
    it(`says that no backup was written when ${label}, and names the snapshot that can still save the state`, async () => {
      const bucket = new MemoryBucket(`live-${label}`);
      const h = createHarness({ store: memoryStore(bucket) });
      try {
        await h.app.start();
        await h.app.seed();
        h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'saved later')`);
        await h.app.sync();
        const segments =
          (await listGenerations(h.store, PREFIXES.replica)).at(-1)?.segments.map((segment) => segment.key) ?? [];
        expect(segments.length).toBeGreaterThan(1);
        damage(bucket, segments);
        const refused = await h.run(["backup", "create", "--yes", "--json"]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(
          "; no backup was written, and a start on an empty disk cannot take this generation either\n",
        );
        expect(refused.stderr).toContain(NEW_SNAPSHOT);
        expect(JSON.stringify(refused.json)).not.toContain("take a new snapshot");
        expect((await h.app.status()).state).toBe("started");
      } finally {
        await h.dispose();
      }
    });
  }
});
