import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { foldedNameClashes, foldName } from "@michaelthielemann/kestrel-contracts/helpers/user-names";
import {
  storageMigrationFailed,
  type Detection,
  type MigrationContext,
  type ModuleStorage,
  type ShapeMigration,
  type ShapeMigrationError,
} from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { USERS, USERS_SCHEMA, type User } from "./impl.ts";

/** The module name the storage version row is kept under. */
export const MODULE = "authn/multi";

/** The storage shape version this release writes. */
export const STORAGE_VERSION = "7.0.0";

/** Fills in the folded `usernameKey` of every account stored without it. */
export const USERNAME_KEY = "authn-multi:username-key";

const SAMPLE = 5;

async function accounts(ctx: MigrationContext): Promise<Result<User[], ShapeMigrationError>> {
  const prepared = await ctx.db.ensureCollection(USERS, USERS_SCHEMA);
  if (isErr(prepared)) return prepared;
  const all = await ctx.db.findMany<User>(USERS, {}, { sort: { username: "asc" } });
  if (isErr(all)) return all;
  return ok(all.value.items);
}

function unkeyed(users: readonly User[]): User[] {
  return users.filter((user) => typeof user.usernameKey !== "string");
}

function describeClash(group: readonly User[]): string {
  return group.map((user) => `"${user.username}" (${user.id})`).join(" and ");
}

/** The storage of authn/multi: one migration, `authn-multi:username-key`. */
export function storage(): ModuleStorage {
  const detect = async (ctx: MigrationContext): Promise<Result<Detection, ShapeMigrationError>> => {
    const users = await accounts(ctx);
    if (isErr(users)) return users;
    const pending = unkeyed(users.value);
    const clashing = foldedNameClashes(pending).flat();
    const sample = [...clashing, ...pending.filter((user) => !clashing.includes(user))]
      .slice(0, SAMPLE)
      .map((user) => user.id);
    return ok({ pending: pending.length, sample });
  };

  const usernameKey: ShapeMigration = {
    id: USERNAME_KEY,
    introducedIn: "7.0.0",
    kind: "auto",
    blobWrites: false,
    summary:
      "fills in usernameKey, the name trimmed, in Unicode NFC and in lower case, on each account; refuses while two stored names fold alike",
    detect,

    async plan(ctx) {
      const users = await accounts(ctx);
      if (isErr(users)) return users;
      const clashes = foldedNameClashes(users.value);
      return ok({
        counts: { accounts: unkeyed(users.value).length, clashes: clashes.length },
        notes: clashes.map((group) => ({
          item: group.map((user) => user.id).join(", "),
          reason: `names fold alike: ${describeClash(group)}; rename or delete all but one on the running release`,
        })),
      });
    },

    async apply(ctx) {
      const users = await accounts(ctx);
      if (isErr(users)) return users;
      const clashes = foldedNameClashes(users.value);
      if (clashes.length > 0) return err(clashRefusal(clashes));
      let keyed = 0;
      for (const user of unkeyed(users.value)) {
        const set = await ctx.db.updateOne<User>(USERS, user.id, { usernameKey: foldName(user.username) });
        if (isErr(set)) return set;
        keyed += 1;
      }
      return ok({ counts: { keyed }, notes: [] });
    },
  };

  return { module: MODULE, version: STORAGE_VERSION, convertsFrom: "6.0.0", migrations: [usernameKey] };
}

function clashRefusal(clashes: readonly (readonly User[])[]): ShapeMigrationError {
  const listed = clashes.map(describeClash).join("; ");
  return storageMigrationFailed(
    `authn/multi: stored account names differ only by letter case, Unicode form or surrounding spaces, which this release refuses to store side by side: ${listed}. Start the release that wrote them, rename or delete all but one account of each group, then run the migration again; \`kestrel upgrade data\` lists them as data/username-fold`,
    { clashes: clashes.map((group) => group.map((user) => user.id)) },
  );
}

/** Every migration of authn/multi. */
export const migrations: readonly ShapeMigration[] = storage().migrations;
