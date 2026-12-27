import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, checkBoot, type BootInput } from "./boot.ts";
import { defineModule, type ModuleDefinition } from "./defineModule.ts";
import { silentLogger, type Logger } from "./logger.ts";

function watching(name: string, seen: string[], detach: () => void = () => {}): ModuleDefinition {
  return defineModule({
    name: `${name}/memory`,
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => ({}),
    attach: () => () => {
      seen.push(`detach ${name}`);
      detach();
    },
    teardown: async () => void seen.push(`teardown ${name}`),
  });
}

const refusing = defineModule({
  name: "refusing/memory",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => ({}),
  attach: () => {
    throw new Error("no view");
  },
});

function input(modules: readonly ModuleDefinition[], logger: Logger = silentLogger): BootInput {
  return {
    config: { modules: modules.map((mod) => ({ use: mod.name, config: {} })), triggers: [], http: null },
    modules: Object.fromEntries(modules.map((mod) => [mod.name, mod])),
    pipelines: [],
    logger,
  };
}

describe("the detach functions of attached modules", () => {
  it("run before the teardown when the attach of a later module throws", async () => {
    const seen: string[] = [];
    await expect(boot(input([watching("first", seen), watching("second", seen), refusing]))).rejects.toThrow(
      /refusing\/memory.*no view/,
    );
    expect(seen).toEqual(["detach first", "detach second", "teardown second", "teardown first"]);
  });

  it("run once when a check of the same config collects that problem", async () => {
    const seen: string[] = [];
    const { errors } = await checkBoot(input([watching("first", seen), refusing]), { setup: "all" });
    expect(errors.map((error) => error.code)).toEqual(["attach-failed"]);
    expect(seen).toEqual(["detach first", "teardown first"]);
  });

  it("keep neither each other nor the teardown from running when one throws, and leave the boot problem as the answer", async () => {
    const seen: string[] = [];
    const lines: unknown[] = [];
    const logger: Logger = {
      ...silentLogger,
      error: (message, data) => void lines.push([message, data?.module, data?.error]),
    };
    const stuck = watching("stuck", seen, () => {
      throw new Error("still busy");
    });
    await expect(boot(input([stuck, watching("second", seen), refusing], logger))).rejects.toThrow(/no view/);
    expect(seen).toEqual(["detach stuck", "detach second", "teardown second", "teardown stuck"]);
    expect(lines).toEqual([['detach failed for module "stuck/memory"', "stuck/memory", "still busy"]]);

    const kestrel = await boot(input([stuck, watching("second", seen)], logger));
    seen.length = 0;
    await kestrel.stop();
    expect(seen).toEqual(["detach stuck", "detach second", "teardown second", "teardown stuck"]);
  });
});
