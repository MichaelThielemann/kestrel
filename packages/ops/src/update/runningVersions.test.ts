import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readManifest } from "../backup.ts";
import { deploy } from "./deploy.ts";
import { fakeRelease } from "./fakeUpdateTarget.fixture.ts";
import { createUpdateHarness, type UpdateHarness, type UpdateHarnessOptions } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { prepare } from "./prepare.ts";
import { UPDATE_EXIT, type UpdateRun } from "./types.ts";

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

async function running(options: UpdateHarnessOptions = {}): Promise<UpdateHarness> {
  const h = createUpdateHarness(options);
  harnesses.push(h);
  await h.target.start();
  await h.target.app?.seed();
  return h;
}

const gateVersions = (run: UpdateRun): unknown =>
  run.records.find((r) => r.phase === "deploy" && r.step === "gate" && r.state === "done")?.data.versions;

describe("the running versions of an update", { timeout: 60_000 }, () => {
  it("never come from the installed packages of the release's own project, which prepare then reports as unknown", async () => {
    const h = await running();
    h.target.reported = fakeRelease({ runtime: "6.0.0" }).versions;
    h.target.packagesFrom = h.root;
    const { receipt, outcome } = await prepare(await h.context({ command: "update prepare" }), { fullMedia: false });
    expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.done);
    expect(receipt.versions.from).toBeNull();
  });

  it("come from a target that reads them outside the release's project", async () => {
    const h = await running();
    h.target.packagesFrom = join(h.root, "deployed");
    const { receipt } = await prepare(await h.context({ command: "update prepare" }), { fullMedia: false });
    expect(receipt.versions.from?.["@michaelthielemann/kestrel"]).toBe("6.0.0");
  });

  it("come from the receipt when the deploy's target reports none, and the cutover backup records them", async () => {
    const h = await running({ update: { sealTimeoutSeconds: 20 } });
    const { receipt } = await prepare(await h.context({ command: "update prepare" }), { fullMedia: false });
    expect(receipt.versions.from?.["@michaelthielemann/kestrel-replication-sqlite"]).toBe("6.0.0");
    h.target.reported = {};
    const ctx = await h.context();
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.done);
    const run = await readUpdateRun(ctx, ctx.run.id);
    expect(gateVersions(run)).toMatchObject({ from: { "@michaelthielemann/kestrel": "6.0.0" } });
    expect(run.records.find((r) => r.phase === "deploy" && r.step === "seal" && r.state === "done")?.data.state).toBe(
      "sealed",
    );
    expect((await readManifest(ctx, run.cutoverBackup ?? ""))?.versions).toMatchObject({
      "@michaelthielemann/kestrel": "6.0.0",
    });
  });

  it("when neither the target, an earlier deploy nor the receipt names them, prepare says how to name them and the deploy takes the major from the seal", async () => {
    const h = await running({ update: { sealTimeoutSeconds: 2 } });
    h.target.reported = {};
    await prepare(await h.context({ command: "update prepare" }), { fullMedia: false });
    expect(h.output.hints).toContain(
      "point the target's dir at an installation of the running release and run update prepare again",
    );
    const ctx = await h.context();
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.done);
    const run = await readUpdateRun(ctx, ctx.run.id);
    expect(gateVersions(run)).toMatchObject({ from: null });
    expect(run.records.find((r) => r.phase === "deploy" && r.step === "seal" && r.state === "done")?.data.state).toBe(
      "sealed",
    );
    expect((await readManifest(ctx, run.cutoverBackup ?? ""))?.major).toBe(6);
  });

  it("are not taken from the release's own installation, also not by the deploy", async () => {
    const h = await running({ update: { sealTimeoutSeconds: 2 } });
    h.target.reported = fakeRelease({ runtime: "6.0.0" }).versions;
    h.target.packagesFrom = h.root;
    const { receipt } = await prepare(await h.context({ command: "update prepare" }), { fullMedia: false });
    expect(receipt.versions.from).toBeNull();
    const ctx = await h.context();
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.done);
    const run = await readUpdateRun(ctx, ctx.run.id);
    expect(gateVersions(run)).toMatchObject({ from: null });
  });
});
