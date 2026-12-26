# audit/persistence
Writes one entry per event (`eventId`, `event`, `at`, `identityId`, `ip`, `params`) into the collection
`audit_entries`; `ip` is the client address the emitting run had, and the event's `id` (the document
or user it is about) lands in `params.id` when the route had none. An event about several objects
carries their `ids`; they land in `params.ids` as a JSON array (`["m1","m2"]`). Of an event emitted
`?with=result` only `result.roles` is kept, sorted, as a JSON array in `params.roles`, so
`events.emit:user.updated?with=result` records the roles an account has after the change. Provides no contract, only the steps `audit.record`, `audit.recordAs`, `audit.recordActor`, `audit.recordModuleEvent`, `audit.anonymize` and
`audit.prune`, meant for pipelines started by an event or a cron trigger, and `audit.list` to read the entries back. Results and payloads of
the originating pipeline are never stored, apart from those roles and the plain members of a module's event that
`audit.recordModuleEvent` keeps (see below). Requires `persistence@2`.

**Personal data.** An entry names a user by id: `identityId` (who acted) and any param that
carries a user id (who was acted upon); no token, no body. The only name is the attempted username of a
sign-in entry (see below). `audit.anonymize` removes them for one user — `identityId` becomes `null`,
every param holding their id, or carrying it as a JSON string such as a key of a JSON param, is dropped and their id leaves the list in `params.ids`, and in a run started by an event the `username` param of every
entry that holds the login name in `payload.result.username` goes too, as `authn.deleteUser` reports it
in its result and `events.emit:user.deleted?with=result` carries it. The event, its time and the other
params stay, so the log keeps telling that something happened without naming the user; the `ip` of
an entry stays until `audit.prune` removes it. An entry is never moved to another user: a login belongs to nobody else. Run it from a pipeline on
`user.deleted`; it is idempotent, so a failed run can simply be repeated from an admin route. That
route must run `authn.requireAbsentUser` first: the step acts on whatever id it is given, so on an
existing user it would erase their trail. It covers the entries recorded while it runs as well; an entry that a request of
the user records only after it, because that request was still running, keeps the id until the route runs again. The step
refuses an id that is not a UUID, the form of every `authn-multi` user id, with 400. Emit an event after the step and record it with
`audit.recordActor`, which keeps the caller, the event and its time but not the params and id that name the
user, to leave a trace of who ran the repair without undoing the anonymisation. A run from such a route
works by id only and leaves login names alone: a name in its body would prove nothing about whose it is.

**Security entries.** With `securityEvents` (default on) the module watches every HTTP run and records,
without any pipeline: `auth.failed` when one of `failedSteps` failed (default: `authn.login`,
`authn.confirmPassword`, `authn.changePassword`, `mfa.check`, `mfa.startSetup`), with the attempted
`username` when the step reported one; `auth.secondFactorRequested`, with the same params, when such a step
only asks for the next part of a sign-in after a correct password: a second-factor code
(`SECOND_FACTOR_REQUIRED`), its setup (`SECOND_FACTOR_SETUP_REQUIRED`) or an enrollment code the request did
not carry (`ENROLLMENT_CODE_REQUIRED` with `details.enrollmentCodeGiven: false`), so a sign-in with a second
factor leaves no `auth.failed`, while a wrong code or a wrong enrollment code does;
`access.denied` for a 403 and `access.rateLimited` for a 429, each at most once a minute per
address, identity, pipeline and step — the entry after a quiet minute says in `params.suppressed` how
many it left out. Each carries `at`, `ip`, the `identityId` known when the run ended and `params`
`{ pipeline, step, code }`; never a body, a password or a token. The attempted username of a failed
sign-in is kept as sent — at most 256 characters, control characters replaced by spaces; it may
name nobody, and it may be a password typed into the wrong field. The name helps to trace a
password-spraying run; with `recordAttemptedUsername: false` an entry carries no `username`, only
pipeline, step, code, address and time. `audit.anonymize` removes the name when it equals the deleted
user's login name, compared in that same form and case-sensitively, as `authn-multi` looks a user
up; other spellings, names the user had before a rename and names of nobody stay until retention
removes them.

**Log line.** Every entry the module writes, from a step or as a security entry, is also written to the
log as an `info` line with the message `audit` and the fields `category`, `event`, `at`
(milliseconds since the epoch), `eventId` (when the event had one), `identityId`, `ip` and `params` (left out when
empty). A redelivered event that `record` skips writes no second line, and an entry that could not be stored
writes none. The line never carries the attempted username of a sign-in entry, and the line of
`audit.recordActor` carries no `params`, as its entry has none. Identity id, address and the ids in `params` stay
in the log once written: neither `audit.anonymize` nor `retentionDays` reaches it; how long the lines stay is
up to whoever collects the process output. A log drain is as trustworthy as the platform that runs it.

The `category` of a security entry is `security`. For an entry from `audit.record` or `audit.recordActor` it is
`security` when the event is named `auth.*`, `access.*` or `user.*` and `change` for every other event;
`audit.recordAs:<category>` records like `audit.record` with the category it names, `security` or `change`, and
refuses any other at boot.

**Entries from the command line.** `kestrel user set-password` and `kestrel user reset-mfa` run `audit.record` on
a stopped server and record `user.passwordSet` and `user.secondFactorReset` with `identityId` `cli`, the account's
id in `params.id` and no `ip`. Account ids of `authn-multi` are UUIDs, so `cli` names no account.

**Entries of a lockout recovery.** The `recovery` option of `authn-multi` and `mfa-totp` raises the same two events
with `identityId` `recovery`, the account's id in `params.id`, no `ip` and the time of the recovery. They are recorded
where an event trigger runs `audit.record` on them; see "Locked out" in the `authn-multi` README.

**Events a module emits.** `audit.record`, `audit.recordAs` and `audit.recordActor` read the envelope a
pipeline's event carries (`eventId`, `event`, `at`, `identity`, `params`). An event a module declares in its `emits`
and raises with its own data carries only the `eventId`, `event` and `at` the delivery module adds, no `identity`
and no `params`, so those steps record no one for it. `audit.recordModuleEvent:<member>` records such an
event: the event is the name the run was started by, `at` the time of recording and `identityId` the user id in the
data's member `<member>`. Of the other members only those named like an identifier become `params`: a string, cut
to 256 characters with control characters replaced by spaces; a finite number or a boolean, as text; and a plain
object of counts, whose values are numbers or objects of numbers, as JSON of at most 4096 characters. Every other
member, such as a nested record, an array or a longer object of counts, is left out, and the log line carries the
same params. The `eventId`, `event` and `at` the delivery module added are not params. A pipeline on `transfer.finished` with `audit.recordModuleEvent:userId` records who ran an import or
export with `params.jobId`, `params.kind`, `params.counts` and `params.failed`; one on `transfer.failed` records the job that ended without finishing with `params.jobId`, `params.kind` and `params.reason`. Its `eventId` is the `deliveryId` of the run's
trigger, which an event bus that redelivers sets (`events/queue` does), so a repeated delivery records nothing; under
a bus without it the entry has no `eventId` and a repeated delivery records a second entry. Its category is that of
`audit.record`. The step answers `400` outside a run an
event started, for data that carries the envelope of an `events.emit` step, told by its `identity` (record those
with `audit.record`), and for data without a
user id in that member. Boot fails for an argument that is not a plain member name and for a pipeline with the step
that an event no module declares in its `emits` starts.

**Reading the trail.** `audit.list` answers one page of entries, newest first, as
`{ items: [{ id, eventId, event, at, identityId, ip, params }], total }`. It reads the query `event` (one exact
name), `identityId`, `from` and `to` (milliseconds since the epoch, both bounds included), `limit` (1–200, default
50) and `offset`; any other value of these answers 400. The step checks no permission and returns personal data,
the attempted usernames included: run it behind `authn.requireUser` and a permission of its own, such as
`authz.require:audit.read`.

**Retention.** `retentionDays` (default 90) is how long an entry is kept. `audit.prune` deletes
everything older than that and reports `{ removed }`. Wire it to a cron trigger; the module prunes nothing on its
own. Set `retentionDays` to the period your own policy names; a prune with the default deletes every entry older
than 90 days, so a project that kept more has to say so before it wires the cron. While `retentionDays` is not set,
entries older than the default exist and a booted pipeline runs `audit.prune`, the module reports the boot warning `retention` (in `kestrel.warnings`, the
manifest and `kestrel check`) with their count and that `audit.prune` removes them at its next run; it ends once none
is older.

An event redelivered with the same `eventId` is skipped: `record` looks the id up before inserting.
`persistence@2` has no unique constraint, so the check is a read followed by a write — two
concurrent deliveries of the same event can still both pass it. Events without an `eventId` are
always inserted. `audit.record` fails `TRANSIENT` (503, retryable) when the persistence backend is
unavailable; it never fails otherwise.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-audit-persistence` – module `audit/persistence`: provides no contract; requires `persistence@2`.

| Config | Type | Required | Default |
|---|---|---|---|
| `retentionDays` | integer | no | – |
| `securityEvents` | boolean | no | `true` |
| `recordAttemptedUsername` | boolean | no | `true` |
| `failedSteps` | array | no | `["authn.login","authn.confirmPassword","authn.changePassword","mfa.check","mfa.startSetup"]` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `audit.record` | Persist an audit log entry for an emitted event; its log line's category is security for an event named auth.*, access.* or user.*, change for every other | `payload` | – | object | – | – | – | no |
| `audit.recordAs:<arg>` | Persist an audit log entry for an emitted event, as audit.record does, with the log line's category <arg> (security or change) | `payload` | – | object | – | – | – | no |
| `audit.recordActor` | Persist an audit log entry for an emitted event with its caller and address but without its params and id, so it names no one the event was about | `payload` | – | object | – | – | – | no |
| `audit.recordModuleEvent:<arg>` | Persist an audit log entry for an event a module declares in its emits and raises with its own data, without an event envelope: the event named by the trigger, the trigger's deliveryId as eventId when the event bus gives one (a redelivery records nothing), the time of recording, the acting user from <arg>, and as params the other members that are strings (at most 256 characters), numbers, booleans or plain objects of counts (as JSON); its log line's category is that of audit.record | `payload` | – | object | – | 400 a run no event started, event data with the envelope of an events.emit step (its identity), or without a user id in <arg> | – | no |
| `audit.anonymize` | Strip the user in `params.id` or the event payload's `id` from every audit entry: their identity id, every param holding it and their id in `params.ids` go, and in a run started by an event also the login name in `payload.result.username` from sign-in entries; the event, its time and the other params stay | `params.id`, `payload` | `result` | object | { entries: number, … } | 400 no user id, or an id that is not a UUID | – | no |
| `audit.list` | List audit entries newest first, filtered by the exact `event`, the acting `identityId` and the span `from`–`to` of `at` in milliseconds, both bounds included | `payload` | `result` | ?event: string, identityId: string, from: integer, to: integer, limit: integer, offset: integer | { items: object[], total: number, … } | 400 a limit outside 1–200, a negative or fractional offset, from or to that is no time in milliseconds, from after to | – | no |
| `audit.prune` | Remove every audit entry older than the configured `retentionDays` | – | `result` | – | { removed: number, … } | – | – | no |

Pipelines in `examples/minimal` using these steps:

- **anonymizeAuditUser** (event user.deleted): **`audit.anonymize`**
- **auditAuth** (event auth.loggedIn, event auth.loggedOut): **`audit.record`**
- **auditUsers** (event user.auditAnonymizeRetried, event user.revisionsReassignRetried): **`audit.recordActor`**
- **listAudit** (GET /admin/audit): `authn.requireUser` → `authz.requireRole` → `authz.require:audit.read` → **`audit.list`**
- **pruneAudit** (cron 45 3 * * *): **`audit.prune`**
- **retryAnonymizeAuditUser** (POST /admin/users/:id/audit/anonymize): `authn.requireUser` → `authz.requireRole` → `authz.require:users.manage` → `authn.requireRecentAuth:300` → `authn.requireAbsentUser` → **`audit.anonymize`** → `events.emit:user.auditAnonymizeRetried` → `events.relay`

<!-- kestrel-docs:end -->
