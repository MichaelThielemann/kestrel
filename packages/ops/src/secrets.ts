import { createHash } from "node:crypto";
import type { OpsContext } from "./context.ts";
import { updateSettings, type UpdateSettings } from "./environments.ts";
import { messageOf } from "./context.ts";
import { fixedText, literal, type Redactor } from "./redact.ts";
import type { Manifest } from "./layout.ts";
import type { HostFacts } from "./update/types.ts";
import { isUpdateTarget, type RecordedConfiguration, type SecretComparison } from "./update/target.ts";

const SECRET_NAME_PATTERN = /SECRET|TOKEN|PASSWORD|KEY|HASH/i;

/** The salted fingerprint of a secret value as a recorded configuration and a backup manifest keep it. */
export const fingerprintOf = (salt: string, value: string): string => createHash("sha256").update(salt + value).digest("hex");

/** The names of environment variables whose values are kept only as fingerprints: those the host and `update.secretEnvNames` list. */
export function secretEnvNames(host: HostFacts | undefined, update: UpdateSettings): Set<string> {
  return new Set([...(host?.secretEnvNames ?? []), ...(update.secretEnvNames ?? [])]);
}

/** Replaces the value of every secret variable in `env` by its fingerprint; a variable is secret by name, by a name the target already fingerprinted, or when it holds a credential of the tool. */
export function maskSecretEnv(redactor: Redactor, recorded: Pick<RecordedConfiguration, "salt" | "env">, secretNames: ReadonlySet<string>): RecordedConfiguration["env"] {
  const env: RecordedConfiguration["env"] = {};
  for (const [name, value] of Object.entries(recorded.env)) env[name] = "value" in value && (redactor.holds(value.value) || secretNames.has(name) || SECRET_NAME_PATTERN.test(name)) ? { fingerprint: fingerprintOf(recorded.salt, value.value) } : value;
  return env;
}

/**
 * The fingerprints of the app's secret variables for a backup manifest, read like `update deploy` records them, with
 * `secretNames` as the names to treat as secret besides the ones the name pattern finds; undefined
 * when the target cannot read the app's configuration or reading it fails, which is reported as a warning.
 */
export async function recordSecrets(ctx: OpsContext, secretNames: ReadonlySet<string> = secretEnvNames(ctx.host, updateSettings(ctx.env))): Promise<Manifest["secrets"] | undefined> {
  const target = ctx.target;
  if (!isUpdateTarget(target)) return undefined;
  try {
    const recorded = await target.readConfiguration(secretNames);
    const fingerprints: Record<string, string> = {};
    for (const [name, value] of Object.entries(maskSecretEnv(ctx.redactor, recorded, secretNames))) if ("fingerprint" in value) fingerprints[name] = value.fingerprint;
    return { salt: recorded.salt, fingerprints };
  } catch (cause) {
    ctx.out.warn(fixedText`the secret variables of the app could not be fingerprinted for the backup, so a restore cannot check them against it: ${messageOf(cause)}`);
    return undefined;
  }
}

/**
 * Compares the secret variables the backup `manifest` fingerprinted with the app's current ones, before a restore
 * changes anything, and warns about every variable whose value differs or is gone. A backup without fingerprints, or a
 * target that cannot compare them, is reported as not checkable; a target that never reads the app's configuration
 * and a backup that has none say nothing.
 */
export async function checkSecrets(ctx: OpsContext, manifest: Pick<Manifest, "id" | "secrets">): Promise<void> {
  const target = ctx.target;
  if (!isUpdateTarget(target)) return;
  const id = literal(manifest.id);
  if (manifest.secrets === undefined) {
    ctx.out.warn(fixedText`backup ${id} holds no fingerprints of the secret variables, so the restore cannot check that keys such as the ones that encrypt second factors and device cookies still match; if one changed since the backup, the restored data stays unreadable`);
    return;
  }
  if (target.compareSecrets === undefined) {
    ctx.out.warn(fixedText`the target cannot compare the secret variables of the app with backup ${id}, so the restore cannot check that keys such as the ones that encrypt second factors and device cookies still match`);
    return;
  }
  let comparison: SecretComparison;
  try {
    comparison = await target.compareSecrets(manifest.secrets.salt, manifest.secrets.fingerprints);
  } catch (cause) {
    ctx.out.warn(fixedText`the secret variables of the app could not be compared with backup ${id}: ${messageOf(cause)}`);
    return;
  }
  if (comparison.differing.length === 0) return;
  ctx.out.warn(fixedText`${literal(comparison.differing.join(", "))} hold(s) another value than when backup ${id} was taken, or none; data the old value encrypted, such as second factors and device cookies, stays unreadable after the restore, and for the only administrator of an app on Cloud Foundry there is no way back; set the old value again before restoring`);
}
