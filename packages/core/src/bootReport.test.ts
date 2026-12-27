import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot } from "./boot.ts";
import type { BootWarning } from "./bootWarning.ts";
import { BOOT_REPORT_ENV, writeBootReport } from "./bootReport.ts";
import { defineModule } from "./defineModule.ts";
import { LOCAL_START_ENV } from "./localStart.ts";
import { silentLogger } from "./logger.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = tempDir("boot-report-");
  dirs.push(dir);
  return dir;
};

const WARNINGS: BootWarning[] = [
  {
    code: "module-warning",
    module: "content/default",
    check: "model-field-removed",
    message: "a field is gone",
    hint: "declare it again",
    stopsDeploy: true,
  },
  { code: "module-warning", module: "probe/module", check: "note", message: "just a note" },
  { code: "unwritten-optional-read", message: "x", pipeline: "p", step: "s", key: "k" },
];

describe("the boot report", () => {
  it("writes nothing and names no variable by default", () => {
    const dir = scratch();
    writeBootReport({ localStart: false, warnings: WARNINGS }, {});
    expect(readdirSync(dir)).toEqual([]);
    expect(BOOT_REPORT_ENV).toBe("KESTREL_BOOT_REPORT");
  });

  it("writes the module warnings with module, check, text, fix and stopsDeploy into the file the variable names", () => {
    const file = join(scratch(), "report.json");
    writeBootReport({ localStart: false, warnings: WARNINGS }, { [BOOT_REPORT_ENV]: file });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      schema: 1,
      localStart: false,
      namedTables: [],
      warnings: [
        {
          module: "content/default",
          check: "model-field-removed",
          message: "a field is gone",
          hint: "declare it again",
          stopsDeploy: true,
        },
        { module: "probe/module", check: "note", message: "just a note", stopsDeploy: false },
      ],
    });
  });

  it("writes an empty report when the boot warned of nothing, so the file shows that the host supports it", () => {
    const file = join(scratch(), "report.json");
    writeBootReport({ localStart: false, warnings: [] }, { [BOOT_REPORT_ENV]: file });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      schema: 1,
      localStart: false,
      namedTables: [],
      warnings: [],
    });
  });

  it.each([true, false])(
    "says whether boot() was told of a local start, not whether the variable asks for one: %s",
    async (localStart) => {
      const file = join(scratch(), "report.json");
      const kestrel = await boot({
        config: { modules: [], triggers: [], http: null },
        modules: {},
        pipelines: [],
        logger: silentLogger,
        localStart,
      });
      writeBootReport(kestrel, { [BOOT_REPORT_ENV]: file, [LOCAL_START_ENV]: "1" });
      await kestrel.stop();
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ schema: 1, localStart, namedTables: [], warnings: [] });
    },
  );

  it("carries the tables with the module that names them, and none of a module that is not booted", async () => {
    const file = join(scratch(), "report.json");
    const module = (name: string, instanceState: Record<string, string>) =>
      defineModule({
        name,
        provides: [],
        requires: [],
        configSchema: z.object({}),
        instanceState,
        setup: async () => ({}),
        settled: async () => [`${name.replace("/", "_")}_entries`],
      });
    const modules = {
      a: module("index/a", { a_index: "what was found" }),
      c: module("index/c", { c_index: "not booted" }),
    };
    const kestrel = await boot({
      config: { modules: [{ use: "a" }], triggers: [], http: null },
      modules,
      pipelines: [],
      logger: silentLogger,
      localStart: true,
    });
    writeBootReport(kestrel, { [BOOT_REPORT_ENV]: file });
    await kestrel.stop();
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      namedTables: [{ module: "index/a", instanceState: ["a_index"], settled: ["index_a_entries"] }],
    });
  });

  it.each([
    [true, { undelivered: ["page.moved"] }],
    [false, {}],
  ])("names the events no consumer gets, only after a local start: %s", async (localStart, expected) => {
    const file = join(scratch(), "report.json");
    const bus = defineModule({
      name: "bus/memory",
      provides: [],
      requires: [],
      configSchema: z.object({}),
      setup: async () => ["page.moved", "page.moved"],
      triggers: { event: () => () => undefined, undelivered: (held) => held },
    });
    const kestrel = await boot({
      config: { modules: [{ use: "bus" }], triggers: [], http: null },
      modules: { bus },
      pipelines: [],
      logger: silentLogger,
      localStart,
    });
    writeBootReport(kestrel, { [BOOT_REPORT_ENV]: file });
    await kestrel.stop();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      schema: 1,
      localStart,
      namedTables: [],
      ...expected,
      warnings: [],
    });
  });

  it("leaves no temporary file next to the report", () => {
    const dir = scratch();
    writeBootReport({ localStart: false, warnings: WARNINGS }, { [BOOT_REPORT_ENV]: join(dir, "report.json") });
    expect(readdirSync(dir)).toEqual(["report.json"]);
  });
});
