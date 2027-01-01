import { Server } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot, type Kestrel } from "./boot.ts";
import { boundaryCast } from "./cast.ts";
import { defineModule } from "./defineModule.ts";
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
