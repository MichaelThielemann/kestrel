# persistence/sqlite
`persistence@2` on top of Node's built-in `node:sqlite` (no native dependency). One table per
collection, `id TEXT PRIMARY KEY`, columns from the schema (`boolean` as 0/1, `json` as text).
`ensureCollection` adds missing columns to existing tables; it never drops or retypes them. It refuses a field
whose column is stored with a type SQLite compares as text while the field is declared as a number or boolean, or
the other way round (`TEXT` against `REAL` or `INTEGER`, by SQLite's affinity rules): it answers `CONFLICT` naming
the collection, each such field and both types (`details.columns`) before it changes the table, so the module that
declared it fails to boot. Declare the field with its stored type again; to change the type, add a new field, move
the values over with a migration and only then remove the old one. `createPersistenceSqlite` of `./impl` takes
`incompatibleColumns: "warn"` to log such a column and go on instead, for a tool that reads a copy of the database
with partial schemas, as `kestrel upgrade data` does. It warns about what it leaves behind: a column whose stored
type differs from the declared one within the same comparison class, such as `INTEGER` for `REAL`, or has no type
(collection, field, both types; the column is not converted) and a column the schema no longer names that still
holds values (collection, column, count; the data stays for a rollback). The second warning repeats at every
start unless the collection's owner lists the column in `retiredFields` of `ensureCollection`, which keeps the
values and silences the warning for that column; otherwise it ends only when the field is declared again or the
column is emptied directly on the database. An
empty orphaned column stays silent. `string` and `json` are both `TEXT` and
are not told apart. Both warnings go through the logger and `ensureCollection` still answers `ok`. A field
declared as `{ type, unique: true }` gets a `UNIQUE INDEX` (`<collection>_<field>_unique`; `NULL`
stays repeatable, as in SQLite); the index is dropped again when the declaration goes. Existing rows
that already share a value make `ensureCollection` throw (collection, field, value, count) – boot
fails instead of running on data the index cannot cover.
A collection's owner declares secondary indexes with `ensureCollection(name, schema, { indexes: [["a", "b"]] })`. Each
becomes `CREATE INDEX <collection>_idx_<12 hex digits of the SHA-256 of the JSON field list>` over those columns, and
a name of that exact form is the only kind this module ever drops: when a call that passes `indexes` no longer lists
one and every column of it is in the call's `schema`. A call without `indexes`, such as the partial-schema calls of
`kestrel upgrade data`, touches none, and `indexes: []` drops the last one. Unique indexes
(`<collection>_<field>_unique`) are managed by the `unique` declaration alone. An index is built once, outside any
atomic scope, while the collection is ensured: milliseconds for thousands of rows, and a warning with the collection
and the duration is logged when one build takes longer than a second. 6.x ignores these indexes, so going back needs
no conversion. A query uses an index only on a prefix of its fields; a `LIKE` on a leading `%` and a sort over fields
that are not a prefix still scan.
Config: `{ file: "./data/kestrel.db", busyTimeoutMs?: 5000, cacheSizeMiB?: 32 }` or `file: ":memory:"`. Directories are
created on setup.

Pragmas set on every connection: `journal_mode = WAL` (readers never block the writer),
`busy_timeout = <busyTimeoutMs>` (default 5000 – a locked database makes the caller wait that long
before the call answers `Err(TRANSIENT)`; `0` restores the SQLite default of giving up at once),
`foreign_keys = ON` and `synchronous = NORMAL`. `NORMAL` is the WAL-safe choice: a
process crash cannot corrupt the database, only the last transactions can be lost if the *machine*
loses power – pair it with `backup/blobstore` or `replication/sqlite` rather than with `FULL`.

Opening the file waits up to `busyTimeoutMs` as well, for a process that opens, restores or writes it at the same moment,
and blocks the event loop meanwhile. A file that stays locked fails the boot with `database-locked`, naming the file and
the fix. Processes that start at the same moment may add the columns of the same new fields; each goes on when another
one was first.

**Page cache.** `cacheSizeMiB` (integer, 1 to 4096, unset by default) sets `PRAGMA cache_size = -<cacheSizeMiB * 1024>`
on the connection. Without it SQLite keeps its default of about 2 MiB and no pragma is issued. A filter on a non-unique field
scans the table unless the module that owns the collection declared an index on it. Scans get faster only when the cache holds
the scanned tables completely: then repeated scans are served from memory instead of being read from the file
again. A cache smaller than the table gains nothing and a scan can even run slower than with the default, because
every scan evicts the pages it needs next. The price is resident memory of up to the cache size (pages are cached
as they are read). Size it to the largest collection that is scanned, a small site fits in the default, and check
the process memory against the platform's limit. Memory-mapped I/O (`mmap_size`) is not offered.

**One process, one writer.** The module assumes it is the only process that opens `file`, and
makes sure of it: before it opens the file, `setup()` takes the instance lock on it, the lock
`<file>.instance-lock` next to the database, which the operating system holds for the process, so a killed
process gives it up at once. A second *process* on the same file – a second
`kestrel start` next to a running server, a second dev server, two containers on a shared volume –
fails to boot with `instance-locked`, naming the host and PID of the process that holds the file
and leaves the file as it is. Writes are only serialised inside one process, and restores swap the
file before it is opened, so point each process at its own file, or route all writes through one
of them. `replication/sqlite` and `backup/blobstore` on the same file in the same process share the
lock; `replication/sqlite` also opens a second connection to the file (from its first snapshot on it
holds a read transaction, and it runs its own checkpoints), which is supported. Teardown closes the connection and gives the
lock up; the lock file goes with the last module of the process that holds it. `:memory:` takes no
lock. `health()` reports `ok: false` with `restartRequired: true` once the lock file was deleted or
replaced, or another instance is recorded as its holder. To share the file between processes on purpose, set `allowConcurrentProcesses: true`
here and on every other module that names the file; a module of the same file without it fails
the boot with `invalid-module-config`. The instance reports the choice as `exclusive` (`false` with
`allowConcurrentProcesses: true`, otherwise `true`), outside the persistence contract; `events-queue` with
`exclusiveStore: true` refuses to boot on a store that is not exclusive. The lock never enters the database or a
`persistence.snapshot`; see "One process per database file" in `docs/configuration.md` of the
kestrel repository for the restart behaviour after an unclean stop.

Every `persistence@2` method returns a `Result`. A `SQLITE_BUSY`/`SQLITE_LOCKED` after the busy
timeout is `Err(TRANSIENT)` (503, `retryable`, `details.retryAfterSeconds: 1`), a
`UNIQUE constraint failed` is `Err(CONFLICT)` (409) – `createOne` with an id that already exists
included; for a unique field the error carries `details: { collection, field }` and applies to
`createOne`, `createMany`, `updateOne` and `updateMany` alike. `updateOne` on a missing id is `Err(NOT_FOUND)`, `deleteOne` on one is `Ok`. Everything
else – unknown collection, unknown field, `id` in a schema, a non-string for a string column –
stays a throw, because it is a wiring bug. A `createMany` outside a group whose `COMMIT` fails with
an error SQLite reports (an I/O error, say) rolls back and answers `Err(TRANSIENT)`. `node:sqlite`
reports the *extended* result code in `errcode` (a primary-key collision is 1555), so the mapping
masks it with `0xff` to get the primary code: 5 `SQLITE_BUSY`, 6 `SQLITE_LOCKED`, 19
`SQLITE_CONSTRAINT`.

**Texts a column cannot hold.** SQLite ends a text at U+0000 when it reads it, and stores U+FFFD for a surrogate without
its partner. A write that carries either one in the `id` or in a field declared as `string` is therefore refused before
the first row is written, with `Err(TRANSIENT)`, `retryable: false` and
`details: { reason: "text-not-storable", collection, field, character, position }`; the character is named as `U+0000`. The
module that writes removes the character with `withoutUnstorableCharacters()` or makes it visible with
`maskUnstorableCharacters()`, both in `helpers/text-characters` of the contracts package. Every other control character is
stored and read as it was written. A `json` field holds these two as well and is not checked. `persistence.createOne` and
`persistence.updateOne` remove them from the body and name them in `_corrected` (see
[api.md](../../docs/api.md#corrected-values)).

**Filters on a `json` field.** `eq`, `ne` and `in` compare the value and not the stored text, so a row that another program
wrote in another notation (`[ "editor" ]`, escaped characters) is found like any other. Each row a filter looks at is
parsed for that, about 1 ms per 1,000 rows with short values and more with long ones, and an index on the field does not
help: filter by another field as well where a collection is large. The order of the keys of an object counts as a difference.

**Statement cache.** Each connection keeps up to 256 prepared statements, keyed by their SQL text, and
drops the least recently used one beyond that. A statement's text depends on the collection, the filter's
fields and operators (an `eq` or `ne` against `null` and an empty `in` list each have their own form), the
length of an `in` list, the sort and the fields an update patches, in their order. `LIMIT` and `OFFSET`
are bound parameters, so pages of any size share one statement. `ensureCollection` and `close()` empty
the cache.

**Counting.** `findMany` returns `total`, the number of matches, not only those on the page. A page that holds every
match (no `limit` and no `offset`, or a short page at offset 0) knows its total without a second query;
otherwise the module runs a `COUNT(*)` over the same filter. A call that passes `withTotal: false`
gets the page without `total` and no count runs, which matters for a scan over a large collection that only
walks pages.

A database this module creates, its `-wal` and `-shm` and every snapshot are readable by their owner only, and a start
warns when other users can reach a database file: see
[Permissions of the database files](../../docs/operations.md#permissions-of-the-database-files).

`persistence.snapshot:<file>` writes a transactionally consistent copy via
`VACUUM INTO` (safe while writes are in flight) – back that file up, not the live database.
`persistence.checkpoint` folds the WAL into the main file. Both are `Promise<void>`, routed through
the same mutex as every other call – they wait for an open scope and hold the connection while they
run – and signal a locked database by throwing; the steps turn that into the same `TRANSIENT` the
contract methods return.

| Step | reads | writes | errors |
|---|---|---|---|
| `persistence.checkpoint` | – | – | `TRANSIENT` |
| `persistence.snapshot:<file>` | – | `result` | `TRANSIENT` |
| `persistence.createOne:<c>` | – | `result` | `CONFLICT`, `TRANSIENT` |
| `persistence.findOne:<c>` | `params.id` | `result` | `NOT_FOUND`, `TRANSIENT` |
| `persistence.findMany:<c>` | – | `result` | `TRANSIENT` |
| `persistence.updateOne:<c>` | `params.id` | `result` | `VALIDATION`, `NOT_FOUND`, `CONFLICT`, `TRANSIENT` |
| `persistence.deleteOne:<c>` | `params.id` | `result` | `VALIDATION`, `TRANSIENT` |

**Transactions across calls.** A pipeline's atomic group (`{ atomic: [...] }`, see the core's
`pipelines.md`) runs as one `BEGIN IMMEDIATE` … `COMMIT`/`ROLLBACK` on the module's single
connection. `IMMEDIATE` takes the write lock at `BEGIN` rather than on the first write, so a group
that reads before it writes (`references.check` before `content.create`, for example) cannot lose a
snapshot to a writer that committed in between. `createMany` joins an outer scope instead of opening
a nested transaction.

One FIFO queue makes every public method – inside a group or not – wait for the connection in call
order; a step's own calls made from inside the group's own async flow run directly, without
queueing behind themselves. Everything waits, including a concurrent read: the module has one
connection, so a read outside the group must not observe the group's uncommitted rows. Two
independent budgets bound the wait: `acquireTimeoutMs` bounds how long a call or a group may wait
for its turn, `scopeTimeoutMs` bounds how long a group may hold the connection once it has it, timed
from `BEGIN IMMEDIATE`. A call still waiting when `acquireTimeoutMs` runs out answers
`Err(TRANSIENT)`, a group a failed `begin`, and neither runs afterwards, even if the connection
frees up in that same moment. A group that outlasts `scopeTimeoutMs` rolls back and answers
`TRANSIENT` with `details: { reason: "scope-timeout", pipeline }`; the answer for a call or group that
timed out waiting carries no `reason`. Both messages name the limit that ran out. `checkpoint()` and `snapshot()` wait for their turn without this
budget. `acquireTimeoutMs` defaults to `busyTimeoutMs + 10000` (`15000` when `busyTimeoutMs`
is also left at its own default of `5000`). Setup rejects an explicit `acquireTimeoutMs` that does not
exceed `busyTimeoutMs`, naming the key – `BEGIN IMMEDIATE` blocks the event loop for up to
`busyTimeoutMs`, so an equal budget would expire exactly when the wait succeeded.

Both budgets are timers, so they are enforced only when the event loop gets a turn. SQLite work runs
synchronously and blocks the loop: a budget that runs out while a statement is running takes effect
once that statement returns. Neither budget covers SQLite's own busy wait on a lock that another
connection to the same file holds; that wait happens inside the statement and `busyTimeoutMs`
bounds it. A group's `BEGIN IMMEDIATE` can wait up to `busyTimeoutMs` for such a lock before its
`scopeTimeoutMs` starts, so with `acquireTimeoutMs` at or below `scopeTimeoutMs + busyTimeoutMs` a
single group can outlast a waiter's budget: a call queued behind it answers `Err(TRANSIENT)` while
the group still holds the connection. Setup allows that, and logs a warning naming the three
values.

A scope that closes leaves the store in one of two terminal states, and a call a step started
without awaiting behaves differently depending on which: after a **commit**, a late call takes the
normal queued path and writes for real (with a warning logged); after a **rollback or a timeout**, a
late call throws – it is not executed – because the group's writes are gone and the call would store
a fragment of a transaction that never happened.

**A `ROLLBACK` that fails while a transaction stays open.** Rolling back is not expected to fail;
when it does and the connection still reports an open transaction, or the database was closed
underneath the group so its state cannot be read, the module can neither finish that transaction
nor prove it finished. It then marks the store unusable: from that point every call answers
`Err(TRANSIENT)`, naming the reason and that the process needs a restart, because serving writes
from that connection could turn one incident into silent corruption. That covers the calls and
groups already waiting for their turn too: none of them runs on the connection. The log line of the rollback names its
cause. A group answers a failed `begin` with that error, and `checkpoint()`/`snapshot()` reject with an error the steps
answer as the same `TRANSIENT`. The transaction `createMany` runs on its own outside a group is
treated the same way: when its `ROLLBACK` fails with the transaction still open, that `createMany`
answers the same `Err(TRANSIENT)`, or rethrows the wiring error it was rolling back for. A
`ROLLBACK` that fails because SQLite already rolled the transaction back on its own (after some I/O
errors, for example) leaves no transaction open, so it is not a failed rollback and the store stays
usable.

**A `BEGIN` or `COMMIT` that fails on the storage**, such as a full disk, answers `Err(TRANSIENT)` with the cause in
`details.reason` and `retryable: false`, and none of the changes are stored: a group with the phase `begin` or `commit`,
a `createMany` outside a group with the same text.

The module declares `health()`, synchronous and with no I/O, which reports that unusable state as
`{ ok: false, reason, restartRequired: true }`, a storage fault as described below, and otherwise `{ ok: true }`;
lock contention, a busy database, a unique conflict and a wiring error never change it. A host's readiness and liveness probes can read it through
`kestrel.health()` (see the core's `architecture.md`) instead of waiting for a request to hit
`TRANSIENT`.

**Storage faults.** A call that fails with a full disk (`SQLITE_FULL`), an I/O error (`IOERR`), a corrupt
(`CORRUPT`) or foreign (`NOTADB`) database file or a read-only database (`READONLY`) throws or answers exactly
as it does with `reportStorageFaults: false`, on every method including `checkpoint()` and `snapshot()`; with
`reportStorageFaults: true` (the default) `health()` also remembers the first such fault of that
store and reports `{ ok: false, reason: "persistence/sqlite: storage fault <reason>: <cause>",
restartRequired: false }` from then on. The text of SQLite is in the log line of the call
that failed. The reason is `storage-full`, `storage-read-only`, `storage-io-failed` for an I/O
error or `storage-damaged` for a corrupt or foreign file, as `helpers/storage-reason` of the contracts package names them.
An I/O error does not say that the data is damaged: SQLite also answers it for an exhausted quota or a file size limit, so
free space first, and restore a backup only when `PRAGMA integrity_check` reports damage. The report holds until the process restarts, since nothing proves
the cause is gone; an unusable store after a failed rollback still reports its own state, with
`restartRequired: true`, first. A busy database, a unique conflict and a wiring error are not storage
faults. A `snapshot()` whose copy finds its target filesystem full is not recorded, since the database itself is
not at fault; any other fault of a `snapshot()` is. The state belongs to the store instance, so two stores in one
process report separately. A host that routes traffic by `ok: false` takes the instance out of rotation for every
request, not only for those that write; with `reportStorageFaults: false` a full disk stays invisible to
`health()`.

`restartOnStorageFault: true` (default `false`, needs `reportStorageFaults`) reports an I/O error and a corrupt or
foreign database file with `restartRequired: true`, so a liveness probe restarts the process; a full disk and a
read-only database stay `restartRequired: false`. Use it only where a restart rebuilds the database, as
`replication-sqlite` with `restoreOnStart` does on an empty ephemeral disk; it rebuilds only a missing file, so on a
lasting disk the process would restart again and again without healing. **An exhausted quota or a file size limit restarts
the process as well, although the database is intact**: SQLite answers them, `EDQUOT` included, as an I/O error
(`IOERR_WRITE`), so the reason is `storage-io-failed`. The restart cures that only on a disk that starts empty, and there the
rows written since the last sync are lost; on a lasting disk it repeats with the next write.

**Usage counters.** The module declares `usage()`, read through `kestrel.usage()` (see the core's `architecture.md`):
counters since the start of the store that only grow. `busyMs` is how long its calls ran on the thread of the event
loop, from the start of their turn to its end, so it holds building the statement and decoding the rows, and `BEGIN`,
`COMMIT`, `ROLLBACK`, `checkpoint()` and `snapshot()`. `waits` is about the calls outside an atomic group: `count` of
them all, `over10Ms` of those that waited longer than 10 ms for their turn, `timedOut` of those that outlasted
`acquireTimeoutMs`, and the sum and the longest wait. How long a group waited for the connection is in the `groupEnd`
event of the runner. The connection of `replication-sqlite` is its own and not counted here. A call costs three
readings of the clock, one inside a group two.

Not included: migrations beyond adding columns, savepoints or nested groups, full-text search.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-persistence-sqlite` – module `persistence/sqlite`: provides `persistence@2`.

| Config | Type | Required | Default |
|---|---|---|---|
| `file` | string | yes | – |
| `busyTimeoutMs` | integer | no | – |
| `cacheSizeMiB` | integer | no | – |
| `acquireTimeoutMs` | integer | no | – |
| `scopeTimeoutMs` | integer | no | `5000` |
| `reportStorageFaults` | boolean | no | `true` |
| `restartOnStorageFault` | boolean | no | `false` |
| `allowConcurrentProcesses` | boolean | no | `false` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `persistence.checkpoint` | Fold the write-ahead log into the main database file | – | – | – | – | – | – | no |
| `persistence.snapshot:<arg>` | Write a transactionally consistent copy of the database to <arg> | – | `result` | – | { file: string, … } | – | – | no |
| `persistence.createOne:<arg>` | Create one <arg> document from the payload | – | `result`, `payload?`, `corrections?` | object | { _corrected?: object, … } | 400 a field the caller must not change (details.reason "kept-field", named in details.fields); 409 a document with that id or a unique value already exists | – | no |
| `persistence.findOne:<arg>` | Read the <arg> document named by params.id | `params.id` | `result` | – | object | 404 no such document | – | no |
| `persistence.findMany:<arg>` | List every <arg> document | – | `result` | – | { items: object[], total: number, … } | – | – | no |
| `persistence.updateOne:<arg>` | Patch the <arg> document named by params.id from the payload | `params.id` | `result`, `payload?`, `corrections?` | object | { _corrected?: object, … } | 400 missing id, or a field the caller must not change (details.reason "kept-field", named in details.fields); 404 no such document; 409 a unique value already exists | – | no |
| `persistence.deleteOne:<arg>` | Delete the <arg> document named by params.id | `params.id` | `result` | – | { ok: true, … } | 400 missing id | – | no |

<!-- kestrel-docs:end -->
