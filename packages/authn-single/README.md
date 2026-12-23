# authn/single
One user from config (`username`, scrypt `passwordHash`, `roles` → `claims.roles`), sessions held in memory with a TTL.
Needs no other contract.

Every step returns a `Result`; the in-memory implementation never answers `TRANSIENT`, so the only
client-visible failure is `UNAUTHENTICATED` (401). `authn.loadIdentity` and `authn.logout` expect a
pipeline that runs `authn.requireUser` first (boot's dataflow check enforces it) and answer
`UNAUTHENTICATED` when identity or token is missing anyway.

`authn.identifyActor` writes the configured user's `identity` for an event run whose `actor.userId` is the
configured `username`; another user is `UNAUTHENTICATED`, a trigger other than an event `FORBIDDEN`. It is a step
of this module, not part of the `authn` step set.

Login derives the scrypt key on the libuv thread pool (`verifyPasswordAsync`) and does so for any
username, so a wrong username takes as long as a wrong password.

A failed login answers 401 with `details.username`, the name that was tried; the password is never
repeated anywhere. A
`username` longer than 320 characters is refused with 400 before it is looked up.

`authn.login` answers the token in the body and sets it as the `__Host-kestrel_token` cookie (`HttpOnly`,
`Secure`, `SameSite=Strict`, `Path=/`, `Max-Age` = `sessionTtlSeconds`); `authn.logout` removes it.
`secureCookie: false` drops `Secure` and the prefix (the cookie is then `kestrel_token`), for signing in over plain HTTP during development only. A
`POST`/`PUT`/`PATCH`/`DELETE` authenticated by the cookie rather than a bearer token must come from
the same origin (`Sec-Fetch-Site: same-origin`, or an `Origin` matching `Host`); otherwise
`authn.identifyUser` and `authn.requireUser` answer `FORBIDDEN` (403).

**Account precondition.** A client may send the optional header `x-kestrel-account` with the `id` of the account its
page was loaded for, percent-encoded as by `encodeURIComponent`. `authn.identifyUser` and `authn.requireUser` then
answer `CONFLICT` (409, `details.reason` `otherAccount`) when the session belongs to another account or the value is not
validly encoded, and `UNAUTHENTICATED` (401) when there is no valid session.
An absent or empty header changes nothing. A browser client takes the name (`ACCOUNT_HEADER`), the encoding
(`accountHeaderValue(id)`) and the reason (`OTHER_ACCOUNT_REASON`) from
`@michaelthielemann/kestrel-contracts/helpers/session-headers`. The core's CORS
answer does not allow the header, so a cross-origin client cannot send it.

| Step | reads | writes | errors |
|---|---|---|---|
| `authn.login` | – | `token`, `identity`, `responseHeaders`, `result` | `UNAUTHENTICATED` |
| `authn.identifyUser` | – | `token?`, `identity?` | `UNAUTHENTICATED`, `FORBIDDEN`, `CONFLICT` |
| `authn.requireUser` | – | `token`, `identity` | `UNAUTHENTICATED`, `FORBIDDEN`, `CONFLICT` |
| `authn.loadIdentity` | `identity` | `result` | `UNAUTHENTICATED` |
| `authn.logout` | `token` | `responseHeaders`, `result` | `UNAUTHENTICATED` |

`passwordHash` is `scrypt2$<N>$<r>$<p>$<salt>$<hash>` as `hashPassword` writes it (N=16384, r=8, p=5), which
kestrel before 6.1.0 refuses, or the three-part `scrypt$<salt>$<hash>` (`hashPassword(password, { format: "scrypt"
})`). A three-part hash with further parts, or whose salt or key is not hex of even length, or whose key is under 16
bytes, checks no password and stops the start, naming the reason but not the hash; so does a hash that is neither,
or a `scrypt2` hash outside the bounds `authn-multi` describes.

Generate a hash: `node -e "import('@michaelthielemann/kestrel-authn-single/impl').then(m => console.log(m.hashPassword(process.argv[1])))" -- <password>`
Not included: multiple users, persistence of sessions across restarts, password change. On its own it is
a password-only sign-in, meant for a local or development setup; an admin interface that must meet a
multi-factor requirement uses `authn-multi` with `mfa-totp`.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-authn-single` – module `authn/single`: provides `authn@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `username` | string | yes | – |
| `passwordHash` | string | yes | *(secret)* |
| `sessionTtlSeconds` | integer | no | `86400` |
| `secureCookie` | boolean | no | `true` |
| `roles` | array | no | `[]` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `authn.login` | Log in with credentials; the token comes back in the body and in an HttpOnly session cookie | – | `token`, `identity`, `responseHeaders`, `result` | { username: string, password: string, code?: string } | { token: string, identity: object, … } | 401 invalid credentials | portable | no |
| `authn.identifyUser` | Identify the caller if a valid token is present; a state-changing request authenticated by the session cookie must come from the same origin, and with x-kestrel-account a session of that account | – | `token?`, `identity?` | – | – | 401 no valid session, although the request names an account with x-kestrel-account; 403 a state-changing request authenticated by the session cookie is not from the same origin; 409 the session belongs to another account than the one the request names | portable | no |
| `authn.requireUser` | Require a valid session; a state-changing request authenticated by the session cookie must come from the same origin, and with x-kestrel-account a session of that account | – | `token`, `identity` | – | – | 401 not authenticated; 403 a state-changing request authenticated by the session cookie is not from the same origin; 409 the session belongs to another account than the one the request names | portable | no |
| `authn.loadIdentity` | Current identity | `identity` | `result` | – | { id: string, claims: object, … } | 401 not authenticated | portable | no |
| `authn.logout` | End the current session and remove the session cookie | `token` | `responseHeaders`, `result` | – | { ok: boolean, … } | 401 not authenticated | portable | no |
| `authn.identifyActor` | Identify the user an event run acts for (actor.userId) with the account's current claims; refuses any trigger but an event, and an unknown or deactivated account | `actor` | `identity` | – | – | 401 the run names no acting user, or the account does not exist or is deactivated; 403 the run's trigger is not an event | beside | no |

<!-- kestrel-docs:end -->
