import type * as NodeFs from "node:fs";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceLock } from "@michaelthielemann/kestrel/instanceLock";
import { acquireInstanceLock } from "./instance-lock.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const reads = vi.hoisted(() => ({ outOfDescriptors: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (reads.outOfDescriptors) throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      return actual.readFileSync(...args);
    },
  };
});

let dir: string;
let file: string;
const held: InstanceLock[] = [];

function take(): InstanceLock {
  const lock = acquireInstanceLock(file, { module: "store/sqlite" });
  held.push(lock);
  return lock;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  dir = realpathSync(tempDir("kestrel-instance-lock-"));
  file = join(dir, "app.db");
});

afterEach(() => {
  reads.outOfDescriptors = false;
  for (const lock of held.splice(0)) lock.release();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe("an instance lock of a process that is out of file descriptors", () => {
  it("stays held, says how to fix it, and is healthy again once the record reads", () => {
    const lock = take();
    reads.outOfDescriptors = true;
    vi.advanceTimersByTime(60_000);

    const health = lock.health();
    expect(health.ok).toBe(true);
    expect(health.ok ? health.note : "").toContain("EMFILE");
    expect(health.ok ? health.note : "").toContain("ulimit -n");

    reads.outOfDescriptors = false;
    vi.advanceTimersByTime(5_000);
    expect(lock.health()).toEqual({ ok: true });
  });

  it("refuses a start that cannot read the heartbeat file of Kestrel 6", () => {
    writeFileSync(`${file}.instance`, "{}");
    reads.outOfDescriptors = true;

    expect(() => take()).toThrow(/cannot be read \(EMFILE/);
  });
});
