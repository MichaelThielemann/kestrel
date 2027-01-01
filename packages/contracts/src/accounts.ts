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

/**
 * `details.reason` of the `CONFLICT` a write answers that is held to `expectedAccountState`: the account is in another
 * state by now, or deleted, and nothing was written.
 */
export const ACCOUNT_CHANGED = "account-changed";

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /**
       * An opaque mark of the state of an account: its name, its roles, whether it is active, and which account it is. The
       * check of an entry to import writes the one of the account it compared, a write of an imported entry the one it left.
       */
      accountState?: string;
      /** The state the account of an imported entry must still be in when the run writes it; written only by the steps that load the run's work and note its writes, never by a trigger. */
      expectedAccountState?: string;
    }
  }
}

export const ACCOUNTS = defineContract<Accounts>()("accounts@1", ["mayChange"]);
