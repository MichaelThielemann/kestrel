import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createHarness, type Harness } from "./harness.fixture.ts";
import { OpsError } from "./errors.ts";
import { Interrupt } from "./interrupt.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const SRC = dirname(fileURLToPath(import.meta.url));

function signalAfterStop(h: Harness, emit: () => void): void {
  const stop = h.app.stop.bind(h.app);
  h.app.stop = async () => {
    const stopped = await stop();
    emit();
    return stopped;
  };
}

async function cleanState(h: Harness): Promise<void> {
  const report = await h.run(["status", "--json"]);
  expect(report.json.locks).toEqual([]);
  expect(report.json.openRuns).toEqual([]);
}

describe("SIGINT and SIGTERM", () => {
  it("are known to a step that failed shortly before they reach the process, and end it once", async () => {
    const interrupt = new Interrupt();
    expect(await interrupt.arrived()).toBeNull();
    const failed = interrupt.arrived();
    await new Promise((done) => setTimeout(done, 20));
    interrupt.receive("SIGINT");
    expect(await failed).toMatchObject({ name: "Interrupted", signal: "SIGINT" });
    expect(await interrupt.arrived()).toBeNull();
    expect(() => interrupt.check()).not.toThrow();
  });

  it("start a frozen app again, release the lock and end the journal when they arrive after the stop", async () => {
    const signals = new EventEmitter();
    const h = createHarness({ store: memoryStore(new MemoryBucket("interrupt-freeze")) });
    try {
      await h.app.start();
      await h.app.seed();
      signalAfterStop(h, () => signals.emit("SIGINT"));
      const frozen = await h.run(["backup", "create", "--freeze", "--json"], { signals });
      expect(frozen.code).toBe(1);
      expect(frozen.stderr).toContain("interrupted by SIGINT");
      expect(frozen.json).toMatchObject({ schema: "kestrel-ops/error@1", message: "interrupted by SIGINT" });
      expect((await h.app.status()).state).toBe("started");
      expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(0);
      await cleanState(h);
    } finally {
      await h.dispose();
    }
  });

  it("start the app again unchanged when they arrive during a restore before it changed the store", async () => {
    const signals = new EventEmitter();
    const h = createHarness({ store: memoryStore(new MemoryBucket("interrupt-restore")) });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      h.app.run(`UPDATE pages SET "body" = 'kept' WHERE "id" = 'home'`);
      await h.app.sync();
      signalAfterStop(h, () => signals.emit("SIGTERM"));
      const restored = await h.run(
        [
          "restore",
          "--backup",
          String(backup.json.id),
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept" }),
        ],
        { signals },
      );
      expect(restored.code).toBe(1);
      expect(restored.stderr).toContain("interrupted by SIGTERM");
      expect((await h.app.status()).state).toBe("started");
      expect(h.app.rows("pages")).toContainEqual({ id: "home", title: "Home", body: "kept" });
      await cleanState(h);
    } finally {
      await h.dispose();
    }
  });

  it("end a pending question and leave the app running", async () => {
    const signals = new EventEmitter();
    const h = createHarness({ store: memoryStore(new MemoryBucket("interrupt-prompt")) });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      const restored = await h.run(["restore", "--backup", String(backup.json.id)], {
        signals,
        prompt: () => {
          signals.emit("SIGINT");
          return new Promise<string>(() => undefined);
        },
      });
      expect(restored.code).toBe(1);
      expect(restored.stderr).toContain("interrupted by SIGINT");
      expect((await h.app.status()).state).toBe("started");
      await cleanState(h);
    } finally {
      await h.dispose();
    }
  });

  it("start the app again when a real SIGINT reaches the process during a frozen backup", async () => {
    const dir = tempDir("kestrel-ops-signal-");
    try {
      const url = (file: string): string => pathToFileURL(join(SRC, file)).href;
      const script = join(dir, "child.mjs");
      writeFileSync(
        script,
        `const { createHarness } = await import(${JSON.stringify(url("harness.fixture.ts"))});
const { MemoryBucket, memoryStore } = await import(${JSON.stringify(url("memoryStore.ts"))});
const h = createHarness({ store: memoryStore(new MemoryBucket("child")) });
await h.app.start();
await h.app.seed();
const stop = h.app.stop.bind(h.app);
h.app.stop = async () => {
  const stopped = await stop();
  process.kill(process.pid, "SIGINT");
  await new Promise((done) => setTimeout(done, 50));
  return stopped;
};
const frozen = await h.run(["backup", "create", "--freeze"]);
h.app.stop = stop;
const status = await h.run(["status", "--json"]);
const state = (await h.app.status()).state;
process.stdout.write(JSON.stringify({ code: frozen.code, stderr: frozen.stderr, state, locks: status.json.locks, openRuns: status.json.openRuns }));
await h.dispose();
`,
      );
      const result = await new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>(
        (done) => {
          const child = execFile(
            process.execPath,
            ["--disable-warning=ExperimentalWarning", script],
            { cwd: dir, timeout: 60_000 },
            (_error, stdout, stderr) => done({ code: child.exitCode, signal: child.signalCode, stdout, stderr }),
          );
        },
      );
      expect(result.signal, result.stderr).toBeNull();
      expect(result.code, result.stderr).toBe(0);
      const report = boundaryCast<Record<string, unknown>>(JSON.parse(result.stdout), "json");
      expect(report).toMatchObject({ code: 1, state: "started", locks: [], openRuns: [] });
      expect(String(report.stderr)).toContain("interrupted by SIGINT");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});

function armedAfter(
  inner: ReturnType<typeof memoryStore>,
  trigger: RegExp,
  onTrigger: () => void,
): ReturnType<typeof memoryStore> {
  return {
    ...inner,
    put: async (key, data, options) => {
      await inner.put(key, data, options);
      if (trigger.test(key)) onTrigger();
    },
  };
}

describe("a restore that stops after its pre-restore backup and before it wrote to the app's store", () => {
  const scenario = async (name: string, arm: (h: Harness, signals: EventEmitter) => () => void) => {
    const signals = new EventEmitter();
    let fire = (): void => undefined;
    const h = createHarness({
      store: armedAfter(
        memoryStore(new MemoryBucket(name)),
        /-pre-restore-[0-9a-f]{4}\/manifest\.json$|-backup-done\.json$/,
        () => fire(),
      ),
    });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      h.app.run(`UPDATE pages SET "body" = 'kept' WHERE "id" = 'home'`);
      await h.app.sync();
      let seen = 0;
      const fireOnce = arm(h, signals);
      fire = () => {
        seen += 1;
        if (seen === 2) fireOnce();
      };
      const restored = await h.run(
        [
          "restore",
          "--backup",
          String(backup.json.id),
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept" }),
        ],
        { signals },
      );
      expect(restored.code).toBe(1);
      expect(restored.stderr).not.toContain("stays stopped");
      expect(restored.stderr).toContain("the restore stopped before it changed the store");
      expect((await h.app.status()).state).toBe("started");
      expect(h.app.rows("pages")).toContainEqual({ id: "home", title: "Home", body: "kept" });
    } finally {
      await h.dispose();
    }
  };

  it("starts the app again on a signal and says the store is unchanged", async () => {
    await scenario("interrupt-after-safety", (_h, signals) => () => signals.emit("SIGINT"));
  });

  it("starts the app again when listing the originals fails and says the store is unchanged", async () => {
    await scenario("list-fails-after-safety", (h) => () => {
      const list = h.store.list.bind(h.store);
      h.store.list = async (prefix) => {
        h.store.list = list;
        throw new Error(`connection reset listing ${prefix}`);
      };
    });
  });
});

describe("Ctrl-C that ends the program of the platform a step of backup or restore runs", () => {
  const ENDED = "cf curl ended by SIGINT";
  const unchanged = ({ app }: Harness) => ({
    status: app.status.bind(app),
    describe: app.describe.bind(app),
    stop: app.stop.bind(app),
    start: app.start.bind(app),
    waitReady: app.waitReady.bind(app),
  });
  const outcome = async (
    name: string,
    method: "status" | "describe" | "stop" | "start" | "waitReady",
    nth: number,
    args: (h: Harness, backupId: string) => string[],
  ): Promise<{ stderr: string; state: string; fired: boolean }> => {
    const signals = new EventEmitter();
    const h = createHarness({ store: memoryStore(new MemoryBucket(name)) });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      const command = args(h, String(backup.json.id));
      let left = nth;
      const ending = (call: () => Promise<unknown>) => async (): Promise<unknown> => {
        left -= 1;
        if (left !== 0) return call();
        signals.emit("SIGINT");
        throw new OpsError(ENDED, 1, "target");
      };
      const real = unchanged(h);
      Object.assign(h.app, { [method]: ending(real[method]) });
      const { code, stderr } = await h.run(command, { signals });
      Object.assign(h.app, real);
      expect(code === 0, stderr).toBe(left > 0);
      return { stderr, state: (await h.app.status()).state, fired: left <= 0 };
    } finally {
      await h.dispose();
    }
  };
  const commands: Record<string, (h: Harness, backupId: string) => string[]> = {
    "backup create": () => ["backup", "create"],
    "backup create --freeze": () => ["backup", "create", "--freeze"],
    restore: (h, backupId) => [
      "restore",
      "--backup",
      backupId,
      "--yes",
      "--answers",
      h.answers({ "access-changes": "accept" }),
    ],
    "restore --at": (h) => [
      "restore",
      "--at",
      new Date().toISOString(),
      "--yes",
      "--answers",
      h.answers({ "access-changes": "accept" }),
    ],
  };

  for (const [name, args] of Object.entries(commands)) {
    it(`is the cause ${name} names, with the failure of the program as a warning`, async () => {
      let calls = 0;
      for (const method of ["status", "describe", "stop", "start", "waitReady"] as const) {
        for (let nth = 1; ; nth++) {
          const { stderr, state, fired } = await outcome(
            `ctrl-c-${name.replaceAll(" ", "-")}-${method}-${nth}`,
            method,
            nth,
            args,
          );
          if (!fired) break;
          calls += 1;
          const place = `${method} ${nth}: ${stderr}`;
          expect(stderr, place).toMatch(/^error: .*interrupted by SIGINT/m);
          expect(
            stderr.split("\n").filter((line) => line.includes(ENDED)),
            place,
          ).toEqual([`warning: the running step failed after the signal: ${ENDED}`]);
          expect(stderr, place).not.toMatch(/cannot be read|--no-safety-backup/);
          if (method !== "start") expect(state, place).toBe("started");
        }
      }
      expect(calls).toBeGreaterThan(0);
    });
  }

  const failingBackup = async (name: string, arm: (h: Harness, signal: () => never) => void): Promise<string> => {
    const signals = new EventEmitter();
    const h = createHarness({ store: memoryStore(new MemoryBucket(name)) });
    const real = unchanged(h);
    try {
      await h.app.start();
      await h.app.seed();
      arm(h, () => {
        signals.emit("SIGINT");
        throw new OpsError(ENDED, 1, "target");
      });
      const { code, stderr } = await h.run(["backup", "create", "--freeze"], { signals });
      expect(code).toBe(1);
      return stderr;
    } finally {
      Object.assign(h.app, real);
      await h.dispose();
    }
  };

  for (const step of ["stop", "describe"] as const) {
    it(`stays the cause when it ended the ${step === "stop" ? "stop" : "backup after the stop"} and the app does not become ready again`, async () => {
      const stderr = await failingBackup(`ctrl-c-not-ready-${step}`, (h, signal) => {
        const stop = h.app.stop.bind(h.app);
        h.app.stop = async () => {
          const stopped = await stop();
          if (step === "stop") return signal();
          h.app.describe = async () => signal();
          return stopped;
        };
        h.app.waitReady = async () => false;
      });
      expect(stderr).toContain(`warning: the running step failed after the signal: ${ENDED}\n`);
      expect(stderr).toContain("error: starting the app again failed: the app did not become ready within 1 s: ");
      expect(stderr).toContain("error: interrupted by SIGINT\n");
    });
  }

  it("does not hide an earlier failure when it ends the start after it", async () => {
    const stderr = await failingBackup("ctrl-c-restart", (h, signal) => {
      const put = h.store.put.bind(h.store);
      h.store.put = async (key, data, options) => {
        if (key.endsWith("/db.sqlite")) throw new Error("the connection was reset");
        return put(key, data, options);
      };
      h.app.start = async () => signal();
    });
    expect(stderr).toContain("error: starting the app again failed: interrupted by SIGINT; the app may be down");
    expect(stderr).toMatch(/^error: .*the connection was reset/m);
    expect(stderr).not.toContain("error: interrupted by SIGINT");
  });
});
