import { createHash } from "node:crypto";
import type { OpsContext } from "./context.ts";
import { messageOf, notesOf } from "./errors.ts";
import { updateSettings, type UpdateSettings } from "./environments.ts";
import { confirm } from "./questions.ts";
import { fixedText, literal, type Redactor } from "./redact.ts";
import type { Manifest } from "./layout.ts";
import type { HostFacts } from "./update/types.ts";
import {
  isUpdateTarget,
  type ConfigurationRestore,
  type RecordedConfiguration,
  type SecretComparison,
  type UpdateTarget,
} from "./update/target.ts";

const SECRET_NAME_PATTERN = /SECRET|TOKEN|PASSWORD|KEY|HASH/i;

/** The salted fingerprint of a secret value as a recorded configuration and a backup manifest keep it. */
export const fingerprintOf = (salt: string, value: string): string =>
  createHash("sha256")
    .update(salt + value)
    .digest("hex");

/** The names of environment variables whose values are kept only as fingerprints: those the host lists as secret or as depended on by the stored data, and `update.secretEnvNames`. */
export function secretEnvNames(host: HostFacts | undefined, update: UpdateSettings): Set<string> {
  return new Set([
    ...(host?.secretEnvNames ?? []),
    ...(host?.storedDataSecretEnvNames ?? []),
    ...(update.secretEnvNames ?? []),
  ]);
}

const isSecretName = (name: string, secretNames: ReadonlySet<string>): boolean =>
  secretNames.has(name) || SECRET_NAME_PATTERN.test(name);

/** The values of the variables in `env` that are secret by name, by the rule of {@link maskSecretEnv}. */
export function secretValues(env: Readonly<Record<string, string>>, secretNames: ReadonlySet<string>): string[] {
  return Object.entries(env)
    .filter(([name]) => isSecretName(name, secretNames))
    .map(([, value]) => value);
}

/** Replaces the value of every secret variable in `env` by its fingerprint; a variable is secret by name, by a name the target already fingerprinted, or when it holds a credential of the tool. */
export function maskSecretEnv(
  redactor: Redactor,
  recorded: Pick<RecordedConfiguration, "salt" | "env">,
  secretNames: ReadonlySet<string>,
): RecordedConfiguration["env"] {
  const env: RecordedConfiguration["env"] = {};
  for (const [name, value] of Object.entries(recorded.env))
    env[name] =
      "value" in value && (redactor.holds(value.value) || isSecretName(name, secretNames))
        ? { fingerprint: fingerprintOf(recorded.salt, value.value) }
        : value;
  return env;
}

function secretNamesOf(ctx: OpsContext): Set<string> {
  return secretEnvNames(ctx.host, ctx.update ?? updateSettings(ctx.env));
}

/**
 * The fingerprints of the app's secret variables for a backup manifest, read like `update deploy` records them: the
 * manifest member `secrets`, or nothing when the target cannot read the app's configuration or reading it fails,
 * which is reported as a warning.
 */
export async function recordSecrets(ctx: OpsContext): Promise<Pick<Manifest, "secrets">> {
  const target = ctx.target;
  if (!isUpdateTarget(target)) return {};
  try {
    const names = secretNamesOf(ctx);
    const recorded = await target.readConfiguration(names);
    const fingerprints: Record<string, string> = {};
    for (const [name, value] of Object.entries(maskSecretEnv(ctx.redactor, recorded, names)))
      if ("fingerprint" in value) fingerprints[name] = value.fingerprint;
    return { secrets: { salt: recorded.salt, fingerprints } };
  } catch (cause) {
    ctx.out.warn(
      fixedText`the secret variables of the app could not be fingerprinted for the backup, so a restore cannot check them against it: ${messageOf(cause)}`,
      notesOf(cause),
    );
    return {};
  }
}

/** The secret variables of a backup that differ from the running configuration: `bound` are those the stored data depends on, `other` the rest. */
export interface SecretMismatch {
  bound: string[];
  other: string[];
}

/**
 * Compares the secret variables the backup `manifest` fingerprinted with the app's current ones, before a restore
 * changes anything. A differing variable the host names in `storedDataSecretEnvNames` stops the restore unless the
 * answer `secrets-changed` accepts it; any other differing variable is a warning. A backup without fingerprints, or a
 * target that cannot compare them, is reported as not checkable; a target that never reads the app's configuration
 * says nothing. Names only, never values.
 */
export async function checkSecrets(
  ctx: OpsContext,
  manifest: Pick<Manifest, "id" | "secrets">,
): Promise<SecretMismatch> {
  const none: SecretMismatch = { bound: [], other: [] };
  const target = ctx.target;
  if (!isUpdateTarget(target)) return none;
  const id = literal(manifest.id);
  if (manifest.secrets === undefined) {
    ctx.out.warn(
      fixedText`backup ${id} holds no fingerprints of the secret variables, so the restore cannot check that keys such as the ones that encrypt second factors and device cookies still match; if one changed since the backup, the restored data stays unreadable`,
    );
    return none;
  }
  if (target.compareSecrets === undefined) {
    ctx.out.warn(
      fixedText`the target cannot compare the secret variables of the app with backup ${id}, so the restore cannot check that keys such as the ones that encrypt second factors and device cookies still match`,
    );
    return none;
  }
  let comparison: SecretComparison;
  try {
    comparison = await target.compareSecrets(manifest.secrets.salt, manifest.secrets.fingerprints);
  } catch (cause) {
    ctx.out.warn(
      fixedText`the secret variables of the app could not be compared with backup ${id}, so the restore cannot check that they still match: ${messageOf(cause)}`,
      notesOf(cause),
    );
    return none;
  }
  const unavailable = ctx.host?.unavailable;
  const bound = new Set(unavailable === undefined ? (ctx.host?.storedDataSecretEnvNames ?? []) : comparison.differing);
  const mismatch: SecretMismatch = {
    bound: comparison.differing.filter((name) => bound.has(name)),
    other: comparison.differing.filter((name) => !bound.has(name)),
  };
  if (mismatch.other.length > 0)
    ctx.out.warn(
      fixedText`${literal(mismatch.other.join(", "))} hold(s) another value than when backup ${id} was taken, or none; whatever the old value protects stays unreadable after the restore`,
      { hint: fixedText`set the old value again before restoring if the app still needs it` },
    );
  if (mismatch.bound.length === 0) return mismatch;
  const names = literal(mismatch.bound.join(", "));
  const question = fixedText`${names} hold(s) another value than when backup ${id} was taken, or none, and ${unavailable === undefined ? literal("the stored data depends on it: after") : fixedText`whether the stored data depends on it is unknown, since the host plugin gives no facts (${unavailable}); if it does, after`} the restore the second factors and known devices of every account stop working, and a single administrator is locked out. Put the earlier value back first, then restore. The values are not shown`;
  await confirm(ctx.answers, "secrets-changed", question);
  return mismatch;
}

function reportUnrestorable(ctx: Pick<OpsContext, "out" | "host">, names: readonly string[]): void {
  const bound = new Set(ctx.host?.storedDataSecretEnvNames ?? []);
  for (const name of names) {
    if (bound.has(name))
      ctx.out.error(
        fixedText`${literal(name)} holds another value than when the update began, and the stored data depends on it: second factors and known devices of every account stop working, and a single administrator is locked out; its old value is not known and was not restored`,
        { hint: fixedText`put the earlier value back and restart the app` },
      );
    else
      ctx.out.warn(
        fixedText`${literal(name)} holds another value than when the update began; its old value is not known and was not restored`,
        { hint: fixedText`put the earlier value back if the app still needs it` },
      );
  }
}

/**
 * Puts the configuration an update recorded back on the target for a rollback and reports the secret variables it
 * could not put back, since their current value does not match the one the update began with. One the host names in
 * `storedDataSecretEnvNames` is an error, because the stored data depends on it; the rollback goes on, as it runs
 * without a question, and the earlier value must be put back by hand.
 */
export async function restoreConfiguration(
  ctx: Pick<OpsContext, "out" | "host"> & { target: Pick<UpdateTarget, "restoreConfiguration"> },
  recorded: RecordedConfiguration,
): Promise<ConfigurationRestore> {
  const restored = await ctx.target.restoreConfiguration(recorded);
  reportUnrestorable(ctx, restored.unrestorable);
  return restored;
}
