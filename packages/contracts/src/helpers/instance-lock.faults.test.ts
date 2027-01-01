import type * as NodeFs from "node:fs";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import type { InstanceLock } from "@michaelthielemann/kestrel/instanceLock";
import { acquireInstanceLock } from "./instance-lock.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const fault = vi.hoisted((): { call: string | undefined; code: string; suffix: string; skip: number } => ({
  call: undefined,
  code: "",
  suffix: "",
  skip: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  function check(call: string, path: unknown): void {
    if (fault.call !== call || !String(path).endsWith(fault.suffix) || fault.skip-- > 0) return;
    throw Object.assign(new Error(`${fault.code}: injected`), { code: fault.code });
  }
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      check("readFileSync", args[0]);
      return actual.readFileSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      check("writeFileSync", args[0]);
      actual.writeFileSync(...args);
    },
    statSync: (path: string) => {
      check("statSync", path);
      return actual.statSync(path);
    },
  };
});

function inject(call: string, code: string, suffix = "", skip = 0): void {
  Object.assign(fault, { call, code, suffix, skip });
}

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
  fault.call = undefined;
  for (const lock of held.splice(0)) lock.release();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe("an instance lock of a process that is out of file descriptors", () => {
  it("stays held, says how to fix it, and is healthy again once the record reads", () => {
    const lock = take();
    inject("readFileSync", "EMFILE");
    vi.advanceTimersByTime(60_000);

    const health = lock.health();
    expect(health.ok).toBe(true);
    expect(health.ok ? health.note : "").toContain("EMFILE");
    expect(health.ok ? health.note : "").toContain("ulimit -n");

    fault.call = undefined;
    vi.advanceTimersByTime(5_000);
    expect(lock.health()).toEqual({ ok: true });
  });

  it("refuses a start that cannot read the heartbeat file of Kestrel 6", () => {
    writeFileSync(`${file}.instance`, "{}");
    inject("readFileSync", "EMFILE");

    expect(() => take()).toThrow(/cannot be read \(EMFILE/);
  });
});

describe("a start whose instance lock meets a file system error", () => {
  function refusal(): string {
    try {
      take();
    } catch (err) {
      expect(err).toMatchObject({ code: "instance-locked", module: "store/sqlite" });
      return err instanceof KestrelBootError ? err.reason : "";
    }
    throw new Error("expected a refusal");
  }

  it.each([
    ["before it is opened", 0],
    ["once it is open", 1],
    ["once it is locked", 2],
  ])("refuses when the lock file cannot be examined %s, and keeps no lock", (_when, skip) => {
    inject("statSync", "EIO", ".instance-lock", skip);
    const reason = refusal();
    expect(reason).toContain(`${file}.instance-lock cannot be read (EIO`);
    expect(reason).toContain(`Check ${file}.instance-lock`);

    fault.call = undefined;
    expect(take().health()).toEqual({ ok: true });
  });

  it("advises a higher limit of open files when the holder record cannot be written for lack of them", () => {
    inject("writeFileSync", "EMFILE", ".instance-lock.info");
    const reason = refusal();
    expect(reason).toContain("cannot be written (EMFILE");
    expect(reason).toContain("ulimit -n");
    expect(reason).not.toContain("write access");
  });
});
