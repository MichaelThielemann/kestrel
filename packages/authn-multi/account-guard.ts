import type { Accounts, AccountsError } from "@michaelthielemann/kestrel-contracts/accounts";
import type { AuthnError, Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { customFailure, err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Rights } from "@michaelthielemann/kestrel-contracts/rights";
import type { User } from "./impl.ts";
import { transientOnly, USERS, type AuthnMultiError } from "./shared.ts";

/** The status of a refusal to take the last account of its kind away: `LAST_ADMIN` and `LAST_GRANTOR`. */
export const LAST_ADMIN_STATUS = 409;

type Judged = Pick<User, "id" | "username" | "roles">;

export interface AccountGuard extends Accounts {
  /** {@link Accounts.mayChange} for accounts at hand, in their order; none for a caller without an active account. */
  changeable(identity: Identity | undefined, users: readonly Judged[]): Promise<Result<boolean[], AccountsError>>;
  /** Those of `roles` with rights the caller does not have, so that it may not give them to an account; roles the account `id` holds already are no gift. The caller counts as {@link Accounts.mayChange} says. */
  rolesBeyond(
    identity: Identity | undefined,
    roles: readonly string[],
    id?: string,
  ): Promise<Result<string[], AuthnMultiError>>;
  /** Whether `user` is active and holds `adminPermission`. */
  isAdmin: (user: User) => Promise<Result<boolean, AuthnError>>;
  /** Refuses to make `user` into `next` when that takes the last admin away (`LAST_ADMIN`), or the last one that may give some role to an account (`LAST_GRANTOR`). */
  keepLast: (user: User, next: { roles: string[]; active: boolean }) => Promise<Result<void, AuthnMultiError>>;
  /** The declared roles no active account may give to another one; empty while there is no active account. */
  ungrantableRoles(): Promise<Result<string[], AuthnMultiError>>;
  /** The declared roles that hold `adminPermission`, each with the declared ones that lack a right of it. */
  adminRoles(): Promise<Result<Map<string, string[]>, AuthnError>>;
}

export function identityOf(user: Judged): Identity {
  return { id: user.id, claims: { username: user.username, roles: user.roles } };
}

function holderOf(roles: readonly string[]): Identity {
  return identityOf({ id: "", username: "", roles: [...roles] });
}

/**
 * Judges what a caller may do to an account and which accounts must stay. With `rights` a caller needs every right of
 * the account or of the roles it gives. An `authz` without that comparison leaves `adminPermission` as the only measure, and
 * without either there are no rights to compare.
 */
export function accountGuard(
  adminPermission: string,
  db: Persistence,
  authz: Authz | undefined,
  rights: Rights | undefined,
): AccountGuard {
  const covers = async (identity: Identity | undefined, other: Identity): Promise<Result<boolean, AuthnError>> => {
    if (rights !== undefined) return rights.covers(identity, other);
    if (authz === undefined) return ok(true);
    return identity === undefined ? ok(false) : authz.can(identity, adminPermission);
  };

  const asStored = async (identity: Identity | undefined): Promise<Result<Identity | undefined, AccountsError>> => {
    if (identity === undefined) return ok(undefined);
    const found = await db.findOne<User>(USERS, { id: identity.id });
    if (isErr(found)) return err(transientOnly(found.error));
    if (found.value?.active === true) return ok(identityOf(found.value));
    return err(
      failure(
        "UNAUTHENTICATED",
        "authn/multi: the caller has no active account any more, so it changes no account and gives no role",
        { hint: "sign in with an active account" },
      ),
    );
  };

  const changeable: AccountGuard["changeable"] = async (identity, users) => {
    const caller = await asStored(identity);
    if (isErr(caller)) return caller.error.code === "TRANSIENT" ? caller : ok(users.map(() => false));
    const judged = new Map<string, boolean>();
    const verdicts: boolean[] = [];
    for (const user of users) {
      const key = JSON.stringify([...user.roles].sort());
      let verdict = caller.value?.id === user.id ? true : judged.get(key);
      if (verdict === undefined) {
        const covered = await covers(caller.value, identityOf(user));
        if (isErr(covered)) return covered;
        verdict = covered.value;
        judged.set(key, verdict);
      }
      verdicts.push(verdict);
    }
    return ok(verdicts);
  };

  const isAdmin: AccountGuard["isAdmin"] = async (user) =>
    authz === undefined || !user.active ? ok(false) : authz.can(identityOf(user), adminPermission);

  const activeUsers = async (): Promise<Result<User[], AuthnMultiError>> => {
    const active = await db.findMany<User>(USERS, { active: true });
    return isErr(active) ? active : ok(active.value.items);
  };

  const grantedBy = async (user: User, roles: readonly string[]): Promise<Result<string[], AuthnError>> => {
    const admin = roles.length === 0 ? ok(false) : await isAdmin(user);
    if (isErr(admin)) return admin;
    const granted: string[] = [];
    for (const role of admin.value ? roles : []) {
      const covered = await covers(identityOf(user), holderOf([role]));
      if (isErr(covered)) return covered;
      if (covered.value) granted.push(role);
    }
    return ok(granted);
  };

  const withoutGrantor = async (
    roles: readonly string[],
    users: readonly User[],
  ): Promise<Result<string[], AuthnError>> => {
    let left = [...roles];
    for (const user of users) {
      const granted = await grantedBy(user, left);
      if (isErr(granted)) return granted;
      left = left.filter((role) => !granted.value.includes(role));
      if (left.length === 0) break;
    }
    return ok(left);
  };

  const keepLastAdmin = async (user: User, users: readonly User[]): Promise<Result<void, AuthnMultiError>> => {
    for (const other of users) {
      const admin = await isAdmin(other);
      if (isErr(admin)) return admin;
      if (admin.value) return ok();
    }
    return err(
      customFailure(
        "LAST_ADMIN",
        LAST_ADMIN_STATUS,
        `authn/multi: "${user.username}" is the last active user with "${adminPermission}"`,
      ),
    );
  };

  const keepLastGrantor = async (user: User, users: readonly User[]): Promise<Result<void, AuthnMultiError>> => {
    if (rights === undefined) return ok();
    const before = await grantedBy(user, rights.listRoles());
    if (isErr(before)) return before;
    const lost = await withoutGrantor(before.value, users);
    if (isErr(lost)) return lost;
    if (lost.value.length === 0) return ok();
    const named = lost.value.map((role) => `"${role}"`).join(", ");
    return err(
      customFailure(
        "LAST_GRANTOR",
        LAST_ADMIN_STATUS,
        `authn/multi: "${user.username}" is the last active user that may give ${lost.value.length === 1 ? `the role ${named}` : `the roles ${named}`} to an account, so nobody could give ${lost.value.length === 1 ? "it" : "them"} afterwards`,
        {
          details: { roles: lost.value },
          hint: `first give another active account "${adminPermission}" and every right of ${named}`,
        },
      ),
    );
  };

  return {
    changeable,
    isAdmin,
    async mayChange(identity, id) {
      const caller = await asStored(identity);
      if (isErr(caller)) return caller;
      if (caller.value?.id === id) return ok(true);
      const found = await db.findOne<User>(USERS, { id });
      if (isErr(found)) return err(transientOnly(found.error));
      if (!found.value) return ok(true);
      return covers(caller.value, identityOf(found.value));
    },
    async rolesBeyond(identity, roles, id) {
      const caller = await asStored(identity);
      if (isErr(caller)) return caller;
      const held = id === undefined ? ok(null) : await db.findOne<User>(USERS, { id });
      if (isErr(held)) return held;
      const holds = held.value?.roles ?? [];
      const given = roles.filter((role) => !holds.includes(role));
      if (given.length === 0) return ok([]);
      const covered = await covers(caller.value, holderOf(roles));
      if (isErr(covered)) return covered;
      if (covered.value) return ok([]);
      const beyond: string[] = [];
      for (const role of given) {
        const alone = await covers(caller.value, holderOf([role]));
        if (isErr(alone)) return alone;
        if (!alone.value) beyond.push(role);
      }
      return ok(beyond.length > 0 ? beyond : given);
    },
    async keepLast(user, next) {
      const manages = await isAdmin(user);
      if (isErr(manages) || !manages.value) return isErr(manages) ? manages : ok();
      const active = await activeUsers();
      if (isErr(active)) return active;
      const users = [{ ...user, ...next }, ...active.value.filter((other) => other.id !== user.id)];
      const admin = await keepLastAdmin(user, users);
      return isErr(admin) ? admin : keepLastGrantor(user, users);
    },
    async ungrantableRoles() {
      if (rights === undefined) return ok([]);
      const active = await activeUsers();
      if (isErr(active)) return active;
      return active.value.length === 0 ? ok([]) : withoutGrantor(rights.listRoles(), active.value);
    },
    async adminRoles() {
      const admins = new Map<string, string[]>();
      for (const role of rights?.rolesWith([adminPermission]) ?? []) {
        const lacking: string[] = [];
        for (const other of rights?.listRoles() ?? []) {
          const covered = await covers(holderOf([other]), holderOf([role]));
          if (isErr(covered)) return covered;
          if (!covered.value) lacking.push(other);
        }
        admins.set(role, lacking);
      }
      return ok(admins);
    },
  };
}
