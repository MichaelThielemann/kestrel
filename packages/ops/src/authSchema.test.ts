import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthnMulti, type AuthnMulti } from "@michaelthielemann/kestrel-authn-multi/impl";
import { base32Decode, createMfaTotp, totp, type MfaTotp } from "@michaelthielemann/kestrel-mfa-totp/impl";
import { createPersistenceSqlite, type PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { deleteSessions, hasAccessChanges, lossReport } from "./sqlite.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const PASSWORD = "correct horse battery";
const NOW = 1_800_000_000_000;

describe("the access tables of the login modules", () => {
  let dir: string;
  let db: PersistenceSqlite;
  let authn: AuthnMulti;
  let mfa: MfaTotp;

  beforeEach(async () => {
    dir = tempDir("kestrel-ops-auth-");
    db = createPersistenceSqlite({ file: join(dir, "live.db") });
    authn = await createAuthnMulti(
      { identifier: "username", minPasswordLength: 8, sessionTtlSeconds: 3600, adminPermission: "users.manage" },
      db,
      () => NOW,
    );
    mfa = await createMfaTotp(
      {
        issuer: "Example",
        secretKey: KEY,
        enforce: "all",
        recoveryCodes: 4,
        maxFailures: 10,
        lockSeconds: 900,
        requireEnrollmentCode: false,
      },
      db,
      () => NOW,
    );
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const snapshot = async (name: string): Promise<string> => {
    const file = join(dir, name);
    await db.snapshot(file);
    return file;
  };
  const sessions = (file: string): number => {
    const handle = new DatabaseSync(file, { readOnly: true });
    try {
      return Number(Object.values(handle.prepare(`SELECT count(*) AS n FROM authn_sessions`).get() ?? {})[0]);
    } finally {
      handle.close();
    }
  };
  const user = async (username: string, roles: string[]) =>
    expectOk(await authn.createUser({ username, password: PASSWORD, roles }));
  const enroll = async (id: string, username: string): Promise<void> => {
    const identity = { id, claims: { username, roles: [] as string[] } };
    const started = expectOk(await mfa.startSetup(identity));
    expectOk(await mfa.check(identity, totp(base32Decode(started.secret), Math.floor(NOW / 30_000))));
  };

  it("lists a created, deactivated and role-changed user and a reset factor, and empties the sessions", async () => {
    await user("root", ["admin"]);
    const boss = await user("boss", ["admin"]);
    const editor = await user("editor", ["editor"]);
    const mia = await user("mia", ["editor"]);
    await enroll(mia.id, "mia");
    const backup = await snapshot("backup.db");

    await user("intern", ["editor"]);
    expectOk(await authn.setActive(editor.id, false));
    expectOk(await authn.updateUser(boss.id, { roles: ["viewer"] }));
    expectOk(await mfa.reset(mia.id));
    expect(expectOk(await authn.login({ username: "root", password: PASSWORD }))).not.toBeNull();
    const current = await snapshot("current.db");

    const report = lossReport(current, backup, 0);
    expect(report.access).toEqual({
      checked: true,
      created: ["intern"],
      deleted: [],
      deactivated: ["editor"],
      rolesChanged: ["boss"],
      mfaReset: ["mia"],
    });
    expect(hasAccessChanges(report)).toBe(true);
    expect(report.tables["authn_sessions"]).toEqual({ added: 1, changed: 0, removed: 0 });

    expect(sessions(current)).toBe(1);
    expect(deleteSessions(current)).toBe(1);
    expect(sessions(current)).toBe(0);
  });

  it("lists a deleted user as one a restore brings back", async () => {
    await user("root", ["admin"]);
    const gone = await user("gone", ["editor"]);
    const backup = await snapshot("backup.db");
    expectOk(await authn.deleteUser(gone.id));
    const report = lossReport(await snapshot("current.db"), backup, 0);
    expect(report.access.deleted).toEqual(["gone"]);
  });
});
