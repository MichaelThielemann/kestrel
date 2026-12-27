import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keys, parseJsonOrNull } from "../layout.ts";
import { MemoryBucket, memoryStore } from "../memoryStore.ts";
import { CloudFoundryRun, RUN_LOCATION } from "./cloudFoundryRun.fixture.ts";
import { updateEndToEnd } from "./endToEnd.fixture.ts";
import { UPDATE_EXIT } from "./types.ts";

describe("an update run of an app on the stub Cloud Foundry platform", () => {
  updateEndToEnd(() => ({ store: memoryStore(new MemoryBucket("kestrel-test")), close: () => undefined }));
});

describe("a read the platform refuses", { timeout: 60_000 }, () => {
  const runs: CloudFoundryRun[] = [];
  afterEach(async () => {
    for (const run of runs.splice(0)) await run.dispose();
  });

  async function platform(): Promise<CloudFoundryRun> {
    const run = await CloudFoundryRun.create(memoryStore(new MemoryBucket("kestrel-test")), { version: "6.0.0" });
    runs.push(run);
    run.addRelease({ version: "6.0.1" });
    run.cf.routes.unshift(({ method, url }) =>
      method === "GET" && url.pathname === "/v3/audit_events"
        ? {
            code: 0,
            stdout: JSON.stringify({ errors: [{ code: 10005, title: "CF-BadQueryParameter", detail: "refused" }] }),
            stderr: "",
          }
        : undefined,
    );
    return run;
  }

  const runIdOf = (json: Record<string, unknown>): string => String(json.runId);

  it("ends update prepare in the step preflight, writes no receipt and changes nothing", async () => {
    const s = await platform();
    const prepared = await s.update(["prepare"]);
    expect(prepared.code, prepared.stderr).toBe(UPDATE_EXIT.refused);
    expect(prepared.stdout + prepared.stderr).toContain("/v3/audit_events?target_guids=");
    expect(prepared.stdout + prepared.stderr).toContain("CF-BadQueryParameter");
    expect(
      (await s.run(runIdOf(prepared.json))).records.some((r) => r.step === "preflight" && r.state === "failed"),
    ).toBe(true);
    expect(await s.store.list(`${RUN_LOCATION}updates/prod/receipts/`)).toEqual([]);
    expect(s.cf.actions).toEqual([]);
  });

  it("ends update deploy in the step gate before the app is stopped", async () => {
    const s = await platform();
    const deployed = await s.update(["deploy"]);
    expect(deployed.code, deployed.stderr).toBe(UPDATE_EXIT.refused);
    expect(deployed.stdout + deployed.stderr).toContain("stopped at gate");
    expect(deployed.stdout + deployed.stderr).toContain("/v3/audit_events?target_guids=");
    expect(s.cf.actions).toEqual([]);
    expect(s.cf.calls.some((argv) => argv[0] === "create-package")).toBe(false);
    expect((await s.run(runIdOf(deployed.json))).records.some((r) => r.step === "gate" && r.state === "failed")).toBe(
      true,
    );
    expect(s.current().version).toBe("6.0.0");
  });
});

describe("the major of the cutover backup on the Cloud Foundry target", { timeout: 120_000 }, () => {
  const runs: CloudFoundryRun[] = [];
  afterEach(async () => {
    for (const run of runs.splice(0)) await run.dispose();
  });

  async function deployed(
    kestrelVersion: string | null,
  ): Promise<{ manifest: Record<string, unknown>; output: string }> {
    const s = await CloudFoundryRun.create(memoryStore(new MemoryBucket("kestrel-test")), {
      version: "6.0.0",
      kestrelVersion,
    });
    runs.push(s);
    s.addRelease({ version: "6.1.0" });
    const release = join(s.root, "releases", "6.1.0");
    mkdirSync(join(release, "node_modules", "@michaelthielemann", "kestrel"), { recursive: true });
    writeFileSync(
      join(release, "package.json"),
      JSON.stringify({ name: "example-site", private: true, dependencies: { "@michaelthielemann/kestrel": "6.1.0" } }),
    );
    writeFileSync(
      join(release, "node_modules", "@michaelthielemann", "kestrel", "package.json"),
      JSON.stringify({ name: "@michaelthielemann/kestrel", version: "6.1.0" }),
    );
    const target = { dir: "releases/6.1.0" };
    const prepared = await s.update(["prepare"], { target });
    expect(prepared.code, prepared.stderr).toBe(0);
    const deploy = await s.update(["deploy"], { target });
    expect(deploy.code, deploy.stderr).toBe(0);
    const run = await s.run(String(deploy.json.runId));
    expect(run.versions?.from ?? null).toBeNull();
    const data = await s.store.get(RUN_LOCATION + keys.manifest(run.cutoverBackup ?? ""));
    const manifest: unknown = data === null ? null : parseJsonOrNull(data);
    if (typeof manifest !== "object" || manifest === null) throw new Error("no cutover manifest");
    return { manifest: Object.fromEntries(Object.entries(manifest)), output: deploy.stdout + deploy.stderr };
  }

  it("records the major of the Kestrel version the seal names when the target reads its packages from the release it deploys", async () => {
    const { manifest, output } = await deployed("6.0.0");
    expect(manifest.target).toMatchObject({ packages: { "@michaelthielemann/kestrel": "6.1.0" } });
    expect(manifest.versions).toEqual({});
    expect(manifest.major).toBe(6);
    expect(output).not.toContain("the cutover backup records neither");
  });

  it("records major 6 when the seal of the running release names no Kestrel version, as a 6.0 runtime writes it", async () => {
    const { manifest, output } = await deployed(null);
    expect(manifest.versions).toEqual({});
    expect(manifest.major).toBe(6);
    expect(output).not.toContain("the cutover backup records neither");
  });
});
