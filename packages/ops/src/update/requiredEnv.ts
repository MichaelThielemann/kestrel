import { confirm } from "../questions.ts";
import { fixedText, literal } from "../redact.ts";
import { fingerprintOf, secretEnvNames } from "../secrets.ts";
import type { UpdateTarget } from "./target.ts";
import type { UpdateContext } from "./types.ts";

/** What `UpdateTarget.checkReleaseConfiguration` resolves to. */
export type ReleaseConfiguration = Awaited<ReturnType<NonNullable<UpdateTarget["checkReleaseConfiguration"]>>>;

type EnvContext = Pick<UpdateContext, "answers" | "envName" | "host" | "out" | "target" | "update">;

interface MissingEnv {
  text: string;
  hint: string;
  told: boolean;
}

async function missingEnv(ctx: EnvContext, release: ReleaseConfiguration | null): Promise<MissingEnv | null> {
  const required = ctx.host.requiredEnv ?? {};
  if (Object.keys(required).length === 0) return null;
  const { env, salt } = await ctx.target.readConfiguration(secretEnvNames(ctx.host, ctx.update));
  const empty = fingerprintOf(salt, "");
  const onApp = (name: string): boolean => {
    const value = env[name];
    return value !== undefined && ("value" in value ? value.value !== "" : value.fingerprint !== empty);
  };
  const brought = release?.fingerprint === null ? {} : release?.env;
  const missing = Object.keys(required).filter((name) => !(brought?.[name] ?? onApp(name)));
  if (missing.length === 0) return null;
  const names = literal(missing.join(", "));
  const text =
    brought === undefined
      ? fixedText`the app's own variables hold no value for ${names}, and the target does not tell whether the configuration of the release sets one; without one the release refuses to start after the stop`
      : fixedText`the app's own variables and the configuration of the release, the two places looked at, hold no value for ${names}; unless the app gets one from elsewhere, such as a variable group, a bound service or the start command, the release refuses to start after the stop`;
  return {
    text,
    told: brought !== undefined,
    hint: missing
      .map(
        (name) =>
          required[name] ||
          fixedText`set ${literal(name)} on the app of ${literal(ctx.envName)}, or in the configuration of the release`,
      )
      .join("; "),
  };
}

/**
 * Asks `missing-env` when a variable of `HostFacts.requiredEnv` would have no value once `release`, the configuration
 * the release brings, is applied to the app. An empty value counts as none. Only the app's own variables and that
 * configuration are read, so a value the platform gives the app in another way looks missing. An answer from the answers
 * file is shown as a warning. When the target does not tell which variables that configuration sets, it only warns.
 */
export async function askMissingEnv(ctx: EnvContext, release: ReleaseConfiguration | null): Promise<void> {
  const missing = await missingEnv(ctx, release);
  if (missing === null) return;
  const { text, hint, told } = missing;
  if (!told || ctx.answers.answers["missing-env"] !== undefined) ctx.out.warn(text, { hint });
  if (told) await confirm(ctx.answers, "missing-env", text, hint);
}

/** Warns about what {@link askMissingEnv} would ask in the deploy of `release`. */
export async function warnMissingEnv(ctx: EnvContext, release: ReleaseConfiguration | null): Promise<void> {
  const missing = await missingEnv(ctx, release);
  if (missing !== null) ctx.out.warn(missing.text, { hint: missing.hint });
}
