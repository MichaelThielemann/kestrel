import { Server } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot, type Kestrel } from "./boot.ts";
import { boundaryCast } from "./cast.ts";
import { defineModule } from "./defineModule.ts";
import { silentLogger } from "./logger.ts";

const booted: Kestrel[] = [];
const held: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const kestrel of booted.splice(0)) await kestrel.stop().catch(() => {});
  for (const server of held.splice(0)) await new Promise((resolve) => server.close(resolve));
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
    held.push(other);
    await new Promise<void>((resolve) => other.listen(0, "0.0.0.0", resolve));
    const { port } = boundaryCast<AddressInfo>(other.address(), "host");
    const { kestrel, seen } = await instance({ port });
    await expect(kestrel.start()).rejects.toMatchObject({ reason: expect.stringContaining("port in use") as unknown });
    expect(await kestrel.stop()).toEqual({ drained: true });
    expect(seen.finished).toBe(1);
  });
});
