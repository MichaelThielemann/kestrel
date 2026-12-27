import { boundedPointer, pointerTo, type CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";

interface Named {
  username: string;
  roles: readonly string[];
}

export function correctNames(names: readonly string[]): string[] {
  return names.map((name) => correctName(name).value);
}

/** The name and the roles a write sent, corrected, each with its place in the body. */
export function correctionsOf({ username, roles = [] }: Partial<Named>): CorrectedAt[] {
  const name = username === undefined ? [] : [{ path: pointerTo("username"), ...correctName(username) }];
  return [...name, ...roles.map((role, i) => ({ path: pointerTo("roles", i), ...correctName(role) }))];
}

/** The boot warning for a configured first account whose name or roles are stored in another form than the configuration writes them; it names the places, not the account. */
export function bootstrapWarning(bootstrap: Named | undefined): ModuleWarningInput | undefined {
  if (bootstrap === undefined) return undefined;
  const places = correctionsOf(bootstrap).flatMap(({ path, changes }) =>
    changes.length === 0 ? [] : [`bootstrap${boundedPointer(path).replaceAll("/", ".")}`],
  );
  if (places.length === 0) return undefined;
  return {
    check: "bootstrap-corrected",
    message: `authn/multi: ${places.join(", ")} of the configuration holds control characters, white space at its edges or letters outside Unicode NFC, so the first account is stored with the corrected form`,
    hint: "write it in the corrected form in the configuration",
  };
}
