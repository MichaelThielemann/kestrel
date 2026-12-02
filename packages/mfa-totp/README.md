# mfa/totp
A second factor for any `authn@1` module: time-based one-time codes (RFC 6238: HMAC-SHA-1, 30 seconds, six
digits) with recovery codes, in its own collection `mfa_factors` via `persistence@1`. It provides no contract;
it needs `authn@1` (to check a password and to end a session) and uses `authz@1` when `enforce` names
permissions. With `authn-multi` it meets the multi-factor requirement for an admin sign-in; the users,
passwords and sessions stay where they are, so adding the module needs no data migration.

**Signing in.** Put `mfa.check` right after `authn.login`; the login body carries the code as `code` (both
authn modules accept it and leave it to this step). Boot logs a warning, and still starts, for every
pipeline that runs `authn.login` without `mfa.check` as the very next step: a sign-in through it opens a
session with the password alone. An account with a confirmed factor must send a code —
without one the step answers 401 `SECOND_FACTOR_REQUIRED`, with a wrong or already used one 401
`UNAUTHENTICATED`. An account without one, when `enforce` requires it, gets 401
`SECOND_FACTOR_SETUP_REQUIRED` and **no session**: every refusal ends the session `authn.login` opened
(`authn@1.logout`), and a failed run sends no cookie. Each refusal carries `details.username` for an
audit log, never the code.

**Setting up.** `mfa.startSetup` takes the same `{ username | email, password }` as a login, checks them
through `authn@1` (closing the session that opens right away) and answers `{ secret, uri }` — the base32
secret and its `otpauth://` URI for an authenticator app. A second call before confirming replaces the
secret; an account with a confirmed factor gets 409. The next login with a code for the new secret confirms
it and adds `result.recoveryCodes` to the login answer, once: ten codes of 25 base32 characters
(`XXXXX-XXXXX-XXXXX-XXXXX-XXXXX`, 125 bits), each good for one sign-in in place of a time-based code.
**Enrollment codes.** A reset (`mfa.reset`) answers a one-time `enrollmentCode` (125 bits, kept as a keyed
digest); until the new factor is confirmed, `mfa.startSetup` refuses with 403 `ENROLLMENT_CODE_REQUIRED`
unless the body carries it, so knowing the password alone does not let anyone bind a device to a reset
account; `details.enrollmentCodeGiven` says whether the body carried a code at all (`false`) or a wrong one
(`true`). The administrator hands the code to the owner on another channel. With `requireEnrollmentCode`
an account that never had a factor needs one too — issue it with a reset — once any account has a
confirmed factor; until then the first account sets up by password alone, so the first administrator
is not locked out. Without that option the first setup of any account needs only the password: add the
module to an installation whose passwords are sound.

**What is stored.** The secret is sealed with AES-256-GCM under `secretKey` (32 bytes, 64 hex digits or 43
base64url characters, kept outside the database), so a copy of the database holds no usable secret.
To change the key, set the new one as `secretKey` and list the old one in `previousSecretKeys`: stored
secrets and codes keep working, and each secret is sealed under the new key the next time its code
passes. A factor no key opens answers every code as wrong — its owner needs a reset or a recovery
code stored under a listed key — while accounts without a factor sign in as before.
Recovery codes are stored only as HMAC-SHA-256 digests under a key derived from `secretKey`, so a copy of
the database gives nothing to compute. Blanks and hyphens in a code are ignored, so `123 456` and `123-456`
are read as `123456` the way authenticator apps show it, and recovery and enrollment codes are read without
regard to case. A code is accepted for the current time step and one on either side,
and never twice: the last accepted step is kept per account, and every change to a factor is conditional on
the version it read, so two requests with the same code cannot both pass.

**Wrong codes.** After `maxFailures` (default 10) wrong codes in a row the factor is locked for
`lockSeconds` (default 900); every further lock lasts twice as long, at most a day. While it is locked,
`mfa.check` answers 429 `RATE_LIMITED` with `details.retryAfterSeconds`, even for the right code. Each code
is counted before it is checked, so a burst of parallel requests gets no more than `maxFailures` codes
checked either. The count lives in `mfa_factors`, so it survives a restart and holds without any
rate-limit module; a correct code clears it, and so does a reset.

**Known devices.** Someone who knows the password could lock the factor for its owner with wrong
codes. When `ratelimit-memory` recognised a device cookie for the account (`knownDevices`, see its
README), `knownDevice` is on the context and `mfa.check` treats the request as coming from the
owner's device: its codes neither count towards the lock nor wait for it, and a pass leaves a lock
set from other devices in place. Each code is still accepted once. Wrong codes from known devices
count towards a lock of their own instead, kept in `mfa_factors` next to the factor's: after
`knownDeviceMaxFailures` of them in a row (default five times `maxFailures`) every known device of the
account waits `knownDeviceLockSeconds` (default a day, doubling with each repeat up to 30 days) and gets 429 `RATE_LIMITED`, while unknown
devices still sign in under the factor's own lock; a correct code from a known device clears the
count. Like the factor's count it survives a restart, so a stolen device cookie gets at most that many
codes checked per lock, also across restarts. The device's own rate-limit budget in
`ratelimit-memory` bounds its wrong codes on top of that; once that is used up, the device counts as
unknown again.

The factor also keeps the ids (`knownDevice.id`) of the last 20 devices that passed one of its checks
with a device cookie. Only a device on that list counts as known; a device with a valid cookie that is
not on it is checked like any other device and joins the list with its first correct code, so each
device needs one sign-in with its cookie while the factor is not locked before the factor's lock stops
applying to it. A reset (`mfa.reset`, or `delete` and `clear` of the recovery script) empties the list, so the
devices of a removed factor count as unknown for the new one. A factor stored by an earlier version has
no list yet and treats every device with a valid cookie as known until its next reset. The cookie
itself belongs to `ratelimit-memory`: a new password, a role change or deactivating the account leave
it valid, and only its lifetime or a change of its key end it.

**Locked out.** When the only administrator has lost the device and the recovery codes, is locked, or has
forgotten the password, nobody can reset the account through the product: `mfa.reset` refuses the caller's own
account. With `persistence-sqlite`, a second process can change the database file while the server keeps
running. The server reads accounts and factors from the file on every request, so the change applies at once,
without a restart, and the replication of the file takes the second writer in its stride. The process needs the
Node.js that runs the server (22.18 or later, `node:sqlite` needs no flag) and the path of the database file
(the `file` of `persistence-sqlite`).

This procedure has run against a local instance. It has not run on Cloud Foundry yet, where the process
would start in the container through `cf ssh <app>`.

When only the password is lost and the server can be stopped, `kestrel user set-password <name>` from the project
root sets it without any script (see the CLI README). It is refused while a running server holds the database file,
and it records no audit entry. The steps below are for a lost second factor, or when the CLI is not installed on the
host.

1. Make the new password hash outside the host, so the password never reaches the shell of the server and
   stays out of the shell history of both machines. The password must still meet `minPasswordLength` of
   `authn-multi` (default 12): the script does not check it, so a shorter password would be accepted here
   and then break the minimum that the product enforces everywhere else. In a Bash shell, `read` types the password without
   echo and `printf` is built in, so it appears in no process list either:

   `read -rs PW && printf '%s' "$PW" | node -e 'const c = require("node:crypto"); const s = c.randomBytes(16); console.log("scrypt$" + s.toString("hex") + "$" + c.scryptSync(require("node:fs").readFileSync(0, "utf8"), s, 64).toString("hex"))'; unset PW`

   The hash is not a secret, but keep it as private as the database. Skip the step when only the factor is
   lost.
2. Save the script below as `recover.mjs` on the host, for example with a heredoc in the shell, and list the
   accounts with `node recover.mjs <database file>` to find the account's id.
3. Run it for that account. `FACTOR` is one of `delete` (removes the factor; the account sets up a new one at
   its next sign-in), `clear` (empties the factor and its lock but keeps its row; use it instead of `delete` with
   `requireEnrollmentCode` while another account has a confirmed factor, since a missing row would then ask for
   an enrollment code nobody can issue) and `unlock` (lifts the lock after wrong codes, keeps the factor).
   `delete` and `clear` also end the account's sessions, in case the lost device was stolen, and answer an
   account without a second factor with an error and no change. `NEW_PASSWORD_HASH` sets the password and ends
   the sessions too. Either variable alone is fine.

   `FACTOR=delete NEW_PASSWORD_HASH='scrypt$…' node recover.mjs <database file> <user id>`

Each change and its audit entry (`user.secondFactorReset`, `user.secondFactorUnlocked`, `user.passwordSet`,
with `via: "database"` and the account's id in `params`, no actor) are written in one short transaction; the
entry is skipped, with a note, when the database has no `audit_entries` collection. The script prints an
`ExperimentalWarning` from `node:sqlite`; it is not an error.

```js
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const [file, userId] = process.argv.slice(2);
const { FACTOR: factor, NEW_PASSWORD_HASH: hash } = process.env;
if (!file) throw new Error("usage: [FACTOR=delete|clear|unlock] [NEW_PASSWORD_HASH=scrypt$...] node recover.mjs <database file> [<user id>]");
if (factor !== undefined && !["delete", "clear", "unlock"].includes(factor)) throw new Error("FACTOR must be delete, clear or unlock");
if (hash !== undefined && !/^scrypt\$[0-9a-f]+\$[0-9a-f]+$/.test(hash)) throw new Error("NEW_PASSWORD_HASH must look like scrypt$<salt>$<hash>");

const db = new DatabaseSync(file);
db.exec("PRAGMA busy_timeout = 10000");

if (userId === undefined) {
  for (const row of db.prepare('SELECT "id", "username", "active", "roles" FROM authn_users ORDER BY "username"').all()) console.log(row.id, row.username, row.active ? "active" : "inactive", row.roles);
  process.exit(0);
}
if (!factor && !hash) throw new Error("nothing to do: set FACTOR and/or NEW_PASSWORD_HASH");
if (!db.prepare('SELECT 1 FROM authn_users WHERE "id" = ?').get(userId)) throw new Error(`no account with id ${userId}`);

const audited = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_entries'").get() !== undefined;
if (!audited) console.log("no audit_entries collection: the changes are not recorded");

function endSessions() {
  db.prepare('DELETE FROM authn_sessions WHERE "userId" = ?').run(userId);
}

function change(event, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (work() === 0) throw new Error("the account has no second factor");
    if (audited) {
      db.prepare('INSERT INTO audit_entries ("id", "eventId", "event", "at", "identityId", "ip", "params") VALUES (?, NULL, ?, ?, NULL, NULL, ?)').run(randomUUID(), event, Date.now(), JSON.stringify({ id: userId, via: "database" }));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  console.log(`done: ${event}`);
}

if (factor === "delete") {
  change("user.secondFactorReset", () => {
    const { changes } = db.prepare('DELETE FROM mfa_factors WHERE "userId" = ?').run(userId);
    endSessions();
    return changes;
  });
}
if (factor === "clear") {
  change("user.secondFactorReset", () => {
    const { changes } = db.prepare(`UPDATE mfa_factors SET "secret" = '', "confirmed" = 0, "lastStep" = 0, "recovery" = '[]', "failures" = 0, "locks" = 0, "lockedUntil" = 0, "knownFailures" = 0, "knownLocks" = 0, "knownLockedUntil" = 0, "devices" = '[]', "enrollment" = NULL, "rev" = "rev" + 1 WHERE "userId" = ?`).run(userId);
    endSessions();
    return changes;
  });
}
if (factor === "unlock") {
  change("user.secondFactorUnlocked", () => db.prepare('UPDATE mfa_factors SET "failures" = 0, "locks" = 0, "lockedUntil" = 0, "knownFailures" = 0, "knownLocks" = 0, "knownLockedUntil" = 0, "rev" = "rev" + 1 WHERE "userId" = ?').run(userId).changes);
}
if (hash) {
  change("user.passwordSet", () => {
    const { changes } = db.prepare('UPDATE authn_users SET "passwordHash" = ? WHERE "id" = ?').run(hash, userId);
    endSessions();
    return changes;
  });
}
```

On a host with a fixed disk, stopping the server first works too, with the same statements in any SQLite
shell: `DELETE FROM mfa_factors WHERE "userId" = '<id>';`, `UPDATE mfa_factors SET "failures" = 0,
"locks" = 0, "lockedUntil" = 0, "knownFailures" = 0, "knownLocks" = 0, "knownLockedUntil" = 0, "rev" = "rev" + 1 WHERE "userId" =
'<id>';`, and for the password `UPDATE
authn_users SET "passwordHash" = '<hash>' WHERE "id" = '<id>';` followed by `DELETE FROM authn_sessions WHERE
"userId" = '<id>';`. On Cloud Foundry, do not stop the app: the file lives on the container's disk and goes
with it. Keep at least two administrator accounts so that none of this is needed; `authn-multi` warns at boot
while only one is left.

**Resetting.** `mfa.reset` (`params.id`) removes another user's factor and answers
`{ ok, enrollmentCode }` — not the caller's own (400); a user who lost the device signs in with a recovery
code. Run it after a
step that ends that user's sessions, e.g. `authn-multi`'s `authn.endSessions`, so the enrollment code is
the answer. `authn.endSessions` refuses the caller's own id with 400 as well, so a request to reset one's
own factor ends no session. `mfa.forget` removes the factor of a deleted user (event `user.deleted`). `mfa.listEnrolled`
answers the ids of the users with a confirmed factor. `mfa.listFactorStates` answers the state of every
user with a stored factor as an object by user id: `confirmed`, `pending` (a setup was started or a reset
issued an enrollment code, and no code has confirmed the factor yet) or `none` (a row the recovery
script's `clear` emptied); a user missing from it has `none`.

Config: `issuer` (the name an app shows, default `Kestrel`), `secretKey` (required, secret),
`previousSecretKeys` (default `[]`, secret), `enforce`
(`"all"` default, `"none"`, or `{ permissions: [...] }` for the accounts holding one of them),
`recoveryCodes` (default 10), `maxFailures` (default 10), `lockSeconds` (default 900),
`knownDeviceMaxFailures` (default five times `maxFailures`), `knownDeviceLockSeconds` (default 86400),
`requireEnrollmentCode` (default `false`).

Throttle the login and the setup pipeline per address and per account (`ratelimit-memory`); a wrong code
costs a correct password first. Not included: WebAuthn, new recovery codes on request, setting a factor up
from a running session.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-mfa-totp` – module `mfa/totp`: provides no contract; requires `persistence@1`, `authn@1`; optional `authz@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `issuer` | string | no | `"Kestrel"` |
| `secretKey` | string | yes | *(secret)* |
| `previousSecretKeys` | array | no | *(secret)* |
| `enforce` | union | no | `"all"` |
| `recoveryCodes` | integer | no | `10` |
| `maxFailures` | integer | no | `10` |
| `lockSeconds` | integer | no | `900` |
| `knownDeviceMaxFailures` | integer | no | – |
| `knownDeviceLockSeconds` | integer | no | `86400` |
| `requireEnrollmentCode` | boolean | no | `false` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `mfa.check` | After authn.login: check the second factor with payload.code (a time-based or a recovery code). A refusal ends the session the login opened; a code that confirms a new factor adds result.recoveryCodes, shown once. From a known device, wrong codes neither count towards nor wait for the factor's lock; they count towards a lock of the known devices' path, knownDeviceMaxFailures in a row for knownDeviceLockSeconds. A device counts as known only once its knownDevice.id passed a check of this factor; a reset forgets these devices | `identity`, `token`, `knownDevice?` | `result?` | { code?: string, … } | { recoveryCodes?: string[], … } | 401 the code is wrong or used (`UNAUTHENTICATED`), a code is needed (`SECOND_FACTOR_REQUIRED`), or the account must set up a second factor first (`SECOND_FACTOR_SETUP_REQUIRED`); 429 too many wrong codes in a row; the factor, or for a known device the known devices' path, is locked for a while (`RATE_LIMITED`) | – | no |
| `mfa.startSetup` | Check the password through authn@1 and start setting up a second factor: answers the new secret and its otpauth URI to the caller it identified; the next login with a code for it confirms it | – | `identity`, `result` | { username?: string, email?: string, password: string, enrollmentCode?: string } | { secret: string, uri: string, … } | 401 invalid credentials; 403 the account needs the enrollment code a reset issued (`ENROLLMENT_CODE_REQUIRED`, `details.enrollmentCodeGiven` false when the body carried none); 409 the account already has a second factor | – | no |
| `mfa.reset` | Remove another user's second factor and answer the one-time enrollment code its owner needs to set up a new one; run it after a step that ends that user's sessions | `identity?`, `params.id` | `result` | – | { ok: boolean, enrollmentCode: string, … } | 400 the caller's own account | – | no |
| `mfa.forget` | Remove the second factor of the user in params.id or the event payload's id, e.g. on user.deleted | `params.id?`, `payload.id?` | – | { id?: string \| null, … } | – | 400 no user id | – | no |
| `mfa.listEnrolled` | The ids of the users with a confirmed second factor | – | `result` | – | string[] | – | – | no |
| `mfa.listFactorStates` | The second-factor state of every user with a stored factor, by user id: confirmed, pending (set up or reset, not confirmed yet) or none; a user missing from it has none. The step checks no permission itself: a pipeline puts authz.require:users.manage in front of it | – | `result` | – | object | – | – | no |

<!-- kestrel-docs:end -->
