import { afterEach, describe, expect, it, vi } from "vitest";
import { OpsError } from "../errors.ts";
import { jsonBytes, keys } from "../layout.ts";
import { LOCATION } from "../harness.fixture.ts";
import { deploy } from "./deploy.ts";
import { checkGate, findReceipt } from "./gate.ts";
import { createUpdateHarness, type UpdateHarness, type UpdateHarnessOptions } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { UPDATE_PIN_PREFIX, updateKeys } from "./layout.ts";
import { planHash } from "./plan.ts";
import type { ReadyProbe } from "./target.ts";
import type { UpdateContext, UpdatePlan, UpdateReceipt, UpdateRecord, UpdateRun, UpdateRunState } from "./types.ts";
import type * as Storages from "./storages.ts";

vi.mock("./storages.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Storages>()),
  releaseStorages: async () => [],
}));

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

const harness = (...args: Parameters<typeof createUpdateHarness>): UpdateHarness => {
  const h = createUpdateHarness(...args);
  harnesses.push(h);
  return h;
};

const OLD = { "@michaelthielemann/kestrel": "5.8.1" };
const NEW = { "@michaelthielemann/kestrel": "6.0.0" };

const plan = (overrides: Partial<UpdatePlan> = {}): UpdatePlan => ({
  versions: { from: OLD, to: NEW },
  storage: [],
  content: [],
  questions: [],
  ...overrides,
});
const pending: UpdatePlan["storage"] = [
  {
    module: "media/default",
    id: "media-default:key-layout",
    kind: "auto",
    blobWrites: true,
    pending: 4,
    introducedIn: "6.0.0",
    stored: null,
  },
];

async function writeReceipt(
  ctx: UpdateContext,
  of: UpdatePlan,
  runId = "prep01",
  createdAt = 1,
): Promise<UpdateReceipt> {
  const hash = planHash(of);
  const receipt: UpdateReceipt = {
    schema: "kestrel-ops/update-receipt@1",
    env: "prod",
    runId,
    createdAt,
    tool: ctx.tool,
    versions: of.versions,
    planHash: hash,
    plan: of,
    rehearsal: {
      ok: true,
      checks: [{ name: "database-check", ok: true, detail: "no problem found", accepted: [] }],
      timings: {},
      peakRssBytes: null,
      fullMedia: false,
    },
  };
  await ctx.backups.put(LOCATION + updateKeys.receipt("prod", hash, runId), jsonBytes(receipt));
  return receipt;
}

const run = (state: UpdateRunState): UpdateRun => ({
  runId: "earlier1",
  env: "prod",
  records: [],
  state,
  lastDone: null,
  lastSeq: 0,
  receipt: null,
  stagedDroplet: null,
  previousDroplet: null,
  cutoverBackup: null,
  promoted: null,
  versions: null,
  instanceState: [],
  areas: null,
  startedAt: 0,
  lastAt: 0,
});

async function refusal(promise: Promise<unknown>): Promise<OpsError> {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  if (!(error instanceof OpsError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

describe("the deploy gate", () => {
  it("refuses a version change without a matching receipt with exit 1", async () => {
    const ctx = await harness().context();
    const error = await refusal(checkGate(ctx, plan(), []));
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("update prepare");
  });

  it("refuses with exit 2 a pending content migration without update.localBoot, and a release configuration the target refuses, and records the configuration's fingerprint", async () => {
    const h = harness();
    const ctx = await h.context();
    const ordinary = plan({ versions: { from: NEW, to: NEW } });
    const content = await refusal(checkGate(ctx, { ...ordinary, content: ["count-hits"] }, []));
    expect(content.exitCode).toBe(2);
    expect(content.message).toContain("update.localBoot");
    h.target.configurationProblem = "manifest.yml: target.vars names no source for ((device-key))";
    const configured = await refusal(checkGate(ctx, ordinary, []));
    expect(configured.exitCode).toBe(2);
    expect(configured.message).toContain("((device-key))");
    h.target.configurationProblem = null;
    expect((await checkGate(ctx, ordinary, [])).configuration).toMatch(/^[0-9a-f]{64}$/);
  });

  describe("a variable the host names as required for the start", () => {
    const ordinary = plan({ versions: { from: NEW, to: NEW } });
    const requiredEnv = { EXAMPLE_SITE: "run setenv EXAMPLE_SITE <name of the site>", EXAMPLE_KEY: "" };

    const required = async (
      env: Record<string, string>,
      release: Record<string, string | null> = {},
    ): Promise<{ h: UpdateHarness; ctx: UpdateContext }> => {
      const h = harness({ from: { runtime: "7.0.0" }, to: { env: release } });
      await h.target.start();
      const ctx = await h.context();
      ctx.host = { requiredEnv };
      Object.assign(h.target.configuration.env, env);
      h.target.actions.length = 0;
      return { h, ctx };
    };

    const TEXT =
      "the app's own variables and the configuration of the release, the two places looked at, hold no value for EXAMPLE_SITE, EXAMPLE_KEY; unless the app gets one from elsewhere, such as a variable group, a bound service or the start command, the release refuses to start after the stop";
    const HINT =
      "run setenv EXAMPLE_SITE <name of the site>; set EXAMPLE_KEY on the app of prod, or in the configuration of the release";

    it("is asked about before the stop when neither the app nor the release's configuration sets it, with the fix the host names, and --yes does not answer it", async () => {
      const { h, ctx } = await required({});
      expect(ctx.answers.yes).toBe(true);
      const ended = await deploy(ctx);
      expect(ended).toMatchObject({ exitCode: 1, state: "untouched" });
      expect(ended.message).toBe(
        `the deploy stopped at gate before the app was stopped; production is unchanged: stopped: "missing-env" needs an answer ("missing-env": "accept" in --answers; --yes does not answer it). ${TEXT}`,
      );
      expect(ended.notes?.hint).toBe(HINT);
      expect(h.output.warn).not.toContain(TEXT);
      expect(h.target.actions).toEqual([]);
      expect((await h.target.status()).state).toBe("started");
    });

    it("lets the deploy through once accepted, and warns when the answers file accepts it", async () => {
      const { h, ctx } = await required({});
      ctx.answers.answers["missing-env"] = "accept";
      expect((await checkGate(ctx, ordinary, [])).ordinary).toBe(true);
      expect(h.output.warn).toEqual([TEXT]);
      expect(h.output.hints).toEqual([HINT]);
    });

    it("is not asked about for a deploy the gate refuses anyway", async () => {
      const { ctx } = await required({});
      ctx.answers.prompt = async () => Promise.reject(new Error("asked without a need"));
      expect((await refusal(checkGate(ctx, ordinary, [run("down")]))).message).toContain("update run earlier1 is down");
      expect((await refusal(checkGate(ctx, plan(), []))).message).toContain("update prepare");
    });

    it("counts an empty value as none, also of a variable kept as a fingerprint, and one the release's configuration empties or removes", async () => {
      for (const [env, release, missing] of [
        [{ EXAMPLE_SITE: "", EXAMPLE_KEY: "k" }, {}, "EXAMPLE_SITE"],
        [{ EXAMPLE_SITE: "main", EXAMPLE_KEY: "" }, {}, "EXAMPLE_KEY"],
        [{ EXAMPLE_SITE: "main", EXAMPLE_KEY: "k" }, { EXAMPLE_SITE: "" }, "EXAMPLE_SITE"],
        [{ EXAMPLE_SITE: "main", EXAMPLE_KEY: "k" }, { EXAMPLE_KEY: null }, "EXAMPLE_KEY"],
      ] as const) {
        const { h, ctx } = await required(env, release);
        h.target.vaultNames.add("EXAMPLE_KEY");
        const error = await refusal(checkGate(ctx, ordinary, []));
        expect([error.exitCode, error.element]).toEqual([1, "missing-env"]);
        expect(error.message).toContain(`hold no value for ${missing}; `);
      }
    });

    it("lets the deploy through when the app or the release's configuration sets it, and reads nothing for a host that names none", async () => {
      const { ctx } = await required({ EXAMPLE_KEY: "k" }, { EXAMPLE_SITE: "main" });
      expect((await checkGate(ctx, ordinary, [])).ordinary).toBe(true);
      const { h, ctx: plain } = await required({});
      plain.host = {};
      h.target.readConfiguration = async () => Promise.reject(new Error("read without a need"));
      expect((await checkGate(plain, ordinary, [])).ordinary).toBe(true);
    });

    it("only gets a warning when the target does not tell which variables the release's configuration sets", async () => {
      const { h, ctx } = await required({ EXAMPLE_KEY: "k" });
      h.target.checkReleaseConfiguration = async () => ({ fingerprint: "0".repeat(64) });
      expect((await checkGate(ctx, ordinary, [])).ordinary).toBe(true);
      expect(h.output.warn).toContain(
        "the app's own variables hold no value for EXAMPLE_SITE, and the target does not tell whether the configuration of the release sets one; without one the release refuses to start after the stop",
      );
      expect(h.output.hints).toContain("run setenv EXAMPLE_SITE <name of the site>");
      h.target.checkReleaseConfiguration = async () => ({ fingerprint: null });
      expect((await refusal(checkGate(ctx, ordinary, []))).element).toBe("missing-env");
    });
  });

  it("refuses a pending storage migration without a matching receipt, also when the versions stay", async () => {
    const ctx = await harness().context();
    expect(
      (await refusal(checkGate(ctx, plan({ versions: { from: NEW, to: NEW }, storage: pending }), []))).exitCode,
    ).toBe(1);
  });

  it("lets a change through with the receipt of its plan and versions, and refuses one for other versions", async () => {
    const ctx = await harness().context();
    const changing = plan({ storage: pending });
    await writeReceipt(
      ctx,
      { ...changing, versions: { from: OLD, to: { "@michaelthielemann/kestrel": "6.0.1" } } },
      "prep00",
    );
    expect((await refusal(checkGate(ctx, changing, []))).exitCode).toBe(1);
    await writeReceipt(ctx, changing, "prep01", 1);
    await writeReceipt(ctx, { ...changing, storage: [{ ...pending[0]!, pending: 99 }] }, "prep02", 2);
    const passed = await checkGate(ctx, changing, []);
    expect(passed.ordinary).toBe(false);
    expect(passed.receipt?.runId).toBe("prep02");
    expect(passed.planHash).toBe(planHash(changing));
    expect(await findReceipt(ctx, passed.planHash, { "@michaelthielemann/kestrel": "7.0.0" })).toBeNull();
  });

  it("lets an ordinary deploy through without a receipt", async () => {
    const ctx = await harness().context();
    const passed = await checkGate(ctx, plan({ versions: { from: NEW, to: NEW } }), []);
    expect(passed).toMatchObject({ ordinary: true, receipt: null, accepts: null });
  });

  it("refuses more than one desired or running instance and an active rolling deployment", async () => {
    const h = harness();
    const ordinary = plan({ versions: { from: NEW, to: NEW } });
    const ctx = await h.context();
    h.target.instances = 2;
    expect((await refusal(checkGate(ctx, ordinary, []))).message).toContain("2 instances");
    h.target.instances = 1;
    h.target.preflight = async () => ({ instances: 1, running: 2, activeDeployment: null, healthCheck: "http" });
    expect((await refusal(checkGate(ctx, ordinary, []))).exitCode).toBe(1);
    h.target.preflight = async () => ({ instances: 1, running: 1, activeDeployment: "rolling", healthCheck: "http" });
    expect((await refusal(checkGate(ctx, ordinary, []))).message).toContain("rolling");
  });

  it("refuses with exit 2 a target whose readiness check answers ready for any running instance", async () => {
    const h = harness();
    const ctx = await h.context();
    h.target.preflight = async () => ({
      instances: 1,
      running: 1,
      activeDeployment: null,
      healthCheck: "port",
      readinessChecked: false,
    });
    const error = await refusal(checkGate(ctx, plan({ versions: { from: NEW, to: NEW } }), []));
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain("readiness");
  });

  it("refuses while an earlier run is open and accepts a verified one implicitly", async () => {
    const ctx = await harness().context();
    const ordinary = plan({ versions: { from: NEW, to: NEW } });
    for (const state of ["deploying", "down", "verifying", "halted", "rolling-back"] as const)
      expect((await refusal(checkGate(ctx, ordinary, [run(state)]))).exitCode, state).toBe(1);
    expect((await checkGate(ctx, ordinary, [run("verified")])).accepts).toBe("earlier1");
    expect((await checkGate(ctx, ordinary, [run("accepted")])).accepts).toBeNull();
    expect((await checkGate(ctx, ordinary, [run("rolled-back")])).accepts).toBeNull();
  });

  it("refuses while an earlier verified or accepted run has not retired its previous releases, and names update resume", async () => {
    const ctx = await harness().context();
    const ordinary = plan({ versions: { from: NEW, to: NEW } });
    const at = (step: string, state: UpdateRecord["state"], data: Record<string, unknown> = {}): UpdateRecord => ({
      seq: 0,
      step,
      state,
      at: 0,
      phase: "deploy",
      data,
    });
    const verify = at("verify", "done", { verdict: "passed" });
    for (const state of ["verified", "accepted"] as const) {
      const pending = { ...run(state), records: [verify, at("retire", "failed", { error: "cf exited 1" })] };
      const error = await refusal(checkGate(ctx, ordinary, [pending]));
      expect(error.exitCode, state).toBe(1);
      expect(error.message).toContain("kestrel update resume --env prod --run earlier1");
    }
    expect(
      (await checkGate(ctx, ordinary, [{ ...run("verified"), records: [verify, at("retire", "done")] }])).accepts,
    ).toBe("earlier1");
  });

  it("refuses while any earlier run is open, also behind later runs it refused, and names the command that finishes it", async () => {
    const ctx = await harness().context();
    const ordinary = plan({ versions: { from: NEW, to: NEW } });
    const refused = { ...run("untouched"), runId: "later01" };
    const halted = await refusal(checkGate(ctx, ordinary, [run("halted"), refused, { ...refused, runId: "later02" }]));
    expect(halted.message).toContain("update run earlier1 is halted");
    expect(halted.message).toContain("kestrel update resume --env prod --run earlier1");
    expect((await refusal(checkGate(ctx, ordinary, [run("deploying"), refused]))).message).toContain(
      "kestrel update abort --env prod --run earlier1",
    );
    expect((await checkGate(ctx, ordinary, [run("verified"), refused])).accepts).toBe("earlier1");
    expect(
      (await checkGate(ctx, ordinary, [run("verified"), { ...run("rolled-back"), runId: "later01" }])).accepts,
    ).toBeNull();
  });
});

describe("an ordinary deploy", { timeout: 30_000 }, () => {
  it("runs without a receipt and still takes a verified cutover backup, which only the retention keeps", async () => {
    const h = harness({ from: { runtime: "6.0.0" }, to: { runtime: "6.0.0" } });
    await h.target.start();
    await h.target.app?.seed();
    const retire = vi.fn(async () => ({ droplets: [], revisions: [], savedDroplet: null, kept: [], leftovers: [] }));
    const ctx = await h.context({ steps: { retire } });
    const outcome = await deploy(ctx);
    expect(outcome.exitCode).toBe(0);
    const { receipt, cutoverBackup } = await readUpdateRun(ctx, ctx.run.id);
    expect(receipt).toBeNull();
    if (cutoverBackup === null) throw new Error("no cutover backup");
    expect(cutoverBackup).toMatch(/-cutover-/);
    expect(await h.store.head(LOCATION + keys.pin(cutoverBackup, UPDATE_PIN_PREFIX + ctx.run.id))).toBeNull();
    expect((await h.store.list(LOCATION + `backups/${cutoverBackup}/verify/`)).length).toBeGreaterThan(0);
    expect(await h.store.head(LOCATION + keys.manifest(cutoverBackup))).not.toBeNull();
  });
});

describe("the readiness check of the running app in the gate", () => {
  const ordinary = plan({ versions: { from: NEW, to: NEW } });
  const failures: Array<[string, ReadyProbe]> = [
    ["403", { outcome: "unverifiable", status: 403, reason: "the readiness check is not allowed from here" }],
    ["404", { outcome: "unverifiable", status: 404, reason: "the readiness check answered 404" }],
    ["a redirect", { outcome: "unverifiable", status: 302, reason: "the readiness check answered 302" }],
    ["429", { outcome: "unverifiable", status: 429, reason: "the readiness check answered 429" }],
    ["a timeout", { outcome: "unverifiable", status: null, reason: "no answer within 5000 ms", unanswered: true }],
    ["no connection", { outcome: "unverifiable", status: null, reason: "no connection", unanswered: true }],
  ];
  const passing: Array<[string, ReadyProbe]> = [
    ["ready", { outcome: "ready", status: 200 }],
    ["starting", { outcome: "starting", status: 503 }],
    ["not-ready", { outcome: "not-ready", status: 503 }],
    [
      "an unverifiable answer without an instance that runs",
      { outcome: "unverifiable", status: null, reason: "no instance runs" },
    ],
  ];

  async function running(
    update: UpdateHarnessOptions["update"],
    probe: ReadyProbe,
    instances = 1,
  ): Promise<{ h: UpdateHarness; ctx: UpdateContext; probed: ReturnType<typeof vi.fn> }> {
    const h = harness(update === undefined ? {} : { update });
    const preflight = h.target.preflight.bind(h.target);
    h.target.preflight = async () => ({ ...(await preflight()), running: instances });
    const probed = vi.fn(async () => probe);
    h.target.probeReady = probed;
    return { h, ctx: await h.context(), probed };
  }

  it.each(failures)(
    "refuses with exit 1 before anything changes and names the reason when the check answers %s and update.refuseUnreachableReadiness is set",
    async (_name, probe) => {
      const { h, ctx } = await running({ refuseUnreachableReadiness: true }, probe);
      const error = await refusal(checkGate(ctx, ordinary, []));
      expect(error.exitCode).toBe(1);
      expect(error.message).toContain(probe.outcome === "unverifiable" ? probe.reason : "");
      expect(error.message).toContain("update.refuseUnreachableReadiness");
      expect(h.target.actions).toEqual([]);
    },
  );

  it.each(failures)(
    "only warns and lets the gate through when the check answers %s and the option is not set",
    async (_name, probe) => {
      const { h, ctx } = await running(undefined, probe);
      expect((await checkGate(ctx, ordinary, [])).ordinary).toBe(true);
      expect(h.output.warn).toHaveLength(1);
      expect(h.output.warn[0]).toContain(probe.outcome === "unverifiable" ? probe.reason : "");
      expect(h.output.hints).toEqual([
        "make the readiness check reachable from here, or set update.refuseUnreachableReadiness to true, which ends such a deploy before the stop",
      ]);
    },
  );

  it.each(passing)(
    "lets the gate through without a warning when the check answers %s, also with the option set",
    async (_name, probe) => {
      for (const update of [undefined, { refuseUnreachableReadiness: true }]) {
        const { h, ctx } = await running(update, probe);
        await checkGate(ctx, ordinary, []);
        expect(h.output.warn).toEqual([]);
      }
    },
  );

  it("probes once more after a timeout and lets the gate through when the second probe answers", async () => {
    const timeout: ReadyProbe = {
      outcome: "unverifiable",
      status: null,
      reason: "no answer within 5000 ms",
      unanswered: true,
    };
    const { h, ctx, probed } = await running({ refuseUnreachableReadiness: true }, timeout);
    probed.mockResolvedValueOnce(timeout).mockResolvedValueOnce({ outcome: "ready", status: 200 });
    await checkGate(ctx, ordinary, []);
    expect(probed).toHaveBeenCalledTimes(2);
    expect(h.output.warn).toEqual([]);
  });

  it("words a double timeout by its reason and a refused answer as one the machine cannot get", async () => {
    const timeout = await running(
      { refuseUnreachableReadiness: true },
      { outcome: "unverifiable", status: null, reason: "no answer within 5000 ms", unanswered: true },
    );
    const timedOut = await refusal(checkGate(timeout.ctx, ordinary, []));
    expect(timeout.probed).toHaveBeenCalledTimes(2);
    expect(timedOut.message).toContain("timed out twice");
    const refused = await running(
      { refuseUnreachableReadiness: true },
      { outcome: "unverifiable", status: 302, reason: "the readiness check answered 302" },
    );
    const answered = await refusal(checkGate(refused.ctx, ordinary, []));
    expect(refused.probed).toHaveBeenCalledTimes(1);
    expect(answered.message).toContain("cannot be made from this machine (HTTP 302");
    expect(answered.message).not.toContain("timed out");
  });

  it("leaves the refusals of the configuration, with exit 2, before the readiness check", async () => {
    const { h, ctx, probed } = await running(
      { refuseUnreachableReadiness: true },
      { outcome: "unverifiable", status: 403, reason: "forbidden" },
    );
    h.target.configurationProblem = "manifest.yml: target.vars names no source for ((device-key))";
    expect((await refusal(checkGate(ctx, ordinary, []))).exitCode).toBe(2);
    expect((await refusal(checkGate(ctx, { ...ordinary, content: ["count-hits"] }, []))).exitCode).toBe(2);
    expect(probed).not.toHaveBeenCalled();
  });

  it("does not probe when no instance runs", async () => {
    const { h, ctx, probed } = await running(
      { refuseUnreachableReadiness: true },
      { outcome: "unverifiable", status: 403, reason: "forbidden" },
      0,
    );
    await checkGate(ctx, ordinary, []);
    expect(probed).not.toHaveBeenCalled();
    expect(h.output.warn).toEqual([]);
  });

  it("does not refuse for a probe that throws", async () => {
    const { h, ctx } = await running({ refuseUnreachableReadiness: true }, { outcome: "ready", status: 200 });
    h.target.probeReady = async () => {
      throw new OpsError("the platform does not answer", 1, "target");
    };
    await checkGate(ctx, ordinary, []);
    expect(h.output.warn).toEqual([]);
  });
});
