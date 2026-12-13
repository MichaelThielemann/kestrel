import { afterEach, describe, expect, it } from "vitest";
import { createBackup, readManifest } from "../backup.ts";
import { OpsError } from "../errors.ts";
import { jsonBytes, keys } from "../layout.ts";
import { restoreBackup } from "../restore.ts";
import { createScenario, type Scenario } from "./scenario.fixture.ts";
import type { UpdateContext } from "./types.ts";

const scenarios: Scenario[] = [];
afterEach(async () => {
  for (const s of scenarios.splice(0)) await s.h.dispose();
});

const OLD_KEY = "old-mfa-key-value";

async function running(env: Record<string, string> = { KESTREL_MFA_KEY: OLD_KEY, SITE_NAME: "Studio", SMTP_USER: "mailer" }): Promise<Scenario> {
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
  const error: unknown = await promise.then(() => null, (cause: unknown) => cause);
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
    expect(Object.keys(manifest?.secrets?.fingerprints ?? {}).sort()).toEqual(["KESTREL_MFA_KEY", "SMTP_USER"]);
    const stored = new TextDecoder().decode((await ctx.backups.get(ctx.location + keys.manifest(id))) ?? new Uint8Array());
    expect(stored).not.toContain(OLD_KEY);
    expect(stored).not.toContain("mailer");
    expect(manifest?.secrets?.salt).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("restore against the secret variables of a backup", () => {
  it("warns before it stops the app when a key changed since the backup", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    s.h.target.configuration.env.KESTREL_MFA_KEY = "new-mfa-key-value";
    const before = s.h.target.actions.length;
    const ctx = await s.h.context({ command: "restore", yes: false });
    const error = await refused(restoreBackup(ctx, { backupId: id }));
    expect(error.element).toBe("confirm");
    expect(s.h.output.warn.some((line) => line.includes("KESTREL_MFA_KEY") && line.includes(id))).toBe(true);
    expect(s.h.target.actions.slice(before)).toEqual([]);
  });

  it("names a variable the app no longer has as changed", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    delete s.h.target.configuration.env.KESTREL_MFA_KEY;
    await refused(restoreBackup(await s.h.context({ command: "restore", yes: false }), { backupId: id }));
    expect(s.h.output.warn.some((line) => line.includes("KESTREL_MFA_KEY"))).toBe(true);
  });

  it("stays silent about the secret variables when they match the backup", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    s.h.target.configuration.env.SITE_NAME = "Renamed";
    await refused(restoreBackup(await s.h.context({ command: "restore", yes: false }), { backupId: id }));
    expect(s.h.output.warn).toEqual([]);
  });

  it("reports a backup without fingerprints as not checkable", async () => {
    const s = await running();
    const { id, ctx } = await backupOf(s);
    const manifest = await readManifest(ctx, id);
    if (manifest === null) throw new Error("the backup has no manifest");
    const older = { ...manifest };
    delete older.secrets;
    await ctx.backups.put(ctx.location + keys.manifest(id), jsonBytes(older), { contentType: "application/json" });
    await refused(restoreBackup(await s.h.context({ command: "restore", yes: false }), { backupId: id }));
    expect(s.h.output.warn.some((line) => line.includes(id) && line.includes("cannot check"))).toBe(true);
  });

  it("reports a target that cannot compare as not checkable", async () => {
    const s = await running();
    const { id } = await backupOf(s);
    Reflect.set(s.h.target, "compareSecrets", undefined);
    await refused(restoreBackup(await s.h.context({ command: "restore", yes: false }), { backupId: id }));
    expect(s.h.output.warn.some((line) => line.includes("cannot compare"))).toBe(true);
  });
});
