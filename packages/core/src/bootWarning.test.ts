import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { boot, checkBoot, type BootWarning } from "./boot.ts";
import { defineModule, type AttachContext, type Introspection, type ModuleDefinition } from "./defineModule.ts";
import type { Manifest } from "./describe.ts";
import { silentLogger, type Logger } from "./logger.ts";

function attaching(name: string, attach: (kestrel: AttachContext) => void): ModuleDefinition {
  return defineModule({
    name,
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return {};
    },
    attach: (_instance, kestrel) => attach(kestrel),
  });
}

function input(modules: readonly ModuleDefinition[], logger: Logger = silentLogger) {
  const uses = modules.map((_, i) => `./m${i}.ts`);
  return {
    config: { modules: uses.map((use) => ({ use, config: {} })), triggers: [], http: null },
    modules: Object.fromEntries(uses.map((use, i) => [use, modules[i]!])),
    pipelines: [],
    logger,
  };
}

const WARNING = { check: "probe-check", message: "the probe found something odd", pipeline: "probe" };
const EXPECTED: BootWarning = {
  code: "module-warning",
  message: "the probe found something odd",
  module: "probe/warner",
  check: "probe-check",
  pipeline: "probe",
};

describe("module-warning", () => {
  it("lands in kestrel.warnings and in describe().warnings, with the module name the core sets", async () => {
    const kestrel = await boot(input([attaching("probe/warner", (k) => k.warn?.(WARNING))]));
    expect(kestrel.warnings).toEqual([EXPECTED]);
    expect(kestrel.describe().warnings).toEqual([EXPECTED]);
    await kestrel.stop();
  });

  it("omits pipeline when the module names none", async () => {
    const kestrel = await boot(
      input([attaching("probe/warner", (k) => k.warn?.({ check: "probe-check", message: "odd" }))]),
    );
    expect(kestrel.warnings).toEqual([
      { code: "module-warning", message: "odd", module: "probe/warner", check: "probe-check" },
    ]);
    await kestrel.stop();
  });

  it("carries stopsDeploy to kestrel.warnings and the manifest, and omits it otherwise", async () => {
    const kestrel = await boot(
      input([
        attaching("probe/warner", (k) => {
          k.warn?.({ check: "stopping", message: "stop", stopsDeploy: true });
          k.warn?.({ check: "plain", message: "plain" });
        }),
      ]),
    );
    expect(kestrel.warnings).toEqual([
      { code: "module-warning", message: "stop", module: "probe/warner", check: "stopping", stopsDeploy: true },
      { code: "module-warning", message: "plain", module: "probe/warner", check: "plain" },
    ]);
    expect(kestrel.describe().warnings).toEqual(kestrel.warnings);
    await kestrel.stop();
  });

  it("carries note to kestrel.warnings and the manifest, and logs it as information", async () => {
    const logged: Array<{ level: string; message: string; data: Record<string, unknown> | undefined }> = [];
    const at = (level: string) => (message: string, data?: Record<string, unknown>) =>
      void logged.push({ level, message, data });
    const kestrel = await boot(
      input([attaching("probe/warner", (k) => k.warn?.({ ...WARNING, note: true }))], {
        ...silentLogger,
        info: at("info"),
        warn: at("warn"),
      }),
    );
    expect(kestrel.warnings).toEqual([{ ...EXPECTED, note: true }]);
    expect(kestrel.describe().warnings).toEqual(kestrel.warnings);
    expect(logged.filter(({ message }) => message === WARNING.message)).toEqual([
      {
        level: "info",
        message: WARNING.message,
        data: { module: "probe/warner", check: "probe-check", pipeline: "probe" },
      },
    ]);
    await kestrel.stop();
  });

  it("carries the fix as hint to kestrel.warnings, the manifest and the log line, and omits it when the module names none", async () => {
    const logged: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
    const logger: Logger = { ...silentLogger, warn: (message, data) => logged.push({ message, data }) };
    const kestrel = await boot(
      input(
        [
          attaching("probe/warner", (k) => {
            k.warn?.({ ...WARNING, hint: "run probe.reset once" });
            k.warn?.({ check: "plain", message: "plain" });
          }),
        ],
        logger,
      ),
    );
    expect(kestrel.warnings).toEqual([
      { ...EXPECTED, hint: "run probe.reset once" },
      { code: "module-warning", message: "plain", module: "probe/warner", check: "plain" },
    ]);
    expect(kestrel.describe().warnings).toEqual(kestrel.warnings);
    expect(logged.map((line) => line.data)).toEqual([
      { module: "probe/warner", check: "probe-check", pipeline: "probe", hint: "run probe.reset once" },
      { module: "probe/warner", check: "plain" },
    ]);
    await kestrel.stop();
  });

  it("reaches a manifest another module built and kept earlier in the attach phase", async () => {
    let kept: Manifest | undefined;
    const keeper = attaching("probe/keeper", (k) => {
      kept = k.describe();
    });
    const kestrel = await boot(input([keeper, attaching("probe/warner", (k) => k.warn?.(WARNING))]));
    expect(kept?.warnings).toEqual([EXPECTED]);
    expect(kestrel.describe()).toBe(kept);
    await kestrel.stop();
  });

  it("is logged through logger.warn with module, check and pipeline", async () => {
    const logged: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
    const logger: Logger = { ...silentLogger, warn: (message, data) => logged.push({ message, data }) };
    const kestrel = await boot(input([attaching("probe/warner", (k) => k.warn?.(WARNING))], logger));
    expect(logged).toEqual([
      {
        message: "the probe found something odd",
        data: { module: "probe/warner", check: "probe-check", pipeline: "probe" },
      },
    ]);
    await kestrel.stop();
  });

  it("is in checkBoot()'s warnings and its manifest", async () => {
    const check = await checkBoot(input([attaching("probe/warner", (k) => k.warn?.(WARNING))]), { setup: "all" });
    expect(check.errors).toEqual([]);
    expect(check.warnings).toEqual([EXPECTED]);
    expect(check.manifest?.warnings).toEqual([EXPECTED]);
  });

  it("throws when a module calls warn after the attach phase ended", async () => {
    let held: AttachContext | undefined;
    const kestrel = await boot(
      input([
        attaching("probe/warner", (k) => {
          held = k;
        }),
      ]),
    );
    expect(() => held?.warn?.(WARNING)).toThrow(/probe\/warner: warn\(\) was called after the attach phase ended/);
    expect(kestrel.warnings).toEqual([]);
    await kestrel.stop();
  });

  it("keeps a hand-built Introspection without warn a valid argument of attach", () => {
    const introspection: Introspection = {
      describe: () => {
        throw new Error("not used");
      },
      observe: () => () => {},
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
    };
    expectTypeOf(introspection).toExtend<Parameters<NonNullable<ModuleDefinition["attach"]>>[1]>();
    const mod = attaching("probe/warner", (k) => k.warn?.(WARNING));
    expect(() => mod.attach?.({}, introspection)).not.toThrow();
  });
});

describe("host-warning", () => {
  const HOST = [
    {
      check: "host-probe",
      message: "the list is written by hand",
      hint: "build it with the builder",
      pipeline: "probe",
    },
    { check: "host-bare", message: "odd" },
  ];
  const EXPECTED_HOST: BootWarning[] = [
    {
      code: "host-warning",
      check: "host-probe",
      message: "the list is written by hand",
      hint: "build it with the builder",
      pipeline: "probe",
    },
    { code: "host-warning", check: "host-bare", message: "odd" },
  ];

  function recording(): {
    logger: Logger;
    lines: Array<{ message: string; data: Record<string, unknown> | undefined }>;
  } {
    const lines: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
    return { lines, logger: { ...silentLogger, warn: (message, data) => lines.push({ message, data }) } };
  }

  it("lands in kestrel.warnings and describe().warnings ahead of the module warnings, with one log line each", async () => {
    const { logger, lines } = recording();
    const kestrel = await boot({
      ...input([attaching("probe/warner", (k) => k.warn?.(WARNING))], logger),
      warnings: HOST,
    });
    expect(kestrel.warnings).toEqual([...EXPECTED_HOST, EXPECTED]);
    expect(kestrel.describe().warnings).toEqual(kestrel.warnings);
    expect(lines.map((line) => line.message)).toEqual([
      "the list is written by hand",
      "odd",
      "the probe found something odd",
    ]);
    expect(lines[0]?.data).toEqual({ check: "host-probe", pipeline: "probe", hint: "build it with the builder" });
    expect(lines[1]?.data).toEqual({ check: "host-bare" });
    await kestrel.stop();
  });

  it("is among the warnings checkBoot() returns and its manifest, once", async () => {
    const result = await checkBoot({ ...input([]), warnings: HOST }, { setup: "all" });
    expect(result.warnings).toEqual(EXPECTED_HOST);
    expect(result.manifest?.warnings).toEqual(EXPECTED_HOST);
  });

  it("is logged before any module is set up, also when the start fails there", async () => {
    const order: string[] = [];
    const logger: Logger = { ...silentLogger, warn: (message) => order.push(message) };
    const broken = defineModule({
      name: "probe/broken",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        order.push("setup");
        throw new Error("no store");
      },
    });
    await expect(boot({ ...input([broken], logger), warnings: HOST })).rejects.toThrow("no store");
    expect(order).toEqual(["the list is written by hand", "odd", "setup"]);
  });

  it("is returned by checkBoot() also when the config is refused", async () => {
    const refused = input([]);
    const result = await checkBoot(
      { ...refused, config: { ...refused.config, ...{ unknownKey: true } }, warnings: HOST },
      { setup: "all" },
    );
    expect(result.errors.map((error) => error.code)).toEqual(["invalid-config"]);
    expect(result.warnings).toEqual(EXPECTED_HOST);
  });

  it("leaves a boot without the field without warnings", async () => {
    const { logger, lines } = recording();
    const kestrel = await boot(input([], logger));
    expect(kestrel.warnings).toEqual([]);
    expect(lines).toEqual([]);
    await kestrel.stop();
  });
});
