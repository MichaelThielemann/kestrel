# authn/multi
`authn@1` and `accounts@1` with users and sessions in `persistence@2` (`authn_users`, `authn_sessions`) – sessions
survive restarts. Passwords are scrypt hashes; a session row is keyed by the SHA-256 digest of its
token, never the token itself, so a copy of the database (a replica, a backup) holds no token that
signs anyone in. It does hold the password hashes: keep those copies as private as the database.
`bootstrap` creates the first user when the user collection is empty so a fresh install is not
locked out. Identity claims: `{ username, roles }`.
Config: `identifier` (`username` | `email` – the credential field), `minPasswordLength`,
`sessionTtlSeconds`, `idleTimeoutSeconds`, `secureCookie`, `adminPermission`,
`bootstrap { username, passwordHash, roles }`, `recovery { username, passwordHash, roles? }` (see "Locked out").

The username is the identity – there is no e-mail field on a user. Roles are plain strings: the
module never learns which ones a site defines, because `authz@1` maps roles to permissions and
answers questions about one identity only. What it can ask is whether a user still holds
`adminPermission` (default `users.manage`), and it does so through the optional `authz@1`
dependency before every change that could remove the last one: deactivating, deleting or taking
the permission away from the last active holder is `LAST_ADMIN` (409). Without an authz module
nobody is known to be an admin and the guard stays silent.

**Accounts with more rights.** Nobody changes an account that has a right they lack. `createUser`, `updateUser`,
`deleteUser`, `setPassword`, `deactivateUser`, `activateUser`, `endSessions` and `importUser` compare the rights of the
caller with those of the account through `rights@1` (`authz-roles` provides it) and refuse with 403 `FORBIDDEN` and
`details.reason` `account-beyond-rights`; `mfa-totp` does the same for `mfa.reset` and `mfa.forget` through `accounts@1`, which
this module provides. The refusal does not say which right it is. A role that grants more than the caller has is
refused with `role-beyond-rights`, for the caller's own account too, and `details.roles` names the role; roles the
account already has are no gift and pass. A caller's own name, password, sessions and second factor stay theirs to change.

The caller has the rights of its stored account at the moment of the write, not those of the start of the request: a
request on its way does not undo that its account was deactivated or lost a role, and an account that gets more rights
while a password is being hashed for it keeps its own. A caller without an active account any more is refused with 401 `UNAUTHENTICATED`; so is
an `identity` a step of the site wrote whose id is no account.

- A request without an identity counts with the rights `anonymous` has. Runs of the site itself (a cron, an event
  without a user) and `kestrel user` on the server are not compared. `importUser` and `planImport` always are; an import job
  counts with the rights of the user who started it.
- `listUsers` and `getUser` answer `_changeable` per account: whether the caller may change it. Offer only what it
  allows. `authz.listRoles` answers `grantableRoles`.
- `authn.createUserWithRoles:<role>[,<role>]` creates an account whose roles the pipeline fixes, such as a sign-up without
  an identity. The site has decided, so the caller's rights do not count; `roles` in the request is refused with
  `roles-fixed`, and an undeclared role stops the start. `kestrel check` reports `open-admin-sign-up` when a pipeline
  without sign-in creates an account with `adminPermission` that way, and `fixed-role-beyond-caller` when a signed-in
  caller who lacks a right of such a role can.
- With an `authz@1` module that does not provide `rights@1`, only an account with `adminPermission` changes other
  accounts and gives roles, and every such account can take over every other one. `kestrel check` reports that as
  `rights-not-compared`. Without any authz module every caller of these steps changes every account: put a guard of
  your own in front of them.

**Two changes at the same time.** Checking and hashing a password takes a moment, and the account can change in it, also
through another server on the same database. A password an administrator sets replaces the stored one whatever it is.
`changePassword` writes only while the stored password is the one it checked: a password an administrator sets meanwhile
stays, and the user is answered as for a wrong current password; for an account deactivated or deleted meanwhile the answer
is 401 `UNAUTHENTICATED`. A login whose password is replaced or whose account is deactivated before it is answered is
refused like one with a wrong password and leaves no session, and its `identity` has the roles the account has by then.

**A reset with a mailed link.** The module sends no mail and knows no address, so a site builds the reset of a forgotten password with a
step of its own: it checks and uses up the token of the link, and the shipped steps do the rest. The request has no
sign-in, so `setPassword` and `activateUser` refuse it for every account with a right of its own. The step that has
proved the request tells them that the rest of the run is the site's own work, by handing on an event as the trigger:

```ts
steps: () => ({
  redeem: async (ctx) => {
    const id = await takeToken(ctx.params.token);
    if (id === undefined) return ctx.fail("FORBIDDEN", "the link is used up or too old");
    return ok({ ...ctx, params: { ...ctx.params, id }, trigger: { kind: "event", name: "password-reset" } });
  },
}),
describe: () => ({
  redeem: { effect: "write", summary: "Uses up the token of a mailed link", reads: ["params.token"], writes: ["params.id", "trigger"], errors: { 403: "the link is used up or too old" } },
}),
```

```ts
definePipeline({ name: "resetPassword", steps: ["ratelimit.check:login", "reset.redeem", "authn.setPassword", "authz.fields:reset?shape=item"] });
```

- The route is `POST /reset/:token`, the body `{ password }`. Name the pipeline in `publicWrites` of `authz-roles`, and `ok` under `anonymousFields.reset`.
- Nothing is compared from that step on, so the id must come from the stored token, never from the request. A step that leaves
  `trigger` out of its `writes` fails with 500.
- Log lines and metrics still name the HTTP request. With an `identity` in the context the rights are compared all the same.
- A password an administrator sets while the one of the link is being hashed stays, and the run ends with 409 `CONFLICT`. A
  link nobody has used yet still works after that: withdraw the links of an account when an administrator sets its password.
- The first sign-in to an account with an older hash stores the same password under a new one (`hashFormat`). Where it meets a
  reset, the reset ends with the same 409, and the person needs a new link.
- Set a password only in the pipeline of the request, never in one a queued event starts: `events-queue` repeats a run that
  failed, and the repeated run overwrites the password an administrator set.
- `authn.activateUser` in the same pipeline would let a deactivated account in again; put it there only for accounts that wait for their first password.

**The last account that can give a role.** Only an account with all rights of a role gives it. Deactivating, deleting
or taking roles from the last active account that could give a declared role is `LAST_GRANTOR` (409), with the
roles in `details.roles`: give another account those rights first. `kestrel check` reports a declared role no active
account can give as `role-not-grantable`, for example after a role with a new permission was added to the config; `recovery` with
`roles` is the way out (see "Locked out").

**One admin account.** With `authz@1` present, boot logs one warning (level `warn`) while exactly one active
account holds `adminPermission`: if that account loses its password or its second factor, user management,
system settings and restore stay blocked until the account is recovered (see "Locked out"). A fresh install has only the `bootstrap` account and so warns at every start until a second
account with the permission exists; creating it ends the warning. There is no switch to silence it. Without
`authz@1`, or when `createAuthnMulti` gets no `logger` (its optional fifth parameter, which the module passes
from its dependencies), nothing is checked or logged.

`updateUser`, `deactivateUser` and `deleteUser` are `atomicSafe`. The guard reads the other admins
and then writes, so two requests that each remove the other's admin permission only serialise
when the pipeline runs the step in an atomic group, as `examples/minimal` does
(`{ atomic: ["authn.deactivateUser"] }`): the second request then sees the first one's result, and is refused
because its caller is deactivated or lacks the rights by then. A run without a caller gets `LAST_ADMIN`.

**Password checks.** Login and `changePassword` derive the scrypt key on the libuv thread pool
(`verifyPasswordAsync`), so a login never stalls other requests. An unknown or deactivated username is
checked against a throwaway hash made at start with the same parameters, so the answer takes as long
as for a real user with a wrong password. The pool has four threads unless `UV_THREADPOOL_SIZE` says
otherwise, and image processing shares it; raise it on a busy instance. `verifyPassword` stays the
synchronous form for scripts.

**Password hashes.** `hashPassword` (also exported from `@michaelthielemann/kestrel-contracts/helpers/password`)
writes `scrypt2$<N>$<r>$<p>$<salt>$<hash>` in hex: a 16-byte salt and a 64-byte key derived with N=16384, r=8,
p=5; with `{ format: "scrypt" }` it writes the three-part `scrypt$<salt>$<hash>` with N=16384, r=8, p=1.
`hashFormat` (default `"scrypt2"`) is the format the module writes for new users and password changes; with
`"scrypt2"` it also rehashes a three-part hash at the next successful login or password confirmation. kestrel
before 6.1.0 refuses a `scrypt2` hash, so after rolling back to such a release those accounts cannot sign in
until their password is set again; they are locked, never open. With `scrypt2` every login derives two keys,
one with each set of parameters, whichever account it names and whether it exists, so a login costs about five
times as much as with `scrypt` (around 200 ms on one thread). Keep the setting once a `scrypt2` hash is stored:
after switching to `"scrypt"`, an account with a `scrypt2` hash answers more slowly than an unknown name. A stored `scrypt2` hash is read with the N, r and p it names
when they lie within N a power of two from 2^14 to 2^17, r at least 8, p from 1 to 16 and `128 * N * r`
at most 128 MiB; anything outside checks no password.

A stored three-part hash with further parts, or whose salt or key is not hex of even length, or whose key is
under 16 bytes, checks no password: the login is answered like one for an unknown name, `changePassword` answers `VALIDATION` and
`confirmPassword` fails, and the first such check per user and process logs a warning with the user's
id (never the hash). Another account with `adminPermission` gives it a new password with
`authn.setPassword`; for the only admin, see "Locked out". While there is no user yet, a `bootstrap.passwordHash`
like that stops the start, naming the reason but not the hash, and so does one that is not a `scrypt$` or
`scrypt2$` hash at all, or a `scrypt2` hash outside the bounds above.

**Locked out.** When the only administrator has forgotten the password, or lost the device and the recovery
codes of its second factor, nobody can help through the product: `authn.setPassword` and `mfa.reset` refuse the
caller's own account. `recovery` gives the account back at the next start, without a route and without touching
the database by hand:

1. Make a new password hash outside the server, so the password never reaches the server's shell or
   environment. It must meet `minPasswordLength` (default 12); the hash does not carry the length, so nothing checks
   it later. In a Bash shell, `read` takes the password without echo and `printf` is built in, so it appears in no
   process list or shell history:

   `read -rs PW && printf '%s' "$PW" | node -e 'const c = require("node:crypto"); const s = c.randomBytes(16); console.log("scrypt$" + s.toString("hex") + "$" + c.scryptSync(require("node:fs").readFileSync(0, "utf8"), s, 64).toString("hex"))'; unset PW`

   The hash is not the password, but keep it as private as the database.
2. Set `recovery: { username, passwordHash }` in the config of this module and, with `mfa-totp`, the same value as
   its `recovery`. `username` is the account's name as stored, letter case included; white space at its edges and
   letters outside NFC are corrected as in a write, and so is a control character unless an account has it in its name.
3. Restart the server. At start, this module sets the hash on that account and ends all its sessions; `mfa-totp`
   removes the account's second factor and its lock, so the account sets up a new factor at its next sign-in,
   without an enrollment code. The active flag stays as it is, and so do the roles unless `recovery.roles` sets others.
   No account is created: a name that no account has changes nothing and logs a warning. A deactivated account stays
   deactivated, with a warning.
4. Sign in with the new password and set up the new second factor.
5. Remove `recovery` from the config and restart.

Add `roles` when no active account has the rights to give a declared role any more, because a role in the config got
a permission nobody has, or the account that had it is gone: `recovery: { username, passwordHash, roles: ["admin"] }`
gives the named account exactly these roles in place of its own. A role the config does not declare changes nothing,
the password included, and the start logs the declared ones. `mfa-totp` accepts the same value and ignores `roles`.

Each value applies once. The module keeps a digest of the name and hash it applied in its own collection
`authn_recoveries` (`mfa-totp` in `mfa_recoveries`), never the hash itself, so a restart with the same value ends no
session again and leaves a password, roles or a second factor set since alone; only another `passwordHash`, or in this
module other `roles`, applies again.
While `recovery` is set, every start reports the boot warning `recovery-set` of this module (and of `mfa-totp`): it
is logged, listed in `kestrel.warnings`, in the warnings of `checkBoot()` and of the manifest, and so shows wherever a
host lists boot warnings and in `kestrel check`. The start that applies the value logs a warning that names the
account and its id. A hash that is not a
`scrypt$` or `scrypt2$` hash, or a `scrypt2` hash outside the bounds above, stops the start; one that checks no
password logs a warning and changes nothing. The CLI's
`kestrel user set-password <name>` sets a password without changing the configuration, but only while the server is
stopped and its database file is at hand, and `kestrel user reset-mfa <name>` resets a lost second factor on the
same terms; use `recovery` where the server cannot be stopped, for example on Cloud Foundry, where the file lives
on the container's disk.

**The record of a recovery.** The module raises `user.passwordSet` through `events@1`, with `recovery.roles` also
`user.rolesSet`, and `mfa-totp` raises
`user.secondFactorReset`: the names `kestrel user` records. The data is `{ eventId, event, at,
identity: { id: "recovery" }, params: {}, id: <account id>, ip: null }`, `at` being the time of the recovery, with no
password, hash or account name. Neither module writes an entry itself: the project's event triggers decide, for
example a pipeline `audit.record` on these names (`events@1` and a delivery module, `events/direct` or
`events/queue`, are needed). Without them the event stays pending in the recovery's row, also after `recovery` is
removed from the config, and is sent at the first start that has a trigger for it. It is sent at the end of boot and
marked as sent once `emit` resolved; a failed `emit` is logged and tried again at the next start. A process that
ends in between, or two processes that start together, can send it twice with one `eventId`, which `audit.record`
and `inbox.deliver` store once. A recovery applied by an earlier release raises nothing. The row holds the account id
only until the event is sent; nothing is sent for a deleted account: `deleteUser` drops
this module's pending event at once, and every start, with or without a trigger, checks the accounts of the pending
events and drops those that are gone. While the accounts cannot be read, they stay pending.
An `events@1` provider of your own that requires `authn@1` cannot be used with this module or `mfa-totp`: the boot
fails with a dependency cycle.

With `events/direct`, `emit` only hands the event to memory until `start()` runs, and the row is marked as sent then.
If the process ends, or the boot fails, between the end of boot and `start()`, or `boot({ localStart: true })` leaves
event triggers off, there is no entry and none follows: the warning the applying start logs is then the only record.
The same holds for a recovery whose event is raised after 1000 others are already held: `events/direct` drops it,
and its warning names the event.

**Risks.** `recovery` is a way into any account, so treat the configuration and the environment that feed it like
the database:

- Anyone who can change the configuration or the environment of the server can take over any account with it,
  administrators included: setting a name and a hash of their choice and restarting is enough.
- The `recovery` of `mfa-totp` alone removes the second factor and leaves the old password valid, so whoever knows or
  guesses that password signs in with it alone. Always set both, with the same value.
- Until the account has set up its new second factor, anyone who knows the new password can set one up, without an
  enrollment code. Sign in and set it up right after the start, then remove `recovery`.

Keep at least two administrator accounts so that none of this is needed (see "One admin account").

Behind `authz.keepFields:users`, `authn.createUser` and `authn.updateUser` refuse `username` or `roles` with 400 and
`details.reason` `kept-field` when the field grant of the caller does not name the field, `authn.createUserWithRoles`
refuses `username`, and `authn.importUser` and `authn.planImport` also `active`. So nobody creates an account with a role it does not see.

**Login names.** `createUser`, `importUser`, `updateUser` and `bootstrap` store a name and the role names without
control characters, in Unicode NFC and without white space at the edges, so `Anna` typed with a trailing space or
pasted in decomposed form is stored as `Anna`. The answer of `authn.createUser`, `authn.importUser` and
`authn.updateUser` names what was corrected in `_corrected` (see [api.md](../../docs/api.md#corrected-values)); for
`bootstrap` the boot warns with `bootstrap-corrected`, and stops when nothing is left of the name. A name nothing is left
of is `VALIDATION`, and so is a name or a role of more than 200 characters in the form it is stored in (`details.reason`
`too-long`, with `field` and `limit`; see [Length limits](../../docs/api.md#length-limits)); `bootstrap` stops the boot
then, as long as there is no account. An account that is stored with a longer name or role keeps both, also when its other
roles are changed. A password is taken as sent; `minPasswordLength` counts its characters, an emoji as one. Renaming a user to
a name that differs only in that way from its stored name changes nothing, and creating or renaming to
a name another account holds in that form is `CONFLICT`. Creating or renaming to a name another account
holds ignoring letter case is `CONFLICT` as well, so `Max` cannot be added beside `max`; an account may change
the letter case of its own name. Every such `CONFLICT` carries `details.field: "username"`. Each account also
stores its folded name (trimmed, NFC, lower case) in the unique column `usernameKey`, so two parallel requests
cannot add `max` and `Max` side by side, and `importUser` refuses a folded match too. On accounts stored before 7.0
the storage migration `authn-multi:username-key` fills the column (see "Storage migrations"). `login` looks at every account and takes the one named exactly as entered, else
the one named as the entry trimmed and in NFC, else the only one whose name matches it ignoring letter
case as well, so `anna@example.org` signs in to `Anna@example.org`. When two or more accounts match only
that way, nobody is signed in, after the same key derivation as for an unknown name. A name stored in another form, also
one with a control character, keeps signing in under its exact spelling, and changes only when the account is renamed. A wrong current password in `changePassword` is
`VALIDATION` with `details.field: "current"`.

**Failed logins.** `authn.login` answers 401 with `details.username`, the name that was tried, so
an observer such as `audit-persistence` can record it; the password is never repeated anywhere. A
`username` or `email` longer than 320 characters is refused with 400 before it is looked up, and so is a `code` of more
than 64. The 320 bounds the request and is no rule for names, so an account stored under a name of more than 200
characters still signs in.

**Browser sessions.** `authn.login` answers the token in the body, for a client that sends it as
`Authorization: Bearer`, and sets it as the `__Host-kestrel_token` cookie (`HttpOnly`, `Secure`,
`SameSite=Strict`, `Path=/`, `Max-Age` = `sessionTtlSeconds`), so a browser holds a session page
script cannot read and a sibling origin cannot overwrite; `authn.logout` removes the cookie.
`secureCookie: false` drops `Secure` and the prefix (the cookie is then `kestrel_token`), for
signing in over plain HTTP during development only. A `POST`/`PUT`/`PATCH`/`DELETE` authenticated
by the cookie rather than a bearer token must come from the same origin (`Sec-Fetch-Site:
same-origin`, or an `Origin` matching `Host`); otherwise `authn.identifyUser` and
`authn.requireUser` answer `FORBIDDEN` (403).

**Account precondition.** A client may send the optional header `x-kestrel-account` with the `id` of the account its
page was loaded for, percent-encoded as by `encodeURIComponent`. `authn.identifyUser` and `authn.requireUser` then
answer `CONFLICT` (409, `details.reason` `otherAccount`) when the session belongs to another account or the value is not
validly encoded, without counting the request as activity, and `UNAUTHENTICATED` (401) when there is no valid session.
An absent or empty header changes nothing. A browser client takes the name (`ACCOUNT_HEADER`), the encoding
(`accountHeaderValue(id)`) and the reason (`OTHER_ACCOUNT_REASON`) from
`@michaelthielemann/kestrel-contracts/helpers/session-headers`. The core's CORS
answer does not allow the header, so a cross-origin client cannot send it.

**Idle limit.** A session lasts `sessionTtlSeconds` from its login, however much it is used; nothing
extends it. `idleTimeoutSeconds` (a whole number, at least 120, no default) ends it earlier when it
has seen no request for that long: `resolve` then answers `null` and deletes the row, as for a session
past its fixed end, and `cleanupSessions` removes such rows too. Without the setting nothing is
written and sessions end at `sessionTtlSeconds` only.

Each session row keeps the time of its last request in `lastSeenAt`, one number overwritten in
place, never a history. Login sets it; `resolve` writes it again at most once a minute, so a session
ends between 60 seconds before the limit and the limit after its last request. A row without
`lastSeenAt`, stored before the setting was first turned on, starts its idle clock at its next
request. While the setting is off, `lastSeenAt` stays as it was; turning it on again ends at once
every session whose stored `lastSeenAt` is older than the limit.

A request that no person made, such as a page polling for a status in the background, should not
keep a session alive. When it carries the header `x-kestrel-background` with any non-empty value,
`authn.identifyUser` and `authn.requireUser` check the session as always, fixed end and idle limit
alike, but leave `lastSeenAt` as it is; the header can only shorten a session, never extend it.
A browser client takes its name, `BACKGROUND_HEADER`, from
`@michaelthielemann/kestrel-contracts/helpers/session-headers`, and
`resolveWithoutActivity` is the same check on the instance; `authn@1`'s `resolve` always counts. The core's CORS answer allows only `content-type`,
`authorization` and `x-request-id`, so a cross-origin client cannot send the header; it is meant for
a client on the same origin.

`authn.loadSession`, behind `authn.requireUser`, answers `{ remainingSeconds, idleTimeoutSeconds,
idleRemainingSeconds }` for the caller's session; without the setting the last two are `null`.
`idleRemainingSeconds` never exceeds `remainingSeconds`. A client warns from it before the session
ends: a route with the two steps counts as activity like any other request through
`authn.requireUser`, and with the background header reads the times without moving the idle clock;
the step itself moves no clock.

**Own sessions.** Three steps let a user see and end their own sessions; they are this module's own, `authn@1`
is unchanged. All three sit behind `authn.requireUser` and act on the caller's account only. `authn.listSessions`
answers the live sessions newest first as `[{ id, createdAt, lastSeenAt, current }]`: `createdAt` is derived, not stored: the end of
the session's fixed lifetime minus `sessionTtlSeconds`, never later than now, so it shifts for sessions that are
alive when `sessionTtlSeconds` changes; `lastSeenAt` the time of its last request, `null` while
`idleTimeoutSeconds` is not set, and `current` marks the session that asks. Sessions past their fixed end or idle
limit are left out. `id` is an opaque handle, a digest of the token that cannot sign in, never the token itself; a
client uses it only to name a session and need not show it. `authn.endSession` ends the session in `params.id`;
a handle of another user's session answers 404 exactly like an unknown one. Ending the caller's own current
session also removes the session cookie and answers `{ ok: true, current: true }`, so a client asks for
confirmation first. `authn.endOtherSessions` ends every session of the caller but the current one and answers
`{ ok: true, ended }`. Nothing new is stored: the steps read the session rows as they are, and no device,
browser or address is recorded. Idle logout is unaffected; listing counts as activity like any request through
`authn.requireUser`.

Every step returns a `Result`; `authn@1`'s own `login`/`resolve`/`logout` only ever answer
`Err(TRANSIENT)` (wrong credentials are `Ok(null)`). `createUser`, `setPassword`, `changePassword`,
`setActive`, `updateUser`, `deleteUser`, `getUser`, `listUsers` and `cleanupSessions` beyond the
contract can additionally answer `VALIDATION`, `CONFLICT`, `NOT_FOUND` or `LAST_ADMIN`; a duplicate
username is `CONFLICT` (409), the last admin guard is `LAST_ADMIN` (409).

| Step | reads | writes | errors |
|---|---|---|---|
| `authn.login` | – | `token`, `identity`, `responseHeaders`, `result` | `UNAUTHENTICATED`, `TRANSIENT` |
| `authn.identifyUser` | – | `token?`, `identity?` | `UNAUTHENTICATED`, `FORBIDDEN`, `CONFLICT`, `TRANSIENT` |
| `authn.requireUser` | – | `token`, `identity` | `UNAUTHENTICATED`, `FORBIDDEN`, `CONFLICT`, `TRANSIENT` |
| `authn.loadIdentity` | `identity` | `result` | `UNAUTHENTICATED` |
| `authn.logout` | `token` | `responseHeaders`, `result` | `UNAUTHENTICATED`, `TRANSIENT` |
| `authn.loadSession` | `token` | `result` | `UNAUTHENTICATED`, `TRANSIENT` |
| `authn.createUser` | – | `result` | `VALIDATION`, `FORBIDDEN` (a role beyond the caller's rights), `UNAUTHENTICATED` (no active account any more), `CONFLICT`, `TRANSIENT` |
| `authn.createUserWithRoles:<role>[,<role>]` | – | `result` | `VALIDATION` (`details.reason` `roles-fixed` for `roles` in the payload), `CONFLICT`, `TRANSIENT` |
| `authn.identifyActor` | `actor` | `identity` | `UNAUTHENTICATED`, `FORBIDDEN` (not an event run), `TRANSIENT` |
| `authn.checkRecipient:<path>?permission=<permission>` | `payload` | `result?` | `VALIDATION`, `FORBIDDEN` (not an event run), `TRANSIENT` |
| `authn.importUser` | `params.id` | `result` | `VALIDATION`, `FORBIDDEN` (a role beyond the caller's rights), `UNAUTHENTICATED` (no active account any more), `CONFLICT` (`details.reason` `exists` or `username`), `TRANSIENT` |
| `authn.planImport` | `params.id` | `importCheck`, `accountState?` | `VALIDATION`, `FORBIDDEN` (a role beyond the caller's rights), `UNAUTHENTICATED` (no active account any more), `TRANSIENT` |
| `authn.listUsers` | – | `result` | `TRANSIENT` |
| `authn.getUser` | `params.id` | `result` | `NOT_FOUND`, `TRANSIENT` |
| `authn.updateUser` | `params.id` | `result` | `VALIDATION`, `FORBIDDEN` (beyond the caller's rights), `UNAUTHENTICATED` (no active account any more), `CONFLICT`, `NOT_FOUND`, `LAST_ADMIN`, `LAST_GRANTOR`, `TRANSIENT` |
| `authn.updateImportedUser` | `params.id`, `expectedAccountState` | `result`, `accountState` | as `authn.updateUser` without `NOT_FOUND`, `CONFLICT` also with `details.reason` `account-changed`, `INTERNAL` without an expected state |
| `authn.deleteUser` | `identity`, `params.id`, `payload.reassignTo` | `result` | `VALIDATION` (self, bad target), `FORBIDDEN` (beyond the caller's rights), `UNAUTHENTICATED` (no active account any more), `NOT_FOUND`, `LAST_ADMIN`, `LAST_GRANTOR`, `TRANSIENT` |
| `authn.setPassword` | `params.id` | `result` | `VALIDATION`, `FORBIDDEN` (beyond the caller's rights), `UNAUTHENTICATED` (no active account any more), `NOT_FOUND`, `CONFLICT` (a run without a caller, and the password changed meanwhile), `TRANSIENT` |
| `authn.changePassword` | `identity` | `result` | `VALIDATION`, `UNAUTHENTICATED`, `TRANSIENT` |
| `authn.deactivateUser` | `params.id` | `result` | `VALIDATION` (self), `FORBIDDEN` (beyond the caller's rights), `UNAUTHENTICATED` (no active account any more), `NOT_FOUND`, `LAST_ADMIN`, `LAST_GRANTOR`, `TRANSIENT` |
| `authn.activateUser` | `params.id` | `result` | `FORBIDDEN` (beyond the caller's rights), `UNAUTHENTICATED` (no active account any more), `NOT_FOUND`, `TRANSIENT` |
| `authn.deactivateImportedUser`, `authn.activateImportedUser` | `params.id`, `expectedAccountState` | `result`, `accountState` | as `authn.deactivateUser` and `authn.activateUser` without `NOT_FOUND`, `CONFLICT` with `details.reason` `account-changed`, `INTERNAL` without an expected state |
| `authn.cleanupSessions` | – | `result` | `TRANSIENT` |
| `authn.endSessions` | `identity`, `params.id` | `result` | `VALIDATION` (self), `FORBIDDEN` (beyond the caller's rights), `UNAUTHENTICATED` (no active account any more), `TRANSIENT` |
| `authn.requireRecentAuth:<seconds>` | `token` | – | `UNAUTHENTICATED`, `REAUTH_REQUIRED`, `TRANSIENT` |
| `authn.confirmPassword` | `token` | `result` | `VALIDATION`, `UNAUTHENTICATED`, `TRANSIENT` |

**Checking a recipient.** `authn.checkRecipient:<path>?permission=<permission>` guards an event run that notifies one
account, such as `authn.checkRecipient:userId?permission=pages.manage` before `inbox.deliver`. It reads the user id at
that payload path and asks `authz@1` with the account's current roles. The run ends without an error, and with the
reason in the result, when the account does not exist or is deactivated (`{ skipped: "no-account" }`) and when it lacks
the permission (`{ skipped: "no-permission" }`). A failure to read the account or the permission fails the run, so a
queue repeats it and no message is lost to an outage. The step writes no `identity`: the run does not act as that
account. It runs only on an event trigger, and boot fails when a pipeline uses it without a provider of `authz@1`. It
is this module's own step, not part of the `authn` step set.

**Importing users.** Six steps serve a pipeline that writes a user taken from a file, outside any request.
They are this module's own, not part of the `authn` step set. `authn.identifyActor` runs only on an event trigger
(anything else is `FORBIDDEN`): it reads `actor.userId`, which the step loading the run's work writes, and writes
`identity` with the account's current roles, so a role taken away during a long import stops the next run at its
permission check; an unknown or deactivated account is `UNAUTHENTICATED`. `authn.importUser` creates the user of
`params.id` with `username` and `roles` from the payload, deactivated and with a random password nobody knows; an
administrator sets a password and activates the account. The payload of `authn.importUser` and `authn.planImport` holds
`username`, `roles` and `active` only; anything else, a `password` or `passwordHash` included, is `VALIDATION`. It takes the id only in the form the module generates,
a lower-case UUID, and refuses anything else with `VALIDATION`; a taken id is `CONFLICT` with
`details.reason: "exists"`, a name another account holds `CONFLICT` with `"username"`. `authn.planImport` writes
nothing but `importCheck`: `new`, or, against the account of the same id or else the one whose name matches corrected
as above and ignoring letter case, `unchanged` or `changed` (name, roles as a set, and `active` when the payload has it) with
`existingId`; `conflict` with `reason: "username"` when the id names one account and the name another. Beside it,
`accountState` marks the state of the stored account it compared: which account it is, its name, its roles and whether it is
active, in a form only to be compared.

`authn.updateImportedUser`, `authn.activateImportedUser` and `authn.deactivateImportedUser` do what `authn.updateUser`,
`authn.activateUser` and `authn.deactivateUser` do, and only while the account is in the state `expectedAccountState` names,
which the step loading the run's work writes. The write compares it, so a change at the same moment, also one of another
process on the database, is not lost: the answer is `CONFLICT` with `details.reason` `account-changed`, and nothing was
written. They write the state they left to `accountState`. Without an expected state they change nothing and fail.

**Recent authentication.** A session remembers when its password was last checked: at login, on
`changePassword` for the session that made the change, and through `authn.confirmPassword`
(`{ password }`, 400 when it is wrong). Put `authn.requireRecentAuth:<seconds>` after
`authn.requireUser` in front of an action that must not ride on a stolen or forgotten session —
creating, changing, deactivating or deleting users, setting a password, restoring a backup: when the
last check is older than the window it answers `403 REAUTH_REQUIRED` with `details.maxAgeSeconds`,
and the client asks for the password, calls the confirming pipeline and repeats the action.
Rate-limit that pipeline like the login. `authn.setPassword` refuses the caller's own account (400);
one's own password changes only through `changePassword`, which needs the current one.

**Deleting and the authored history.** `authn.deleteUser` takes an optional `reassignTo` in the
body: the id of an existing, active user who is not the one being deleted. An unknown id is 404, an
inactive one, the deleted user themselves or a value that is not a string is 400 — and in each case
the user stays. On success the step answers `{ ok: true, username, reassignTo: { id, name } | null }`,
`username` being the deleted user's login name and `name` the target's username at that moment. Emit the
event with `events.emit:user.deleted?with=result` so both travel in the payload, and let the pipelines behind that event decide what happens to
what the user wrote: `revisions.reassignAuthor` moves or anonymises their revisions,
`audit.anonymize` strips them from the audit log. The module itself deletes only the user row and
their sessions; it knows nothing about revisions or audit entries.

## Storage migrations

`@michaelthielemann/kestrel-authn-multi/storage` exports `storage()`, the module's storage for
`helpers/shape-migrations` of `kestrel-contracts`, and `migrations`. Its one migration,
`authn-multi:username-key` (introduced in 7.0.0), fills in `usernameKey` on each account stored without it: the
name trimmed, in Unicode NFC and in lower case. It writes no blob. While two stored names fold alike it fails and
names the accounts; rename or delete all but one of each group on the release that stored them
(`kestrel upgrade data` lists them as `data/username-fold`), then run it again.

`storageMigrations` (default `check`) decides what setup does with such accounts: `check` refuses to start, naming
the migration and how to run it; to read the rows it first adds the `usernameKey` column and the
`kestrel_storage_versions` table to the database, so a refused start has written to it. `apply` runs the migration at
start-up. Offline it runs with `kestrel upgrade migrate --db <file> --blobs-dir <dir>` or as part of `kestrel update`.
A second run changes nothing.

Not included: self-service registration, password reset by mail, login rate limiting (pipeline
concerns), an e-mail field.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-authn-multi` – module `authn/multi`: provides `authn@1`, `accounts@1`; requires `persistence@2`; optional `authz@1`, `rights@1`, `events@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `identifier` | enum | no | `"username"` |
| `minPasswordLength` | integer | no | `12` |
| `sessionTtlSeconds` | integer | no | `86400` |
| `idleTimeoutSeconds` | integer | no | – |
| `secureCookie` | boolean | no | `true` |
| `adminPermission` | string | no | `"users.manage"` |
| `hashFormat` | enum | no | `"scrypt2"` |
| `bootstrap` | object | no | – |
| `bootstrap.username` | string | no | – |
| `bootstrap.passwordHash` | string | no | *(secret)* |
| `bootstrap.roles` | array | no | `[]` |
| `recovery` | object | no | – |
| `recovery.username` | string | no | – |
| `recovery.passwordHash` | string | no | *(secret)* |
| `recovery.roles` | array | no | – |
| `storageMigrations` | enum | no | `"check"` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `authn.login` | Log in with credentials; the token comes back in the body and in an HttpOnly session cookie | – | `token`, `identity`, `responseHeaders`, `result` | { username?: string, email?: string, password: string, code?: string } | { token: string, identity: object, … } | 401 invalid credentials | portable | no |
| `authn.identifyUser` | Identify the caller if a valid token is present; a state-changing request authenticated by the session cookie must come from the same origin, and with x-kestrel-account a session of that account | – | `token?`, `identity?` | – | – | 401 no valid session, although the request names an account with x-kestrel-account; 403 a state-changing request authenticated by the session cookie is not from the same origin; 409 the session belongs to another account than the one the request names | portable | no |
| `authn.requireUser` | Require a valid session; a state-changing request authenticated by the session cookie must come from the same origin, and with x-kestrel-account a session of that account | – | `token`, `identity` | – | – | 401 not authenticated; 403 a state-changing request authenticated by the session cookie is not from the same origin; 409 the session belongs to another account than the one the request names | portable | no |
| `authn.loadIdentity` | Current identity | `identity` | `result` | – | { id: string, claims: object, … } | 401 not authenticated | portable | no |
| `authn.logout` | End the current session and remove the session cookie | `token` | `responseHeaders`, `result` | – | { ok: boolean, … } | 401 not authenticated | portable | no |
| `authn.loadSession` | The caller's session times: seconds until its fixed end, the idle limit, and seconds until the idle limit ends it (both null without idleTimeoutSeconds); the step itself moves no clock | `token` | `result` | – | { remainingSeconds: number, idleTimeoutSeconds: number \| null, idleRemainingSeconds: number \| null, … } | 401 not authenticated | beside | no |
| `authn.verifyUser:<arg>` | Verify the user reference at payload.<arg>: it must be a user id, { id }, or null. Writes its canonical { id, name } to verifiedUser, or null when there was none to verify. authn.verifyUser:reassignTo reads payload.reassignTo; authn.verifyUser:result.reassignTo reads payload.result.reassignTo, the shape an event hands over | `payload.<arg>` | `verifiedUser` | { <arg>?: string \| object \| null, … } | – | 400 the value is neither a user id, { id } nor null, or the user is not active; 404 user not found | beside | yes |
| `authn.requireAbsentUser` | Require that params.id is the id of no user, active or not; the guard of the routes that clean up after a deleted user. An id that is not a UUID, the form of every user id, is refused | `params.id` | – | – | – | 400 params.id is not a user id; 409 the user still exists | beside | yes |
| `authn.createUser` | Create a user; its roles may grant only rights the caller has | `identity?` | `result`, `corrections?` | { username: string, password: string, roles?: string[] } | { id: string, username: string, roles: string[], active: boolean, createdAt: number, _corrected?: object, … } | 400 invalid input, a field its caller must not change (`details.reason` `kept-field`), or a name of more than 200 characters or a role of more than 200 (`details.reason` `too-long`); 401 the caller has no active account any more; 403 a role grants rights the caller does not have (`details.reason` `role-beyond-rights`, `details.roles` names each); 409 another user holds the username, trimmed, in NFC and ignoring letter case (`details.field` `username`) | beside | no |
| `authn.createUserWithRoles:<arg>` | Create a user with the roles <arg>, which the pipeline declares, so they are not compared with the rights of the caller, such as one who signs up; a request that names roles is refused | – | `result`, `corrections?` | { username: string, password: string, … } | { id: string, username: string, roles: string[], active: boolean, createdAt: number, _corrected?: object, … } | 400 invalid input, a field its caller must not change (`details.reason` `kept-field`), a name of more than 200 characters, or roles in the request (`details.reason` `roles-fixed`); 409 another user holds the username, trimmed, in NFC and ignoring letter case (`details.field` `username`) | beside | no |
| `authn.identifyActor` | Identify the user an event run acts for (actor.userId) with the account's current claims; refuses any trigger but an event, and an unknown or deactivated account | `actor` | `identity` | – | – | 401 the run names no acting user, or the account does not exist or is deactivated; 403 the run's trigger is not an event | beside | no |
| `authn.checkRecipient:<arg>` | End an event run without an error unless the account at payload.<arg> exists, is active and holds the permission; the result names the reason and no account. A failure to read either fails the run | `payload` | `result?` | – | – (ends: { skipped: "no-account" \| "no-permission", … }) | 400 the event names no account at that path; 403 the run's trigger is not an event | beside | yes |
| `authn.importUser` | Create the user of an imported entry under params.id, deactivated and with a password nobody knows; an administrator sets a password and activates it. Only a lower-case UUID is accepted as id, and only roles that grant rights the caller has | `params.id`, `identity?` | `result`, `corrections?` | { username: string, roles?: string[], active?: boolean } | { id: string, username: string, roles: string[], active: boolean, createdAt: number, _corrected?: object, … } | 400 the id is not a lower-case UUID, the name or a role is empty, a field its caller must not change (`details.reason` `kept-field`), or a name of more than 200 characters or a role of more than 200 (`details.reason` `too-long`); 401 the caller has no active account any more; 403 a role grants rights the caller does not have (`details.reason` `role-beyond-rights`, `details.roles` names each); 409 the id is taken (`details.reason` `exists`) or another user has the name, trimmed, in NFC and ignoring letter case (`username`) | beside | no |
| `authn.planImport` | Compare an imported user with the stored user of params.id, else with the one whose name matches trimmed, in NFC and ignoring letter case, and write the verdict to importCheck and the state of the stored user it compared to accountState; writes nothing else | `params.id`, `identity?` | `importCheck`, `accountState?` | { username: string, roles?: string[], active?: boolean } | – | 400 the id is not a lower-case UUID, the name or a role is empty, or a field its caller must not change (`details.reason` `kept-field`); 401 the caller has no active account any more; 403 a role grants rights the caller does not have (`details.reason` `role-beyond-rights`, `details.roles` names each) | beside | no |
| `authn.listUsers` | List users, each with whether the caller may change it (`_changeable`) | `identity?` | `result` | – | object[] | – | beside | no |
| `authn.getUser` | One user, with whether the caller may change it (`_changeable`) | `params.id`, `identity?` | `result` | – | { id: string, username: string, roles: string[], active: boolean, createdAt: number, _changeable: boolean, … } | 404 user not found | beside | no |
| `authn.updateUser` | Rename a user or set their roles (a role change ends their sessions); a caller needs every right of the user and of the roles it adds | `params.id`, `identity?` | `result`, `corrections?` | { username?: string, roles?: string[] } | { id: string, username: string, roles: string[], active: boolean, createdAt: number, _corrected?: object, … } | 400 neither username nor roles given, an empty one, a field its caller must not change (`details.reason` `kept-field`), or a name of more than 200 characters or a role of more than 200 (`details.reason` `too-long`); 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`), or a role grants rights the caller does not have (`details.reason` `role-beyond-rights`, `details.roles` names each); 404 user not found; 409 another user holds the username, trimmed, in NFC and ignoring letter case (`CONFLICT`, `details.field` `username`), the last active admin would lose the admin permission (`LAST_ADMIN`), or afterwards no active user could give some role to an account (`LAST_GRANTOR`, `details.roles`) | beside | yes |
| `authn.updateImportedUser` | Set the roles of the stored user an imported entry stands for, as authn.updateUser does, if the user is still in the state expectedAccountState names: the one the check compared, or the one the import itself left since. A user whose name, roles or active flag somebody changed, or who was deleted, stays as it is | `params.id`, `identity?`, `expectedAccountState?` | `result`, `corrections?`, `accountState` | { username?: string, roles?: string[] } | { id: string, username: string, roles: string[], active: boolean, createdAt: number, _corrected?: object, … } | 400 neither username nor roles given, an empty one, a field its caller must not change (`details.reason` `kept-field`), or a name of more than 200 characters or a role of more than 200 (`details.reason` `too-long`); 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`), or a role grants rights the caller does not have (`details.reason` `role-beyond-rights`, `details.roles` names each); 409 the user is in another state, or deleted (`details.reason` `account-changed`), another user holds the username (`details.field` `username`), the last active admin would lose the admin permission (`LAST_ADMIN`), or afterwards no active user could give some role to an account (`LAST_GRANTOR`, `details.roles`); 500 no step before it wrote expectedAccountState, so nothing was changed | beside | yes |
| `authn.deleteUser` | Delete a user and their sessions for good; `reassignTo` names the active user their authored history moves to, without it the history is anonymised. A caller needs every right of the user | `identity`, `params.id`, `payload.reassignTo` | `result` | { reassignTo?: string \| null } | { ok: boolean, username: string, reassignTo: object \| null, … } | 400 cannot delete yourself, or a `reassignTo` that is the deleted user, inactive or not a user id; 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`); 404 user not found, or `reassignTo` names no user; 409 the last active admin cannot be deleted (`LAST_ADMIN`), or afterwards no active user could give some role to an account (`LAST_GRANTOR`, `details.roles`) | beside | yes |
| `authn.setPassword` | Set another user's password (ends their sessions); one's own password changes only through changePassword. A caller needs every right of the user | `identity?`, `params.id` | `result` | { password: string } | { ok: boolean, … } | 400 password missing or too short, or the caller's own account; 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`); 404 user not found; 409 only in a run without a caller, such as one a mailed link started: the password changed meanwhile, so this one was not set | beside | no |
| `authn.changePassword` | Change own password | `identity`, `token?` | `result` | { currentPassword: string, newPassword: string } | { ok: boolean, … } | 400 wrong current password (`details.field` `current`), missing fields, or new one too short; 401 not authenticated | beside | no |
| `authn.deactivateUser` | Deactivate a user (ends their sessions); a caller needs every right of the user | `identity?`, `params.id` | `result` | – | { ok: boolean, … } | 400 cannot deactivate yourself; 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`); 404 user not found; 409 the last active admin cannot be deactivated (`LAST_ADMIN`), or afterwards no active user could give some role to an account (`LAST_GRANTOR`, `details.roles`) | beside | yes |
| `authn.activateUser` | Activate a user; a caller needs every right of the user | `params.id`, `identity?` | `result` | – | { ok: boolean, … } | 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`); 404 user not found | beside | no |
| `authn.deactivateImportedUser` | Deactivate the stored user an imported entry stands for, as authn.deactivateUser does, if the user is still in the state expectedAccountState names; otherwise it stays as it is | `identity?`, `params.id`, `expectedAccountState?` | `result`, `accountState` | – | { ok: boolean, … } | 400 cannot deactivate yourself; 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`); 409 the user is in another state, or deleted (`details.reason` `account-changed`), the last active admin cannot be deactivated (`LAST_ADMIN`), or afterwards no active user could give some role to an account (`LAST_GRANTOR`, `details.roles`); 500 no step before it wrote expectedAccountState, so nothing was changed | beside | yes |
| `authn.activateImportedUser` | Activate the stored user an imported entry stands for, as authn.activateUser does, if the user is still in the state expectedAccountState names; otherwise it stays as it is | `params.id`, `identity?`, `expectedAccountState?` | `result`, `accountState` | – | { ok: boolean, … } | 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`); 409 the user is in another state, or deleted (`details.reason` `account-changed`); 500 no step before it wrote expectedAccountState, so nothing was changed | beside | yes |
| `authn.cleanupSessions` | Remove expired sessions | – | `result` | – | { removed: number, … } | – | beside | no |
| `authn.endSessions` | End every session of the user in params.id, e.g. after its second factor was reset; the caller's own id is refused, and a caller needs every right of the user | `identity?`, `params.id` | `result` | – | { ok: boolean, … } | 400 the caller's own id; 401 the caller has no active account any more; 403 the user has rights the caller does not have (`details.reason` `account-beyond-rights`) | beside | no |
| `authn.listSessions` | The caller's own live sessions, newest first: when each began, when it last made a request (null without idleTimeoutSeconds) and which one is the caller's; the id is an opaque handle for authn.endSession, never a token | `identity`, `token` | `result` | – | object[] | 401 not authenticated | beside | no |
| `authn.endSession` | End one of the caller's own sessions, named by params.id; another user's session answers 404 like an unknown one. Ending the caller's current session also removes the session cookie | `identity`, `token`, `params.id` | `responseHeaders?`, `result` | – | { ok: boolean, current: boolean, … } | 401 not authenticated; 404 the caller has no such session | beside | no |
| `authn.endOtherSessions` | End every session of the caller but the current one, and answer how many it ended | `identity`, `token` | `result` | – | { ok: boolean, ended: number, … } | 401 not authenticated | beside | no |
| `authn.requireRecentAuth:<arg>` | Require that the session's password was checked within the last <arg> seconds, at login or through authn.confirmPassword; otherwise 403 REAUTH_REQUIRED | `token` | – | – | – | 401 not authenticated; 403 the last password check is older than the window (`REAUTH_REQUIRED`) | beside | no |
| `authn.confirmPassword` | Confirm the caller's password; marks the session as freshly authenticated for authn.requireRecentAuth | `token` | `result` | { password: string } | { ok: boolean, … } | 400 the password is missing or wrong; 401 not authenticated | beside | no |

Used by 115 of 151 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Reasons

`AUTHN_REASONS` lists the values that stand in `details.reason`. A value is never renamed, a minor release may add some,
and a client treats one it does not know as `unknown`. A `TRANSIENT` failure of the storage behind the module carries the
storage reason in `details.reason`, which is none of these.

| Reason | Situation |
|---|---|
| `exists` | an account with the given id or name already exists |
| `username` | another account holds the name |
| `unknown` | the failure names no reason of this list |
