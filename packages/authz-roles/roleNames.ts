import { correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import {
  isLongerThan,
  LENGTH_LIMITS,
  tooLongSentence,
} from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import type { ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import type { Config } from "./impl.ts";

/** The configuration with its role names in the form an account stores them in. */
export interface NamedRoles {
  config: Config;
  /** The corrected name per name the configuration writes differently; an account that already stores the latter keeps its role through it. */
  aliases: ReadonlyMap<string, string>;
  warnings: ModuleWarningInput[];
}

/**
 * Corrects the role names of `config` in `roles` and `fields`. A name that is empty or too long for an account after
 * the correction, or that another role already has, stays as it is written, so that no account gains the permissions of
 * another role.
 */
export function namedRoles(config: Config): NamedRoles {
  const taken = new Set(Object.keys(config.roles));
  const aliases = new Map<string, string>();
  const warnings: ModuleWarningInput[] = [];
  const unusable = (written: string, cause: string, hint: string): void =>
    void warnings.push({
      check: "role-name-unusable",
      message: `authz/roles: the role ${written} in roles can be given to no account, because ${cause}; an account that already holds it keeps its permissions`,
      hint,
    });
  for (const name of Object.keys(config.roles)) {
    const { value, changes } = correctName(name);
    const written = JSON.stringify(name);
    if (isLongerThan(value, LENGTH_LIMITS.roleName)) {
      unusable(written, `it ${tooLongSentence(value, LENGTH_LIMITS.roleName)}`, "give the role a shorter name");
      continue;
    }
    if (changes.length === 0) continue;
    if (value === "" || taken.has(value)) {
      unusable(
        written,
        value === ""
          ? "nothing is left of it without control characters and white space at its edges"
          : `it is stored as ${JSON.stringify(value)}, which is another role`,
        "give the role a name of its own",
      );
      continue;
    }
    taken.add(value);
    aliases.set(name, value);
    warnings.push({
      check: "role-name-corrected",
      message: `authz/roles: the role ${written} in roles is ${JSON.stringify(value)} here, because an account stores a role name without control characters, in Unicode NFC and without white space at its edges`,
      hint: `write ${JSON.stringify(value)} in roles and fields`,
    });
  }
  if (aliases.size === 0) return { config, aliases, warnings };
  const renamed = <T>(record: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(record).map(([name, value]) => [aliases.get(name) ?? name, value]));
  return {
    config: {
      ...config,
      roles: renamed(config.roles),
      ...(config.fields === undefined ? {} : { fields: renamed(config.fields) }),
    },
    aliases,
    warnings,
  };
}
