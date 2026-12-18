# presence/memory
Shows who else has a record open: an editor's client calls `presence.touch:<type>` while the record is
open and gets back the names of the other people who have it open; `presence.leave:<type>` ends its own
entry when it closes the record. The record is `params.id`; a route without `:id` stands for the single
document of a single type.

- `presence.touch:<type>` marks the caller as present on the record and answers
  `{ present: string[] }`: the names of everyone else present there, sorted. The caller's own name is
  never in it, and neither are times. An entry ends `ttlSeconds` (default 90) after the caller's last
  touch, so a client that touches every 30 seconds stays listed and one that stops drops out on its own.
- `presence.leave:<type>` removes the caller's entry on the record at once and answers `{ ok: true }`.
- `presence.leaveAll` removes every entry of the caller, for the sign-out pipeline; it does nothing
  without a signed-in caller.

The name shown is the identity claim `nameClaim` (default `username`); the identity id stands in when
the claim is missing or empty. A caller without an identity is refused with 401, a `params.id` longer
than 200 characters with 400. The steps read `identity`, so the boot refuses a pipeline in which no
earlier step signs the caller in.

`presence.leaveAll` on sign-out also ends the person's entries from their other sessions; a session that is
still open shows up again at its next touch. A session that expires or is revoked without signing out ends
only through `ttlSeconds`. Anyone allowed to run `presence.touch` can touch ids that hold no record and so
fill the table up to `maxEntries`; that pushes out other entries early and affects only what is displayed.

**Nothing is stored or evaluated.** Entries live only in the memory of the process: no collection, no
event, no audit entry, and no log line or health report carries a name or an identity. A restart forgets
every entry. The module keeps no history, so it cannot tell when or how long anyone had a record open.

**Per process.** Every process holds its own entries. With several processes behind a load balancer a
caller sees only the people whose requests reached the same process, so the list is incomplete; it is
meant for a single process.

**Bounded memory.** At most `maxEntries` (default 10 000) entries are held. Expired entries are dropped
at the next touch of any record; when the table is still full, a new entry pushes out the entry touched
longest ago, whichever record it belongs to.

```ts
{ use: "@michaelthielemann/kestrel-presence-memory", config: {} }
// pipelines, each behind sign-in and the permission to write the type:
// touchPagePresence (POST /pages/:id/presence):   authn.requireUser > authz.requireRole > authz.require:pages.write > presence.touch:pages
// leavePagePresence (DELETE /pages/:id/presence): authn.requireUser > authz.requireRole > authz.require:pages.write > presence.leave:pages
// logout:                                          authn.requireUser > presence.leaveAll > authn.logout
```

Not included: presence shared across processes (needs a store-backed module), locks of any kind.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-presence-memory` – module `presence/memory`: provides no contract.

| Config | Type | Required | Default |
|---|---|---|---|
| `ttlSeconds` | integer | no | `90` |
| `maxEntries` | integer | no | `10000` |
| `nameClaim` | string | no | `"username"` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `presence.touch:<arg>` | Mark the caller as present on the <arg> record params.id (the <arg> itself without one) for 90 s and list the names of the others present there | `identity`, `params.id?` | `result` | – | { present: string[], … } | 400 params.id longer than 200 characters; 401 no signed-in caller | – | no |
| `presence.leave:<arg>` | Remove the caller's presence on the <arg> record params.id (the <arg> itself without one) at once | `identity`, `params.id?` | `result` | – | { ok: boolean, … } | 400 params.id longer than 200 characters; 401 no signed-in caller | – | no |
| `presence.leaveAll` | Remove every presence of the caller, e.g. before signing out; does nothing without a signed-in caller | `identity?` | – | – | – | – | – | no |

Pipelines in `examples/minimal` using these steps:

- **leavePagePresence** (DELETE /pages/:id/presence): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → **`presence.leave:pages`**
- **logout** (POST /logout): `authn.requireUser` → **`presence.leaveAll`** → `authn.logout` → `events.emit:auth.loggedOut` → `events.relay`
- **touchPagePresence** (POST /pages/:id/presence): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → **`presence.touch:pages`**

<!-- kestrel-docs:end -->
