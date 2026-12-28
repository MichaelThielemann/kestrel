import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type {
  BootCheck,
  BootProblem,
  BootWarning,
  Manifest,
  ModuleDefinition,
  PipelineDefinition,
  PipelineStepManifest,
  StepDescription,
  StepDescriptions,
  StepManifest,
} from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { applyEdits } from "./apply.ts";
import type { ModelFieldsLocator, StepListLocator } from "./edits.ts";
import type { LoadedProject, RuleContext } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { JUMP_RULES } from "./jumpRules.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { readFileOrUndefined } from "./rules.ts";
import {
  busSubscriberQueueRule,
  ctxDoneTerminalOutputRule,
  deliveryDependentsRule,
  redirectsBeforeDeliveryRule,
  trustedProxiesRule,
} from "./ruleInfo.ts";
import { emitsRule, eventPayloadRule } from "./ruleEmitsEvents.ts";
import { mfaCheckRule } from "./ruleMfaCheck.ts";
import { hashFormatRule, passwordHashRule } from "./ruleAuthnHash.ts";
import { stepEffectRule } from "./ruleStepEffect.ts";
import { persistenceV2Rule } from "./rulePersistenceV2.ts";
import { insightsV2Rule } from "./ruleInsightsV2.ts";
import { rendererV2Rule } from "./ruleRendererV2.ts";
import { accountRightsRule } from "./ruleAccountRights.ts";
import { publicWriteRule } from "./rulePublicWrite.ts";
import { identityReadOrderRule } from "./ruleIdentityReadOrder.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

function fakeModule(name: string, emits: readonly string[] = []): ModuleDefinition {
  return {
    name,
    provides: [],
    requires: [],
    emits,
    configSchema: z.object({}),
    async setup() {
      return {};
    },
  };
}

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-newrules-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function bootCheck(errors: BootProblem[] = [], warnings: BootWarning[] = []): BootCheck {
  return { errors, warnings, notChecked: [] };
}

function contextFor(
  project: LoadedProject,
  options: {
    check?: BootCheck;
    answers?: ReadonlyMap<string, string>;
    dataReport?: Record<string, unknown>;
    locateSteps?: StepListLocator;
    locateModelFields?: ModelFieldsLocator;
  } = {},
): RuleContext {
  const withData = options.dataReport === undefined ? project : { ...project, dataReport: options.dataReport };
  return {
    root: dir,
    scratch: dir,
    project: withData,
    bootCheck: options.check ?? bootCheck(),
    readFile: readFileOrUndefined,
    answers: options.answers ?? new Map(),
    ...(options.locateSteps === undefined ? {} : { locateSteps: options.locateSteps }),
    ...(options.locateModelFields === undefined ? {} : { locateModelFields: options.locateModelFields }),
  };
}

async function project(options: {
  configModules?: Array<{
    use: string;
    config?: Record<string, unknown>;
    defaults?: { from: string; values: Record<string, unknown> };
  }>;
  triggers?: unknown[];
  pipelines?: PipelineDefinition[];
  pipelineFiles?: Record<string, string>;
  modules?: ModuleDefinition[];
  moduleFiles?: Record<string, string>;
}): Promise<LoadedProject> {
  const configFile = join(dir, "kestrel.config.ts");
  await writeFile(configFile, "export default defineConfig({});\n");
  const entries = options.configModules ?? [];
  const loaded = Object.fromEntries(
    (options.modules ?? []).map((mod, i) => [entries[i]?.use ?? `./loaded-${i}.ts`, mod]),
  );
  return {
    input: {
      config: {
        modules: [
          ...entries,
          ...Object.keys(loaded)
            .filter((use) => !entries.some((e) => e.use === use))
            .map((use) => ({ use })),
        ],
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        triggers: (options.triggers ?? []) as never,
      },
      modules: loaded,
      pipelines: options.pipelines ?? [],
    },
    kind: "backend",
    configFile,
    moduleFiles: new Map(Object.entries(options.moduleFiles ?? {})),
    pipelineFiles: Object.entries(options.pipelineFiles ?? {}).map(([name, file]) => ({ file, pipelines: [name] })),
  };
}

describe("modules/emits", () => {
  it("asks which events a module raises from setup(), heuristically finding .emit( calls", async () => {
    const file = join(dir, "migrations.ts");
    await writeFile(
      file,
      'export default defineModule({ name: "migrations/default", async setup(config, deps) { await deps.get(EVENTS).emit("migrations.applied", {}); return {}; } });\n',
    );
    const p = await project({
      modules: [fakeModule("migrations/default")],
      moduleFiles: { "migrations/default": file },
    });
    const findings = await emitsRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fix.kind).toBe("ask");
  });

  it("tells the developer to add emits by hand when defineModule has no object literal, and stays a warning once answered", async () => {
    const file = join(dir, "migrations.ts");
    await writeFile(
      file,
      'export default defineModule(options);\nasync function run(deps) { await deps.get(EVENTS).emit("migrations.applied", {}); }\n',
    );
    const p = await project({
      modules: [fakeModule("migrations/default")],
      moduleFiles: { "migrations/default": file },
    });
    const answers = new Map([["emits:migrations/default", "migrations.applied"]]);
    const findings = await emitsRule.check(contextFor(p, { answers }));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fix.kind).toBe("manual");
    expect(findings[0]?.suggestion).toContain("by hand");
    expect(findings[0]?.suggestion).not.toContain("added");
    expect(findings[0]?.severity).toBe("warning");
  });

  it("keeps the warning severity for an answered finding that is edited automatically", async () => {
    const file = join(dir, "migrations.ts");
    await writeFile(
      file,
      'export default defineModule({ name: "migrations/default", async setup(config, deps) { await deps.get(EVENTS).emit("migrations.applied", {}); return {}; } });\n',
    );
    const p = await project({
      modules: [fakeModule("migrations/default")],
      moduleFiles: { "migrations/default": file },
    });
    const answers = new Map([["emits:migrations/default", "migrations.applied"]]);
    const findings = await emitsRule.check(contextFor(p, { answers }));
    expect(findings[0]?.fix.kind).toBe("auto");
    expect(findings[0]?.severity).toBe("warning");
  });

  it("closes the question for the answer none without a finding", async () => {
    const file = join(dir, "migrations.ts");
    await writeFile(
      file,
      'export default defineModule({ name: "migrations/default", async setup(config, deps) { await deps.get(EVENTS).emit("migrations.applied", {}); return {}; } });\n',
    );
    const p = await project({
      modules: [fakeModule("migrations/default")],
      moduleFiles: { "migrations/default": file },
    });
    expect(await emitsRule.check(contextFor(p, { answers: new Map([["emits:migrations/default", "none"]]) }))).toEqual(
      [],
    );
  });

  it.each([",", " , ", ""])("keeps asking for the answer %j, which names no event", async (answer) => {
    const file = join(dir, "migrations.ts");
    await writeFile(
      file,
      'export default defineModule({ name: "migrations/default", async setup(config, deps) { await deps.get(EVENTS).emit("migrations.applied", {}); return {}; } });\n',
    );
    const p = await project({
      modules: [fakeModule("migrations/default")],
      moduleFiles: { "migrations/default": file },
    });
    const findings = await emitsRule.check(contextFor(p, { answers: new Map([["emits:migrations/default", answer]]) }));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fix.kind).toBe("ask");
  });

  const twoEvents =
    'export default defineModule({ name: "migrations/default", async setup(config, deps) { await deps.get(EVENTS).emit("migrations.applied", {}); await deps.get(EVENTS).emit("migrations.failed", {}); return {}; } });\n';

  it("names the events a partial answer leaves undeclared", async () => {
    const file = join(dir, "migrations.ts");
    await writeFile(file, twoEvents);
    const p = await project({
      modules: [fakeModule("migrations/default")],
      moduleFiles: { "migrations/default": file },
    });
    const findings = await emitsRule.check(
      contextFor(p, { answers: new Map([["emits:migrations/default", "migrations.applied"]]) }),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fix.kind).toBe("auto");
    expect(findings[0]?.suggestion).toContain("migrations.failed is still undeclared");
  });

  it("reports the remaining event by name once a partial answer is applied", async () => {
    const file = join(dir, "migrations.ts");
    await writeFile(
      file,
      twoEvents.replace('name: "migrations/default",', 'name: "migrations/default", emits: ["migrations.applied"],'),
    );
    const p = await project({
      modules: [fakeModule("migrations/default", ["migrations.applied"])],
      moduleFiles: { "migrations/default": file },
    });
    const findings = await emitsRule.check(
      contextFor(p, { answers: new Map([["emits:migrations/default", "migrations.applied"]]) }),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fix.kind).toBe("manual");
    expect(findings[0]?.suggestion).toContain("migrations.failed is still undeclared");
    expect(findings[0]?.suggestion).not.toContain("could not edit");
  });

  const importerSource =
    'export default defineModule({ name: "importer/default", emitsFromConfig: (c) => c.kinds.map((k) => `importer.${k}.due`), async setup(config, deps) { await deps.get(EVENTS).emit("importer.pages.due", {}); await deps.get(EVENTS).emit("importer.finished", {}); return {}; } });\n';
  const importer: ModuleDefinition = {
    ...fakeModule("importer/default"),
    configSchema: z.object({ kinds: z.array(z.string()) }),
    emitsFromConfig: (c) =>
      z
        .object({ kinds: z.array(z.string()) })
        .parse(c)
        .kinds.map((k) => `importer.${k}.due`),
  };

  it("counts the names a module computes from the project's config as declared and reports the module as partly checked", async () => {
    const file = join(dir, "importer.ts");
    await writeFile(file, importerSource);
    const p = await project({
      configModules: [{ use: "./importer.ts", config: { kinds: ["pages", "news"] } }],
      modules: [importer],
      moduleFiles: { "importer/default": file },
    });
    const findings = await emitsRule.check(contextFor(p));
    expect(findings.map((f) => [f.severity, f.fix.kind])).toEqual([
      ["info", "none"],
      ["warning", "ask"],
    ]);
    expect(findings[0]?.message).toContain("partly checked");
    expect(findings[0]?.message).toContain("importer.pages.due, importer.news.due");
    expect(findings[1]?.message).toContain("importer.finished");
    expect(findings[1]?.message).not.toContain("importer.pages.due");
  });

  it("reports boot's own refusal text when the computed names cannot be resolved for the project's config", async () => {
    const file = join(dir, "importer.ts");
    await writeFile(file, importerSource);
    const invalid = await project({
      configModules: [{ use: "./importer.ts", config: { kinds: "pages" } }],
      modules: [importer],
      moduleFiles: { "importer/default": file },
    });
    const [badConfig] = await emitsRule.check(contextFor(invalid));
    expect(badConfig?.message).toContain("none could be computed from its config here: invalid config:");
    const empty: ModuleDefinition = { ...importer, emitsFromConfig: () => [""] };
    const refused = await project({
      configModules: [{ use: "./importer.ts", config: { kinds: [] } }],
      modules: [empty],
      moduleFiles: { "importer/default": file },
    });
    const [badNames] = await emitsRule.check(contextFor(refused));
    expect(badNames?.message).toContain("emitsFromConfig() must return an array of non-empty event names");
  });

  it("never adds a computed name to emits, even when the answer names it", async () => {
    const file = join(dir, "importer.ts");
    await writeFile(file, importerSource);
    const p = await project({
      configModules: [{ use: "./importer.ts", config: { kinds: ["pages"] } }],
      modules: [importer],
      moduleFiles: { "importer/default": file },
    });
    const findings = await emitsRule.check(
      contextFor(p, { answers: new Map([["emits:importer/default", "importer.pages.due, importer.finished"]]) }),
    );
    const answered = findings.find((f) => f.severity === "warning");
    expect(answered?.fix.kind).toBe("auto");
    const edits = answered?.fix.kind === "auto" ? answered.fix.edits : [];
    expect(applyEdits(importerSource, edits).text).toContain('emits: ["importer.finished"]');
  });

  it("does not fire once the event is already declared", async () => {
    const file = join(dir, "migrations.ts");
    await writeFile(
      file,
      'export default defineModule({ async setup(config, deps) { await deps.get(EVENTS).emit("migrations.applied", {}); return {}; } });\n',
    );
    const p = await project({
      modules: [fakeModule("migrations/default", ["migrations.applied"])],
      moduleFiles: { "migrations/default": file },
    });
    expect(await emitsRule.check(contextFor(p))).toEqual([]);
  });
});

describe("steps/closed-event-input", () => {
  it("reports a closed input schema on a step used by an event-triggered pipeline", async () => {
    const file = join(dir, "notes.ts");
    await writeFile(
      file,
      'export default defineModule({ describe: () => ({ create: { summary: "x", reads: [], writes: [], input: { type: "object", additionalProperties: false, properties: { title: { type: "string" } } } } }) });\n',
    );
    const p = await project({
      triggers: [{ event: "note.created", pipeline: "onNote" }],
      pipelines: [{ name: "onNote", steps: ["notes.create"] }],
      moduleFiles: { "notes/local": file },
    });
    const findings = await eventPayloadRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fix.kind).toBe("manual");
  });

  it("does not fire for a step not used on an event trigger", async () => {
    const file = join(dir, "notes.ts");
    await writeFile(
      file,
      'export default defineModule({ describe: () => ({ create: { summary: "x", reads: [], writes: [], input: { type: "object", additionalProperties: false, properties: {} } } }) });\n',
    );
    const p = await project({ triggers: [], pipelines: [], moduleFiles: { "notes/local": file } });
    expect(await eventPayloadRule.check(contextFor(p))).toEqual([]);
  });
});

describe("info rules", () => {
  it("runtime/bus-subscriber-queue fires only when the subscribed event is also an event trigger", async () => {
    const file = join(dir, "audit.ts");
    await writeFile(file, 'bus.on("page.created", async () => {});\n');
    const p = await project({
      configModules: [{ use: "@michaelthielemann/kestrel-events-queue" }],
      triggers: [{ event: "page.created", pipeline: "onCreated" }],
      moduleFiles: { "audit/local": file },
    });
    expect(await busSubscriberQueueRule.check(contextFor(p))).toHaveLength(1);
  });

  const publishing = {
    triggers: [{ event: "page.updated", pipeline: "publishPage" }],
    pipelines: [{ name: "publishPage", steps: ["delivery.publish:pages", "delivery.exportLlms"] }],
  };

  it("redirects/before-delivery passes on the boot warning of redirects-default and no other", async () => {
    const p = await project({});
    const warning = {
      code: "module-warning",
      module: "redirects/default",
      check: "redirects-before-delivery",
      message: "the old address is redirected first",
      hint: "set waitForDelivery: true",
    } as const;
    const findings = await redirectsBeforeDeliveryRule.check(
      contextFor(p, {
        check: bootCheck(
          [],
          [{ ...warning, check: "redirects-recovery" }, warning, { ...warning, module: "redirects/own" }],
        ),
      }),
    );
    expect(findings).toEqual([
      {
        id: "redirects/before-delivery",
        rule: "redirects/before-delivery",
        severity: "info",
        tier: "boot",
        where: { file: p.configFile, module: "redirects/default" },
        message: warning.message,
        suggestion: warning.hint,
        fix: { kind: "none" },
        docs: upgradingDocs("redirects-before-delivery"),
      },
    ]);
    expect(await redirectsBeforeDeliveryRule.check(contextFor(p))).toEqual([]);
  });

  it("delivery/dependents stays quiet without delivery-static or without event-triggered publishing", async () => {
    expect(await deliveryDependentsRule.check(contextFor(await project(publishing)))).toEqual([]);
    const p = await project({
      configModules: [{ use: "@michaelthielemann/kestrel-delivery-static" }],
      triggers: [{ http: "POST /publish", pipeline: "publishPage" }],
      pipelines: publishing.pipelines,
    });
    expect(await deliveryDependentsRule.check(contextFor(p))).toEqual([]);
  });

  it("delivery/dependents names the missing marking and recovery pass of a delivery-static project that publishes on events", async () => {
    const p = await project({ configModules: [{ use: "@michaelthielemann/kestrel-delivery-static" }], ...publishing });
    const findings = await deliveryDependentsRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("info");
    expect(findings[0]?.docs).toBe(upgradingDocs("delivery-dependents"));
    expect(findings[0]?.message).toContain("delivery.markDependents");
    expect(findings[0]?.message).toContain("delivery.resumeStale");
  });

  it('delivery/dependents names a render "events" configuration without its job trigger', async () => {
    const p = await project({
      configModules: [
        { use: "@michaelthielemann/kestrel-delivery-static", config: { dependencies: { render: "events" } } },
      ],
      triggers: [
        ...publishing.triggers,
        { event: "page.updated", pipeline: "pageDependents" },
        { cron: "*/5 * * * *", pipeline: "resumeStalePages" },
      ],
      pipelines: [
        ...publishing.pipelines,
        { name: "pageDependents", steps: ["delivery.markDependents:pages"] },
        { name: "resumeStalePages", steps: ["delivery.resumeStale"] },
      ],
    });
    const findings = await deliveryDependentsRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("delivery.outputStale");
    expect(findings[0]?.message).not.toContain("delivery.resumeStale");
  });

  it("delivery/dependents names a pipeline that runs delivery.checkBuild without delivery.requestIndexes", async () => {
    const wired = {
      triggers: [
        ...publishing.triggers,
        { event: "page.updated", pipeline: "pageDependents" },
        { cron: "*/5 * * * *", pipeline: "resumeStalePages" },
      ],
      pipelines: [
        ...publishing.pipelines,
        { name: "pageDependents", steps: ["delivery.markDependents:pages"] },
        { name: "resumeStalePages", steps: ["delivery.resumeStale"] },
      ],
    };
    const bare = await project({
      configModules: [{ use: "@michaelthielemann/kestrel-delivery-static" }],
      triggers: wired.triggers,
      pipelines: [...wired.pipelines, { name: "deliveryBuildCheck", steps: ["delivery.checkBuild"] }],
    });
    const findings = await deliveryDependentsRule.check(contextFor(bare));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("delivery.checkBuild without delivery.requestIndexes");
    const complete = await project({
      configModules: [{ use: "@michaelthielemann/kestrel-delivery-static" }],
      triggers: wired.triggers,
      pipelines: [
        ...wired.pipelines,
        { name: "deliveryBuildCheck", steps: ["delivery.checkBuild", "delivery.requestIndexes"] },
      ],
    });
    expect(await deliveryDependentsRule.check(contextFor(complete))).toEqual([]);
  });

  it("delivery/dependents stays quiet for a complete wiring", async () => {
    const p = await project({
      configModules: [
        { use: "@michaelthielemann/kestrel-delivery-static", config: { dependencies: { render: "events" } } },
      ],
      triggers: [
        ...publishing.triggers,
        { event: "page.updated", pipeline: "pageDependents" },
        { cron: "*/5 * * * *", pipeline: "resumeStalePages" },
        { event: "delivery.outputStale", pipeline: "republishOutput" },
      ],
      pipelines: [
        ...publishing.pipelines,
        { name: "pageDependents", steps: ["delivery.markDependents:pages"] },
        { name: "resumeStalePages", steps: ["delivery.resumeStale"] },
        { name: "republishOutput", steps: ["delivery.republishOutput"] },
      ],
    });
    expect(await deliveryDependentsRule.check(contextFor(p))).toEqual([]);
  });
  async function withHttp(http: unknown): Promise<LoadedProject> {
    const p = await project({});
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    return { ...p, input: { ...p.input, config: { ...p.input.config, http: http as never } } };
  }

  it("http/trusted-proxies names a forwarding policy that relies on the loopback default", async () => {
    for (const http of [{ trustProxy: true }, { trustedHeader: "x-real-ip" }]) {
      const findings = await trustedProxiesRule.check(contextFor(await withHttp(http)));
      expect(findings).toHaveLength(1);
      expect(findings[0]?.severity).toBe("info");
      expect(findings[0]?.message).toContain("trustedProxies");
      expect(findings[0]?.docs).toBe(upgradingDocs("http-trusted-proxies"));
    }
  });

  it("http/trusted-proxies stays quiet without a forwarding policy or with trustedProxies set", async () => {
    for (const http of [
      undefined,
      null,
      {},
      { trustProxy: false },
      { trustProxy: true, trustedProxies: ["10.0.0.0/8"] },
    ]) {
      expect(await trustedProxiesRule.check(contextFor(await withHttp(http)))).toEqual([]);
    }
  });

  it("steps/ctx-done-terminal-output fires for a local module calling ctx.done(", async () => {
    const file = join(dir, "notes.ts");
    await writeFile(file, 'steps: () => ({ create: async (ctx) => ctx.done({ id: "x" }) })\n');
    const p = await project({ moduleFiles: { "notes/local": file } });
    const findings = await ctxDoneTerminalOutputRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("terminalOutput");
    expect(findings[0]?.docs).toBe(upgradingDocs("steps-ctx-done-terminal-output"));
  });

  it("steps/ctx-done-terminal-output stays quiet for a module that never calls ctx.done(", async () => {
    const file = join(dir, "notes.ts");
    await writeFile(file, "steps: () => ({ create: async (ctx) => ok(ctx) })\n");
    const p = await project({ moduleFiles: { "notes/local": file } });
    expect(await ctxDoneTerminalOutputRule.check(contextFor(p))).toEqual([]);
  });

  it("steps/ctx-done-terminal-output stays quiet for an installed package's own file, reached through a pnpm-style node_modules layout", async () => {
    const pkgDir = join(
      dir,
      "node_modules",
      ".pnpm",
      "@michaelthielemann+kestrel-events-direct@6.0.0",
      "node_modules",
      "@michaelthielemann",
      "kestrel-events-direct",
    );
    await mkdir(join(pkgDir, "dist"), { recursive: true });
    const file = join(pkgDir, "dist", "index.js");
    await writeFile(file, 'exports.steps = () => ({ create: async (ctx) => ctx.done({ id: "x" }) });\n');
    const p = await project({ moduleFiles: { "events/direct": file } });
    expect(await ctxDoneTerminalOutputRule.check(contextFor(p))).toEqual([]);
  });
});

describe("pipelines/public-write", () => {
  const AUTHZ_USE = "@michaelthielemann/kestrel-authz-roles";
  const authz = (config: Record<string, unknown> = {}) => ({
    use: AUTHZ_USE,
    config: { roles: { editor: ["*"] }, anonymous: ["records.read"], ...config },
  });
  const step = (spec: string, description: Partial<StepDescription> = {}): PipelineStepManifest => ({
    spec,
    name: spec.split(":")[0]!,
    module: `${spec.split(".")[0]!}/test`,
    description: { summary: spec, reads: [], writes: [], ...description },
  });
  const identify = step("records.signIn", { effect: "none" });
  const read = step("records.get", { effect: "read" });
  const write = step("records.remove", { effect: "write" });
  const undeclared = step("records.legacy");
  const gate = step("authn.requireUser", { effect: "read", security: "required" });
  const limit = step("ratelimit.check:login", { effect: "write" });

  function manifestOf(
    pipelines: Array<[name: string, route: string, steps: PipelineStepManifest[]]>,
    rateLimit = false,
  ): Manifest {
    const all = pipelines.flatMap(([, , steps]) => steps);
    const steps = [
      ...new Map(
        all.map((s): [string, StepManifest] => [
          s.name,
          { name: s.name, module: s.module, factory: false, description: s.description },
        ]),
      ).values(),
    ];
    return {
      core: { version: "7.0.0" },
      contracts: [],
      modules: [],
      steps: rateLimit
        ? [
            ...steps,
            {
              name: "ratelimit.check",
              module: "ratelimit/memory",
              factory: true,
              description: { summary: "", reads: [], writes: [], effect: "write" },
            },
          ]
        : steps.filter((s) => s.name !== "ratelimit.check"),
      pipelines: pipelines.map(([name, , steps]) => ({ name, steps })),
      triggers: {
        http: pipelines.map(([pipeline, route]) => ({
          method: route.split(" ")[0]!,
          path: route.split(" ")[1]!,
          pipeline,
        })),
        events: [],
        crons: [],
      },
      warnings: [],
    };
  }

  describe("authn/account-rights", () => {
    const users = { use: "@michaelthielemann/kestrel-authn-multi", config: {} };
    const roles = {
      owner: ["*"],
      support: ["users.manage", "pages.*"],
      halfSighted: ["pages.read"],
      editor: ["pages.*", "media.write"],
      reader: ["pages.read"],
      keyholder: ["users.passwords"],
    };
    const may = (permission: string) => step(`authz.require:${permission}`, { effect: "read", security: "required" });
    const manifest = manifestOf([
      ["updateUser", "PATCH /users/:id", [gate, may("users.manage"), step("authn.updateUser", { effect: "write" })]],
      [
        "setPassword",
        "PUT /users/:id/password",
        [gate, may("users.passwords"), step("authn.setPassword", { effect: "write" })],
      ],
      ["listUsers", "GET /users", [gate, may("pages.read"), step("authn.listUsers", { effect: "read" })]],
      [
        "getPage",
        "GET /pages/:id",
        [
          gate,
          may("pages.read"),
          step("content.get:pages", { effect: "read" }),
          step("authz.fields:pages?shape=item", { effect: "none" }),
        ],
      ],
    ]);

    it("names each role that changes accounts, with the roles whose accounts it can no longer change", async () => {
      const p = await project({
        configModules: [
          authz({ roles, anonymous: [], fields: { support: { pages: ["title"] }, halfSighted: { pages: ["title"] } } }),
          users,
        ],
      });
      const findings = await accountRightsRule.check(
        contextFor(p, { check: { errors: [], warnings: [], notChecked: [], manifest } }),
      );
      expect(findings.map((f) => [f.id, f.severity, f.tier, f.fix.kind, f.where.path])).toEqual([
        ["authn/account-rights:support", "info", "boot", "manual", "roles.support"],
        ["authn/account-rights:keyholder", "info", "boot", "manual", "roles.keyholder"],
      ]);
      expect(findings[0]?.message).toContain(
        '"support" may run "updateUser", but does not have every right of the roles "owner", "editor", "reader", "keyholder"',
      );
      expect(findings[0]?.docs).toBe(upgradingDocs("authn-account-rights"));
    });

    it("names each pipeline that changes an account without a sign-in, such as a reset with a mailed token, unless a step of it says that the site acts itself", async () => {
      const set = step("authn.setPassword", { effect: "write" });
      const token = (writes: string[]) => step("app.redeem", { effect: "write", writes });
      const resets = manifestOf([
        [
          "resetPassword",
          "POST /reset/:token",
          [token(["params.id"]), set, step("authn.activateUser", { effect: "write" })],
        ],
        [
          "resetFactor",
          "POST /factor/:token",
          [token(["params.id"]), may("resets.use"), step("mfa.reset", { effect: "write" })],
        ],
        ["byHeader", "POST /users/:id/reset", [identify, may("users.manage"), step("mfa.reset", { effect: "write" })]],
        ["adapted", "POST /reset/adapted/:token", [token(["params.id", "trigger"]), set]],
        ["signUp", "POST /sign-up", [step("authn.createUser", { effect: "write" })]],
        ["setPassword", "PUT /users/:id/password", [gate, may("users.manage"), set]],
      ]);
      const check = {
        errors: [],
        warnings: [],
        notChecked: [],
        manifest: {
          ...resets,
          triggers: {
            ...resets.triggers,
            http: [...resets.triggers.http, { method: "PUT", path: "/reset/:token", pipeline: "resetPassword" }],
          },
        },
      };
      const file = join(dir, "reset.ts");
      await writeFile(file, "export {};\n");
      const p = await project({
        configModules: [authz({ roles: { owner: ["*"], editor: ["pages.*"] }, anonymous: ["resets.*"] }), users],
        pipelineFiles: { resetPassword: file },
      });
      const findings = await accountRightsRule.check(contextFor(p, { check }));
      expect(findings.map((f) => [f.id, f.severity, f.tier, f.fix.kind])).toEqual([
        ["authn/account-rights:no-sign-in:resetPassword", "warning", "boot", "manual"],
        ["authn/account-rights:no-sign-in:resetFactor", "warning", "boot", "manual"],
      ]);
      expect(findings[0]?.where).toEqual({ pipeline: "resetPassword", file });
      expect(findings[0]?.message).toContain(
        'pipeline "resetPassword" (POST /reset/:token, PUT /reset/:token) runs authn.setPassword, authn.activateUser without a sign-in before it',
      );
      expect(findings[0]?.suggestion).toContain('trigger: { kind: "event"');
      expect(findings[0]?.docs).toBe(upgradingDocs("authn-account-rights"));
      const own = await project({ configModules: [users] });
      expect(await accountRightsRule.check(contextFor(own, { check }))).toEqual([]);
      const granting = {
        name: "app/rights",
        use: "./rights.js",
        version: null,
        provides: ["authz@1"],
        requires: [],
        optional: [],
        config: { schema: {}, variables: [] },
        steps: [],
        eventHook: false,
        atomicScope: false,
        emits: [],
      };
      expect(
        (
          await accountRightsRule.check(
            contextFor(own, { check: { ...check, manifest: { ...check.manifest, modules: [granting] } } }),
          )
        ).map((f) => f.id),
      ).toEqual(["authn/account-rights:no-sign-in:resetPassword"]);
    });

    it("finds nothing when every role that changes accounts has every right, or without authn-multi", async () => {
      const check = { errors: [], warnings: [], notChecked: [], manifest };
      const all = await project({ configModules: [authz({ roles: { owner: ["*"], editor: ["pages.*"] } }), users] });
      expect(await accountRightsRule.check(contextFor(all, { check }))).toEqual([]);
      const single = await project({ configModules: [authz({ roles })] });
      expect(await accountRightsRule.check(contextFor(single, { check }))).toEqual([]);
    });
  });

  const checked = (manifest: Manifest, errors: BootProblem[] = [], warnings: BootWarning[] = []): BootCheck => ({
    errors,
    warnings,
    notChecked: [],
    manifest,
  });
  const rows = (findings: readonly Finding[]) => findings.map((f) => [f.id, f.severity, f.tier, f.fix.kind]);

  it("reports a GET pipeline that reaches a write step or a step without an effect, and one whose gate comes after the write, as errors naming the pipeline and its file", async () => {
    const file = join(dir, "pipelines.ts");
    await writeFile(file, 'definePipeline({ name: "removeOnGet", steps: ["records.signIn", "records.remove"] });\n');
    const p = await project({ configModules: [authz()], pipelineFiles: { removeOnGet: file } });
    const manifest = manifestOf([
      ["removeOnGet", "GET /records/remove", [identify, write]],
      ["legacyOnGet", "GET /records/legacy", [undeclared]],
      ["lateGate", "DELETE /records/:id", [write, gate]],
      ["gated", "DELETE /records/gated/:id", [gate, write]],
    ]);
    const findings = await publicWriteRule.check(contextFor(p, { check: checked(manifest) }));
    expect(rows(findings)).toEqual([
      ["pipelines/public-write:public-write:removeOnGet", "error", "boot", "manual"],
      ["pipelines/public-write:public-write:legacyOnGet", "error", "boot", "manual"],
      ["pipelines/public-write:public-write:lateGate", "error", "boot", "manual"],
    ]);
    expect(findings[0]?.where).toEqual({ module: "authz/roles", pipeline: "removeOnGet", file });
    expect(findings[0]?.message).toContain(
      'pipeline "removeOnGet" (GET /records/remove) lets a caller without an identity reach records.remove, which writes',
    );
    expect(findings[1]?.message).toContain("reach records.legacy, which declares no effect, which counts as a write");
    expect(findings[0]?.suggestion).toContain("authn.requireUser and authz.requireRole");
    expect(findings[0]?.suggestion).toContain("publicWrites");
    expect(findings[0]?.docs).toBe(upgradingDocs("pipelines-public-write"));
  });

  it("reports nothing for a POST pipeline that only reads, a GET pipeline that reads, or a pipeline publicWrites names", async () => {
    const manifest = manifestOf([
      ["search", "POST /records/search", [identify, read]],
      ["readRecord", "GET /records/:id", [identify, read]],
      ["removeRecord", "DELETE /records/:id", [identify, write]],
    ]);
    const p = await project({ configModules: [authz({ publicWrites: ["removeRecord"] })] });
    expect(await publicWriteRule.check(contextFor(p, { check: checked(manifest) }))).toEqual([]);
  });

  it("reports a publicWrites pipeline without ratelimit.check up front as an error while a module registers it, unless unlimitedPublicWrites names it", async () => {
    const pipelines: Array<[string, string, PipelineStepManifest[]]> = [
      ["login", "POST /login", [write]],
      ["limitedLogin", "POST /login/limited", [limit, write]],
    ];
    const listed = authz({ publicWrites: ["login", "limitedLogin"] });
    const p = await project({ configModules: [listed] });
    const findings = await publicWriteRule.check(contextFor(p, { check: checked(manifestOf(pipelines, true)) }));
    expect(rows(findings)).toEqual([
      ["pipelines/public-write:public-write-rate-limit:login", "error", "boot", "manual"],
    ]);
    expect(findings[0]?.message).toContain(
      "put ratelimit.check:<bucket> first, or name the pipeline in unlimitedPublicWrites when something in front of the server limits it",
    );
    expect(findings[0]?.suggestion).toBe(
      'put ratelimit.check:<bucket> first in "login", or name the pipeline in authz-roles\' unlimitedPublicWrites (it exists from 7.0 on and goes in with the update; ratelimit.check works on 6.x too) when something in front of the server limits it',
    );
    const named = await project({
      configModules: [authz({ publicWrites: ["login", "limitedLogin"], unlimitedPublicWrites: ["login"] })],
    });
    expect(await publicWriteRule.check(contextFor(named, { check: checked(manifestOf(pipelines, true)) }))).toEqual([]);
    expect(await publicWriteRule.check(contextFor(p, { check: checked(manifestOf(pipelines, false)) }))).toEqual([]);
  });

  it("computes no public-write on a 6.x core, whether its steps declare an effect or only some do, and lists the boot warnings of a 6.x authz-roles as errors", async () => {
    const bare = (s: PipelineStepManifest): PipelineStepManifest => ({
      ...s,
      description: { summary: s.spec, reads: [], writes: [] },
    });
    const sixCore = (manifest: Manifest): Manifest => ({ ...manifest, core: { version: "6.1.0" } });
    const manifest = sixCore(
      manifestOf([
        ["readRecord", "GET /records/:id", [bare(identify), bare(read)]],
        ["removeRecord", "DELETE /records/:id", [bare(identify), bare(write)]],
      ]),
    );
    const partial = sixCore(
      manifestOf([
        ["readRecord", "GET /records/:id", [identify, read]],
        ["removeRecord", "DELETE /records/:id", [bare(identify), bare(write)]],
        ["listRecords", "GET /records", [bare(undeclared)]],
      ]),
    );
    const p = await project({ configModules: [authz()] });
    expect(await publicWriteRule.check(contextFor(p, { check: checked(partial) }))).toEqual([]);
    const warnings: BootWarning[] = [
      {
        code: "module-warning",
        module: "authz/roles",
        check: "public-write",
        pipeline: "removeRecord",
        message: "authz/roles: removeRecord lets a caller without an identity through",
      },
      {
        code: "module-warning",
        module: "authz/roles",
        check: "public-write-rate-limit",
        pipeline: "login",
        message: "authz/roles: login skips ratelimit.check",
      },
    ];
    const findings = await publicWriteRule.check(contextFor(p, { check: checked(manifest, [], warnings) }));
    expect(rows(findings)).toEqual([
      ["pipelines/public-write:public-write:removeRecord", "error", "boot", "manual"],
      ["pipelines/public-write:public-write-rate-limit:login", "error", "boot", "manual"],
    ]);
    expect(findings[0]?.message).toBe("authz/roles: removeRecord lets a caller without an identity through");
  });

  it("reads authz-roles' attach-failed lines when there is no manifest, one finding per line it knows, its message the line", async () => {
    const p = await project({ configModules: [authz()] });
    const lines = [
      'authz/roles: pipeline "removeRecord" (DELETE /records/:id) lets a caller without an identity reach records.remove, which writes – run authn.requireUser and authz.requireRole before that step, or name the pipeline in publicWrites when it is meant to be reachable without signing in',
      'authz/roles: pipeline "login" is in publicWrites but does not run ratelimit.check before its first step outside ratelimit, so a caller without an identity can repeat it without limit – put ratelimit.check:<bucket> first, or name the pipeline in unlimitedPublicWrites when something in front of the server limits it',
      'authz/roles: pipeline "listUsers" needs a signed-in caller (authn.requireUser) but does not run authz.requireRole after it',
    ];
    const error: BootProblem = {
      code: "attach-failed",
      owner: "authz/roles",
      module: "authz/roles",
      reason: `attach() threw: ${lines.join("\n")}`,
    };
    const findings = await publicWriteRule.check(contextFor(p, { check: bootCheck([error]) }));
    expect(rows(findings)).toEqual([
      ["pipelines/public-write:public-write:removeRecord", "error", "boot", "manual"],
      ["pipelines/public-write:public-write-rate-limit:login", "error", "boot", "manual"],
    ]);
    expect(findings.map((f) => f.message)).toEqual(lines.slice(0, 2));
  });

  it("lists an exception list entry that names no pipeline as a warning", async () => {
    const p = await project({ pipelines: [{ name: "login", steps: ["authn.login"] }] });
    const warning: BootWarning = {
      code: "module-warning",
      module: "authz/roles",
      check: "unknown-pipeline",
      pipeline: "logn",
      message: 'authz/roles: publicWrites names "logn", which is no booted pipeline',
    };
    const findings = await publicWriteRule.check(contextFor(p, { check: bootCheck([], [warning]) }));
    expect(rows(findings)).toEqual([["pipelines/public-write:unknown-pipeline:logn", "warning", "boot", "manual"]]);
    expect(findings[0]?.suggestion).toBe('correct the entry "logn" to the name of a pipeline, or remove it');
  });

  it("ignores another module's warnings and errors, an unknown check and other codes", async () => {
    const p = await project({});
    const warnings: BootWarning[] = [
      { code: "module-warning", module: "other/module", check: "public-write", pipeline: "x", message: "m" },
      { code: "module-warning", module: "authz/roles", check: "missing-permission", pipeline: "x", message: "m" },
      { code: "unemitted-event", message: "m", pipeline: "x", event: "e" },
    ];
    const error: BootProblem = {
      code: "attach-failed",
      owner: "other/module",
      module: "other/module",
      reason:
        'attach() threw: authz/roles: pipeline "x" (GET /x) lets a caller without an identity reach x.y, which writes',
    };
    expect(await publicWriteRule.check(contextFor(p, { check: bootCheck([error], warnings) }))).toEqual([]);
  });
});

describe("pipelines/identity-read-order", () => {
  const SHIPPED: Record<string, string> = {
    authz: "authz/roles",
    revisions: "revisions/default",
    events: "events/queue",
    mfa: "mfa/totp",
    authn: "authn/multi",
  };
  const step = (
    spec: string,
    writes: string[] = [],
    module = SHIPPED[spec.split(".")[0]!] ?? "app/test",
  ): PipelineStepManifest => ({
    spec,
    name: spec.split(":")[0]!,
    module,
    description: { summary: spec, reads: [], writes },
  });
  const identify = step("authn.identifyUser", ["identity?"]);
  const requireUser = step("authn.requireUser", ["token", "identity"]);

  function manifestOf(pipelines: Array<[name: string, steps: PipelineStepManifest[]]>): Manifest {
    const all = pipelines.flatMap(([, steps]) => steps);
    const steps = [
      ...new Map(
        all.map((s): [string, StepManifest] => [
          s.name,
          { name: s.name, module: s.module, factory: false, description: s.description },
        ]),
      ).values(),
    ];
    return {
      core: { version: "6.1.0" },
      contracts: [],
      modules: [],
      steps,
      pipelines: pipelines.map(([name, steps]) => ({ name, steps })),
      triggers: { http: [], events: [], crons: [] },
      warnings: [],
    };
  }

  const checked = (manifest: Manifest): BootCheck => ({ errors: [], warnings: [], notChecked: [], manifest });
  const rows = (findings: readonly Finding[]) => findings.map((f) => [f.id, f.severity, f.tier, f.fix.kind]);

  it("reports each step that reads the identity or the token before the step that writes it as an error naming the pipeline, the step and its file", async () => {
    const file = join(dir, "pipelines.ts");
    await writeFile(
      file,
      'definePipeline({ name: "savePage", steps: ["authz.require:pages.write", "authn.identifyUser"] });\n',
    );
    const p = await project({ pipelineFiles: { savePage: file } });
    const manifest = manifestOf([
      [
        "savePage",
        [
          step("authz.require:pages.write"),
          step("content.update:pages", ["result"]),
          step("revisions.record:pages"),
          identify,
        ],
      ],
      ["changePassword", [step("authn.changePassword"), requireUser]],
      [
        "ordered",
        [requireUser, step("authz.require:pages.write"), step("events.emit:pages.saved"), step("authn.changePassword")],
      ],
    ]);
    const findings = await identityReadOrderRule.check(contextFor(p, { check: checked(manifest) }));
    expect(rows(findings)).toEqual([
      ["pipelines/identity-read-order:order:savePage:authz.require:pages.write", "error", "boot", "manual"],
      ["pipelines/identity-read-order:order:savePage:revisions.record:pages", "error", "boot", "manual"],
      ["pipelines/identity-read-order:order:changePassword:authn.changePassword", "error", "boot", "manual"],
    ]);
    expect(findings[0]?.where).toEqual({ pipeline: "savePage", step: "authz.require:pages.write", file });
    expect(findings[0]?.message).toBe(
      'pipeline "savePage" runs authz.require:pages.write before authn.identifyUser, which writes identity; from 7.0 on authz.require declares that it reads identity, and boot refuses the order with optional-read-order',
    );
    expect(findings[0]?.suggestion).toBe('move authn.identifyUser before authz.require:pages.write in "savePage"');
    expect(findings[2]?.message).toContain("which writes token");
    expect(findings[0]?.docs).toBe(upgradingDocs("pipelines-identity-read-order"));
  });

  it("reports a sign-up that creates the account before it signs the user in, with a way that boots", async () => {
    const p = await project({});
    const manifest = manifestOf([
      ["signUp", [step("authn.createUser", ["result"]), step("authn.login", ["token", "identity", "result"])]],
      ["signUpAs", [step("authn.createUserWithRoles:reader", ["result"]), step("authn.login", ["identity"])]],
    ]);
    const findings = await identityReadOrderRule.check(contextFor(p, { check: checked(manifest) }));
    expect(rows(findings)).toEqual([
      ["pipelines/identity-read-order:order:signUp:authn.createUser", "error", "boot", "manual"],
    ]);
    expect(findings[0]?.suggestion).toBe(
      'run authn.createUserWithRoles:<role> in place of authn.createUser in "signUp", or sign the user in with a request of its own',
    );
  });

  it("reports a reference step before the identity only where the module reports by the rights of the caller", async () => {
    const p = await project({});
    const module = "references/default";
    const steps = [step("references.guard:media", [], module), identify];
    const report = step("references.report", ["result"], module);
    const byRights = { ...report, description: { ...report.description, reads: ["identity?"] } };
    const found = async (registered: PipelineStepManifest) => {
      const manifest = manifestOf([
        ["remove", steps],
        ["report", [identify, registered]],
      ]);
      return rows(await identityReadOrderRule.check(contextFor(p, { check: checked(manifest) })));
    };
    expect(await found(report)).toEqual([]);
    expect(await found(byRights)).toEqual([
      ["pipelines/identity-read-order:order:remove:references.guard:media", "error", "boot", "manual"],
    ]);
  });

  it("warns about such a step in a project where no registered step writes the key it reads", async () => {
    const p = await project({});
    const manifest = manifestOf([
      ["notify", [step("content.update:pages", ["result"]), step("events.emit:pages.saved")]],
    ]);
    const findings = await identityReadOrderRule.check(contextFor(p, { check: checked(manifest) }));
    expect(rows(findings)).toEqual([
      ["pipelines/identity-read-order:unwritten:notify:events.emit:pages.saved", "warning", "boot", "manual"],
    ]);
    expect(findings[0]?.message).toContain(
      "no registered step writes identity; boot warns with unwritten-optional-read",
    );
  });

  it("finds nothing where an earlier step already wrote the key, even when a later step writes it again", async () => {
    const p = await project({});
    const manifest = manifestOf([
      ["setup", [requireUser, step("events.emit:account.setup"), step("mfa.startSetup", ["identity", "result"])]],
      ["optional", [identify, step("authz.require:pages.write"), requireUser]],
    ]);
    expect(await identityReadOrderRule.check(contextFor(p, { check: checked(manifest) }))).toEqual([]);
  });

  it("finds nothing for a step of the same name that a project module registers", async () => {
    const p = await project({});
    const manifest = manifestOf([
      [
        "own",
        [
          step("authz.require:pages.write", [], "app/authz"),
          step("events.emit:pages.saved", [], "app/events"),
          identify,
        ],
      ],
    ]);
    expect(await identityReadOrderRule.check(contextFor(p, { check: checked(manifest) }))).toEqual([]);
    const shipped = manifestOf([["shipped", [step("events.emit:pages.saved", [], "events/direct"), identify]]]);
    expect(rows(await identityReadOrderRule.check(contextFor(p, { check: checked(shipped) })))).toEqual([
      ["pipelines/identity-read-order:order:shipped:events.emit:pages.saved", "error", "boot", "manual"],
    ]);
  });

  it("finds nothing without a manifest, and nothing for a step that only shares a prefix with a listed one", async () => {
    const p = await project({});
    expect(await identityReadOrderRule.check(contextFor(p))).toEqual([]);
    const manifest = manifestOf([["roles", [step("authz.requireRole"), identify]]]);
    expect(await identityReadOrderRule.check(contextFor(p, { check: checked(manifest) }))).toEqual([]);
  });
});

describe("pipelines/mfa-check", () => {
  const MFA = { use: "@michaelthielemann/kestrel-mfa-totp", config: { secretKey: "k" } };

  it("inserts mfa.check right after authn.login, and leaves a pipeline that runs it there alone", async () => {
    const file = join(dir, "pipelines.ts");
    const source = [
      'definePipeline({ name: "login", steps: ["ratelimit.check:login", "authn.login", "events.emit:auth.loggedIn"] });',
      'definePipeline({ name: "signIn", steps: ["authn.login", "mfa.check"] });',
      "",
    ].join("\n");
    await writeFile(file, source);
    const p = await project({
      configModules: [MFA],
      pipelines: [
        { name: "login", steps: ["ratelimit.check:login", "authn.login", "events.emit:auth.loggedIn"] },
        { name: "signIn", steps: ["authn.login", "mfa.check"] },
      ],
      pipelineFiles: { login: file, signIn: file },
    });
    const findings = await mfaCheckRule.check(contextFor(p));
    expect(findings.map((f) => [f.where.pipeline, f.severity, f.fix.kind])).toEqual([["login", "error", "auto"]]);
    const edits = findings[0]!.fix.kind === "auto" ? findings[0]!.fix.edits : [];
    expect(applyEdits(source, edits).text).toContain(
      '"ratelimit.check:login", "authn.login", "mfa.check", "events.emit:auth.loggedIn"',
    );
    expect(findings[0]?.docs).toBe(upgradingDocs("pipelines-mfa-check"));
  });

  it("reports an mfa.check that does not follow authn.login directly as manual", async () => {
    const p = await project({
      configModules: [MFA],
      pipelines: [{ name: "login", steps: ["authn.login", "authn.loadIdentity", "mfa.check"] }],
    });
    const findings = await mfaCheckRule.check(contextFor(p));
    expect(findings.map((f) => [f.where.pipeline, f.fix.kind])).toEqual([["login", "manual"]]);
    expect(findings[0]?.suggestion).toBe("move mfa.check up to directly after authn.login");
  });

  it("finds nothing without mfa-totp", async () => {
    const p = await project({ configModules: [], pipelines: [{ name: "login", steps: ["authn.login"] }] });
    expect(await mfaCheckRule.check(contextFor(p))).toEqual([]);
  });
});

describe("steps/effect", () => {
  const stepModule = (describe: () => Record<string, unknown>): ModuleDefinition => ({
    name: "archive/local",
    provides: [],
    requires: [],
    configSchema: z.object({}),
    setup: async () => ({}),
    steps: () => ({}),
    describe: () => boundaryCast<StepDescriptions>(describe(), "host"),
  });

  it("names every step of a project module without an effect as a warning, and one with an unknown effect as an error", async () => {
    const file = join(dir, "archive.ts");
    const mod = stepModule(() => ({
      append: { summary: "a", reads: [], writes: [] },
      read: { summary: "r", reads: [], writes: [], effect: "read" },
      tag: (arg: string) => ({ summary: arg, reads: [], writes: [] }),
      drop: { summary: "d", reads: [], writes: [], effect: "delete" },
    }));
    const p = await project({ modules: [mod], moduleFiles: { "archive/local": file } });
    const findings = await stepEffectRule.check(contextFor(p));
    expect(findings.map((f) => [f.id, f.severity, f.fix.kind])).toEqual([
      ["steps/effect:archive.append", "warning", "manual"],
      ["steps/effect:archive.tag", "warning", "manual"],
      ["steps/effect:archive.drop", "error", "manual"],
    ]);
    expect(findings[0]?.where).toEqual({ module: "archive/local", file });
    expect(findings[0]?.docs).toBe(upgradingDocs("steps-effect"));
  });

  it("leaves out modules that are no project file", async () => {
    const p = await project({ modules: [stepModule(() => ({ append: { summary: "a", reads: [], writes: [] } }))] });
    expect(await stepEffectRule.check(contextFor(p))).toEqual([]);
  });
});

describe("contracts/persistence-v2", () => {
  const storing = (name: string, requires: string[], optional: string[] = []): ModuleDefinition => ({
    name,
    provides: [],
    requires: requires.map((c) => ({ name: c, methods: [] })),
    optional: optional.map((c) => ({ name: c, methods: [] })),
    configSchema: z.object({}),
    setup: async () => ({}),
  });

  it("names each project module that requires or optionally uses persistence@1", async () => {
    const file = join(dir, "notes.ts");
    const p = await project({
      modules: [storing("notes/local", ["persistence@1"], ["persistence@1"]), storing("tags/local", ["persistence@2"])],
      moduleFiles: { "notes/local": file, "tags/local": join(dir, "tags.ts") },
    });
    const findings = await persistenceV2Rule.check(contextFor(p));
    expect(findings.map((f) => [f.id, f.severity, f.fix.kind])).toEqual([
      ["contracts/persistence-v2:notes/local:requires", "error", "manual"],
      ["contracts/persistence-v2:notes/local:optionally uses", "error", "manual"],
    ]);
    expect(findings[0]?.where).toEqual({ module: "notes/local", file });
    expect(findings[0]?.docs).toBe(upgradingDocs("contracts-persistence-v2"));
  });

  it("leaves out modules that are no project file", async () => {
    const p = await project({ modules: [storing("notes/package", ["persistence@1"])] });
    expect(await persistenceV2Rule.check(contextFor(p))).toEqual([]);
  });
});

describe("contracts/renderer-v2", () => {
  const rendering = (
    name: string,
    provides: string[],
    requires: string[] = [],
    optional: string[] = [],
  ): ModuleDefinition => ({
    name,
    provides: provides.map((c) => ({ name: c, methods: [] })),
    requires: requires.map((c) => ({ name: c, methods: [] })),
    optional: optional.map((c) => ({ name: c, methods: [] })),
    configSchema: z.object({}),
    setup: async () => ({}),
  });

  it("names each project module that provides, requires or optionally uses renderer@1", async () => {
    const file = join(dir, "site.ts");
    const p = await project({
      modules: [
        rendering("site/local", ["renderer@1"], ["renderer@1"], ["renderer@1"]),
        rendering("new/local", ["renderer@2"]),
      ],
      moduleFiles: { "site/local": file, "new/local": join(dir, "new.ts") },
    });
    const findings = await rendererV2Rule.check(contextFor(p));
    expect(findings.map((f) => [f.id, f.severity, f.fix.kind])).toEqual([
      ["contracts/renderer-v2:site/local:provides", "error", "manual"],
      ["contracts/renderer-v2:site/local:requires", "error", "manual"],
      ["contracts/renderer-v2:site/local:optionally uses", "error", "manual"],
    ]);
    expect(findings[0]?.where).toEqual({ module: "site/local", file });
    expect(findings[0]?.docs).toBe(upgradingDocs("contracts-renderer-v2"));
  });

  it("leaves out modules that are no project file", async () => {
    const p = await project({ modules: [rendering("site/package", ["renderer@1"])] });
    expect(await rendererV2Rule.check(contextFor(p))).toEqual([]);
  });
});

describe("contracts/insights-v2", () => {
  const reading = (
    name: string,
    provides: string[],
    requires: string[] = [],
    optional: string[] = [],
  ): ModuleDefinition => ({
    name,
    provides: provides.map((c) => ({ name: c, methods: [] })),
    requires: requires.map((c) => ({ name: c, methods: [] })),
    optional: optional.map((c) => ({ name: c, methods: [] })),
    configSchema: z.object({}),
    setup: async () => ({}),
  });

  it("names each project module that provides, requires or optionally uses insights@1", async () => {
    const file = join(dir, "status.ts");
    const p = await project({
      modules: [
        reading("status/local", ["insights@1"], ["insights@1"], ["insights@1"]),
        reading("new/local", [], ["insights@2"]),
      ],
      moduleFiles: { "status/local": file, "new/local": join(dir, "new.ts") },
    });
    const findings = await insightsV2Rule.check(contextFor(p));
    expect(findings.map((f) => [f.id, f.severity, f.fix.kind])).toEqual([
      ["contracts/insights-v2:status/local:provides", "error", "manual"],
      ["contracts/insights-v2:status/local:requires", "error", "manual"],
      ["contracts/insights-v2:status/local:optionally uses", "error", "manual"],
    ]);
    expect(findings.map((f) => f.message)).toEqual([
      'module "status/local" provides "insights@1"; from 7.0.0 on readers use "insights@2": the module fails to load, or boots with an older copy of the contracts package and nobody reads what it provides',
      'module "status/local" requires "insights@1"; from 7.0.0 on insights provides "insights@2", and the module fails to load or to boot',
      'module "status/local" optionally uses "insights@1"; from 7.0.0 on insights provides "insights@2", and the module fails to load or to boot',
    ]);
    expect(findings[0]?.where).toEqual({ module: "status/local", file });
    expect(findings[0]?.docs).toBe(upgradingDocs("contracts-insights-v2"));
  });

  it("leaves out modules that are no project file", async () => {
    const p = await project({ modules: [reading("status/package", [], ["insights@1"])] });
    expect(await insightsV2Rule.check(contextFor(p))).toEqual([]);
  });

  it("is one of the rules a project is checked with", () => {
    expect(JUMP_RULES).toContain(insightsV2Rule);
  });
});

describe("authn/password-hash", () => {
  const VALID = "scrypt$00112233445566778899aabbccddeeff$" + "ab".repeat(64);

  it("names a three-part hash that checks no password or has further parts, in authn-single and in authn-multi's bootstrap", async () => {
    const p = await project({
      configModules: [
        { use: "@michaelthielemann/kestrel-authn-single", config: { username: "a", passwordHash: `${VALID}$extra` } },
        {
          use: "@michaelthielemann/kestrel-authn-multi",
          config: { bootstrap: { username: "a", passwordHash: "scrypt$abcd$zz" } },
        },
      ],
    });
    const findings = await passwordHashRule.check(contextFor(p));
    expect(findings.map((f) => [f.where.path, f.severity, f.fix.kind])).toEqual([
      ["passwordHash", "error", "manual"],
      ["bootstrap.passwordHash", "error", "manual"],
    ]);
    expect(findings[0]?.message).toContain("it has more than three parts");
    expect(findings[1]?.message).toContain("its hash is not hex of even length");
    expect(findings.map((f) => f.message).join("\n")).not.toContain("scrypt$abcd$zz");
  });

  it("finds nothing for a usable or a scrypt2 hash", async () => {
    const p = await project({
      configModules: [
        { use: "@michaelthielemann/kestrel-authn-single", config: { username: "a", passwordHash: VALID } },
        {
          use: "@michaelthielemann/kestrel-authn-multi",
          config: { bootstrap: { username: "a", passwordHash: "scrypt2$16384$8$5$00$11" } },
        },
      ],
    });
    expect(await passwordHashRule.check(contextFor(p))).toEqual([]);
  });
});

describe("authn/hash-format", () => {
  it("tells an authn-multi project without hashFormat that it writes scrypt2 from 7.0.0 on, and stays silent once it is set", async () => {
    const unset = await project({ configModules: [{ use: "@michaelthielemann/kestrel-authn-multi", config: {} }] });
    const findings = await hashFormatRule.check(contextFor(unset));
    expect(findings.map((f) => [f.severity, f.fix.kind, f.where.path])).toEqual([["info", "none", "hashFormat"]]);
    expect(findings[0]?.message).toContain("kestrel before 6.1.0 refuses scrypt2");
    expect(findings[0]?.docs).toBe(upgradingDocs("authn-hash-format"));
    const set = await project({
      configModules: [{ use: "@michaelthielemann/kestrel-authn-multi", config: { hashFormat: "scrypt" } }],
    });
    expect(await hashFormatRule.check(contextFor(set))).toEqual([]);
  });
});
