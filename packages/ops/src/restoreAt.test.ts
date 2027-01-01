import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import {
  checksumDocument,
  checksumKey,
  markerKey,
  type Origin,
} from "@michaelthielemann/kestrel-replication-sqlite/impl";
import { FRAME_HEADER_SIZE, WAL_HEADER_SIZE } from "@michaelthielemann/kestrel-replication-sqlite/wal";
import type { FakeApp } from "./fakeApp.fixture.ts";
import { createHarness, LOCATION, PREFIXES, type Harness } from "./harness.fixture.ts";
import { Journal } from "./journal.ts";
import { stamp } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { Redactor } from "./redact.ts";
import { listGenerations } from "./replica.ts";
import type { ObjectStore } from "./store.ts";
import type { Target } from "./target.ts";

const iso = (ms: number): string => new Date(ms).toISOString();

const readJson = <T>(bucket: MemoryBucket, key: string): T | null => {
  const data = bucket.objects.get(key)?.data;
  return data === undefined ? null : boundaryCast<T>(JSON.parse(new TextDecoder().decode(data)), "json");
};

interface History {
  base: number;
  generation: string;
}

async function atTime(ms: number, work: () => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(ms);
    await work();
  } finally {
    vi.useRealTimers();
  }
}

async function history(h: Harness, later?: (base: number) => Promise<void>): Promise<History> {
  const base = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
  await atTime(base, async () => {
    await h.app.start();
    await h.app.seed();
    vi.setSystemTime(base + 10_000);
    h.app.run(`INSERT INTO pages VALUES ('news', 'News', 'Written at ten seconds')`);
    await h.app.sync();
    vi.setSystemTime(base + 20_000);
    h.app.run(`UPDATE pages SET "title" = 'Broken' WHERE "id" = 'home'`);
    await h.app.sync();
    await later?.(base);
  });
  const gens = await listGenerations(h.store, PREFIXES.replica);
  return { base, generation: gens[0]?.name ?? "" };
}

function withDamagedPages(segment: Uint8Array): Uint8Array {
  const wal = new Uint8Array(segment);
  const view = new DataView(wal.buffer);
  const size = view.getUint32(8) + FRAME_HEADER_SIZE;
  for (let frame = WAL_HEADER_SIZE; frame < wal.byteLength; frame += size)
    wal.fill(0xff, frame + FRAME_HEADER_SIZE + (view.getUint32(frame) === 1 ? 100 : 0), frame + size);
  return wal;
}

const titles = (rows: unknown[]): Record<string, string> =>
  Object.fromEntries(
    boundaryCast<Array<{ id: string; title: string }>>(rows, "host").map((row) => [row.id, row.title]),
  );

const accept = (h: Harness): string[] => ["--yes", "--answers", h.answers({ "access-changes": "accept" }), "--json"];

describe("restore --at", () => {
  it("restores the state at the time from the replica after a pre-restore backup, promoting it with origin.json of kind restore", async () => {
    const bucket = new MemoryBucket("restore-at");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      const { base, generation } = await history(h);
      const restored = await h.run(["restore", "--at", iso(base + 15_000), ...accept(h)]);
      expect(restored.stderr.split("\n").filter((line) => line !== "")).toEqual(
        boundaryCast<string[]>(restored.json.warnings, "json").map((line) => `warning: ${line}`),
      );
      expect(restored.code).toBe(0);
      expect(restored.json).toMatchObject({
        schema: "kestrel-ops/restore@1",
        ok: true,
        point: { generation, requestedAt: base + 15_000, lastFrameAt: base + 10_000 },
        acknowledgement: "applied",
      });
      expect(titles(h.app.rows("pages"))).toEqual({ about: "About", contact: "Contact", home: "Home", news: "News" });
      expect(String(restored.json.safetyBackup)).toMatch(/^prod-\d{8}T\d{6}Z-pre-restore-[0-9a-f]{4}$/);
      expect(boundaryCast<{ access: unknown }>(restored.json.loss, "json")).toBeTruthy();
      const promoted = String(boundaryCast<{ generation: string }>(restored.json.promoted, "json").generation);
      expect(readJson<Origin>(bucket, markerKey(PREFIXES.replica, promoted, "origin"))).toMatchObject({
        kind: "restore",
        source: `${generation}@${iso(base + 10_000)}`,
      });
      expect(boundaryCast<string[]>(restored.json.warnings, "json").join("\n")).toMatch(
        /delivery prefix as it is[\s\S]*copies no originals back/,
      );

      const undo = await h.run(["restore", "--backup", String(restored.json.safetyBackup), ...accept(h)]);
      expect(undo.code).toBe(0);
      expect(titles(h.app.rows("pages")).home).toBe("Broken");
    } finally {
      await h.dispose();
    }
  });

  it("goes back to a time before the damage while the newest state fails quick_check, after the unreadable-current answer", async () => {
    const bucket = new MemoryBucket("restore-at-damaged");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      const { base, generation } = await history(h);
      await h.app.stop();
      const last = (await listGenerations(h.store, PREFIXES.replica))
        .find((gen) => gen.name === generation)
        ?.segments.at(-1);
      const segment = bucket.objects.get(last?.key ?? "")?.data;
      if (last === undefined || segment === undefined) throw new Error("a segment expected");
      const damaged = withDamagedPages(segment);
      bucket.tamper(last.key, damaged);
      bucket.tamper(checksumKey(last.key), checksumDocument(damaged));
      const answers = (extra: Record<string, string>) => [
        "--yes",
        "--answers",
        h.answers({ "access-changes": "accept", ...extra }),
        "--json",
      ];
      const refused = await h.run(["restore", "--at", iso(base + 15_000), ...answers({})]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("the current database cannot be read");
      expect(refused.stderr).toContain("fails SQLite's quick_check, so nothing was restored");
      expect(refused.stderr).toContain('"unreadable-current" needs an answer');
      const restored = await h.run([
        "restore",
        "--at",
        iso(base + 15_000),
        ...answers({ "unreadable-current": "accept" }),
      ]);
      expect(restored.code).toBe(0);
      expect(restored.json).toMatchObject({ ok: true, loss: null, acknowledgement: "applied" });
      expect(titles(h.app.rows("pages"))).toEqual({ about: "About", contact: "Contact", home: "Home", news: "News" });
    } finally {
      await h.dispose();
    }
  });

  it("names what it leaves as it is before the confirm answer, and without it changes nothing", async () => {
    const bucket = new MemoryBucket("restore-at-confirm");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      const { base } = await history(h);
      const writes = bucket.writes.length;
      const unanswered = await h.run(["restore", "--at", iso(base + 15_000)]);
      expect(unanswered.code).toBe(1);
      const left = unanswered.stderr.indexOf("outputs of documents created or moved after");
      const originals = unanswered.stderr.indexOf("an original deleted for good after");
      expect(left).toBeGreaterThanOrEqual(0);
      expect(originals).toBeGreaterThan(left);
      expect(unanswered.stderr.indexOf('"confirm" needs an answer')).toBeGreaterThan(originals);
      expect((await h.app.status()).state).toBe("started");
      expect(
        bucket.writes
          .slice(writes)
          .filter((write) => write.key.startsWith(PREFIXES.replica) || write.key.startsWith(PREFIXES.delivery)),
      ).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it("ends with exit 1 for a time before the oldest generation's snapshot and leaves the app running", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("restore-at-too-early")) });
    try {
      const { base, generation } = await history(h);
      const early = await h.run(["restore", "--at", String(base - 60_000), "--yes", "--json"]);
      expect(early.code).toBe(1);
      expect(early.json).toMatchObject({ schema: "kestrel-ops/error@1", element: "--at" });
      expect(early.stderr).toContain(
        `no generation under ${PREFIXES.replica}gen/ holds a snapshot taken at or before ${iso(base - 60_000)}`,
      );
      expect(early.stderr).toContain(generation);
      expect((await h.app.status()).state).toBe("started");
    } finally {
      await h.dispose();
    }
  });

  it("refuses a gap among the segments up to the time, and ends the state before a gap right after the last of them with a warning", async () => {
    const bucket = new MemoryBucket("restore-at-gap");
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      const { base, generation } = await history(h, async (start) => {
        vi.setSystemTime(start + 30_000);
        h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'Written at thirty seconds')`);
        await h.app.sync();
      });
      const broken =
        [...bucket.objects.keys()].find(
          (key) => key.includes(`/${generation}/wal/`) && key.endsWith(`-${stamp(base + 20_000)}.wal`),
        ) ?? "";
      expect(broken).not.toBe("");
      bucket.objects.delete(broken);
      const seq = Number(/\/wal\/\d+-(\d+)-/.exec(broken)?.[1]);

      const quick = { poll: { delayMs: 1, attempts: 10 } };
      const across = await h.run(["restore", "--at", iso(base + 35_000), "--yes"], quick);
      expect(across.code).toBe(1);
      expect(across.stderr).toContain(`generation ${generation} lacks segment ${seq} up to ${iso(base + 35_000)}`);
      expect((await h.app.status()).state).toBe("started");

      const before = await h.run(
        [
          "restore",
          "--at",
          iso(base + 25_000),
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept", "unreadable-current": "accept" }),
          "--json",
        ],
        quick,
      );
      expect(before.code).toBe(0);
      expect(before.stderr).toContain(
        `generation ${generation} lacks segment number(s) ${seq} right after the last one stamped up to ${iso(base + 25_000)}`,
      );
      expect(before.json).toMatchObject({
        point: { generation, requestedAt: base + 25_000, lastFrameAt: base + 10_000 },
      });
      expect(titles(h.app.rows("pages"))).toEqual({ about: "About", contact: "Contact", home: "Home", news: "News" });
    } finally {
      await h.dispose();
    }
  });

  it("refuses when the segments missing right after the point differ once the app stopped, and starts the app again", async () => {
    const bucket = new MemoryBucket("restore-at-cut-changed");
    const inner = memoryStore(bucket);
    let hidden: string | null = null;
    const store: ObjectStore = {
      ...inner,
      list: async (prefix) => (await inner.list(prefix)).filter((info) => info.key !== hidden),
    };
    const h = createHarness({ store });
    const app: FakeApp = h.app;
    const target: Target = {
      transport: app.transport,
      describe: () => app.describe(),
      status: () => app.status(),
      stop: () => {
        hidden = null;
        return app.stop();
      },
      start: () => app.start(),
      waitReady: () => app.waitReady(),
      stopEvidence: () => app.stopEvidence(),
    };
    try {
      const { base, generation } = await history(h, async (start) => {
        vi.setSystemTime(start + 30_000);
        h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'Written at thirty seconds')`);
        await h.app.sync();
      });
      hidden =
        [...bucket.objects.keys()].find(
          (key) => key.includes(`/${generation}/wal/`) && key.endsWith(`-${stamp(base + 20_000)}.wal`),
        ) ?? null;
      expect(hidden).not.toBeNull();
      const changed = await h.run(
        [
          "restore",
          "--at",
          iso(base + 25_000),
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept", "unreadable-current": "accept" }),
        ],
        { targets: { fake: () => target }, poll: { delayMs: 1, attempts: 10 } },
      );
      expect(changed.code).toBe(1);
      expect(changed.stderr).toContain("the replica changed while the app stopped");
      expect(changed.stderr).toContain("the restore stopped before it changed the store; starting the app again");
      expect((await h.app.status()).state).toBe("started");
    } finally {
      await h.dispose();
    }
  });

  it("takes the release of a point from an unrecorded upgrade placement before its generation, also when a rollback brought back the release before a later update", async () => {
    const bucket = new MemoryBucket("restore-at-earlier-upgrade");
    const store = memoryStore(bucket);
    const h = createHarness({ store });
    try {
      const { base, generation } = await history(h);
      const snapshot = bucket.objects.get(`${PREFIXES.replica}gen/${generation}/snapshot.db`)?.data ?? new Uint8Array();
      const place = async (name: string, origin: { kind: string; nonce: string } | null): Promise<void> => {
        await store.put(`${PREFIXES.replica}gen/${name}/snapshot.db`, snapshot);
        if (origin !== null)
          await store.put(
            markerKey(PREFIXES.replica, name, "origin"),
            new TextEncoder().encode(JSON.stringify({ ...origin, source: "prod-cutover", requestedAt: iso(base) })),
          );
      };
      const unrecorded = stamp(base + 30_000);
      const chosen = stamp(base + 40_000);
      const deployed = stamp(base + 50_000);
      const rolledBack = stamp(base + 60_000);
      await place(unrecorded, { kind: "upgrade", nonce: "nonce-unrecorded" });
      await place(chosen, null);
      await place(deployed, { kind: "upgrade", nonce: "nonce-deploy" });
      await place(rolledBack, { kind: "restore", nonce: "nonce-rollback" });
      const journal = new Journal("update2", store, LOCATION, new Redactor(), () => base + 50_000, null);
      await journal.record("run", "started", { command: "update deploy", env: "prod", phase: "deploy" });
      await journal.record("gate", "done", {
        versions: { from: { "@michaelthielemann/kestrel": "6.0.0" }, to: { "@michaelthielemann/kestrel": "6.1.0" } },
      });
      await journal.record("promote", "done", { generation: deployed, nonce: "nonce-deploy" });
      await journal.record("run", "started", { command: "update rollback", env: "prod", phase: "rollback" });
      await journal.record("re-promote", "done", { generation: rolledBack, nonce: "nonce-rollback" });

      const refused = await h.run(["restore", "--at", iso(base + 45_000), "--yes"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        `generation ${chosen} holds the data of an unknown release, but the environment runs Kestrel 6.0.0 since update run update2 placed generation ${deployed}`,
      );
      expect((await h.app.status()).state).toBe("started");
    } finally {
      await h.dispose();
    }
  });

  it("refuses a point before a generation an update placed that the journal does not record, before it stops the app", async () => {
    const bucket = new MemoryBucket("restore-at-upgrade");
    const store = memoryStore(bucket);
    const h = createHarness({ store });
    try {
      const { base, generation } = await history(h);
      const upgrade = stamp(base + 30_000);
      const snapshot = bucket.objects.get(`${PREFIXES.replica}gen/${generation}/snapshot.db`)?.data ?? new Uint8Array();
      await store.put(`${PREFIXES.replica}gen/${upgrade}/snapshot.db`, snapshot);
      await store.put(
        markerKey(PREFIXES.replica, upgrade, "origin"),
        new TextEncoder().encode(
          JSON.stringify({
            kind: "upgrade",
            source: "prod-cutover",
            requestedAt: iso(base + 30_000),
            nonce: "upgrade-nonce",
          }),
        ),
      );
      const refused = await h.run(["restore", "--at", iso(base + 15_000), "--yes"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        `generation ${generation} holds the data of an unknown release, but the environment runs an unknown release since an update this backup location's journal does not record placed generation ${upgrade}`,
      );
      expect((await h.app.status()).state).toBe("started");
    } finally {
      await h.dispose();
    }
  });

  it("decides by the release a point belongs to: after an update and its rollback, a point before the update is restored and one in the migrated generation is refused", async () => {
    const bucket = new MemoryBucket("restore-at-rollback");
    const store = memoryStore(bucket);
    const h = createHarness({ store });
    try {
      const { base, generation } = await history(h);
      const snapshot = bucket.objects.get(`${PREFIXES.replica}gen/${generation}/snapshot.db`)?.data ?? new Uint8Array();
      const place = async (name: string, kind: string, nonce: string): Promise<void> => {
        await store.put(`${PREFIXES.replica}gen/${name}/snapshot.db`, snapshot);
        await store.put(
          markerKey(PREFIXES.replica, name, "origin"),
          new TextEncoder().encode(JSON.stringify({ kind, source: "prod-cutover", requestedAt: iso(base), nonce })),
        );
      };
      const upgrade = stamp(base + 30_000);
      const rolledBack = stamp(base + 40_000);
      await place(upgrade, "upgrade", "nonce-upgrade");
      await place(rolledBack, "restore", "nonce-rollback");
      const before = { "@michaelthielemann/kestrel": "6.0.0" };
      const after = { "@michaelthielemann/kestrel": "6.1.0" };
      const journal = new Journal("update1", store, LOCATION, new Redactor(), () => base + 30_000, null);
      await journal.record("run", "started", { command: "update deploy", env: "prod", phase: "deploy" });
      await journal.record("gate", "done", { versions: { from: before, to: after } });
      await journal.record("promote", "done", { generation: upgrade, nonce: "nonce-upgrade" });
      await journal.record("run", "started", { command: "update rollback", env: "prod", phase: "rollback" });
      await journal.record("re-promote", "done", { generation: rolledBack, nonce: "nonce-rollback" });

      const inside = await h.run(["restore", "--at", iso(base + 35_000), "--yes"]);
      expect(inside.code).toBe(1);
      expect(inside.stderr).toContain(
        `generation ${upgrade} holds the data of Kestrel 6.1.0, but the environment runs Kestrel 6.0.0 since update run update1 placed generation ${rolledBack}`,
      );
      expect((await h.app.status()).state).toBe("started");

      const restored = await h.run([
        "restore",
        "--at",
        iso(base + 15_000),
        "--yes",
        "--answers",
        h.answers({ "access-changes": "accept", "unsealed-stop": "accept" }),
        "--json",
      ]);
      expect(restored.code).toBe(0);
      expect(restored.json).toMatchObject({ point: { generation, lastFrameAt: base + 10_000 } });
      expect(titles(h.app.rows("pages"))).toEqual({ about: "About", contact: "Contact", home: "Home", news: "News" });
    } finally {
      await h.dispose();
    }
  });

  describe("of a run that does not know the release before it", () => {
    type Placed = [run: string, step: "promote" | "re-promote"];
    const point = 15_000;
    it.each<[what: string, placed: Placed[], at: number, code: 0 | 1]>([
      [
        "restores a point before an update that was rolled back",
        [
          ["one", "promote"],
          ["one", "re-promote"],
        ],
        point,
        0,
      ],
      [
        "restores a point before two updates that were rolled back one after the other",
        [
          ["one", "promote"],
          ["two", "promote"],
          ["two", "re-promote"],
          ["one", "re-promote"],
        ],
        point,
        0,
      ],
      ["restores a point before a rollback of an update that promoted nothing", [["one", "re-promote"]], point, 0],
      ["refuses a point before an update that was not rolled back", [["one", "promote"]], point, 1],
      [
        "refuses a point before a rollback of an update that promoted nothing once a later update brought that release",
        [
          ["one", "re-promote"],
          ["two", "promote"],
        ],
        point,
        1,
      ],
      [
        "refuses a point in the generation the update placed",
        [
          ["one", "promote"],
          ["one", "re-promote"],
        ],
        35_000,
        1,
      ],
      [
        "refuses a point before an update that another one followed",
        [
          ["one", "promote"],
          ["one", "re-promote"],
          ["two", "promote"],
        ],
        point,
        1,
      ],
      [
        "refuses a point before two updates of which only the later one was rolled back",
        [
          ["one", "promote"],
          ["two", "promote"],
          ["two", "re-promote"],
        ],
        point,
        1,
      ],
    ])("%s", async (_what, placed, at, code) => {
      const bucket = new MemoryBucket("restore-at-unknown");
      const store = memoryStore(bucket);
      const h = createHarness({ store });
      try {
        const { base, generation } = await history(h);
        const snapshot =
          bucket.objects.get(`${PREFIXES.replica}gen/${generation}/snapshot.db`)?.data ?? new Uint8Array();
        const journals = new Map<string, Journal>();
        for (const [index, [run, step]] of placed.entries()) {
          const name = stamp(base + 30_000 + index * 10_000);
          await store.put(`${PREFIXES.replica}gen/${name}/snapshot.db`, snapshot);
          await store.put(
            markerKey(PREFIXES.replica, name, "origin"),
            new TextEncoder().encode(
              JSON.stringify({
                kind: step === "promote" ? "upgrade" : "restore",
                source: "prod-cutover",
                requestedAt: iso(base),
                nonce: `nonce-${index}`,
              }),
            ),
          );
          let journal = journals.get(run);
          if (journal === undefined) {
            journal = new Journal(run, store, LOCATION, new Redactor(), () => base + 30_000 + index * 10_000, null);
            journals.set(run, journal);
            await journal.record("run", "started", { command: "update deploy", env: "prod", phase: "deploy" });
            await journal.record("gate", "done", {
              versions: { from: null, to: { "@michaelthielemann/kestrel": "7.0.0" } },
            });
          }
          await journal.record(step, "done", {
            generation: name,
            nonce: `nonce-${index}`,
            ...(step === "promote" ? { phase: "deploy" } : {}),
          });
        }
        const ended = await h.run([
          "restore",
          "--at",
          iso(base + at),
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept", "unsealed-stop": "accept" }),
        ]);
        expect(ended.code, ended.stderr).toBe(code);
        if (code === 0)
          expect(titles(h.app.rows("pages"))).toEqual({
            about: "About",
            contact: "Contact",
            home: "Home",
            news: "News",
          });
        else expect(ended.stderr).toContain("and data of another release does not fit it");
      } finally {
        await h.dispose();
      }
    });
  });

  it("does not choose an unfinished placement of an earlier restore, and --generation refuses one", async () => {
    const bucket = new MemoryBucket("restore-at-unfinished");
    const inner = memoryStore(bucket);
    let failOrigin = false;
    const store: ObjectStore = {
      ...inner,
      put: async (key, data, options) => {
        if (failOrigin && key.startsWith(PREFIXES.replica) && key.endsWith("/origin.json")) {
          failOrigin = false;
          throw new Error(`connection reset writing ${key}`);
        }
        return inner.put(key, data, options);
      },
    };
    const h = createHarness({ store });
    try {
      const { base, generation } = await history(h);
      failOrigin = true;
      expect((await h.run(["restore", "--at", iso(base + 15_000), ...accept(h)])).code).toBe(1);
      const half = (await listGenerations(store, PREFIXES.replica)).at(-1)?.name ?? "";
      expect(half).not.toBe(generation);

      const refused = await h.run(["restore", "--generation", half, ...accept(h)]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(`generation ${half} is an unfinished placement`);

      const others = [...bucket.objects].filter(
        ([key]) => key.startsWith(`${PREFIXES.replica}gen/`) && !key.startsWith(`${PREFIXES.replica}gen/${half}/`),
      );
      for (const [key] of others) bucket.objects.delete(key);
      for (const target of [
        ["--generation", half],
        ["--at", iso(Date.now() + 60_000)],
      ]) {
        const alone = await h.run(["restore", ...target, ...accept(h)]);
        expect(alone.code).toBe(1);
        expect(alone.stderr).toContain(
          `the replica under ${PREFIXES.replica} has no generation besides the unfinished placement of a restore that failed (${half}), so there is no database to read`,
        );
        expect(alone.stderr).toContain("hint: run that restore again\n");
      }
      for (const [key, object] of others) bucket.objects.set(key, object);

      const again = await h.run(["restore", "--at", iso(Date.now() + 60_000), ...accept(h)]);
      expect(again.stderr).toContain(`generation ${half} is an unfinished placement`);
      expect(again.code).toBe(0);
      expect(again.json).toMatchObject({ point: { generation } });
      expect(titles(h.app.rows("pages")).home).toBe("Broken");
    } finally {
      await h.dispose();
    }
  });

  it("hands a target that keeps its disk the state through installDatabase and promotes nothing", async () => {
    const bucket = new MemoryBucket("restore-at-file");
    const h = createHarness({ store: memoryStore(bucket) });
    const installed = join(h.root, "installed.db");
    const app: FakeApp = h.app;
    const target: Target = {
      transport: "file",
      describe: () => app.describe(),
      status: () => app.status(),
      stop: () => app.stop(),
      start: () => app.start(),
      waitReady: () => app.waitReady(),
      stopEvidence: () => app.stopEvidence(),
      installDatabase: async (file) => {
        copyFileSync(file, installed);
      },
    };
    try {
      const { base } = await history(h);
      const before = (await listGenerations(h.store, PREFIXES.replica)).length;
      const restored = await h.run(["restore", "--at", iso(base + 15_000), ...accept(h)], {
        targets: { fake: () => target },
      });
      expect(restored.code).toBe(0);
      expect(restored.json).toMatchObject({ promoted: null, acknowledgement: null });
      const db = new DatabaseSync(installed, { readOnly: true });
      try {
        expect(titles(db.prepare(`SELECT * FROM pages ORDER BY "id"`).all())).toEqual({
          about: "About",
          contact: "Contact",
          home: "Home",
          news: "News",
        });
        expect(db.prepare("SELECT count(*) AS n FROM authn_sessions").get()).toEqual({ n: 0 });
      } finally {
        db.close();
      }
      const origins = (await listGenerations(h.store, PREFIXES.replica))
        .slice(before)
        .filter((g) => g.files["origin.json"] !== undefined);
      expect(origins).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it("refuses a replication runtime before 6 with exit 1 before it stops the app", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("restore-at-five")), runtime: "5.8.1" });
    try {
      await h.app.start();
      await h.app.seed();
      for (const line of [
        ["restore", "--at", iso(Date.now()), "--yes"],
        ["restore", "--generation", "20261127T000000Z", "--yes"],
      ]) {
        const refused = await h.run(line);
        expect(refused.code, line.join(" ")).toBe(1);
        expect(refused.stderr, line.join(" ")).toContain("the app runs 5.8.1, a release before 6");
      }
      expect((await h.app.status()).state).toBe("started");
    } finally {
      await h.dispose();
    }
  });
});

describe("restore --generation", () => {
  it("restores the named generation with every segment it holds, and ends with exit 1 for a name the replica does not hold", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("restore-generation")) });
    try {
      const { base, generation } = await history(h, async (start) => {
        vi.setSystemTime(start + 30_000);
        const snapshot = await h.app.replication?.snapshot();
        expect(snapshot?.ok).toBe(true);
        vi.setSystemTime(start + 40_000);
        h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'Written in the second generation')`);
        await h.app.sync();
      });
      const gens = await listGenerations(h.store, PREFIXES.replica);
      expect(gens.map((g) => g.name)).toEqual([
        generation,
        expect.stringMatching(new RegExp(`^${stamp(base + 30_000)}-`)),
      ]);

      const unknown = await h.run(["restore", "--generation", "20200101T000000Z", "--yes"]);
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain("generation 20200101T000000Z is not under");

      const restored = await h.run(["restore", "--generation", generation, ...accept(h)]);
      expect(restored.code).toBe(0);
      expect(restored.json).toMatchObject({ point: { generation, requestedAt: null, lastFrameAt: base + 20_000 } });
      expect(titles(h.app.rows("pages"))).toEqual({ about: "About", contact: "Contact", home: "Broken", news: "News" });
    } finally {
      await h.dispose();
    }
  });
});

describe("restore --backup", () => {
  it("prints the fields of its document as before", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("restore-backup-fields")) });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      h.app.run(`UPDATE pages SET "title" = 'Changed' WHERE "id" = 'home'`);
      await h.app.sync();
      const restored = await h.run(["restore", "--backup", String(backup.json.id), ...accept(h)]);
      expect(restored.code).toBe(0);
      expect(Object.keys(restored.json)).toEqual([
        "schema",
        "ok",
        "backupId",
        "noop",
        "loss",
        "safetyBackup",
        "sessionsDeleted",
        "originalsRestored",
        "newerOriginals",
        "delivery",
        "stored",
        "promoted",
        "acknowledgement",
        "secrets",
      ]);
    } finally {
      await h.dispose();
    }
  });
});
