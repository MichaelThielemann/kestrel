import { describe, expect, it } from "vitest";
import { boot as bootKestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module from "./module.ts";

const deps: Deps = {
  get<T>(contract: Contract<T>): T {
    throw new Error(`no provider for "${contract.name}"`);
  },
  find: () => undefined,
  logger: silentLogger,
  root: process.cwd(),
  eventTriggers: [],
};

async function boot() {
  return module.setup(module.configSchema.parse({ buckets: { login: { limit: 1, windowSeconds: 60 } } }), deps);
}

const checkPipeline = definePipeline({ name: "check", steps: ["ratelimit.check:login"] });
const sweepPipeline = definePipeline({ name: "sweep", steps: ["ratelimit.sweep"] });

describe("ratelimit/memory module steps via runPipeline", () => {
  it("check allows the first request per window and blocks the next with 429 RATE_LIMITED", async () => {
    const instance = await boot();
    const first = await runPipeline(checkPipeline, { ip: "1.2.3.4" }, { modules: [{ module, instance }] });
    expect(first.status).toBe(200);

    const second = await runPipeline(checkPipeline, { ip: "1.2.3.4" }, { modules: [{ module, instance }] });
    expect(second.status).toBe(429);
    expect(second.code).toBe("RATE_LIMITED");
    expect(second.details).toMatchObject({ retryAfterSeconds: 60 });
  });

  it("sweep reports the number of dropped windows", async () => {
    const instance = await boot();
    await runPipeline(checkPipeline, { ip: "1.2.3.4" }, { modules: [{ module, instance }] });
    const res = await runPipeline(sweepPipeline, {}, { modules: [{ module, instance }] });
    expect(res.status).toBe(200);
    expect(boundaryCast<{ removed: number }>(res.result, "json").removed).toBe(0);
  });
});

describe("ratelimit/memory behind the core http server", () => {
  it("keys every request of an untrusted peer on the peer, whatever forwarding header it sends", async () => {
    const kestrel = await bootKestrel({
      config: {
        modules: [{ use: "./ratelimit", config: { buckets: { login: { limit: 2, windowSeconds: 60 } } } }],
        triggers: [{ http: "POST /login", pipeline: "login" }],
        http: { port: 0, trustedHeader: "X-Real-IP", trustedProxies: ["192.0.2.1"] },
      },
      modules: { "./ratelimit": module },
      pipelines: [definePipeline({ name: "login", steps: ["ratelimit.check:login"] })],
      logger: silentLogger,
    });
    try {
      const base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
      const statuses: number[] = [];
      for (const address of ["10.9.9.1", "10.9.9.2", "10.9.9.3", "10.9.9.4"])
        statuses.push((await fetch(`${base}/login`, { method: "POST", headers: { "x-real-ip": address } })).status);
      expect(statuses).toEqual([200, 200, 429, 429]);
    } finally {
      await kestrel.stop();
    }
  });
});
