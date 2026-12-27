import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isUpdateTarget } from "@michaelthielemann/kestrel-ops";
import { cfRunner, cloudFoundryTarget, type CloudFoundryTarget } from "./index.ts";
import { FakeCloudFoundry, fakeJson } from "./fakeCloudFoundry.fixture.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const API = { name: "site-api", guid: "6f0c2a8e-1b7d-4c3e-9a51-0d2e8f4b7a10" };

let cf: FakeCloudFoundry;
let root: string;

beforeEach(async () => {
  cf = new FakeCloudFoundry();
  await cf.listen();
  cf.addApp({ ...API, env: { NODE_ENV: "production" } });
  root = tempDir("kestrel-cf-update-");
});

afterEach(async () => {
  await cf.close();
  rmSync(root, { recursive: true, force: true });
});

function target(config: Record<string, unknown> = {}): Promise<CloudFoundryTarget> {
  return cloudFoundryTarget(
    { app: API.name, org: "example-org", space: "dev", ...config },
    { root, clock: Date.now },
    { env: cf.env({ ...process.env }), pollMs: 5, retryDelaysMs: [1, 1] },
  );
}

describe("the Cloud Foundry target as an update target", () => {
  it("offers every method an update drives", async () => {
    expect(isUpdateTarget(await target())).toBe(true);
  });

  it("reads the current droplet, and null for an app without one", async () => {
    const t = await target();
    expect(await t.currentDroplet()).toBe(cf.app(API.name).droplet);
    cf.app(API.name).droplet = null;
    expect(await t.currentDroplet()).toBeNull();
  });

  it("applies the release's manifest only when the environment names one", async () => {
    cf.app(API.name).state = "STOPPED";
    cf.app(API.name).running = 0;
    await (await target()).applyReleaseConfiguration({ dir: root });
    expect(cf.applied).toHaveLength(0);
    writeFileSync(
      join(root, "manifest.yml"),
      "applications:\n- name: site-api\n  env:\n    KESTREL_MIGRATIONS: check\n",
    );
    await (await target({ manifest: "manifest.yml" })).applyReleaseConfiguration({ dir: root });
    expect(cf.applied).toHaveLength(1);
    expect(cf.app(API.name).env.KESTREL_MIGRATIONS).toBe("check");
  });

  it("checks the release's manifest without touching the app: a placeholder without a source, and with resolving a source that does not resolve, end with exit 2", async () => {
    writeFileSync(
      join(root, "manifest.yml"),
      "applications:\n- name: site-api\n  env:\n    KESTREL_DEVICE_KEY: ((device-key))\n",
    );
    const unsourced = await (
      await target({ manifest: "manifest.yml" })
    )
      .checkReleaseConfiguration?.({ dir: root }, { resolveSources: false })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(unsourced).toMatchObject({ exitCode: 2 });
    expect(String(unsourced)).toContain("((device-key))");
    const sourced = await target({ manifest: "manifest.yml", vars: { "device-key": { env: "MISSING_DEVICE_KEY" } } });
    const statically = await sourced.checkReleaseConfiguration?.({ dir: root }, { resolveSources: false });
    expect(statically?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const unresolved = await sourced.checkReleaseConfiguration?.({ dir: root }, { resolveSources: true }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(unresolved).toMatchObject({ exitCode: 2 });
    expect(String(unresolved)).toContain("MISSING_DEVICE_KEY");
    expect(String(unresolved)).not.toContain("secret-device-value");
    const resolving = await cloudFoundryTarget(
      {
        app: API.name,
        org: "example-org",
        space: "dev",
        manifest: "manifest.yml",
        vars: { "device-key": { env: "DEVICE_KEY" } },
      },
      { root, clock: Date.now },
      { env: cf.env({ ...process.env, DEVICE_KEY: "secret-device-value" }), pollMs: 5, retryDelaysMs: [1, 1] },
    );
    const checked = await resolving.checkReleaseConfiguration?.({ dir: root }, { resolveSources: true });
    expect(JSON.stringify(checked)).not.toContain("secret-device-value");
    expect(checked?.fingerprint).not.toBe(statically?.fingerprint);
    writeFileSync(
      join(root, "manifest.yml"),
      "applications:\n- name: site-api\n  env:\n    KESTREL_DEVICE_KEY: ((device-key))\n    OTHER: value\n",
    );
    expect(
      (await resolving.checkReleaseConfiguration?.({ dir: root }, { resolveSources: true }))?.fingerprint,
    ).not.toBe(checked?.fingerprint);
    expect(await (await target()).checkReleaseConfiguration?.({ dir: root }, { resolveSources: true })).toEqual({
      fingerprint: null,
      env: {},
    });
    expect(cf.applied).toHaveLength(0);
    expect(cf.actions).toEqual([]);
  });

  it("names the variables the release's manifest sets and whether each has a value, never the value", async () => {
    writeFileSync(
      join(root, "manifest.yml"),
      "applications:\n- name: site-api\n  env:\n    PLAIN: value\n    COUNT: 0\n    EMPTY: ''\n    UNSET: null\n    DEVICE_KEY: ((device-key))\n- name: other\n  env:\n    ELSEWHERE: value\n",
    );
    const release = await target({ manifest: "manifest.yml", vars: { "device-key": { env: "DEVICE_KEY" } } });
    const env = async (): Promise<unknown> =>
      (await release.checkReleaseConfiguration?.({ dir: root }, { resolveSources: false }))?.env;
    expect(await env()).toEqual({ PLAIN: true, COUNT: true, EMPTY: false, UNSET: false, DEVICE_KEY: true });
    writeFileSync(join(root, "manifest.yml"), "applications:\n- name: site-api\n");
    expect(await env()).toEqual({});
  });

  it("lets a test add API routes and subcommands to the fake platform, with request bodies read from a file", async () => {
    const bodies: string[] = [];
    cf.routes.push(({ method, url, data }) => {
      if (method !== "PATCH" || !url.pathname.endsWith("/environment_variables")) return undefined;
      bodies.push(data);
      return fakeJson({ var: {} });
    });
    cf.commands.set("stage-package", () => ({
      code: 0,
      stdout: "droplet guid: 0b1c2d3e-0000-4000-8000-000000000009\n",
      stderr: "",
    }));
    const body = join(root, "body.json");
    writeFileSync(body, JSON.stringify({ var: { A: "1" } }));
    const run = cfRunner(cf.env({ ...process.env }));
    expect(
      (await run(["curl", `/v3/apps/${API.guid}/environment_variables`, "-X", "PATCH", "-d", `@${body}`])).code,
    ).toBe(0);
    expect(bodies).toEqual([JSON.stringify({ var: { A: "1" } })]);
    expect((await run(["stage-package", API.name])).stdout).toContain("droplet guid");
  });
});
