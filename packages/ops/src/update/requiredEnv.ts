import { OpsError } from "../errors.ts";
import { fixedText, literal } from "../redact.ts";
import { fingerprintOf, secretEnvNames } from "../secrets.ts";
import type { UpdateTarget } from "./target.ts";
import type { UpdateContext } from "./types.ts";

type ReleaseConfiguration = Awaited<ReturnType<NonNullable<UpdateTarget["checkReleaseConfiguration"]>>>;

/**
 * Refuses with exit 2 a release that would not start: a variable of `HostFacts.requiredEnv` that would have no value
 * once `release`, the configuration the release brings, is applied to the app. An empty value counts as none. When the
 * target does not tell which variables that configuration sets, it warns.
 */
export async function refuseMissingEnv(ctx: Pick<UpdateContext, "envName" | "host" | "out" | "target" | "update">, release: ReleaseConfiguration | null): Promise<void> {
  const required = ctx.host.requiredEnv ?? {};
  if (Object.keys(required).length === 0) return;
  const { env, salt } = await ctx.target.readConfiguration(secretEnvNames(ctx.host, ctx.update));
  const empty = fingerprintOf(salt, "");
  const onApp = (name: string): boolean => {
    const value = env[name];
    return value !== undefined && ("value" in value ? value.value !== "" : value.fingerprint !== empty);
  };
  const brought = release?.fingerprint === null ? {} : release?.env;
  const missing = Object.keys(required).filter((name) => !(brought?.[name] ?? onApp(name)));
  if (missing.length === 0) return;
  const hint = missing.map((name) => required[name] || fixedText`set ${literal(name)} on the app of ${literal(ctx.envName)}, or in the configuration of the release`).join("; ");
  const names = literal(missing.join(", "));
  if (brought === undefined) ctx.out.warn(fixedText`the app has no value for ${names}, and the target does not tell whether the configuration of the release sets one; without one the release refuses to start after the stop`, { hint });
  else throw new OpsError(fixedText`the app has no value for ${names}, and the configuration of the release sets none, so the release would refuse to start after the stop`, 2, "gate", { hint });
}
