import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import type { Identity } from "./authn.ts";
import type { AuthzError } from "./authz.ts";
import type { Result } from "./errors.ts";

/** Compares what two identities may do. A provider of `authz@1` that knows what its roles grant should provide it too. */
export interface Rights {
  /**
   * Whether `identity` has every right `other` has. Rights are compared as they are granted: a wildcard is covered by
   * the same or a wider one, never by a list of the permissions it stands for today. What `other` sees of an answer it
   * reaches counts as well, so an identity kept to some fields of it does not cover one that sees more. What a role
   * grants that the provider does not know is not known either: it gives `identity` nothing, and an `other` with such a
   * role is covered only by an identity that may do everything. Without `identity` the rights of a caller who is not
   * signed in count.
   */
  covers(identity: Identity | undefined, other: Identity): Promise<Result<boolean, AuthzError>>;
  /** The names of the roles an account can hold, as declared, each once. */
  listRoles(): readonly string[];
  /** Those of {@link listRoles} that grant every one of `permissions` to an account holding nothing else, in the same order. */
  rolesWith(permissions: readonly string[]): readonly string[];
}

export const RIGHTS = defineContract<Rights>()("rights@1", ["covers", "listRoles", "rolesWith"]);
