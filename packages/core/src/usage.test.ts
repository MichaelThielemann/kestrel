import { describe, expect, it } from "vitest";
import { boundaryCast } from "./cast.ts";
import { z } from "zod";
import { boot, type Kestrel } from "./boot.ts";
import { defineModule, type Introspection, type ModuleUsage } from "./defineModule.ts";
import { silentLogger, type Logger } from "./logger.ts";

const spent: ModuleUsage = { busyMs: 12.5, waits: { count: 4, over10Ms: 1, timedOut: 0, totalMs: 20, maxMs: 18 } };

function store(name: string, usage?: () => ModuleUsage) {
  return defineModule({
    name: `${name}/memory`,
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return { spent };
    },
    ...(usage === undefined ? {} : { usage }),
  });
}

async function booted(modules: ReturnType<typeof store>[], logger: Logger = silentLogger): Promise<Kestrel> {
  return boot({
    config: { modules: modules.map((mod) => ({ use: mod.name, config: {} })), triggers: [], http: null },
    modules: Object.fromEntries(modules.map((mod) => [mod.name, mod])),
    pipelines: [],
    logger,
  });
}

describe("kestrel.usage()", () => {
  it("lists what every module with the hook has spent, and leaves the others out", async () => {
    const kestrel = await booted([
      store("quiet"),
      store("first", () => spent),
      store("second", () => ({ ...spent, busyMs: 1 })),
    ]);
    expect(kestrel.usage()).toEqual([
      { module: "first/memory", ...spent },
      { module: "second/memory", ...spent, busyMs: 1 },
    ]);
    await kestrel.stop();
  });

  it("hands the hook the instance of its module", async () => {
    const own = defineModule({
      name: "own/memory",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      setup: async () => ({ spent }),
      usage: (instance) => instance.spent,
    });
    const kestrel = await boot({
      config: { modules: [{ use: "own", config: {} }], triggers: [], http: null },
      modules: { own },
      pipelines: [],
      logger: silentLogger,
    });
    expect(kestrel.usage()).toEqual([{ module: "own/memory", ...spent }]);
    await kestrel.stop();
  });

  it("leaves out a module whose hook throws and logs that once", async () => {
    const errors: Array<{ message: string; module: unknown }> = [];
    const logger: Logger = {
      ...silentLogger,
      error: (message, data) => void errors.push({ message, module: data?.module }),
    };
    const broken = store("broken", () => {
      throw new TypeError("no counters");
    });
    const kestrel = await booted([broken, store("first", () => spent)], logger);
    expect(kestrel.usage().map((entry) => entry.module)).toEqual(["first/memory"]);
    expect(kestrel.usage().map((entry) => entry.module)).toEqual(["first/memory"]);
    expect(errors).toEqual([{ message: "broken/memory: usage() threw", module: "broken/memory" }]);
    await kestrel.stop();
  });

  it("leaves out a module whose hook answers something else, says once what is wrong with it and keeps the others", async () => {
    const lines: Array<{ message: string; module: unknown; hint: unknown }> = [];
    const logger: Logger = {
      ...silentLogger,
      error: (message, data) => void lines.push({ message, module: data?.module, hint: data?.hint }),
    };
    const answering = (name: string, answer: unknown) => store(name, () => boundaryCast<ModuleUsage>(answer, "host"));
    const kestrel = await booted(
      [
        answering("bare", { busyMs: 1 }),
        answering("odd", { ...spent, waits: { ...spent.waits, maxMs: Number.NaN } }),
        answering("late", Promise.resolve(spent)),
        answering("empty", undefined),
        store("first", () => spent),
      ],
      logger,
    );
    for (let i = 0; i < 2; i++) expect(kestrel.usage()).toEqual([{ module: "first/memory", ...spent }]);
    const hint =
      "return busyMs and waits { count, over10Ms, timedOut, totalMs, maxMs } from the hook, each a finite number of 0 or more";
    expect(lines).toEqual([
      { message: "bare/memory: usage() answered no valid waits.count", module: "bare/memory", hint },
      { message: "odd/memory: usage() answered no valid waits.maxMs", module: "odd/memory", hint },
      { message: "late/memory: usage() answered no valid busyMs", module: "late/memory", hint },
      { message: "empty/memory: usage() answered no valid busyMs", module: "empty/memory", hint },
    ]);
    await kestrel.stop();
  });

  it("reaches a module through the view its attach hook gets", async () => {
    let view: Introspection | undefined;
    const watcher = defineModule({
      name: "watcher/memory",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      setup: async () => ({}),
      attach: (_instance, kestrel) => {
        view = kestrel;
      },
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "watcher", config: {} },
          { use: "first", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: { watcher, first: store("first", () => spent) },
      pipelines: [],
      logger: silentLogger,
    });
    expect(view?.usage?.()).toEqual([{ module: "first/memory", ...spent }]);
    await kestrel.stop();
  });
});
