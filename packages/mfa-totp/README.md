# mfa/totp
A second factor for any `authn@1` module: time-based one-time codes (RFC 6238: HMAC-SHA-1, 30 seconds, six
digits) with recovery codes, in its own collection `mfa_factors` via `persistence@2`. It provides no contract;
it needs `authn@1` (to check a password and to end a session) and uses `authz@1` when `enforce` names
permissions. With `authn-multi` it meets the multi-factor requirement for an admin sign-in; the users,
passwords and sessions stay where they are, so adding the module needs no data migration.

**Signing in.** Put `mfa.check` right after `authn.login`; the login body carries the code as `code` (both
authn modules accept it and leave it to this step). Boot fails (`attach-failed`, module `mfa/totp`) for
every pipeline that runs `authn.login` without `mfa.check` as the very next step, since a sign-in through it
would open a session with the password alone; `kestrel upgrade`'s `pipelines/mfa-check` inserts the step. An account with a confirmed factor must send a code —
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
the version it read, so two requests with the same code cannot both pass, and a setup that meets a confirmation or a
reset on its way is judged again: it replaces no confirmed factor, and after a reset it needs the enrollment code.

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
applying to it. A reset (`mfa.reset`, or a `recovery`) empties the list, so the
devices of a removed factor count as unknown for the new one. A factor stored by an earlier version has
no list yet and treats every device with a valid cookie as known until its next reset. The cookie
itself belongs to `ratelimit-memory`: a new password, a role change or deactivating the account leave
it valid, and only its lifetime or a change of its key end it.

**Locked out.** When the only administrator has lost the device and the recovery codes, or the factor is locked
and the password forgotten, nobody can reset the factor through the product: `mfa.reset` refuses the caller's own
account. Where the server can be stopped and its database file is at hand, run `kestrel user reset-mfa <name>`
from the project root, and `kestrel user set-password <name>` if the password is lost too (both in the CLI
README). Otherwise use `recovery: { username, passwordHash }`, which takes the same value as the `recovery` of `authn-multi` and
removes, at the next start, the second factor of the account named `username`, with its lock and its known
devices. It leaves an empty factor row, so the account sets up a new factor at its next sign-in without an
enrollment code, also with `requireEnrollmentCode` while another account has a confirmed factor. The account is
found by its name as stored, corrected as `authn-multi` does it, through the accounts the `authn@1` module lists (`listUsers`, which `authn-multi`
has); with an `authn@1` module that lists none, a configured `recovery` stops the start. A name no account has
changes nothing. An account that had no factor gets the empty row too, so it sets up its first one without an
enrollment code. The hash is checked as `authn-multi` checks it: one that is not a `scrypt$` or `scrypt2$` hash
stops the start, one that checks no password changes nothing, so neither module acts alone. `passwordHash` only tells one recovery from the next: each value applies once, recorded as a
digest of name and hash in `mfa_recoveries`, so a restart with the same value leaves a factor set up since alone.
While `recovery` is set, every start reports the boot warning `recovery-set`, which is also logged. Set it only
together with the `recovery` of `authn-multi`: alone it removes the second factor and leaves the old password valid.
Until the account has set up a new factor, anyone who knows its password can set one up without an enrollment code;
"Locked out" in the `authn-multi` README names the risks. The module ends no session itself; the `recovery` of
`authn-multi` does. The steps, from making the hash to removing the value again, are under "Locked out" in the
`authn-multi` README. Keep at least two administrator accounts so that none of this is needed; `authn-multi` warns
at boot while only one is left.

A recovery raises `user.secondFactorReset` through `events@1` with `identity: { id: "recovery" }` and the account id;
the project's event triggers decide whether it is recorded. Without a trigger it stays pending and is sent at the
first start that has one, with the time of the recovery. With `events/direct`, a process that ends between the end of
boot and `start()` loses it, as does one that already holds 1000 events, and the warning the applying start logs is
then the only record.
Nothing is sent for a deleted account: every start checks the accounts of the pending events through `listUsers` and
drops those that are gone; while they cannot be read, the events stay pending. `mfa.forget` and `kestrel user
reset-mfa` leave a pending event as it is. "The record of a
recovery" in the `authn-multi` README has the details.

**Resetting.** `mfa.reset` (`params.id`) removes another user's factor, ends every session of that user and answers
`{ ok, enrollmentCode }` — not the caller's own (400); a user who lost the device signs in with a recovery
code. The sessions end once the factor is gone, so nobody who signs in with the old factor during the reset, also
through another server on the same database, keeps a session; the pipeline needs no `authn.endSessions` for it. When
the sessions cannot be ended the answer is 503 without a code: run the reset again. They are ended through the
`endSessions` of the `authn@1` module, which `authn-multi` has; with a module that lacks it they stay open, and
`kestrel check` reports each pipeline that runs `mfa.reset` as `sessions-not-ended`.

`mfa.forget` removes the factor of a deleted user (event `user.deleted`) and ends no session. In a pipeline that takes the
factor from an account that stays, put `authn.endSessions` after `mfa.forget`: in front of it, a sign-in with the
old factor between the two steps keeps its session. `mfa.listEnrolled`
answers the ids of the users with a confirmed factor. `mfa.listFactorStates` answers the state of every
user with a stored factor as an object by user id: `confirmed`, `pending` (a setup was started or a reset
issued an enrollment code, and no code has confirmed the factor yet) or `none` (a row a
`recovery` emptied); a user missing from it has `none`.

`mfa.reset` and `mfa.forget` refuse an account that has a right the caller lacks: 403 `FORBIDDEN` with `details.reason`
`account-beyond-rights`, through the optional `accounts@1` that `authn-multi` provides (see "Accounts with more rights" in its README).
The event `user.deleted` runs without a caller and is not refused. With an `authn@1` module that does not provide
`accounts@1` nothing is compared, and `kestrel check` reports `rights-not-compared`.

Config: `issuer` (the name an app shows, default `Kestrel`), `secretKey` (required, secret),
`previousSecretKeys` (default `[]`, secret), `enforce`
(`"all"` default, `"none"`, or `{ permissions: [...] }` for the accounts holding one of them),
`recoveryCodes` (default 10), `maxFailures` (default 10), `lockSeconds` (default 900),
`knownDeviceMaxFailures` (default five times `maxFailures`), `knownDeviceLockSeconds` (default 86400),
`requireEnrollmentCode` (default `false`), `recovery { username, passwordHash, roles? }` (optional, see "Locked out"; `roles` is accepted, so that both modules take
the same value, and ignored).

Throttle the login and the setup pipeline per address and per account (`ratelimit-memory`); a wrong code
costs a correct password first. Not included: WebAuthn, new recovery codes on request, setting a factor up
from a running session.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-mfa-totp` – module `mfa/totp`: provides no contract; requires `persistence@2`, `authn@1`; optional `accounts@1`, `authz@1`, `events@1`.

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
| `recovery` | object | no | – |
| `recovery.username` | string | no | – |
| `recovery.passwordHash` | string | no | *(secret)* |
| `recovery.roles` | array | no | – |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `mfa.check` | After authn.login: check the second factor with payload.code (a time-based or a recovery code). A refusal ends the session the login opened; a code that confirms a new factor adds result.recoveryCodes, shown once. From a known device, wrong codes neither count towards nor wait for the factor's lock; they count towards a lock of the known devices' path, knownDeviceMaxFailures in a row for knownDeviceLockSeconds. A device counts as known only once its knownDevice.id passed a check of this factor; a reset forgets these devices | `identity`, `token`, `knownDevice?` | `result?` | { code?: string, … } | { recoveryCodes?: string[], … } | 401 the code is wrong or used (`UNAUTHENTICATED`), a code is needed (`SECOND_FACTOR_REQUIRED`), or the account must set up a second factor first (`SECOND_FACTOR_SETUP_REQUIRED`); 429 too many wrong codes in a row; the factor, or for a known device the known devices' path, is locked for a while (`RATE_LIMITED`) | – | no |
| `mfa.startSetup` | Check the password through authn@1 and start setting up a second factor: answers the new secret and its otpauth URI to the caller it identified; the next login with a code for it confirms it | `identity?` | `identity`, `result` | { username?: string, email?: string, password: string, enrollmentCode?: string } | { secret: string, uri: string, … } | 401 invalid credentials; 403 the account needs the enrollment code a reset issued (`ENROLLMENT_CODE_REQUIRED`, `details.enrollmentCodeGiven` false when the body carried none); 409 the account already has a second factor | – | no |
| `mfa.reset` | Remove another user's second factor, end every session of that user after it when the authn@1 module has endSessions, and answer the one-time enrollment code the owner needs to set up a new one. A caller needs every right of the user | `identity?`, `params.id` | `result` | – | { ok: boolean, enrollmentCode: string, … } | 400 the caller's own account; 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`) | – | no |
| `mfa.forget` | Remove the second factor of the user in params.id or the event payload's id, e.g. on user.deleted. A caller needs every right of the user | `params.id?`, `payload.id?`, `identity?` | – | { id?: string \| null, … } | – | 400 no user id; 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`) | – | no |
| `mfa.listEnrolled` | The ids of the users with a confirmed second factor | – | `result` | – | string[] | – | – | no |
| `mfa.listFactorStates` | The second-factor state of every user with a stored factor, by user id: confirmed, pending (set up or reset, not confirmed yet) or none; a user missing from it has none. The step checks no permission itself: a pipeline puts authz.require:users.manage in front of it | – | `result` | – | object | – | – | no |

<!-- kestrel-docs:end -->
