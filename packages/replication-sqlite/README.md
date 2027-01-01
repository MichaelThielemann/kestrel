# replication/sqlite
Continuous replication of the SQLite database into `blobstore@1`, Litestream-style but in-process:
a generation starts with a full snapshot, then every `replication.sync` ships the committed WAL
frames written since the last run as a segment. The snapshot is the main database file with the
committed WAL frames applied on top, assembled under the module's read transaction, never a
`VACUUM INTO`: segments address pages by number, so the snapshot has to keep the live file's page
layout. Frames the snapshot already contains are not shipped again; without a generation there is
nowhere to ship frames to, so they wait. Point-in-time
restore = snapshot + segments up to the requested time, applied page by page into one image that grows
in place; the rebuilt image is written to `<name>.part`, synced to disk, opened and passes
`PRAGMA quick_check` before it is renamed to its name, otherwise the restore fails with `TRANSIENT` naming
the generation, `retryable: false` and `details.reason: "restored-image-damaged"`, and removes the `.part` file; the
answer of SQLite is in the log line, and a restore to an earlier time is the way back. A rebuild that fails while it writes removes it too; on a full
disk or an exhausted quota (`ENOSPC`, `EDQUOT`) the restore fails with `TRANSIENT` naming the image size
instead of throwing, and one killed while it writes leaves only the `.part` file, which a start removes
and never applies.

A restore reads the snapshot first, then the segments of the generation with up to eight reads at once, and applies
them in the order of their keys. The segments read but not applied yet stay under 64 MiB: a read reserves the size
the listing shows (4 MiB where it shows none) until it ends, and a segment above the limit is read alone. The first
failed read stops the others from starting; the restore waits for those under way and answers the error of the first
failed segment in key order. The time a restore takes still grows with the number of segments, since every segment
is a read of its own, and a new generation, which a snapshot begins, resets the count: `replication.readStatus` shows
it as `segmentsSinceSnapshot`. When `restoreOnStart` rebuilds a missing file, the start logs one line with `file`,
`generation`, `durationMs`, `segments` (the segments applied) and `bytes` (read from the snapshot and the segments).
For the module's own generation the line also carries `at`, the time of the last segment applied. When that
generation has no `sealed.json` and is named with an order key, the format of this version, the process that wrote it
may have stopped before it shipped its last changes, and the start logs one warning that changes after `at` can be
missing; a generation placed with `origin.json` or named by its time alone, as a 5.x release does, draws none. A
replica without a snapshot starts the database empty: the start logs one info line with `file` and `prefix`, and
`health()` carries a note, still `ok: true` and shown as `note` by `replication.readStatus`, until the process ends.
The note calls the empty start expected on a first start; on any other start it points at a blobstore or prefix that
is not this environment's, since the first sync writes the empty database as the newest generation. When the
replica shows what an upload leaves that failed or was cut off, such as a checksum without its snapshot, the line is
a warning instead and names those generations.

**Checksums.** Every snapshot and WAL segment gets a checksum next to it, `<key>.sha256`, holding
`{ "sha256": <hex>, "size": <bytes> }` and written before the object itself, so a process that stops between the two
uploads leaves a checksum without its object, never an object without its checksum; no listing of the replica reads
it as a snapshot or a segment, and pruning removes it with its object. When the checksum cannot be written, the
object is not uploaded either and the sync fails; the next sync ships the frames again. Every restore (the rebuild of
a missing file under `restoreOnStart` and `replication.prepareRestore`) compares each snapshot and segment with its
checksum as it reads it, before anything is written. An object without a checksum, as releases before 6.1 wrote
them, is refused with `CONFLICT` (not retryable) naming both keys and carrying `details.missing: true`; a checksum
missing at the first read is read once more first. An object that differs, or a checksum that cannot be read, is
read again together with its checksum: when they still differ, the restore fails with `CONFLICT` naming both keys and
carrying `details.checksumKey`; when the second reads match, the object changed while it was read and the restore
fails with `TRANSIENT`. At the start each is a boot error that writes no file; for an object without a checksum it
names the ways that need no running app of this release: the update of `kestrel-ops`, which promotes a generation
with checksums, or one start on 6.1 with a call of `replication.snapshot` there. `restoreFromBlobs` of `./impl` takes
`{ acceptMissingChecksums: true }` as its last argument to apply objects without a checksum and name them in
`unverified`, still checking every checksum that exists; `kestrel-ops` uses it for a generation whose `sealed.json`
names no Kestrel version, which a release before 6.1 or a placement of `kestrel-ops` wrote, and for a project without
`kestrel-ops` it stays available to rebuild such a replica by hand. The checksum
guards against a damaged or cut-off upload, not against someone who can write to the blobstore: they can replace the
checksum along with the object.

**Signatures.** With `signingKey`, a secret of at least 32 characters, every checksum written also holds `hmac`, an
HMAC-SHA-256 under the key of the object's key without `prefix`, its SHA-256 and its size, so a replica copied to
another prefix keeps its signatures while a segment moved to another generation or place does not pass. A restore,
at the start and by `replication.prepareRestore`, then also requires that signature, compared in constant time, for
every snapshot and segment: a checksum without it, or with one that does not match, is refused with `CONFLICT`
carrying `details.signature` (`missing` or `mismatch`), whatever `acceptMissingChecksums` says. `restoreFromBlobs`
takes it as `{ signing: { key, prefix } }`. `requireSignatures: false` restores such objects once their SHA-256
matches, names them in `unsigned` and logs a warning, while a key is introduced or replaced; it has no effect without
`signingKey`. `kestrel-ops` signs the generations it places with the same key from `app.replicaSigningKey`, and
requires the signature when it rebuilds the database. A signature does not tell the newest generation from an older
one. Introducing and replacing the key is described in "Signed backups and replicas" of the operations guide.

The rebuild of a missing file under `restoreOnStart` refuses a generation whose snapshot is stamped more than five
minutes after the time of the machine, before it writes anything: a process whose clock ran ahead wrote it, or the
clock of this machine is behind. The boot error names the generation and its snapshot key and says to check the
clock, or, when the clock is right, to move the generation out of `<prefix>gen/` to start from the one before it.
The time compared is that of the snapshot (the `at` of its restore point), not the name, so a generation named after
such a generation, as the next one is, is restored. `replication.prepareRestore` and `restoreFromBlobs` do not check
it.

A point-in-time restore through `replication.prepareRestore` writes `<file>.restore` and takes effect when the
process starts again on the same disk. On an ephemeral disk, such as Cloud Foundry, a restart is a new instance
with an empty disk: the staged file is gone, `restoreOnStart` rebuilds the newest generation and the restore has
no effect. Restore a deployed app there with `kestrel restore --backup <id>` of `kestrel-ops`, from backups taken
on a schedule (`kestrel backup create --kind scheduled`), or with `kestrel restore --at <time>`, from the replica.

The next start checks `<file>.restore` before it moves anything: it has to pass `quick_check` and hold a table.
One that fails is renamed to `<file>.restore-rejected-<time>`; the start goes on with the current database, logs
an error and reports the note `restore-rejected`, and without a current database it is refused, naming the file.
The replaced database is renamed to `<file>.previous-<time>` with its `-wal`, and a symlinked `<file>` is
followed to its target. The newest three previous and three rejected files are kept, so the disk needs room for up to
four databases besides the prepared file.

A snapshot is read asynchronously in chunks of 1 MiB, with the event loop running between them, into one
buffer of the database's size; no other copy of the database or the WAL is held. Before it reads, the
snapshot runs a passive checkpoint on the module's second connection: it copies back into the database file
every committed frame the module's read transaction already sees, and answers how many frames the WAL holds
and how many of them the database file now holds. When the WAL file is `checkpointBytes` or larger, a worker
thread first runs the same checkpoint on a connection of its own, so the one on the event loop's thread finds
next to nothing left to copy. The worker opens its connection before the module takes its read transaction,
and the module waits, up to 50 ms, until the worker's checkpoint has begun before the event loop runs again,
so the checkpoint SQLite runs by itself after a commit on the event loop's thread finds the checkpoint lock
taken and leaves the copy to the worker. The snapshot is the database file up to the size after the last copied frame,
with the frames after it applied in order, which is byte for byte the whole file with every committed frame
applied. The module's read transaction stays open while the snapshot is read: no checkpoint copies back a
frame the read transaction does not see, so the pages the snapshot reads from the file change only where a
frame it applies overwrites them, and the WAL cannot start over beneath frames it still has to read. The
frames it applies have to continue the WAL's checksum chain up to the last committed frame, and the WAL
header has to read the same before and after; otherwise the snapshot is read again, up to ten times, and
the run fails with `TRANSIENT` after that. When another connection holds the checkpoint lock, as a blocking
checkpoint on another thread or in another process does while it waits for the module's read transaction,
the passive checkpoint cannot run; when that is still so at the fourth try, the snapshot reads the WAL twice
instead, once along the checksum chain to find the last committed frame, and once to apply every frame up
to it, from the first, to the whole database file. That gives the same image, since such a checkpoint
copies back only frames the read transaction sees, and the snapshot applies each of them again. Frames
committed while the snapshot is read are not in it and are shipped after it. When the store refuses the
upload of a snapshot before it takes a byte (reason `storage-access-denied`, `storage-credentials-rejected`,
`storage-read-only` or `storage-missing`), nothing was stored and the next sync goes on shipping into the generation
before it. After any other failure the object may exist, or the store may finish the upload later, at a time
nobody knows. The module therefore writes `abandoned.json` into that generation and then removes the snapshot
and its checksum; a start, `replication.points` and `replication.prepareRestore` leave out the snapshot of a
generation with that file whenever it arrives, and the next snapshot or retention listing removes it. While
the file cannot be written or the removal fails, every later sync, snapshot, checkpoint and seal tries it again
first and fails with `TRANSIENT` before it uploads anything, so no frame is shipped into the generation before
it while a restore would pick the failed one. Once that is done the next sync ships into the generation before
it, and a sync after the pause described below takes a new snapshot, whose generation sorts after the failed one, so a tool that goes by the names
alone takes the right one too; syncs fail while this snapshot cannot be stored, although their changes are
in the replica. The snapshot is not taken when it would have gone over the generation of another process.
While the replica holds no other snapshot, there is nothing to fall back on: the failed one keeps its checksum
and gets no `abandoned.json`, a start restores it when it has arrived, and it is removed after the next one is
stored. A process killed while it reads or uploads
a snapshot leaves the replica as its last sync left it, or with the new generation, whose snapshot holds
every frame that sync shipped.

A snapshot the store did not take is tried again after a pause, so that a sync every minute does not upload the
whole database each time. The pause is one minute and doubles with every attempt up to an hour; it is fixed. Every sync
in between ships its changes, moves `lastSyncAt` on and then fails with `TRANSIENT`, as the one that tried the snapshot
did. The message and the note `snapshot-failed` of the health name the last cause, the number of attempts and the time
of the next one, which the details of the error carry as `nextAttemptAt`; the fix is the `hint` of the error and stands
in the note. `replication.snapshot` does not wait, ends the pause when it succeeds and leaves its end where it was when
it fails. Attempts that end before the upload, as while the store cannot be listed, do not count, so the first
sync after the store is back takes the snapshot unless an earlier attempt set a pause that still runs. There is no pause
where segments do not secure the changes: before the first snapshot of a process, when the write-ahead log does not go
on where the replica ends, and over the generation of another process that has ended, which is tried with every listing
for the retention.

Do not restart the app to clear the note `snapshot-failed`. The running process secures every change in the segments of
its generation; a new one has no generation before the store takes its first snapshot. Until then it uploads the whole
database with every sync, and a start on an empty disk loses everything saved since the restart. Remove the cause first.
When the fix itself needs a restart, such as a new access key, the first sync after it takes the snapshot.

A generation is named by a time, then 12 hex digits of the same time in milliseconds, 12 hex digits of
the time the snapshot was taken in milliseconds and 20 random hex digits (`20260927T101500Z-0192…9f…`),
and every key of it lives under `<prefix>gen/<generation>/`, so a snapshot key cannot be derived from
the time it was taken. The time the name starts with is when the snapshot was taken, raised where
needed to one millisecond past the newest generation the replica lists and kept strictly increasing
within a process: a new generation sorts after every generation listed before it, even one placed by a
process whose clock runs ahead, and a restore without a target picks the newest. The snapshot's restore
point keeps the time it was taken, so a restore to a point in time finds it however far its name was
raised. A generation named by the time alone is listed and restored as well, its snapshot at that time. The snapshot holds the whole
database, sessions and password hashes included: `prefix` must lie outside anything a bucket or static
host serves publicly.

Shipping reads the WAL from the frame the previous run stopped at, asynchronously in 1 MiB chunks,
and uploads segments of about 4 MiB (a single transaction larger than that stays in one segment), so
a run costs time and memory in proportion to the new frames, not to the WAL. A frame is shipped only
when it belongs to a committed transaction and its salts and checksum continue the WAL's checksum
chain; a partly written frame at the end of the file waits for the next run.

From its first snapshot on, the module holds a read transaction on the database, which keeps SQLite
from resetting the WAL before its frames are shipped. A checkpoint first takes the database write lock on a second
connection (`BEGIN IMMEDIATE`, without a busy timeout), so no connection in any thread or process
can commit meanwhile; under that lock it reads the remaining committed frames, releases the read
transaction, runs `wal_checkpoint(PASSIVE)` and takes the read transaction again, then releases the
lock and uploads those frames. A checkpoint therefore never loses frames, whoever writes to the
file. When the write lock is taken (an open write transaction elsewhere), the checkpoint is skipped
and tried again at the next check. Once every frame is copied back, the next writer starts the WAL
over from its beginning; the file keeps its size and SQLite reuses it, it is not truncated.

The read transaction keeps every frame committed after it from being copied back, so after a snapshot
that took a while to read and upload while other connections committed, the WAL holds many frames that
are not in the database file yet. When a checkpoint finds 8 MiB or more of such frames (`copyBackBytes`
in the options of `createReplicationSqlite` of `./impl`), it starts a worker thread with a connection of
its own, then reads the remaining committed frames under the write lock, as above, and takes the read
transaction again at the end of the WAL without copying anything; the worker copies back every frame up to
there, which the WAL cannot start over beneath, since the read transaction holds it. The module waits, up
to 50 ms, until the worker's checkpoint has begun before it releases the write lock, so no commit on any
connection lands before it, and the checkpoint SQLite runs by itself after a commit, also on the event
loop's thread, finds the checkpoint lock taken and copies nothing. It repeats that, up to four times, while 8 MiB or more accumulate meanwhile, and only then
copies back the rest on the event loop's thread as above: what was committed while the last worker ran.

A checkpoint runs from `replication.sync` when the WAL holds `checkpointBytes` of frames or
`checkpointSeconds` have passed since the last one, and, between syncs, as soon as a once-per-second
check finds `checkpointBytes` of frames in the WAL, so the WAL stays near `checkpointBytes` however
rarely `replication.sync` runs. An older read snapshot on another connection can keep a checkpoint
from copying every frame back; the WAL then keeps growing and the next check tries again.

Before the process has a generation, nothing ships frames and the first snapshot holds every frame
committed until it is read, so the module holds no read transaction until that snapshot starts reading,
and gives it up again when the snapshot fails. Until then the checkpoints SQLite runs by itself keep the
WAL as short as without replication: once the WAL holds `wal_autocheckpoint` pages (1000 unless the
writing connection sets another value), the connection that commits copies it back, and the next write
transaction starts it over, also when write transactions stay open across awaits. The once-per-second check
runs `wal_checkpoint(PASSIVE)` as well, for a writer that turned those checkpoints off, also while the first
`replication.sync` lists the replica. A commit that lands while that checkpoint copies keeps the WAL from
starting over, so when the WAL still holds `checkpointBytes` of frames after it, the check runs
`wal_checkpoint(RESTART)`: it takes the write lock for the copy, without waiting for it, so that no commit
lands meanwhile and the next writer starts the WAL over; `lastCheckpointAt` is set only when it finishes.
When another connection holds the write lock at that moment, the `RESTART` goes to a worker thread with a
connection of its own, which tries again every half millisecond for up to a second, each try without waiting
for the lock, so that a writer that holds the write lock almost all the time still leaves it a gap and the event
loop never waits; the check starts no other until that worker ends, and a snapshot, a seal or `close()` ends it.
The check pauses from the moment a snapshot starts reading until it is uploaded or given up, since the
frames committed meanwhile belong to the generation it starts. A WAL of `checkpointBytes` or more that the
file already has when the module opens it, left behind by a process that ended without closing the
database, is copied back on a worker thread with a connection of its own, and `setup()` returns only once
that is done, so `persistence/sqlite`, which is set up after this module, finds it copied back.
`createReplicationSqlite` of `./impl` returns at once instead, and its `settled()` resolves once the copy
is done; until then a commit on another connection may copy the WAL back itself, on its own thread, while
the check, the first snapshot and a seal wait for it.

Each of these worker threads keeps the process alive until it ends, like a pending file read: a script that
awaits `sync()`, `seal()` or `settled()` and has nothing else running gets the answer instead of ending first.

Only frames that SQLite committed leave the process. A commit that fails after its frames were written, which a full
disk can cause, is rolled back, but its frames stay in the `-wal` file with valid checksums until a later write replaces
them. So every read of the WAL, for a segment, for what a checkpoint keeps and for a snapshot, ends at the frame count
in SQLite's WAL index, the `-shm` file. When that file does not give the count, nothing is shipped, and a sync, a
snapshot, a prepared restore and the stop fail with `TRANSIENT`. `details.reason` is `wal-index-invalid` when the header of
the file is not valid; SQLite rebuilds it with the next read or write of the app, and the next sync ships what is missing.
It is `wal-index-missing`, with `retryable: false`, when there is no such file, as on a file system on which SQLite cannot
keep a WAL.

When the WAL does not go on after the last frame in the replica, the same run starts a new generation, ships what was
committed while its snapshot was uploaded, and logs one warning with the code `REPLICA_DIVERGED`, the cause and the fix.
This is about a replica that went wrong while the process runs: every process starts a generation of its own with its
first sync, whatever state the replica is in.

If an upload fails after a checkpoint, the frames stay in memory and go out first on the next run;
a new snapshot supersedes them, as does the snapshot a restarted process takes on its first sync.
A `replication.sync` called before a running one has started reading returns that run's result;
called later, it runs once more after it, so a sync ships every frame committed before it was called.
`replication.snapshot`, `replication.prepareRestore`, the size-triggered checkpoint and teardown wait
for each other. Teardown ships the frames committed since the last sync and then seals the generation
(see [Replica layout](#replica-layout)); it takes no checkpoint and no periodic snapshot and prunes
nothing, so the time between a stop signal and the kill goes to the frames. A teardown without a
generation yet takes the first snapshot instead, and that runs the passive checkpoint every snapshot runs
before it reads.

The stop begins earlier, in the module's `quiesce`, at the start of `stop()`: the WAL is no longer
checked between syncs, and a `replication.sync` that runs or starts from then on ships its frames but
skips the checkpoint, the periodic snapshot and the prune. A checkpoint that is already running, between
syncs or in a sync, ships the frames it has read and ends without copying anything back on the event
loop's thread: one still shipping frames between syncs ends after them, one in a copy-back round ends
once its worker is done. A periodic snapshot or a
`replication.snapshot` that is still listing the replica or reading when the stop begins ends there, at
the next chunk of a read, and uploads nothing, so the generation before it stays the newest and teardown
ships the last frames into it and seals it; `replication.snapshot` then answers `TRANSIENT`; neither starts a worker thread to copy back the WAL. A prune that
is still listing the replica ends without removing anything, and one that is removing an old generation
stops before its next key. The first snapshot of a process that has no generation yet completes, since
teardown would otherwise have to take it, and so does a snapshot whose upload has begun.

Config: `file`, `prefix`, `checkpointBytes`/`checkpointSeconds`,
`snapshotSeconds` (24 h), `retentionSeconds` (48 h; the newest generation is always kept),
`restoreOnStart` (rebuild the file from the replica when missing). This module declares
`before: [persistence@2]`, so it is set up before `persistence-sqlite` by declaration, regardless
of where either module sits in `kestrel.config.modules`. If the file already exists and holds
a restore point when `setup()` runs, was not itself just restored, and was created during this very
boot (judged by birth time against the start of this boot; where the file system reports none, a
database none of whose tables holds a row counts as created during this boot), `setup()` fails:
that proves another module opened the database first.
Move the named file (and its `-wal` and `-shm` siblings) aside and start again — an ephemeral disk
clears them for you on the next restart, a persistent volume does not, so move them by hand there:
a stale file left over from an earlier, unrelated failure predates this boot, so this check stays
quiet about it and the file still has to be moved aside as instructed above. Run `replication.sync`
from a cron trigger (`* * * * *` → RPO ≤ 60 s).

`health()` stays `ok: true` and adds a note when no sync has succeeded for three times the longest gap
between the last five calls of `replication.sync`, but not before three minutes have passed, which is the time for a sync
every minute, the shortest interval of a cron trigger. Two calls in quick succession, such as a manual one after a
scheduled one, therefore start no note. With a trigger that runs every three minutes or less often, such calls alone can still
start one, until the next scheduled sync. The note names the last
successful sync, or the start of the process when there was none, says whether a sync is still running and
gives the reason the last one failed for, without the text of an exception, which is in the log. A restart in that state on a fresh disk restores the replica as of the
last successful sync, so alert on the code of this note, `sync-behind`. A failed run of the sync pipeline alone does not
say that the replica lacks changes: runs also fail while the note `snapshot-failed` stands, although every change is shipped. The note goes once a sync
succeeds again. Before the second call there is no gap to compare with, and no note.

`health()` also stays `ok: true` with a note, `write-back-failed`, while SQLite cannot copy the write-ahead log back
into the database file, for example because the disk is full or a quota is used up. A sync then still counts: it
ships every change, `lastSyncAt` goes on and the result has `checkpointed: false`. The `-wal` file grows with every
write, and no snapshot is taken: a sync leaves out one that is due, and `replication.snapshot` answers `TRANSIENT`
with the cause in `details.reason`. Without a generation there is nothing to ship into, so the first sync fails with
the same reason. The note names the cause, the size of the log and the time up to which the replica holds every
change; a start on an empty disk loses the later ones unless the stop before it still ships them. The module tries
again with every sync and between syncs at growing intervals of up to a minute. Snapshots go on with the first attempt
that works; when a connection that reads the database still holds a part of the log then, the note says so and has
`failing: false`. The note goes once the whole log is written back. The log has one warning per cause, with `reason` and `hint`, and one info line at
the end: `replication/sqlite: the write-ahead log is not written back into the database file; …` and
`replication/sqlite: the write-ahead log is written back into the database file again`.

Each hint has a stable code: `restore-prepared`, `restore-applied`, `restore-rejected`, `restore-superseded`,
`replica-unused`, `superseded-generation`, `empty-start`, `sync-behind`, `snapshot-failed`, `write-back-failed`, `other-writer`, `restore-elsewhere`, `database-size`, `local-start`, `lock-check-failed`,
when the lock is lost `lock-lost`, and `wal-lost`, `earlier-loss` and `files-check-failed` (see below). `replication.readStatus`
returns them as `notes`, a list of `{ code, text }` in the order of the joined `note`, with the facts of the text as
fields where the type `ReplicationNote` names them; the module exports the codes as `REPLICATION_NOTE_CODES`.

The note reaches an operator in two ways. `replication.readStatus` returns it as `note` (`null` when there is
none), with the same text as `health()` including the note of the instance lock; once the lock is lost,
`health()` is no longer `ok` and `note` carries the reason it reports instead. A consumer that serves the
status to an administrator can show it there. The module also writes one warning when the syncs fall behind and
one info line when a sync succeeds again, with the fixed message texts `replication/sqlite: no sync has succeeded for
several sync intervals; …` and `replication/sqlite: syncs succeed again` and the fields `since` (the last successful
sync, or the start of the process) and, on the warning, `lastSyncError` with the `cause`, `code`, `reason` and `hint` of
that failure; `cause` names the object. The check runs on a timer, so the warning also appears when a sync hangs and no
further sync is called, and before the first sync has succeeded. Alert on the warning text when no administrator looks at
the status.

In a local start (`boot({ localStart: true })`, a start of the release on a copy of the data) the module neither reads nor
writes the blobstore, from the start to the stop: no marker, no restore, no sync, no snapshot, no pruning and no seal, so
the start works beside the deployed app whose replica the configuration names, whatever `siteId` its marker holds.
`replication.readStatus` answers with `generation: null` and the note `local-start`, and `health()` stays `ok` with that
note. `replication.sync`, `replication.snapshot`, `replication.listPoints` and `replication.prepareRestore` answer
`TRANSIENT`, not retryable, with `details.reason: "local-start"`. The instance lock on the database file is taken as usual.
Without the database file the start is refused with `local-start-without-database`, whatever `restoreOnStart` says: the
variable is then set on the deployed app, which would start empty.

The optional `databaseSizeNoteBytes` has no default. When set, the size of the database file is measured after
each successful sync, and `health()` adds a note, still `ok: true`, while it is larger than that many bytes:
every snapshot holds a full copy of the database in memory, so a database that keeps growing is noticed before
it strains the process. The note joins the others and reaches the same places, such as `note` in
`replication.readStatus`. Without the key nothing is measured and nothing is reported. Only the database file
counts, not its `-wal` file, so the buffer of a snapshot can need up to `checkpointBytes` more. A measurement that
fails leaves the last size as it was and never fails the sync.

The required `siteId` names the site a replica belongs to, as any string, such as the site's URL; two values name the
same site only when they are equal character by character. It has no default and is not derived from anything. The
start reads `<prefix>replica.json` before it restores anything or writes anything. When the file names another
`siteId`, or none, the start fails with a boot error that names both, so a process started with the credentials of
another environment does not restore its data and does not write its own database over it. The check protects a
replica only once its marker exists. A replica without the file, which includes every replica written before the key
was required, is taken over: the start writes `{ "siteId": "..." }` and logs one line, with the newest generation when
it holds generations, so an operator can tell whose replica was taken. Every environment therefore needs its own
`siteId`, set from its first start on; a process that starts with the credentials of another environment and a
`siteId` before that environment set its own is not stopped. The file lies beside `gen/`, not in it, so listings of
generations do not show it. `kestrel-ops` leaves it as it is, records its value in each backup and refuses to place
a backup under a file that names another site. After a deliberate move of the site, such as a new domain, replace the file with the new value; the value should not come from the same variables as the
blobstore's credentials, since it would be copied with them.

Every step returns a `Result`. A blobstore `Err` (`Err(TRANSIENT)`, 503, `retryable`) passes
through unchanged; `replication.prepareRestore` for a point with no snapshot before it, an
unknown `generation`, or an `at` below whose first later segment a sequence number is missing, is `Err(NOT_FOUND)`
and writes no `<file>.restore`; an unparsable `at` in the payload is `Err(VALIDATION)`. With `at`, the segments apply
in key order up to the first one stamped after it, so a segment stamped earlier after the clock jumped back is not
applied; `at` is compared with the segment times, which the process stamps by its own clock in whole seconds.

`replication.listPoints` lists `<prefix>gen/` with one request per thousand keys, a snapshot or segment and its
checksum counting as two. It answers from the listing the instance made last, such as the one of a sync's retention
pass, while that listing is at most five minutes old (`LISTING_REUSE_MS` of `./impl`) and the instance has
written or removed no snapshot or segment since; otherwise it lists again. A snapshot or segment another process
wrote in between shows up with the next listing, at the latest five minutes later.

| Step | reads | writes | errors |
|---|---|---|---|
| `replication.checkRestored` | – | `result._databaseRestoredAt` | – |
| `replication.sync` | – | `result` | `TRANSIENT` |
| `replication.snapshot` | – | `result` | `NEWER_GENERATION`, `TRANSIENT` |
| `replication.listPoints` | – | `result` | `TRANSIENT` |
| `replication.readStatus` | – | `result` | `TRANSIENT` |
| `replication.prepareRestore` | – | `result` (writes `<file>.restore`; applied by setup on the next start on the same disk – the live database cannot be replaced while open; lost on an ephemeral disk) | `VALIDATION`, `NOT_FOUND`, `TRANSIENT` |

`backup/blobstore` follows the same pattern with its own file names (`<file>.restore-pending` plus
`<file>.restore-marker`), so both modules can point at the same database without clashing. List `replication-sqlite`
before `backup-blobstore`: after a lost disk the replica, which is usually newer than the backup, then comes first.
This order needs a filled replica: with an empty one, `replication-sqlite` creates an empty database and
`backup-blobstore` refuses the start, and on a persistent disk the next start runs on that empty database. For the
first start with an empty replica, list `backup-blobstore` first for one start (or restore the database once
yourself), let a sync fill the replica, then list `replication-sqlite` first. After a refused start, move `<file>`,
`<file>-wal` and `<file>-shm` away before that. In the other order this module warns at every start
(`restore-order`) while both have `restoreOnStart` on, and notes `replica-unused` when the backup filled a missing
file although the replica holds data.

Whichever of the two modules is set up first applies what `backup.restore` and `replication.prepareRestore` staged
for this file, before the database is opened, and logs it: a restore of the other module is applied only when its
marker shows that it was staged for this very file (`<file>.restore-marker`, `<file>.restore-staged`), so a
`<file>.restore` without one, staged by a release before 7.0 or put there by hand, is applied by
`replication-sqlite` alone. With both prepared, the one of `replication-sqlite` is applied and
`<file>.restore-pending` is renamed to `<file>.restore-superseded-<time>`, which the log and a health note name and
which is not removed; when the other file fails its check, the one of `backup-blobstore` is applied. Where something
else in the process already has the database open, nothing is applied, and the log and a health note say how to
discard the waiting restore; with no database, the start is refused. A module that applies a restore the other one
staged, also a module that has been removed from the config since, logs a warning and shows a health note naming the
`<file>.previous-<time>` that keeps the replaced database.

When either module restores the file, it writes `<file>.restored-at` next to it:
`{ "restoredAtBootStartedAt": <epoch ms this boot started> }`, plus `"reported": true` when the
restored file can be older than what was derived from the database before it; the format is defined by
`@michaelthielemann/kestrel-contracts/helpers/restore-sidecar`. This module adds
`"placed": { "generation", "nonce", "origin" }` while a restore from a placed generation waits for its
`applied.json` (see [Replica layout](#replica-layout)), so a later start on the same file writes it. The sidecar is written
atomically, before the restored file is moved into place, so a boot that stops in between applies the
restore again on the next start. This module rebuilds a missing file into `<file>.rebuilding`, reads
`origin.json` of the generation, writes the sidecar and only then renames the
rebuilt file to `<file>`, removing any `-wal` and `-shm` left next to it. The other module, if
configured on the same file, recognizes a matching boot as "this boot already restored the file" and
skips its own check — neither module has to know the other exists. The next restore overwrites the
sidecar.

`replication.checkRestored` tells the rest of a pipeline about the latest reported restore of the
database file: it adds `_databaseRestoredAt` to the result, the start of the boot that restored it, or
`null` when the sidecar records none. A prepared restore is reported (`replication.prepareRestore`, or
`backup.restore`), and so are backup-blobstore's restore of a missing file and this module's rebuild of
a missing file from a generation placed with `origin.json`. The value stays the same in
every later boot until the next restore, so a step that keeps output derived from the database stores
the last value it acted on and treats any other one as a restore; a boot that stops before acting on it
leaves it to the next one. The member is a shared convention: `backup.checkRestored` writes the same
one, and `delivery.checkBuild` of delivery-static reads it to render every page again after a restore.
Put the step directly before that check in the pipeline that runs it at boot, for example
`["replication.checkRestored", "delivery.checkBuild", "delivery.requestIndexes"]`, and only when `file` is
the database: a step in between that writes `result` replaces it and drops the member.

This module's rebuild of a missing file under `restoreOnStart` is not reported, unless the generation
it restores from was placed with `origin.json` (see [Replica layout](#replica-layout)): it brings back
the replica as of the last shipped WAL frames, which a stop through teardown ships, and on an ephemeral
disk it happens at every start. A process that stopped without teardown loses the frames written since the
last `replication.sync`, and output derived from them (for delivery-static, the files of pages saved in
that window) is not rendered again. A database file copied into place by hand is not reported either.
After either one, restore through `replication.prepareRestore` instead (on a persistent disk; on an ephemeral
disk through `kestrel restore --backup`), or render everything again yourself (for delivery-static,
`delivery.markAll` for every delivered type).
Not included: multi-process setups, encryption, restore without restart.

## Replica layout

The keys under `prefix` are a storage format that other tools read and write, for example a backup
tool that places a database for the next start to restore. The format stays stable within a major
version; it is not a contract. Every key belongs to one generation and lives under
`<prefix>gen/<generation>/`:

| Key | Written by | Content |
|---|---|---|
| `snapshot.db` | the snapshot that starts the generation | the database file with the committed WAL frames applied, in the live file's page layout |
| `wal/<lineage>-<seq>-<time>.wal` | every sync and checkpoint that ships frames, and the first sync after the first snapshot of a process when it ships none | a WAL header and the committed frames after the previous segment; `lineage` (6 digits) counts the WAL resets seen by the process, `seq` (6 digits) numbers the generation's segments from `000000`, `time` is when the segment was shipped, raised to one second past the one before it when a segment is uploaded again after a failure, so that each attempt has a key of its own. The segment a process writes without frames holds the WAL header alone, so a reader sees that its sync runs although nothing was committed since the snapshot; applying it changes nothing |
| `sealed.json` | teardown, once | `{ "lineage", "lastFrame", "segments", "at", "kestrelVersion"? }` |
| `origin.json` | whoever placed the generation; a copy, by a process that restored from it, in every generation it starts before writing `applied.json`, ahead of that generation's `snapshot.db` | `{ "kind": "restore" \| "upgrade", "source", "requestedAt", "nonce" }`; this module reads only `nonce` |
| `synced.json` | every complete sync in the first 24 hours of a process that restored from a generation with `origin.json` and without `applied.json`; each one overwrites it | `{ "lineage", "lastFrame", "segments", "at", "durationMs" }` |
| `supersedes.json` | a process that writes its snapshot over the sealed generation of another one, ahead of that `snapshot.db`, and into each generation it starts later while the other one is kept (see "Another writer") | `{ "generation", "sealedAt" }`: the other generation, and the `at` of its `sealed.json`, or `null` when that could not be read |
| `abandoned.json` | the process whose upload of the generation's `snapshot.db` failed without an answer, before it removes that snapshot | `{ "at" }`: when it was given up, in epoch milliseconds. A `snapshot.db` next to it arrived later and is not restored |
| `applied.json` | the process that restored from a generation with `origin.json`, once the restore was acted on | `{ "generation", "nonce", "restoredAt", "kestrelVersion"? }` |

`kestrelVersion` in `sealed.json` and `applied.json` is the version of `@michaelthielemann/kestrel` the writing
process ran, as `manifest.core.version` names it. The module learns it when the app attaches it, after every module's
`setup()`. A file written before that carries no `kestrelVersion`, and neither does one an older release wrote.
Readers ignore keys they do not know, so a tool that does not know the field reads both files as before.

Times in names are UTC, `YYYYMMDDTHHMMSSZ`. A generation is named either by such a time alone, as
5.x releases name every generation, or by the time, a hyphen, 12 hex digits of the same time in
milliseconds, 12 hex digits of the time its snapshot was taken and 20 random hex digits, as this
version names its own. A restore without a target rebuilds the generation
whose name sorts last, by byte order, among those with a `snapshot.db` and without `abandoned.json`, and
applies its segments in `lineage`, then `seq`, then `time` order. Neither `origin.json` nor any other marker
changes that choice.

**Seal.** `sealed.json` says that the replica holds every frame the process committed before it stopped:
`lastFrame` frames of the WAL lineage `lineage`, counted from the start of the WAL, in `segments`
segments with `seq` from `0` to `segments - 1`, so a reader can check that a listing shows all of them
before it relies on it; `at` is when the seal was written, in epoch milliseconds. Before `setup()`
rebuilds a missing file, it reads the `sealed.json` of the newest generation from the blobstore, whether
a listing shows it or not: teardown writes the last segment and the seal one after the other, so a
listing that shows new keys late hides both. It lists the replica again, up to ten times half a second
apart, while the listing of the newest generation lacks one of the sequence numbers its seal names, and refuses to start
when it still lacks some: a restore without them would lose the frames they hold. It checks sequence
numbers, not the number of keys, since an upload that failed after the store kept the object is retried
under a key with the same `seq` and a later `time`. The error names the
generation; moving its `sealed.json` aside restores from the listed segments alone. Without a seal, it lists
the replica again in the same way while the listing of the newest generation lacks a sequence number below the
highest one it shows, and refuses to start when it still does, since applying the segments after the gap would
build a state that never existed. That error names the generation, the missing numbers and
`kestrel restore --at <time>` of kestrel-ops, with the time of the last segment before the gap, which restores
the newest complete state in place. A process killed before
teardown, or whose teardown could not ship its frames, leaves its generation without a seal, and the
replica may lack the frames committed since that process's last sync. A process that never synced takes
its first snapshot at teardown when it committed anything, and writes nothing when it did not: the
generation it was restored from already holds its database. A seal therefore speaks only for the
process that wrote its generation. A process leaves no trace in the replica until it starts a generation
of its own, at its first sync, at `replication.snapshot` or at teardown: one killed before then leaves
the newest generation as it found it, with or without a seal, and that seal says nothing about how the
later process stopped or which frames it lost. To judge a stop by the seal of the newest generation, a
reader also has to know that the process that stopped wrote that generation.

**Proof of a sync.** A sync that ships nothing writes no segment, so the segments alone do not tell a process on which
nobody writes from one whose replication stands still. After a restore from a placed generation a tool may have to
know: `kestrel update` goes back on its own only from a release whose replica is current. For 24 hours after its
start, a process that reported such a restore therefore overwrites `synced.json` in its newest generation at the end
of every sync, with the counts of a seal; `at` is the start of that sync by the machine's clock, `durationMs` the whole
milliseconds from there until the file was written, by a clock that nobody sets. Everything committed before that start
is in the replica. The file is written last, after the store has taken every segment and any `applied.json` that was due. A sync
that failed to ship, that could not write the log back into the database file or that
ran while the process was stopping writes none; one that fails only because the store took no snapshot (`snapshot-failed`) writes it. A reader takes the start of the sync as the store's time of the object
minus `durationMs`, not from `at`, and counts the proof only when the listing shows every segment it names. It says
nothing about what was committed after that start, also when the snapshot, the listing or the acknowledgement of the same
sync took long. The upload of the file itself is not part of `durationMs`.

With a sync every minute this is one more `PUT` a minute, at most 1,440 for each update or restore; at 0.005 USD for
1,000 requests, less than one cent. In a bucket that keeps versions, each overwrite leaves a version of about 90 bytes
until a lifecycle rule removes it. A process that restored nothing, or a generation whose restore is acknowledged,
writes none. When the store refuses only this object, the sync counts as successful. The log then has one warning
until the object can be written again: `replication/sqlite: could not write synced.json, which shows that the replica
is current; …`. The file leaves the store with its generation. A release before 7 neither reads nor removes it; the
retention of the next later release removes what one leaves behind.

**Placed generations.** A tool that places a database into the replica while the process is stopped
writes the snapshot into a new generation and then `origin.json`, last, which marks the placement as
complete. Name it by its time alone, after every generation the replica lists, so that 5.x releases list
and restore it too. Whether a generation carries `origin.json`, the module reads from the blobstore,
not from a listing, which can show a new key late. Whether it carries `applied.json`, the module judges
by the listing alone and never reads that key, since it writes the key itself and some blobstores answer
a read late for a key that an earlier read found missing. Before `setup()` rebuilds a missing
file, it lists the replica again, as it does for a seal, while a generation named by its time alone that
sorts after the newest snapshot shows `origin.json` but no `snapshot.db`, and refuses to start when the
listing still shows none; the error names the generation. A generation named with an order key that
holds `origin.json` but no `snapshot.db` is one whose process stopped while it started it, since the
copy of `origin.json` is written first; a start neither waits for it nor restores from it.

When `restoreOnStart` rebuilds the missing file from a generation with `origin.json` and without
`applied.json`, the restore is reported: `replication.checkRestored` answers the start of this boot. The
module acknowledges it with `applied.json`, holding the generation, the `nonce` of `origin.json` (or
`null` when it holds none) and that boot start, so the tool can tell that the process restored exactly
what it placed. It writes it only once the report was acted on, at the end of the first successful
`replication.sync` or seal at teardown that starts after a pipeline run that went through a step adding
`_databaseRestoredAt`, `replication.checkRestored` or `backup.checkRestored`, ended without failure; when
no pipeline of the instance runs such a step, at the end of the first successful sync or seal. Until
then every generation the process starts, by a sync, `replication.snapshot` or the first snapshot at
teardown, carries a copy of `origin.json`, and the acknowledgement writes `applied.json`
into each of them as well as into the placed generation. A start that stops before, with or without
teardown, therefore leaves the restore reported to the next start that restores from the replica, and
the `<file>.restored-at` sidecar hands the acknowledgement to the next start on a persistent disk. A
start that restores a generation whose listing shows `applied.json` does not report the restore again.
Should a copy remain without `applied.json`, or a listing not show it yet, a later start that restores
that generation reports the restore once more and writes its own `applied.json` there, with the same
generation and `nonce`, which renders delivered output once more and changes nothing else; a tool that
looks for its `nonce` finds it in that generation then.

**Generations of unknown origin.** Before it rebuilds a missing file, `setup()` refuses to start when a
generation named by its time alone, without `origin.json`, sorts after the newest generation that is
named with an order key or carries `origin.json`. Only a 5.x release, or another process writing to the
same prefix, writes such a generation after this version has run, and restoring it would start from
data this version never wrote. The error names the generations and both ways on: add an `origin.json`
to the newest of them to start from it, or move them out of `<prefix>gen/` to start from the
generation before them. A replica written only by 5.x releases holds neither kind of generation and
restores its newest generation as before.

**One process per file.** The first thing `setup()` does is take the instance lock on `file`, the
lock `<file>.instance-lock` next to the database, which the operating system holds for the process: before it applies a prepared restore, rebuilds a
missing file or checks a skipped restore. While another process holds the file, `setup()` fails
with `instance-locked`, naming that process's host and PID, and leaves the database, its `-wal`,
`-shm`, `.restore` and `.restored-at` as they are; with `restoreOnStart` it creates no file. The
lock is never part of a snapshot or segment, so a fresh disk that rebuilds the file from the replica
takes a lock of its own. `persistence/sqlite` and `backup/blobstore` on the same file in the same
process share the lock. Teardown gives it up only after the last WAL frames are shipped and the
generation is sealed, and a `setup()` that fails gives it up before boot reports the failure.
`health()` answers `ok: false` with `restartRequired: true` once the lock file was deleted or replaced, or
another instance is recorded as its holder. `allowConcurrentProcesses: true` skips the lock; it has to be set alike on every module that
names the file, otherwise boot fails with `invalid-module-config`. This module is set up before
`persistence/sqlite`, so with the option here and not there the mismatch shows only after this
module has run without a lock, also beside a process that holds one: it may have applied a
prepared restore or rebuilt a missing file, and its teardown after the failed boot ships and seals
a generation. The lock covers one file on one
file system: a process elsewhere that replicates to the same prefix is noticed as described next.

**Opening the database next to a running server.** POSIX drops every lock a process holds on a file as soon as it
closes any descriptor of that file, SQLite's locks included. The module therefore reads the database file and its
`-shm` through one descriptor per file that stays open until the file is deleted
(`openDatabaseFile` of `@michaelthielemann/kestrel-contracts/helpers/database-file`), so another program may open the
database while the server runs. Releases 6.0.0 to 6.1.0 close such descriptors: **do not open the database of such a
server while it runs**, not even read-only. A writing open can delete the `-wal` under it, a read-only one can kill it
with `SIGBUS`. What to do when it happened is in "Opening the database next to a running server" of
`docs/operations.md`.

The module checks on every sync and every second in between that the database file, its `-wal` and its `-shm` are
still the ones it started with, following a symlinked `file`, and holds a descriptor of the `-wal`, which carries no
SQLite locks. Once one of the three was removed or replaced, it logs the error once, holds the database's write lock,
and `persistence/sqlite` refuses every write on the file at once with `TRANSIENT`, and every read too once the database
file itself is gone or replaced. The module then ships what the replica lacks out of the held log into the current
generation and writes `sealed.json`. Until that succeeded, `health()` is `ok: false` without `restartRequired`, in this
module and in the others on the file, since a restart would discard those writes; it tries again, waiting longer each
time, up to a minute. With two instances on one file, the restart is asked for once each has done so. After it,
`health()` asks for the restart. `replication.readStatus` carries the note `wal-lost`, and `sync` and `snapshot` fail
with `TRANSIENT`: the message says what a restart would lose, and `details.reason` is why the last attempt to ship
failed, or `database-lost`. The answer names no file; the log line and the health do.

No start replaces a database file because of this. When another file took the place of the database, the module
renames its `-wal` and `-shm` to `<file>.detached-<time>-wal` and `-shm`, and the next start opens the file that was put
there. At the loss it writes `<file>.lost`, a note for a reader that shipping does not depend on. A clean stop after a
lost log writes that log back into the file and removes the note. A start that finds it opens the database as it is,
logs a warning and carries the note `earlier-loss`, naming the generation that may hold later writes; delete the file to
dismiss it. A file copied over the database in place is not noticed.

Without a snapshot of this process in the replica yet there is nothing to ship into, and `health()` says to copy the
data out. A stop waits for the shipping and has no deadline of its own, so a store that hangs holds the process until the
platform kills it. A check that fails, such as for a missing permission, leaves the note `files-check-failed` and
`ok: true`.

**Another writer.** Only one process may replicate a database to a prefix. A sync lists the
replica when its last successful listing is five minutes old or older, notes another writer and removes
the generations past `retentionSeconds` on that listing, and answers `pruned: 0` in between; a failed
listing fails the sync, and the next sync lists again. Another writer is noticed by the first sync five
minutes after the last listing. A sync with nothing to ship and no listing due does not touch the store, so
while the database is idle an unreachable store shows up at the next due listing.

Two findings are told apart, and a placed restore beside them. Each logs a warning with a `hint`, and `health()`
answers `{ ok: true, note }`; a newer generation is the one noted when there is another key as well:

- **A newer generation**, code `other-writer`. Another process wrote a snapshot after the newest one of this process. A start on
  an empty disk restores the newest generation, so it would not bring back what only this process saved.
  Stop the other process, then run `replication.snapshot` in this one: its generation is then the newest,
  and the note goes away. The daily snapshot does the same. Each newer generation is logged once, also
  when another writer was noted before.
- **Any other key** this process did not write, code `other-writer`: a snapshot that the first listing did not show, or a WAL
  segment shipped after it. What only that process saved is in its generation, until the retention removes
  it, and not in this database. The first such key is logged, and noted until the process restarts. A WAL segment
  counts by the time in its key, so the last frames an older process ships into the generation this one
  restored from are noticed even before the first sync.
- **Either of the two beside a placed restore**, code `restore-elsewhere`. A listing showed `origin.json`, which marks a
  placed restore, in a generation newer than the one this process had then. The other process may run from a restore
  that was placed to replace the data of this one. It may as well be a second one that started from the same restore as
  this process, before that was acknowledged. The replica does not say which one is to go on, so decide that first:
  - If it is the other process, stop this one and take no snapshot in it. A start on an empty disk restores the newest
    generation, so `replication.snapshot` here, or the daily snapshot, takes the place of the restore. When this process
    has written a snapshot since, run `replication.snapshot` in the other one.
  - If it is this process, stop the other one, then run `replication.snapshot` here.

  What the stopped process saved stays in its generation, restorable by its name while the retention keeps it. The
  process remembers that it saw `origin.json` until it ends. After a restart only the listings count again: once
  a snapshot of this process is newer than every generation with `origin.json`, the code is `other-writer`.

The first listing is the one `setup()` made to rebuild a missing file, or else the one of the process's first
sync. A generation placed by a tool (named by its time alone, with `origin.json`) is not a finding by itself: the next
start is meant to restore it. Health stays ok on purpose: a failing readiness probe gets the process
restarted, and the restart would restore from the other process's generation. This is
detection, not a lock: it relies on clocks within seconds of each other and on listings that show new
keys, and nothing keeps a second process from writing.

**Before a snapshot by hand.** A start on an empty disk restores the newest generation, so a snapshot of this process
takes the place of a newer one that was there. `newerGeneration` in the answer of `replication.readStatus` says which one
that is, chosen by the code that chooses for the start, so ask before `replication.snapshot` while it names one:

| `newerGeneration` | Meaning |
|---|---|
| `{ replicaChecked: true, listedAt, generation, at, origin }` | A start takes `generation`, and after a snapshot of this process no longer does. `at` is the last change the listing shows of it, or when it was placed. `origin` is `placed-restore` for a restore a tool placed that no process has started a generation after, else `other-process`, whether that one still runs or has ended. |
| `{ replicaChecked: true, listedAt, generation: null }` | A start takes the newest generation of this process, so a snapshot changes nothing about whose data it restores. The note `other-writer` or `restore-elsewhere` can still stand then. |
| `{ replicaChecked: false, reason }` | Unknown, which is not the same as `null`: `listing-failed`, `listing-slow` (no answer within three seconds) or `local-start`, which does not read the replica. |

Times are epoch milliseconds. `reason` and `origin` can gain values in a minor release: treat a `reason` you do not know as
unknown, and an `origin` you do not know as data that is not from this process.

The listing behind the answer is at most one minute old, `listedAt` says when it was made, so a generation written or placed
since then can be missing. A sync, a snapshot and `replication.listPoints` leave their listing for it. When none is recent
enough the read makes one, at most one a minute however often the status is read, also after one that failed or did not end.
A snapshot of this process counts once the store has acknowledged its upload.

So that nothing goes unseen in that minute, pass what the status said to `replication.snapshot`, as
`expectedNewerGeneration` in the body or as an option of `snapshot()`: the name in `generation`, or `null` when that was
`null` or unknown. The snapshot lists the replica before it writes, as every snapshot does. When that listing shows another
newer generation than the named one, it answers 409 `NEWER_GENERATION` with `generation`, `at` and `origin` of that one in
`details`, and writes nothing: ask with those, and pass that name to go ahead. When the named one is gone and nothing is
newer, the snapshot is taken. Without `expectedNewerGeneration` it is taken whatever the listing shows. A generation uploaded
between that listing and the end of the upload is still not seen.

While `generation` in the status is `null`, this process has not synced since its start, and there is no need to ask: its
first sync writes a snapshot over any newer generation anyway. Until then the generation a start rebuilt the file from counts
as its own; after a start on a file that was there, the newest one is named as `other-process`, also when an earlier run of
the same app wrote it.

The answer names the newest generation that is not from this process, which a start chooses, also when that start is
then refused: because its snapshot is damaged, has no checksum, is stamped in the future or, beside `origin.json`, is
missing, or because it is named by its time alone without `origin.json`, which is named as `other-process`. While
neither `abandoned.json` can be written nor the snapshot removed after a failed upload of this process, a start takes
that snapshot instead.

**After the other process has ended.** When the newer generation carries `sealed.json`, its process has ended in
order, and this one is the only writer left. When the next listing, five minutes later, still shows that generation as the newest, the sync
writes a snapshot of this process over it, logs a warning that names both, and the note goes away. That
covers the instance of a failed rolling deployment and a start on a copy of the data. The other generation
stays until the retention removes it and can be restored by its name with `kestrel restore --generation <name>`.
Right before that snapshot the sync lists the replica once more, so a restore placed before that listing is not written over. It
costs one read, one more listing and three writes, once per such generation; a sync without a snapshot makes no additional
call. A failed snapshot fails that sync and is tried again with the next listing. Nothing is written

- over a generation without `sealed.json`: its process still runs or crashed. A running process that saves
  nothing looks the same in the store, and two running processes would outbid each other with every listing;
- while the listing shows `origin.json` in a generation newer than the one of this process: a restore was placed;
- by a process that is stopping, has sealed its own generation, lost its database files or cannot write its
  write-ahead log back.

The new generation carries `supersedes.json`, and so does every later one of the same process while the retention
keeps the other generation, for one write each. The file names one generation: when the process writes over another
one meanwhile, later generations name only that newer one, although the first is still kept.

A snapshot that `snapshotSeconds` or `replication.snapshot` calls for does not wait for the second listing, nor for a
placed restore, which is then no longer the newest generation and not used by a start on an empty disk. When it goes
over a sealed generation, it logs the same warning and leaves the same file, for one more read and one more write. When it cannot read `sealed.json`, `sealedAt` in the file is `null`.

A start that rebuilds a missing database from a generation with the file logs a warning and
carries the note `superseded-generation` until the next start, with the fields `generation`, `supersededGeneration`,
`sealedAt` and `keptUntil`: what the ended process saved is in the other generation and not in this database.
The started process does not pass the file on, so a restart of the process that wrote it ends the report as well.

**Limits.** Two processes on one replica stay unsupported. The process that is still running wins: when the wanted
app is stopped for longer than two listings while a second server with the same configuration runs, the next
start of the wanted app on an empty disk restores the data of that server. Without the rule above it does so
from the next daily snapshot of that server on. Between the end of the other process and the snapshot over it pass up
to ten minutes, in which a start on an empty disk still restores the other generation, and a restore to a time
in between picks it as well, unless the restore names the generation.

Two snapshots over a generation of another process leave neither the warning nor the file, so a later start on an
empty disk does not say that the other generation exists:

- the first one of a process that is restarted on its own disk within those ten minutes. It takes that snapshot
  at its first sync and does not know which of the listed generations come from the process before it;
- one over a generation without `sealed.json` at that time, because its process crashed or still runs. The note
  `other-writer` or `restore-elsewhere` and its warning in the log of this process are then the only report.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-replication-sqlite` – module `replication/sqlite`: provides no contract; requires `blobstore@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `file` | string | yes | – |
| `prefix` | string | no | `"replica/"` |
| `checkpointBytes` | integer | no | `4194304` |
| `checkpointSeconds` | integer | no | `300` |
| `snapshotSeconds` | integer | no | `86400` |
| `retentionSeconds` | integer | no | `172800` |
| `restoreOnStart` | boolean | no | `true` |
| `databaseSizeNoteBytes` | integer | no | – |
| `siteId` | string | yes | – |
| `allowConcurrentProcesses` | boolean | no | `false` |
| `requireSignatures` | boolean | no | `true` |
| `signingKey` | string | no | *(secret)* |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `replication.checkRestored` | When the latest restore of the file was a prepared restore, a restore of a missing file from a periodic backup or a rebuild of a missing file from a generation placed with origin.json, by this module or another one (adds `_databaseRestoredAt`, the start of the boot that wrote it or null, to the result) | – | `result._databaseRestoredAt` | – | { _databaseRestoredAt: number \| null, … } | – | – | no |
| `replication.sync` | Ship new WAL frames, checkpoint, snapshot and prune when due | – | `result` | – | { generation: string, shippedBytes: number, frames: number, checkpointed: boolean, pruned: number, … } | – | – | no |
| `replication.snapshot` | Start a new generation with a full snapshot | – | `result` | { expectedNewerGeneration?: string \| null, … } | { generation: string, bytes: number, … } | 409 the replica holds a newer generation than the one expectedNewerGeneration names (`NEWER_GENERATION`, `details` with its `generation`, `at` and `origin`); nothing was written | – | no |
| `replication.listPoints` | Restore points (snapshots and WAL segments) | – | `result` | – | object[] | – | – | no |
| `replication.readStatus` | Replication status; `note` carries the same hint as the module health, null when there is none; `notes` lists the same hints one by one, each with a stable code and the facts of its text as fields | – | `result` | – | { generation: string \| null, lineage: number, shippedFrames: number, lastSyncAt: number \| null, lastSnapshotAt: number \| null, lastCheckpointAt: number \| null, walBytes: number, segmentsSinceSnapshot: number, pendingRestore: string \| null, newerGeneration: object, note: string \| null, notes: object[], … } | – | – | no |
| `replication.prepareRestore` | Rebuild the database at a point in time next to the live file; applied on the next start on the same disk, lost on an ephemeral disk | – | `result` | { generation?: string, at?: number \| string } | { generation: string, at: number, file: string, restartRequired: true, … } | 400 invalid "at" value; 404 no snapshot before the requested point; 409 a snapshot or segment has no checksum, does not match it or, with signingKey, carries no valid signature | – | no |

Pipelines in `examples/minimal` using these steps:

- **replicate** (cron * * * * *): **`replication.sync`**
- **replicationPoints** (GET /admin/replication/points): `authn.requireUser` → `authz.requireRole` → `authz.require:system.manage` → **`replication.listPoints`**
- **replicationRestore** (POST /admin/replication/restore): `authn.requireUser` → `authz.requireRole` → `authz.require:system.manage` → `authn.requireRecentAuth:300` → **`replication.prepareRestore`**
- **replicationSnapshot** (POST /admin/replication/snapshot): `authn.requireUser` → `authz.requireRole` → `authz.require:system.manage` → **`replication.snapshot`**
- **replicationStatus** (GET /admin/replication/status): `authn.requireUser` → `authz.requireRole` → `authz.require:system.manage` → **`replication.readStatus`**

<!-- kestrel-docs:end -->

## Blob areas

`blobAreas(config)` names the parts of the blob store the module writes, each with what its files are to a backup. A
host collects them in `blobAreas` of its `ops` hook, so `kestrel backup`, `restore` and `update` know them without an
entry in `kestrel.environments.json`. It reads only the settings that place files,
so it also answers for a configuration that lacks a value only the server has.

| Prefix | Role | Files |
|---|---|---|
| `prefix` | `replica` | the generations of the database and `replica.json`; every file that begins with the prefix, also when it does not end with `/` |
