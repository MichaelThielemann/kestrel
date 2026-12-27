import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createHarness, PREFIXES, SECRETS, type Harness, type RunOutcome } from "./harness.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { listGenerations } from "./replica.ts";
import { StoreError, type ObjectStore } from "./store.ts";
import type { Target } from "./target.ts";

const NO_FRAMES = new TextEncoder().encode("neither a database nor frames");
const UNREADABLE = "the replica of the running app cannot be read: ";
const NEW_SNAPSHOT =
  "hint: take a new snapshot of the running app with replication.snapshot, then run the restore again, whose pre-restore backup then holds the current database\n";

interface Scene {
  h: Harness;
  bucket: MemoryBucket;
  base: number;
  stops(): number;
  run(args: string[], extra?: Parameters<Harness["run"]>[1]): Promise<RunOutcome>;
  newest(): Promise<{ name: string; snapshot: string; segments: string[] }>;
  titles(): string[];
}

interface Hooks {
  target?: Partial<Target>;
  onStatus?(): void;
  clock?: () => number;
  beforeStop?(s: Scene): Promise<void>;
  afterStop?(s: Scene): Promise<void>;
  store?(inner: ObjectStore): ObjectStore;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const page = (h: Harness, title: string): void =>
  h.app.run(`INSERT INTO pages VALUES (?, ?, 'saved later')`, title.toLowerCase(), title);

async function scene(name: string, work: (s: Scene) => Promise<void>, hooks: Hooks = {}): Promise<void> {
  const bucket = new MemoryBucket(name, hooks.clock === undefined ? {} : { clock: hooks.clock });
  const inner = memoryStore(bucket);
  const h = createHarness({ store: hooks.store?.(inner) ?? inner });
  const app = h.app;
  let stops = 0;
  const target: Target = {
    transport: app.transport,
    describe: () => app.describe(),
    status: async () => {
      const status = await app.status();
      hooks.onStatus?.();
      return status;
    },
    stop: async () => {
      stops += 1;
      await hooks.beforeStop?.(s);
      const stopped = await app.stop();
      await hooks.afterStop?.(s);
      return stopped;
    },
    start: () => app.start(),
    waitReady: () => app.waitReady(),
    stopEvidence: () => app.stopEvidence(),
    ...hooks.target,
  };
  const base = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
  const s: Scene = {
    h,
    bucket,
    base,
    stops: () => stops,
    run: (args, extra = {}) =>
      h.run(args, { targets: { fake: () => target }, poll: { delayMs: 1, attempts: 10 }, ...extra }),
    newest: async () => {
      const newest = (await listGenerations(inner, PREFIXES.replica)).at(-1);
      return {
        name: newest?.name ?? "",
        snapshot: newest?.snapshot?.key ?? "",
        segments: (newest?.segments ?? []).map((info) => info.key),
      };
    },
    titles: () => h.app.rows("pages").map((row) => String(Reflect.get(Object(row), "title"))),
  };
  const now = Date.now;
  let frozen: number | null = base;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => frozen ?? now());
  try {
    await app.start();
    await app.seed();
    frozen = base + 10_000;
    page(h, "News");
    await app.sync();
    frozen = base + 20_000;
    page(h, "Late");
    await app.sync();
    frozen = null;
    await work(s);
  } finally {
    clock.mockRestore();
    await h.dispose();
  }
}

const accept = (h: Harness, ...ids: string[]): string[] => [
  "--yes",
  "--answers",
  h.answers(Object.fromEntries(ids.map((id) => [id, "accept"]))),
];

function expectUntouched(s: Scene, refused: RunOutcome, writes: number, code = 1): void {
  expect(s.stops()).toBe(0);
  expect(refused.code).toBe(code);
  expect(refused.stderr).toContain("; nothing was stopped or changed\n");
  expect(s.h.app.starts).toBe(1);
  expect(s.titles()).toContain("Late");
  expect(s.bucket.writes.slice(writes).filter((write) => write.key.startsWith(PREFIXES.replica))).toEqual([]);
}

describe("a restore over a running app", { timeout: 30_000 }, () => {
  for (const [label, damage] of [
    [
      "a damaged segment",
      (s: Scene, found: { segments: string[] }) => s.bucket.tamper(found.segments[0] ?? "", NO_FRAMES),
    ],
    ["a damaged snapshot", (s: Scene, found: { snapshot: string }) => s.bucket.tamper(found.snapshot, NO_FRAMES)],
    [
      "a missing segment",
      (s: Scene, found: { segments: string[] }) => void s.bucket.objects.delete(found.segments[0] ?? ""),
    ],
  ] as const) {
    it(`leaves the app running when ${label} keeps the chosen state from being rebuilt`, async () => {
      await scene("point-unreadable", async (s) => {
        const found = await s.newest();
        damage(s, found);
        const writes = s.bucket.writes.length;
        for (const chosen of [
          ["--at", iso(s.base + 15_000)],
          ["--generation", found.name],
        ])
          expectUntouched(
            s,
            await s.run(["restore", ...chosen, ...accept(s.h, "access-changes", "unreadable-current")]),
            writes,
          );
      });
    });
  }

  it("leaves the app running when the replica is not signed with app.replicaSigningKey", async () => {
    await scene("point-unsigned", async (s) => {
      s.h.editEnvironments((file) =>
        Reflect.set(Object(file.environments.prod?.app), "replicaSigningKey", { env: "REPLICA_SIGNING_KEY" }),
      );
      const env = {
        OPS_ACCESS_KEY: SECRETS.accessKeyId,
        OPS_SECRET_KEY: SECRETS.secretAccessKey,
        REPLICA_SIGNING_KEY: "a-signing-key-of-at-least-thirty-two-characters",
      };
      const writes = s.bucket.writes.length;
      const refused = await s.run(
        ["restore", "--at", iso(s.base + 15_000), ...accept(s.h, "access-changes", "unreadable-current")],
        { env },
      );
      expectUntouched(s, refused, writes);
      expect(refused.stderr).toContain("carries no signature");
    });
  });

  it("leaves the app running when the store fails while the chosen state is rebuilt", async () => {
    let failing = false;
    const store = (inner: ObjectStore): ObjectStore => ({
      ...inner,
      get: (key) =>
        failing && key.endsWith(".wal")
          ? Promise.reject(new StoreError(`read ${key}`, new Error("socket closed")))
          : inner.get(key),
    });
    await scene(
      "point-store-fails",
      async (s) => {
        const writes = s.bucket.writes.length;
        failing = true;
        const refused = await s.run(["restore", "--at", iso(s.base + 15_000), ...accept(s.h, "access-changes")]);
        failing = false;
        expectUntouched(s, refused, writes);
        expect(refused.stderr).toContain("socket closed");
      },
      { store },
    );
  });

  for (const kind of ["--at", "--backup"] as const) {
    it(`asks unreadable-current before the stop, once, when ${kind} meets a replica the app could not start from again`, async () => {
      await scene("current-unreadable", async (s) => {
        const chosen =
          kind === "--at"
            ? ["--at", iso(s.base + 15_000)]
            : ["--backup", String((await s.run(["backup", "create", "--json"])).json.id)];
        page(s.h, "Unsaved");
        await s.h.app.sync();
        s.bucket.tamper((await s.newest()).segments.at(-1) ?? "", NO_FRAMES);
        const writes = s.bucket.writes.length;
        const refused = await s.run(["restore", ...chosen, ...accept(s.h, "access-changes")]);
        expectUntouched(s, refused, writes);
        expect(refused.stderr).toContain(UNREADABLE);
        expect(refused.stderr).toContain(NEW_SNAPSHOT);
        expect(refused.stderr).toContain('"unreadable-current" needs an answer');

        const asked: string[] = [];
        const restored = await s.run(["restore", ...chosen], {
          prompt: async (question) => {
            asked.push(`${s.stops()} ${/\((\S+)\): $/.exec(question)?.[1] ?? ""}`);
            return "accept";
          },
        });
        expect(asked).toEqual(["0 unreadable-current", "0 access-changes", "0 confirm"]);
        expect(restored.code).toBe(0);
        expect(s.titles()).toContain("News");
        expect(s.titles()).not.toContain("Unsaved");
      });
    });
  }

  for (const [label, hooks, code, reason] of [
    [
      "this machine's clock is off the store's",
      { clock: () => Date.now() - 120_000 },
      1,
      "s off the store's (limit 30 s)",
    ],
    [
      "the target takes neither a generation nor a database file",
      { target: { transport: "file" } },
      2,
      "can take neither a promoted generation nor a database file",
    ],
  ] as const) {
    it(`leaves the app running when ${label}`, async () => {
      await scene(
        "no-way-in",
        async (s) => {
          const backup = String((await s.run(["backup", "create", "--json"])).json.id);
          const writes = s.bucket.writes.length;
          for (const chosen of [
            ["--at", iso(s.base + 15_000)],
            ["--backup", backup],
          ]) {
            const refused = await s.run(["restore", ...chosen, ...accept(s.h, "access-changes")]);
            expect(refused.stderr).toContain(reason);
            expectUntouched(s, refused, writes, code);
          }
        },
        hooks,
      );
    });
  }

  it("asks nothing after the stop when the replica cannot be read and the stop leaves it unsealed", async () => {
    await scene(
      "killed-unreadable",
      async (s) => {
        s.bucket.tamper((await s.newest()).segments.at(-1) ?? "", NO_FRAMES);
        const restored = await s.run([
          "restore",
          "--at",
          iso(s.base + 15_000),
          ...accept(s.h, "access-changes", "unreadable-current"),
        ]);
        expect(restored.code).toBe(0);
        expect(restored.stderr).not.toContain("the current database cannot be read");
        expect(s.titles()).toContain("News");
      },
      { beforeStop: async (s) => s.h.app.kill() },
    );
  });

  it("names no running app when none of its instances runs, and asks once the target is stopped", async () => {
    let stopped = false;
    await scene(
      "refused-start",
      async (s) => {
        s.bucket.tamper((await s.newest()).segments.at(-1) ?? "", NO_FRAMES);
        const refused = await s.run(["restore", "--at", iso(s.base + 15_000), ...accept(s.h, "access-changes")]);
        expect(refused.code).toBe(1);
        expect(s.stops()).toBe(1);
        expect(refused.stderr).toContain("the current database cannot be read: ");
        expect(refused.stderr).not.toContain("the running app");
      },
      {
        target: { status: async () => ({ state: stopped ? "stopped" : "started", instances: 0 }) },
        afterStop: async () => {
          stopped = true;
        },
      },
    );
  });

  it("restores the confirmed state when the replica changed at the stop and the app could not start from it again", async () => {
    let before = 0;
    await scene(
      "changed-unreadable",
      async (s) => {
        before = (await s.newest()).segments.length;
        const restored = await s.run([
          "restore",
          "--at",
          iso(s.base + 25_000),
          ...accept(s.h, "access-changes", "unreadable-current"),
        ]);
        expect(restored.stderr).toContain("so the restore takes the one rebuilt before it, which ends at ");
        expect(restored.stderr).toContain(": the replica changed while the app stopped: ");
        expect(restored.code).toBe(0);
        expect(s.titles()).toEqual(expect.arrayContaining(["News", "Late"]));
      },
      {
        beforeStop: async (s) => {
          page(s.h, "Last");
          await s.h.app.sync();
          page(s.h, "Very last");
        },
        afterStop: async (s) => void s.bucket.objects.delete((await s.newest()).segments[before] ?? ""),
      },
    );
  });

  it("restores what the app saved between the first rebuild and its stop with --generation", async () => {
    await scene(
      "saved-before-stop",
      async (s) => {
        const restored = await s.run([
          "restore",
          "--generation",
          (await s.newest()).name,
          ...accept(s.h, "access-changes"),
        ]);
        expect(restored.code).toBe(0);
        expect(s.stops()).toBe(1);
        expect(s.titles()).toEqual(expect.arrayContaining(["News", "Late", "Last"]));
      },
      { beforeStop: async (s) => page(s.h, "Last") },
    );
  });

  it("restores the state rebuilt before the stop when what the app wrote since cannot be rebuilt, and says where it ends", async () => {
    let before = 0;
    await scene(
      "damaged-at-stop",
      async (s) => {
        const found = await s.newest();
        before = found.segments.length;
        const restored = await s.run([
          "restore",
          "--generation",
          found.name,
          "--json",
          ...accept(s.h, "access-changes", "unreadable-current"),
        ]);
        const lost = `the chosen state could not be rebuilt again after the stop, so the restore takes the one rebuilt before it, which ends at ${iso(s.base + 20_000)} and lacks what the app saved after that: `;
        expect(restored.stderr).toContain(lost);
        expect(restored.json.ok).toBe(true);
        expect(JSON.stringify(restored.json.warnings)).toContain(lost);
        expect(restored.code).toBe(0);
        expect(s.titles()).toEqual(expect.arrayContaining(["News", "Late"]));
        expect(s.titles()).not.toContain("Last");
      },
      {
        beforeStop: async (s) => page(s.h, "Last"),
        afterStop: async (s) => {
          for (const key of (await s.newest()).segments.slice(before)) s.bucket.tamper(key, NO_FRAMES);
        },
      },
    );
  });

  it.each([[["--json"]], [[]]])(
    "claims no loss when the app removed the chosen earlier generation before it stopped (%j)",
    async (json) => {
      let chosen = "";
      await scene(
        "removed-at-stop",
        async (s) => {
          chosen = (await s.newest()).name;
          await s.h.app.stop();
          await s.h.app.start();
          page(s.h, "Last");
          await s.h.app.sync();
          const restored = await s.run(["restore", "--generation", chosen, ...json, ...accept(s.h, "access-changes")]);
          expect(restored.code).toBe(0);
          expect([...s.bucket.objects.keys()].filter((key) => key.includes(`/${chosen}/`))).toEqual([]);
          if (json.length === 0)
            expect(restored.stdout).toContain(
              "; the restore takes the state rebuilt from it before, which is complete: the app had begun a later generation",
            );
          expect(restored.stderr).not.toContain("lacks what the app saved");
          expect(JSON.stringify(restored.json)).not.toContain("after the stop");
          expect(s.titles()).toContain("Late");
          expect(s.titles()).not.toContain("Last");
        },
        {
          beforeStop: async (s) => {
            for (const key of [...s.bucket.objects.keys()].filter((name) => name.includes(`/${chosen}/`)))
              s.bucket.objects.delete(key);
          },
        },
      );
    },
  );

  for (const kind of ["--at", "--generation", "--backup"] as const) {
    for (const [moment, trigger] of [
      ["the replica is read", /\.wal$/],
      ["its start is written to the journal", /-restore-started\.json$/],
      ["the state of the app is read last", null],
    ] as const) {
      it(`leaves the app running when a signal arrives while ${moment} for ${kind}`, async () => {
        const signals = new EventEmitter();
        let armed = false;
        let begun = false;
        const at = (key: string): void => {
          if (key.endsWith("-restore-started.json")) begun = true;
          if (armed && trigger?.test(key) === true) signals.emit("SIGINT");
        };
        await scene(
          "cancelled-before-stop",
          async (s) => {
            const backup = String((await s.run(["backup", "create", "--json"])).json.id);
            const chosen = {
              "--at": iso(s.base + 15_000),
              "--generation": (await s.newest()).name,
              "--backup": backup,
            }[kind];
            const writes = s.bucket.writes.length;
            armed = true;
            const cancelled = await s.run(["restore", kind, chosen, ...accept(s.h, "access-changes")], { signals });
            armed = false;
            expectUntouched(s, cancelled, writes);
            expect(cancelled.stderr).toContain("interrupted by SIGINT; nothing was stopped or changed\n");
          },
          {
            onStatus: () => {
              if (armed && begun && trigger === null) signals.emit("SIGINT");
            },
            store: (inner) => ({
              ...inner,
              get: async (key) => {
                const data = await inner.get(key);
                at(key);
                return data;
              },
              put: async (key, data, options) => {
                await inner.put(key, data, options);
                at(key);
              },
            }),
          },
        );
      });
    }

    it(`says that nothing was stopped when ${kind} lacks the last answer or its journal entry`, async () => {
      let failing = false;
      await scene(
        "refused-last",
        async (s) => {
          const backup = String((await s.run(["backup", "create", "--json"])).json.id);
          const chosen = { "--at": iso(s.base + 15_000), "--generation": (await s.newest()).name, "--backup": backup }[
            kind
          ];
          const writes = s.bucket.writes.length;
          const unanswered = await s.run(["restore", kind, chosen]);
          expect(unanswered.stderr).toContain('"confirm" needs an answer');
          expectUntouched(s, unanswered, writes);
          failing = true;
          const unrecorded = await s.run(["restore", kind, chosen, ...accept(s.h, "access-changes")]);
          failing = false;
          expect(unrecorded.stderr).toContain("no entry today");
          expectUntouched(s, unrecorded, writes);
        },
        {
          store: (inner) => ({
            ...inner,
            put: (key, data, options) =>
              failing && key.endsWith("-restore-started.json")
                ? Promise.reject(new StoreError(`write ${key}`, new Error("no entry today")))
                : inner.put(key, data, options),
          }),
        },
      );
    });
  }

  it("names the restore as the way out when it fails after an accepted stop over an unreadable replica", async () => {
    const signals = new EventEmitter();
    let cancel = true;
    await scene(
      "cancelled-unreadable",
      async (s) => {
        s.bucket.tamper((await s.newest()).segments.at(-1) ?? "", NO_FRAMES);
        const args = ["restore", "--at", iso(s.base + 15_000), ...accept(s.h, "access-changes", "unreadable-current")];
        const cancelled = await s.run(args, { signals });
        cancel = false;
        expect(cancelled.code).toBe(1);
        expect(s.stops()).toBe(1);
        expect(cancelled.stderr).toContain("starting the app again failed: ");
        expect(cancelled.stderr).toContain(
          "; the app may be down\nhint: run the same restore again: it brings back the chosen state without the replica that cannot be read\n",
        );
        const again = await s.run(args);
        expect(again.code).toBe(0);
        expect(s.titles()).toContain("News");
      },
      {
        afterStop: async () => {
          if (cancel) signals.emit("SIGINT");
        },
      },
    );
  });
});
