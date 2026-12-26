import { beforeEach, describe, expect, it } from "vitest";
import type { Accounts } from "./accounts.ts";
import type { Identity } from "./authn.ts";
import { expectOk } from "./testing/result.ts";

export interface AccountsFixture {
  accounts: Accounts;
  /** An account with every right there is. */
  administrator: Identity;
  /** An account without a right of its own. */
  member: Identity;
  /** An id in the provider's form that no account has. */
  unknown: string;
}

export function accountsContractTests(make: () => Promise<AccountsFixture>) {
  describe("accounts@1", () => {
    let f: AccountsFixture;
    beforeEach(async () => {
      f = await make();
    });

    it("lets an account change itself and one with fewer rights", async () => {
      expect(expectOk(await f.accounts.mayChange(f.administrator, f.administrator.id))).toBe(true);
      expect(expectOk(await f.accounts.mayChange(f.member, f.member.id))).toBe(true);
      expect(expectOk(await f.accounts.mayChange(f.administrator, f.member.id))).toBe(true);
    });

    it("keeps an account with more rights from it, and from a caller who is not signed in", async () => {
      expect(expectOk(await f.accounts.mayChange(f.member, f.administrator.id))).toBe(false);
      expect(expectOk(await f.accounts.mayChange(undefined, f.administrator.id))).toBe(false);
    });

    it("protects no account that does not exist", async () => {
      expect(expectOk(await f.accounts.mayChange(f.member, f.unknown))).toBe(true);
    });
  });
}
