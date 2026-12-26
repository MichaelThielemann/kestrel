import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import type { Identity } from "./authn.ts";
import type { KestrelError, Result } from "./errors.ts";

/** `UNAUTHENTICATED` for a caller who has no active account any more. */
export type AccountsError = KestrelError<"UNAUTHENTICATED" | "TRANSIENT">;

/** What a caller may do to the accounts of an authn module. A provider of `authn@1` with several accounts should provide it too. */
export interface Accounts {
  /**
   * Whether a caller may change the account `id`: its own, one whose rights it has, deactivated or not, and one that
   * does not exist, because there is nothing to protect. The rights of the caller are those its account has at the time
   * of the call, whatever the claims of `identity` say. Without `identity` the caller is not signed in.
   */
  mayChange(identity: Identity | undefined, id: string): Promise<Result<boolean, AccountsError>>;
}

export const ACCOUNTS = defineContract<Accounts>()("accounts@1", ["mayChange"]);
