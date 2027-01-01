import { Server } from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot, type Kestrel } from "./boot.ts";
import { boundaryCast } from "./cast.ts";
import type { Context } from "./context.ts";
import { defineModule, type TeardownOptions } from "./defineModule.ts";
import { definePipeline } from "./definePipeline.ts";
import { silentLogger } from "./logger.ts";

const booted: Kestrel[] = [];
const occupied: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const kestrel of booted.splice(0)) await kestrel.stop().catch(() => {});
  for (const server of occupied.splice(0)) await new Promise((resolve) => server.close(resolve));
});

async function instance(options: { teardownMs?: number; port?: number } = {}) {
  const seen = { started: 0, finished: 0 };
  const sealing = defineModule({
    name: "sealing/slow",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return {};
    },
    async teardown() {
      seen.started++;
      await new Promise((resolve) => setTimeout(resolve, options.teardownMs ?? 0));
      seen.finished++;
    },
  });
  const kestrel = await boot({
    config: {
      modules: [{ use: "./sealing", config: {} }],
      triggers: [],
      http: options.port === undefined ? null : { port: options.port },
    },
    modules: { "./sealing": sealing },
    pipelines: [],
    logger: silentLogger,
  });
  booted.push(kestrel);
  return { kestrel, seen };
}

async function quiescingThrough(quiesce: (kestrel: Kestrel) => void) {
  const seen = { quiesced: 0, errors: [] as string[] };
  const held: { kestrel?: Kestrel } = {};
  const calling = defineModule({
    name: "sealing/calling",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return {};
    },
    quiesce() {
      seen.quiesced++;
      if (held.kestrel && seen.quiesced < 5) quiesce(held.kestrel);
    },
  });
  const own = await boot({
    config: { modules: [{ use: "./calling", config: {} }], triggers: [], http: null },
    modules: { "./calling": calling },
    pipelines: [],
    logger: { ...silentLogger, error: (message: string) => seen.errors.push(message) },
  });
  held.kestrel = own;
  booted.push(own);
  return { kestrel: own, seen };
}

async function accepts(port: number): Promise<boolean> {
  return fetch(`http://127.0.0.1:${port}/health`).then(
    () => true,
    () => false,
  );
}

describe("stop() called more than once", () => {
  it("resolves every call only once the one teardown is done, with the same outcome", async () => {
    const { kestrel, seen } = await instance({ teardownMs: 100 });
    const first = kestrel.stop();
    await vi.waitFor(() => expect(seen.started).toBe(1));
    const second = await kestrel.stop({ timeoutMs: 5_000 });
    expect(seen.finished).toBe(1);
    expect(await first).toEqual({ drained: true });
    expect(second).toEqual({ drained: true });
    expect(await kestrel.stop()).toEqual({ drained: true });
    expect(seen.started).toBe(1);
  });

  it("gives a call during and after a failed shutdown the same failure", async () => {
    vi.spyOn(Server.prototype, "close").mockImplementation(function (this: Server, done?: (err?: Error) => void) {
      done?.(new Error("close boom"));
      return this;
    });
    const { kestrel, seen } = await instance({ port: 0, teardownMs: 50 });
    await kestrel.start();
    const first = expect(kestrel.stop()).rejects.toThrow("close boom");
    await expect(kestrel.stop()).rejects.toThrow("close boom");
    expect(seen.finished).toBe(1);
    await first;
    await expect(kestrel.stop()).rejects.toThrow("close boom");
  });
});

describe("stop() around start()", () => {
  it("waits for a start() under way and closes the listener it opens", async () => {
    const { kestrel, seen } = await instance({ port: 0 });
    const starting = kestrel.start();
    const stopping = kestrel.stop();
    const { http } = await starting;
    expect(await stopping).toEqual({ drained: true });
    expect(seen.finished).toBe(1);
    expect(await accepts(http?.port ?? 0)).toBe(false);
  });

  it("resolves after a start() that could not listen", async () => {
    const other = createServer();
    occupied.push(other);
    await new Promise<void>((resolve) => other.listen(0, "0.0.0.0", resolve));
    const { port } = boundaryCast<AddressInfo>(other.address(), "host");
    const { kestrel, seen } = await instance({ port });
    await expect(kestrel.start()).rejects.toMatchObject({ reason: expect.stringContaining("port in use") as unknown });
    expect(await kestrel.stop()).toEqual({ drained: true });
    expect(seen.finished).toBe(1);
  });
});

describe("start() once a shutdown began", () => {
  const refused = { code: "start-after-stop", reason: expect.stringContaining("boot() a new instance") as unknown };

  it("rejects while the modules are torn down and afterwards, and starts nothing", async () => {
    const listen = vi.spyOn(Server.prototype, "listen");
    const { kestrel, seen } = await instance({ port: 0, teardownMs: 50 });
    const stopping = kestrel.stop();
    await vi.waitFor(() => expect(seen.started).toBe(1));
    await expect(kestrel.start()).rejects.toMatchObject(refused);
    await stopping;
    await expect(kestrel.start()).rejects.toMatchObject(refused);
    expect(listen).not.toHaveBeenCalled();
  });
});

describe("stop() called from a module's quiesce", () => {
  it("does not run the shutdown a second time", async () => {
    const { kestrel, seen } = await quiescingThrough((own) => void own.stop());
    expect(await kestrel.stop()).toEqual({ drained: true });
    expect(seen).toEqual({ quiesced: 1, errors: [] });
  });
});

describe("what a module's teardown is told about the deadline", () => {
  async function recording(attach: () => void = () => {}, shutdownTimeoutMs?: number) {
    const told: Array<TeardownOptions | undefined> = [];
    const asking = defineModule({
      name: "sealing/asking",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return {};
      },
      attach,
      teardown(_instance, options) {
        told.push(options);
      },
    });
    const booting = boot({
      config: {
        modules: [{ use: "./asking", config: {} }],
        triggers: [],
        http: null,
        ...(shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs }),
      },
      modules: { "./asking": asking },
      pipelines: [],
      logger: silentLogger,
    });
    return { booting, told };
  }

  it("is what is left of the deadline of stop()", async () => {
    const { booting, told } = await recording(undefined, 5_000);
    await (await booting).stop({ timeoutMs: 20_000 });
    expect(told[0]?.timeoutMs).toBeGreaterThan(19_000);
    expect(told[0]?.timeoutMs).toBeLessThanOrEqual(20_000);
  });

  it("is what is left of shutdownTimeoutMs when stop() names none", async () => {
    const { booting, told } = await recording(undefined, 5_000);
    await (await booting).stop();
    expect(told[0]?.timeoutMs).toBeGreaterThan(4_000);
    expect(told[0]?.timeoutMs).toBeLessThanOrEqual(5_000);
  });

  it("is one second at least, and no more than a timer can wait for", async () => {
    const passed = await recording();
    await (await passed.booting).stop({ timeoutMs: 0 });
    expect(passed.told).toEqual([{ timeoutMs: 1_000 }]);
    const endless = await recording();
    await (await endless.booting).stop({ timeoutMs: 1e12 });
    expect(endless.told).toEqual([{ timeoutMs: 2_147_483_647 }]);
  });

  it("is nothing when a failed boot tears the module down", async () => {
    const { booting, told } = await recording(() => {
      throw new Error("no");
    });
    await expect(booting).rejects.toThrow("no");
    expect(told).toEqual([undefined]);
  });
});

describe("a run that starts after the last run ended, while stop() still waits for connections", () => {
  async function waiting() {
    const order: string[] = [];
    const held: { release: () => void } = { release: () => {} };
    const released = new Promise<void>((resolve) => {
      held.release = resolve;
    });
    const gated = defineModule({
      name: "gated/steps",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return {};
      },
      steps: () => ({
        wait: async (ctx: Context) => {
          await released;
          order.push("run ended");
          return { ok: true as const, value: ctx };
        },
        answer: async (ctx: Context) => ({ ok: true as const, value: ctx }),
      }),
      describe: () => ({
        wait: { summary: "waits", reads: [], writes: [] },
        answer: { summary: "answers", reads: [], writes: [] },
      }),
      teardown() {
        order.push("torn down");
      },
    });
    const kestrel = await boot({
      config: {
        modules: [{ use: "./gated", config: {} }],
        triggers: [{ http: "POST /notes", pipeline: "answer" }],
        http: { port: 0 },
      },
      modules: { "./gated": gated },
      pipelines: [
        definePipeline({ name: "late", steps: ["gated.wait"] }),
        definePipeline({ name: "answer", steps: ["gated.answer"] }),
      ],
      logger: silentLogger,
    });
    booted.push(kestrel);
    const { http } = await kestrel.start();
    const socket = connect(http?.port ?? 0, "127.0.0.1");
    await new Promise((resolve) => socket.once("connect", resolve));
    socket.write("POST /notes HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{");
    socket.resume();
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { kestrel, order, release: held.release, finishRequest: () => socket.end("}") };
  }

  const pause = () => new Promise((resolve) => setTimeout(resolve, 150));

  it("is waited for like the others before the modules are torn down", async () => {
    const { kestrel, order, release, finishRequest } = await waiting();
    const stopping = kestrel.stop();
    await pause();
    const late = kestrel.run("late", { trigger: { kind: "event", name: "x" } });
    finishRequest();
    await pause();
    expect(order).toEqual([]);

    release();
    expect(await stopping).toEqual({ drained: true });
    expect((await late).status).toBe(200);
    expect(order).toEqual(["run ended", "torn down"]);
  });

  it("is left behind when the deadline passes, and stop() says so", async () => {
    const { kestrel, order, release, finishRequest } = await waiting();
    const stopping = kestrel.stop({ timeoutMs: 600 });
    await pause();
    void kestrel.run("late", { trigger: { kind: "event", name: "x" } });
    finishRequest();

    expect(await stopping).toEqual({ drained: false });
    expect(order).toEqual(["torn down"]);
    release();
  });
});
