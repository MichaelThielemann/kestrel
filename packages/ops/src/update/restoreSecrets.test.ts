import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createBackup, readManifest } from "../backup.ts";
import { OpsError } from "../errors.ts";
import { jsonBytes, keys } from "../layout.ts";
import { restoreBackup } from "../restore.ts";
import { runOps } from "../run.ts";
import { createScenario, type Scenario } from "./scenario.fixture.ts";
import type { UpdateContext } from "./types.ts";

const scenarios: Scenario[] = [];
afterEach(async () => {
  for (const s of scenarios.splice(0)) await s.h.dispose();
});

const OLD_KEY = "old-mfa-key-value";

async function running(
  env: Record<string, string> = {
    KESTREL_MFA_KEY: OLD_KEY,
    SITE_NAME: "Studio",
    SMTP_USER: "mailer",
    S3_SECRET_KEY: "s3-secret-value",
  },
): Promise<Scenario> {
  const s = await createScenario({ env });
  scenarios.push(s);
  return s;
}

async function backupOf(s: Scenario, ctx?: UpdateContext): Promise<{ id: string; ctx: UpdateContext }> {
  const context = ctx ?? (await s.h.context({ command: "backup" }));
  const { id } = await createBackup(context, { kind: "manual", mode: { kind: "live" } });
  return { id, ctx: context };
}

const refused = async (promise: Promise<unknown>): Promise<OpsError> => {
  const error: unknown = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  if (!(error instanceof OpsError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
};

describe("secret variables in a backup", () => {
  it("records salted fingerprints of the variables the name pattern and the host list, and no plain value", async () => {
    const s = await running();
    const ctx = await s.h.context({ command: "backup" });
    ctx.host = { secretEnvNames: ["SMTP_USER"] };
    const { id } = await backupOf(s, ctx);
    const manifest = await readManifest(ctx, id);
    expect(Object.keys(manifest?.secrets?.fingerprints ?? {}).sort()).toEqual([
      "KESTREL_MFA_KEY",
      "S3_SECRET_KEY",
      "SMTP_USER",
    ]);
    const stored = new TextDecoder().decode(
      (await ctx.backups.get(ctx.location + keys.manifest(id))) ?? new Uint8Array(),
    );
    expect(stored).not.toContain(OLD_KEY);
    expect(stored).not.toContain("mailer");
    expect(manifest?.secrets?.salt).toMatch(/^[0-9a-f]{32}$/);
  });

  it("fingerprints a variable only the host's stored-data list names, whatever its name looks like", async () => {
    const s = await running({ SITE_NAME: "Studio", SEAL_PHRASE: "sealing-value" });
    const ctx = await s.h.context({ command: "backup" });
    ctx.host = { storedDataSecretEnvNames: ["SEAL_PHRASE"] };
    const { id } = await backupOf(s, ctx);
    const manifest = await readManifest(ctx, id);
    expect(Object.keys(manifest?.secrets?.fingerprints ?? {})).toEqual(["SEAL_PHRASE"]);
  });

  it("leaves the salt and the fingerprints out of the --json output of backup create and names the variables", async () => {
    const s = await running();
    let stdout = "";
    const code = await runOps(["backup", "create", "--json", "--env", "prod"], {
      cwd: s.h.root,
      env: {},
      stdout: (text) => (stdout += text),
      stderr: () => undefined,
      targets: { "fake-update": () => s.h.target },
      stores: () => s.h.store,
      stateRoot: join(s.h.root, "state"),
      poll: { delayMs: 1, attempts: 20 },
      project: { versions: {}, lockfileSha256: null },
    });
    expect(code).toBe(0);
    const emitted = boundaryCast<{ id: string; manifest: Record<string, unknown> }>(
      JSON.parse(stdout.slice(stdout.lastIndexOf('{\n  "schema"'))),
      "json",
    );
    const ctx = await s.h.context({ command: "backup" });
    const stored = await readManifest(ctx, emitted.id);
    expect(stored?.secrets?.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(emitted.manifest.secrets).toBeUndefined();
    expect(emitted.manifest.secretNames).toEqual(["KESTREL_MFA_KEY", "S3_SECRET_KEY"]);
    expect(stdout).not.toContain(stored?.secrets?.salt ?? "-");
    for (const fingerprint of Object.values(stored?.secrets?.fingerprints ?? {}))
      expect(stdout).not.toContain(fingerprint);
  });
});

async function restoreContext(
  s: Scenario,
  options: { yes?: boolean; answers?: Record<string, string> } = {},
): Promise<UpdateContext> {
  const ctx = await s.h.context({
    command: "restore",
    yes: options.yes ?? false,
    ...(options.answers === undefined ? {} : { answers: options.answers }),
  });
  ctx.host = { storedDataSecretEnvNames: ["KESTREL_MFA_KEY"] };
  return ctx;
}

describe("restore against the secret variables of a backup", () => {
  it("asks before it changes anything when a key the stored data depends on differs, names the variable and never the value, and --yes does not answer", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    s.h.target.configuration.env.KESTREL_MFA_KEY = "new-mfa-key-value";
    const before = s.h.target.actions.length;
    const error = await refused(restoreBackup(await restoreContext(s, { yes: true }), { backupId: id }));
    expect(error.element).toBe("secrets-changed");
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("KESTREL_MFA_KEY");
    expect(error.message).toContain("locked out");
    expect(error.message).not.toContain(OLD_KEY);
    expect(error.message).not.toContain("new-mfa-key-value");
    expect(s.h.target.actions.slice(before)).toEqual([]);
  });

  it("goes on with the answer secrets-changed and reports the mismatch in its result", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    s.h.target.configuration.env.KESTREL_MFA_KEY = "new-mfa-key-value";
    const result = await restoreBackup(
      await restoreContext(s, {
        yes: true,
        answers: { "secrets-changed": "accept", "access-changes": "accept", "unsealed-stop": "accept" },
      }),
      { backupId: id },
    );
    expect(result.backupId).toBe(id);
    expect(result.secrets).toEqual({ bound: ["KESTREL_MFA_KEY"], other: [] });
  });

  it("treats a key that is gone like a changed one", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    delete s.h.target.configuration.env.KESTREL_MFA_KEY;
    const error = await refused(restoreBackup(await restoreContext(s), { backupId: id }));
    expect(error.element).toBe("secrets-changed");
  });

  it("only warns when another secret differs, such as a storage key the stored data does not depend on", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    s.h.target.configuration.env.S3_SECRET_KEY = "rotated-s3-value";
    const result = await restoreBackup(
      await restoreContext(s, { yes: true, answers: { "access-changes": "accept", "unsealed-stop": "accept" } }),
      { backupId: id },
    );
    expect(result.secrets).toEqual({ bound: [], other: ["S3_SECRET_KEY"] });
    expect(s.h.output.warn.some((line) => line.includes("S3_SECRET_KEY") && line.includes(id))).toBe(true);
    expect(s.h.output.warn.join("\n")).not.toContain("rotated-s3-value");
  });

  it("stays silent about the secret variables when they match the backup", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    s.h.target.configuration.env.SITE_NAME = "Renamed";
    await refused(restoreBackup(await restoreContext(s), { backupId: id }));
    expect(s.h.output.warn).toEqual([]);
  });

  it("reports a backup without fingerprints as not checkable and does not ask", async () => {
    const s = await running();
    const { id, ctx } = await backupOf(s);
    const manifest = await readManifest(ctx, id);
    if (manifest === null) throw new Error("the backup has no manifest");
    const older = { ...manifest };
    delete older.secrets;
    await ctx.backups.put(ctx.location + keys.manifest(id), jsonBytes(older), { contentType: "application/json" });
    s.h.target.configuration.env.KESTREL_MFA_KEY = "new-mfa-key-value";
    const error = await refused(restoreBackup(await restoreContext(s), { backupId: id }));
    expect(error.element).toBe("confirm");
    expect(s.h.output.warn.some((line) => line.includes(id) && line.includes("cannot check"))).toBe(true);
  });

  it("reports a target that cannot compare as not checkable", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    Reflect.set(s.h.target, "compareSecrets", undefined);
    await refused(restoreBackup(await restoreContext(s), { backupId: id }));
    expect(s.h.output.warn.some((line) => line.includes("cannot compare"))).toBe(true);
  });
});
