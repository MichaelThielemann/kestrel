import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import type { AuthnError, Identity } from "./authn.ts";
import type { Result } from "./errors.ts";

/** What a caller may do to the accounts of an authn module. A provider of `authn@1` with several accounts should provide it too. */
export interface Accounts {
  /**
   * Whether a caller may change the account `id`: its own, one whose rights it has, deactivated or not, and one that
   * does not exist, because there is nothing to protect. Without `identity` the caller is not signed in.
   */
  mayChange(identity: Identity | undefined, id: string): Promise<Result<boolean, AuthnError>>;
}

export const ACCOUNTS = defineContract<Accounts>()("accounts@1", ["mayChange"]);
