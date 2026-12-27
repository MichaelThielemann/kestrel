import { createHash } from "node:crypto";
import { isErr } from "@michaelthielemann/kestrel-contracts/errors";
import {
  pendingRecoveryEvent,
  type RecoveryEventRow,
} from "@michaelthielemann/kestrel-contracts/helpers/events.recovery";
import { checkPasswordHash, malformedHashError } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { canonicalName, storedNames } from "@michaelthielemann/kestrel-contracts/helpers/user-names";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { correctNames } from "./corrections.ts";
import type { User } from "./impl.ts";
import { RECOVERIES, SESSIONS, USERS } from "./shared.ts";

/** Emergency access to an existing account: the hash of its new password and, when given, the roles it gets in place of its own. */
export interface Recovery {
  username: string;
  passwordHash: string;
  roles?: string[] | undefined;
}

const ROLES_ROW = "roles:";

/** Whether an applied-recovery row stands for the roles a recovery set; every other one stands for the password. */
export function isRolesRow(id: string): boolean {
  return id.startsWith(ROLES_ROW);
}

function recoveryDigest({ passwordHash }: Recovery, username: string, roles: readonly string[] | undefined): string {
  return createHash("sha256")
    .update(
      `authn/multi recovery\0${username}\0${passwordHash}${roles === undefined ? "" : `\0${JSON.stringify(roles)}`}`,
    )
    .digest("base64url");
}

/**
 * Applies `recovery` once per value: sets the password and the roles of the account it names and ends its sessions.
 * It changes nothing, and says why, for a hash that checks no password, a role that is not among `declared` and a name no account
 * has. Throws for a malformed hash and when the store fails.
 */
export async function applyRecovery(
  recovery: Recovery,
  {
    db,
    now,
    logger,
    roles: declared,
  }: { db: Persistence; now: () => number; logger: Logger | undefined; roles: readonly string[] | undefined },
): Promise<void> {
  const warn = (message: string, data?: Record<string, unknown>): void => {
    if (logger) logWarn(logger, `authn/multi: ${message}`, data);
  };
  const username = canonicalName(recovery.username);
  const checked = checkPasswordHash(recovery.passwordHash);
  if (!checked.ok && checked.kind === "malformed")
    throw malformedHashError("authn/multi", `recovery: ${checked.reason}`);
  if (!checked.ok)
    return warn(
      `recovery.passwordHash checks no password (${checked.reason}); nothing was changed; set it again with hashPassword()`,
    );
  const roles = recovery.roles === undefined ? undefined : correctNames(recovery.roles);
  const unknown = declared === undefined ? [] : (roles ?? []).filter((role) => !declared.includes(role));
  if (unknown.length > 0)
    return warn(
      `recovery.roles names ${unknown.map((role) => `"${role}"`).join(", ")}, which the configuration declares no role for; nothing was changed; name only declared roles: ${(declared ?? []).join(", ")}`,
    );
  const id = recoveryDigest(recovery, username, roles);
  const applied = await db.findOne<RecoveryEventRow>(RECOVERIES, { id });
  if (isErr(applied)) throw new Error(`authn/multi: setup failed: ${applied.error.message}`);
  if (applied.value) {
    logger?.info(
      `authn/multi: recovery for account "${username}" was applied at ${new Date(applied.value.appliedAt).toISOString()}; it applies again only with another passwordHash${roles === undefined ? "" : " or other roles"}`,
    );
    return;
  }
  const names = storedNames(recovery.username);
  const found = await db.findMany<User>(USERS, { username: { in: names } });
  if (isErr(found)) throw new Error(`authn/multi: setup failed: ${found.error.message}`);
  const user = names.flatMap((name) => found.value.items.filter((one) => one.username === name))[0];
  if (!user)
    return warn(
      `recovery names no account "${username}" (names match as stored, letter case included); recovery creates no account, so nothing was changed`,
    );
  const updated = await db.updateOne<User>(USERS, user.id, {
    passwordHash: recovery.passwordHash,
    ...(roles === undefined ? {} : { roles }),
  });
  if (isErr(updated)) throw new Error(`authn/multi: setup failed: ${updated.error.message}`);
  const ended = await db.deleteMany(SESSIONS, { userId: user.id });
  if (isErr(ended)) throw new Error(`authn/multi: setup failed: ${ended.error.message}`);
  for (const row of [...(roles === undefined ? [] : [`${ROLES_ROW}${id}`]), id]) {
    const marked = await db.createOne<RecoveryEventRow>(RECOVERIES, {
      id: row,
      appliedAt: now(),
      ...pendingRecoveryEvent(user.id),
    });
    if (isErr(marked) && marked.error.code !== "CONFLICT")
      throw new Error(`authn/multi: setup failed: ${marked.error.message}`);
  }
  warn(`recovery set a new password for account "${user.username}" and ended its sessions`, { userId: user.id });
  if (roles !== undefined)
    warn(
      `recovery gave account "${user.username}" the roles ${roles.length === 0 ? "none" : roles.map((role) => `"${role}"`).join(", ")} in place of ${user.roles.length === 0 ? "none" : user.roles.map((role) => `"${role}"`).join(", ")}`,
      { userId: user.id },
    );
  if (!user.active)
    warn(`account "${user.username}" is deactivated; recovery does not activate it`, { userId: user.id });
}
