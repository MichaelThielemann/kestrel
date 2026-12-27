import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot, checkBoot, type Kestrel } from "./boot.ts";
import { defineModule, type ModuleDefinition } from "./defineModule.ts";
import { silentLogger } from "./logger.ts";

afterEach(() => {
  vi.useRealTimers();
});

interface Work {
  finish(changed?: readonly string[]): void;
  fail(cause: unknown): void;
  done: Promise<readonly string[]>;
}

function work(): Work {
  let finish: Work["finish"] = () => undefined;
  let fail: Work["fail"] = () => undefined;
  const done = new Promise<readonly string[]>((resolve, reject) => {
    finish = (changed = []) => resolve(changed);
    fail = reject;
  });
  return { finish, fail, done };
}

const converting = (own: Work, name = "convert/a", torndown: string[] = []): ModuleDefinition =>
  defineModule({
    name,
    provides: [],
    requires: [],
    configSchema: z.object({}),
    setup: async () => own,
    settled: (instance) => instance.done,
    teardown: () => void torndown.push(name),
  });

const booting = (
  modules: Record<string, ModuleDefinition>,
  localStart: boolean,
  warn: (message: string) => void = () => undefined,
): Promise<Kestrel> =>
  boot({
    config: { modules: Object.keys(modules).map((use) => ({ use })), triggers: [], http: null },
    modules,
    pipelines: [],
    localStart,
    logger: { ...silentLogger, warn },
  });

const settledWithin = async (promise: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => setImmediate(() => setImmediate(() => resolve(false)))),
  ]);

describe("the work a module goes on with beside the running server", () => {
  it("is waited for by a local start, module by module", async () => {
    const [a, b] = [work(), work()];
    const kestrel = booting({ a: converting(a), b: converting(b, "convert/b") }, true);
    expect(await settledWithin(kestrel)).toBe(false);
    a.finish();
    expect(await settledWithin(kestrel)).toBe(false);
    b.finish();
    await (await kestrel).stop();
  });

  it("does not hold up any other start", async () => {
    const kestrel = await booting({ a: converting(work()) }, false);
    expect(kestrel.localStart).toBe(false);
    await kestrel.stop();
  });

  it("ends a local start that it fails with the module and the cause, and tears the modules down", async () => {
    const own = work();
    const torndown: string[] = [];
    const kestrel = booting({ a: converting(own, "convert/a", torndown) }, true);
    own.fail(new Error("entry 17 could not be converted"));
    await expect(kestrel).rejects.toMatchObject({
      code: "settle-failed",
      module: "convert/a",
      message:
        "[convert/a] its work on the stored data failed, so this copy does not hold the result: entry 17 could not be converted",
    });
    expect(torndown).toEqual(["convert/a"]);
  });

  it("is named in a warning once a local start has waited for some seconds", async () => {
    vi.useFakeTimers();
    const own = work();
    const warnings: string[] = [];
    const kestrel = booting({ a: converting(own) }, true, (message) => void warnings.push(message));
    await vi.advanceTimersByTimeAsync(4000);
    expect(warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(warnings).toEqual([
      "local start: convert/a still works on the stored data, and the start is ready only once that is done",
    ]);
    own.finish();
    await (await kestrel).stop();
  });

  it("is not waited for by a check of the boot", async () => {
    const checked = await checkBoot(
      {
        config: { modules: [{ use: "a" }], triggers: [], http: null },
        modules: { a: converting(work()) },
        pipelines: [],
        logger: silentLogger,
        localStart: true,
      },
      { setup: "all" },
    );
    expect(checked.errors).toEqual([]);
  });
});
