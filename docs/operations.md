# Operations

How to read the log of a deployed Kestrel instance, and how to back it up, restore and update it with
`@michaelthielemann/kestrel-ops`. The tool
works on an app that keeps its SQLite database in a `replication-sqlite` replica and its media in an
S3-compatible bucket, with exactly one instance. It reaches the bucket with its own credentials and the app
through a target: `local` for a process on the same machine, or a target package such as
`@michaelthielemann/kestrel-target-cloudfoundry` for an app on a Cloud Foundry platform.

```
pnpm add -D @michaelthielemann/kestrel-ops @michaelthielemann/kestrel-target-cloudfoundry
```

Every environment is described in `kestrel.environments.json` in the project root: its target, the bucket the app
writes to, the backup location and, for updates, an `update` block. The file holds no secret
values, only where they come from. Which parts of the bucket hold the database, the uploads and the public site comes from
the modules of the project ([where the files are](../packages/ops/README.md#where-the-files-are)). The kestrel-ops README documents the file, each option of `status`, `backup`
and `restore`, and the questions they ask.

## Log lines

A server writes one JSON object per line, `warn` and `error` to stderr and the rest to stdout
([configuration](configuration.md#logging)). `message` says what failed and to what; the cause and the fix stand under
fixed keys, so a person reads the line and a collector filters it:

```
{"time":"…","level":"error","message":"pipeline \"uploadMedia\" step \"media.store\" failed with TRANSIENT","runId":"ff344962-…","requestId":"req-7","pipeline":"uploadMedia","step":"media.store","error":"media: could not store the file","cause":"store/disk: could not write: ENOSPC: no space left on device, write","code":"TRANSIENT","reason":"storage-full","hint":"free space on the volume of root","stack":"Error: ENOSPC: …"}
```

| Key | Value | On |
|---|---|---|
| `time`, `level`, `message` | The time, the level, what happened. Data a module passes under one of these names stands under `data.time`, `data.level`, `data.message` | every line |
| `runId` | The run; `X-Kestrel-Run-Id` of the answer | every line the core writes about a run |
| `requestId` | The request the run goes back to: a valid `X-Request-Id`, handed on to the runs its events start | every line of such a run |
| `parentRunId` | The run that started this one | every line of such a run |
| `pipeline`, `step` | Where it failed | a failure in a run |
| `trigger` | `cron <expression>` or `event <name>`; absent for a request | a failure in such a run |
| `module` | The module | a failed boot, `quiesce`, `health` or `teardown` |
| `error` | The text of the failure, or of what was thrown; of a thrown value that is no `Error` only the type, `message` and `code` | a failure of status 500 or above, everything thrown, and a refused cron run |
| `cause` | The texts of its causes, the outer one first | a failure with a cause |
| `code` | The code of the failure (`INTERNAL` for a throw), or the [boot error code](configuration.md#error-codes) | a failure |
| `reason` | The cause as a fixed word, the `details.reason` of the answer; on an `http` line why the request was refused, on `boot failed` the text | when known |
| `hint` | What to do | when known |
| `stack` | The stacks, joined with `caused by:` | when an `Error` was caught |

A line that cannot be written, because the log collector has closed the pipe or the volume is full, is lost, and the
server goes on ([configuration](configuration.md#logging)). A log that stopped says nothing about the site: ask its
health path.

A line holds about 64 000 characters. `… (<n> more characters)` ends a text that was cut, and `[cut]` stands where
further members were left out. The ids of the run, `id`, `event` and the keys of the failure are kept before the rest.

A failure in a run leaves one line, an `error` from status 500. Below, the caller has the answer, so there is a `warn`
line only when the failure has a cause or a hint or rolls an atomic group back, and it leaves `error` out, since that
text may repeat what the caller sent. A second line follows when a second thing went wrong or nobody has the answer: an
atomic group that ran out of time or could not be rolled back has a line of its own beside that of its step, and a cron
run that was refused has the `error` line `cron "…" pipeline "…" ended with <status>` as well. A refused event run has
the line `event "…" pipeline "…" ended with <status>` from `events-direct`; `events-queue` adds a line to every failed
event run, with its `runId`, that says whether the event is retried, superseded by a newer one or a dead letter. Both
leave `error` out for a refused run.
To follow an error id an editor reads out, search for it in `requestId` and `runId`; the first also finds the runs that
events of the request started later.

## The grace period of a shutdown

On `SIGTERM` the server waits up to `shutdownTimeoutMs` (default 30000) for runs and connections and then tears the
modules down, which is when `replication-sqlite` uploads what is not in the replica yet. Cloud Foundry kills the process
10 s after `SIGTERM` by default, so set `shutdownTimeoutMs` to a value such as 5000 in `kestrel.config.ts` there. A
process killed before the teardown ended has not sealed its replica. See
[configuration](configuration.md#top-level) for what has to fit into the grace period.

A start that fails after the boot, such as on a port in use, tears the modules down too. With `replication-sqlite`, one
that had written something, such as a migration, uploads a full snapshot of the database then, so a platform that
restarts the app in a loop uploads one per try until the cause is fixed.

## Work a storage failure interrupted

A full disk, a folder without write permission or a refused S3 key ends a call with 503 `TRANSIENT`, `retryable: false`
and the cause in `details.reason` ([the fourteen reasons and their fixes](contracts.md#storage-reasons)); the log line of the
failure names the file or object under `cause` and the fix under `hint`. Remove the cause first. The work that waited then goes on as follows, never item by item:

| Work | While the store refuses | After the fix |
|---|---|---|
| Replica (`replication.sync`) | every sync fails, the database goes on | the next sync ships what is missing |
| Snapshot of the replica | each attempt fails, the next ones follow at growing intervals of up to an hour; syncs go on shipping the changes, report the failure and show the note `snapshot-failed`. This holds for the running process only: after a restart nothing is shipped before the first snapshot is stored, and every sync uploads the whole database, so do not restart the app while the note stands | by itself with the next attempt, whose time the note names, or at once with `replication.snapshot` |
| Write-ahead log of the database beside a replica | the disk of the database refuses to take it back: it grows with every write, syncs go on shipping, snapshots pause, and the replication shows the note `write-back-failed` | by itself with the next sync, within a minute between syncs |
| Backup (`backup.run`) | every run fails, the last backup stays | the next run writes a new backup |
| Image sizes (`images.resume`) | the job stops after a second picture is refused, no attempt is counted, the job names the reason | the next `images.resume` goes on at the first of the two |
| Pages waiting for a re-render | repeated after `dependencies.backoffSeconds`, up to `dependencies.maxAttempts` times | by itself while attempts are left, otherwise one `delivery.retryStale` |
| Files of pages taken offline or moved | the page stays online and its publish status says so; repeated like a re-render, then by every recovery pass | by itself with the next recovery pass, or at once with `delivery.retryStale` |
| Sitemap, `llms.txt`, search index and data files, `render: "background"` | repeated after `dependencies.backoffSeconds` without a limit; `delivery.readStaleStatus` has `error` and `reason` | by itself |
| Events of `events-queue`, and with them the re-renders and index files of `render: "events"` | repeated up to `maxAttempts` times, then dead | by itself while attempts are left, otherwise one `events.retryDead:all` |
| Import | an entry that met the failure is `failed` with its reason, the others run | one `transfer.retry` of the job |
| Export of `transfer` | the export is `failed` | start it again |
| Public copies (`media.syncPublic`, `images.syncPublic`) | the run stops after a second item is refused | run it again |
| A request, such as an upload | answered with 503 and without `Retry-After` | send it again |

When the store refuses a single picture and takes the next one, for example because one folder belongs to another user, the
runs go on: a sync job counts the picture under `failed` and names it in the log, and `images.resume` tries it again until
`maxAttempts` is reached; a run for the public copies counts it under `missing`. After the fix, `images.generate` renders a
picture that gave up, and the next run writes a missing copy.

A save that failed with `commit failed` and the reason `storage-io-failed` is not stored, but SQLite can bring it back when
the process crashes before the next save that works. After a crash, check the entry before you repeat such a save.

A failure with `retryable: true` (the store is busy or unreachable, or a temporary key has expired) needs nothing of this:
the same work is repeated as it is.

`lastSyncAt` of `replication.readStatus` says up to when the replica holds every change, no more: it goes on while the
write-ahead log cannot be written back and while the store takes no snapshot. An alert on `lastSyncAt` therefore reads
`notes` as well, `sync-behind` for a replica that lacks changes, `write-back-failed` for a disk that needs space and
`snapshot-failed` for a store that does not take the whole database. Each of the three names the time up to which
the replica is complete, which is what a start on an empty disk goes back to.

## Backups and restore

```
kestrel backup create --env prod             # database from the replica, originals, public output; verified
kestrel backup create --freeze --env prod    # the same with the app stopped for the copy
kestrel backup list --env prod
kestrel restore --backup <id> --env prod     # after a backup of the state it replaces
kestrel restore --at 2026-11-27T14:59:00Z --env prod   # the database as the replica held it then
kestrel restore --to local ./copy --latest   # the newest replica generation into a local directory
```

A backup holds the database rebuilt from the replica, every original the media rows reference and the keys of the
delivery prefix; it is verified from what the backup location holds before the command ends. A restore verifies the
backup again, downloads its database and checks that the replica of the running app can be rebuilt, stops the app,
shows what it would drop and bring back, promotes the backup's database as a new replica generation, copies back
changed originals, sets the delivery prefix to the backup's and starts the app. Once the app is ready, it waits up to
`update.syncWindowSeconds` (120 s) for the `applied.json` the app's replication writes into the promoted generation at
its first successful `replication.sync`, and reports `applied` or `unconfirmed`; raise the window when the app's sync
runs less often than once a minute or its first boot run takes long. Schedule `backup create --kind scheduled` and
`backup prune` in the pipeline. `backup create --freeze` rebuilds the newest generation of the replica before it stops
the app too, and refuses with `nothing was stopped or changed` when that fails: take a new snapshot of the running app
with `replication.snapshot`, then run it again. When it stopped the app, asked `unsealed-stop`, got no answer and could
not start the app again, a second `backup create --freeze` or a `restore` finds the app stopped and asks nothing: it
takes a seal of an earlier stop for that of the app, so its backup reads `sealed` although it lacks what the app had
saved since its last start. Only the output of the first command names that.

A restore takes back only a backup of the Kestrel major the environment runs. Before it stops the app it compares
the major that wrote the backup (from the versions its manifest records) with the running one: the one the newest
deploy run of the update journal left running, or, without one, the one the target reports. A backup of another
major stops the restore with exit 1 unless the answer `other-major` accepts it, which `--yes` never gives. To go
back to the release before an upgrade, run `kestrel update rollback`, which brings back the cutover state together
with the previous release. A 6.x release started by hand on a database that 7.0 converted takes entries for missing in the
default language (see [upgrading.md](upgrading.md#an-emptied-text-is-stored-as-null)); without `kestrel update`, place the
backup from before the update first. When neither the journal nor the target
tells the running major, or the backup names none, the restore warns and goes on. It also compares the secret
variables of the app with the fingerprints the backup recorded; a differing key the host names in
`storedDataSecretEnvNames` stops the restore unless the answer `secrets-changed` accepts it, which `--yes` never gives. `kestrel status`, `backup create`, `backup prune` and `restore` load the project's host plugin for that list and for the places of the files. `backup create` exits 2 when the plugin is refused or fails, and names one that is outdated (built for another kestrel) and goes on. The others go on in each of these cases with the prefixes of `kestrel.environments.json` and name the reason; `restore --backup` then asks `secrets-changed` for every differing key, because it cannot tell which one the stored data depends on. `backup list` and `backup verify` load no host plugin. A cutover backup records the
versions the run started from; any other backup records those of the project the command runs from and those the
target reports, which for the Cloud Foundry target are the packages installed in its `dir`. The check therefore
reads the right major only for backups taken from a checkout of the deployed release: a `backup create` run from a
checkout of the new release against the old one is labelled with the new major.

The backups are the restore points of an app on an ephemeral disk, such as Cloud Foundry, where every restart
starts a new instance with an empty disk. The app's own restore steps, `replication.prepareRestore` (restore to a
point in time from the replica) and `backup.restore` of `backup-blobstore`, only stage a file next to the
database for the next start on the same disk. A new instance never sees that file: it rebuilds the database from
the newest replica generation or the latest backup, so the app comes back with its current data and the staged restore has no
effect. There, `kestrel restore --backup <id>` and `kestrel restore --at <time>` are the ways back to an earlier
state. A stop takes the disk away as well: when the replica cannot be rebuilt, the running app holds the only current
database. Both restores check that before the stop and ask `unreadable-current`; without the answer the app keeps running.
Take a new snapshot with `replication.snapshot` first, so that the current state can be backed up and restored.

`kestrel restore --at <time>` rebuilds the database the replica held at that time and restores it like a backup. It
rebuilds and checks that state while the app runs, so a damaged replica ends the command with `nothing was stopped or
changed`, and the app goes on. Then it stops the app, shows what it would drop, writes a `pre-restore` backup,
promotes the database and starts the app; `kestrel restore --generation <name>` does the same with a whole replica
generation. It reaches back as far as the replica keeps generations, `retentionSeconds` of `replication-sqlite` (48
hours by default; raise it to reach further). The time is compared with the segment times the app stamps by its own
clock, in whole seconds. It takes the whole database back and discards everything written since, on every collection.
It changes neither originals nor the delivery prefix, and says so before it asks: outputs of documents created or
moved after the time stay online until they are removed, since the app renders again only the outputs its restored
database knows, and an original deleted for good after the time stays missing. A backup holds both, so for a point
older than the replica reaches, or to bring back originals and public output as well, the newest backup before the
damage is the way back. Schedule `backup create --kind scheduled` at least as often as the work you can afford to
lose, for example every hour, and keep enough of them with `backups.retention.scheduled`. A backup holds the whole
database, so data deleted in the app stays in the backups taken before; set `backups.retention.maxAgeDays` to the age
after which `backup prune` removes a backup whatever the counts say (the newest verified backup a restore can use
always stays). `backup prune` also removes the journals and lock trails of finished runs other than updates after
`backups.retention.runDays`, or `maxAgeDays` when that is not set, or 90 days, unless a remaining backup, a pin or a
placement still needs them. On a persistent disk the app's restore steps take effect at its next start.

That start checks the prepared file before it moves anything: it has to pass SQLite's `quick_check` and hold a
table. A file that fails is renamed to `<file>.restore-rejected-<time>`, the app starts on the database it had,
logs an error and shows a note in its health; with no database to start on, the start is refused with the name
of the file, until you replace or remove it. The health note goes away with the next start. The database a restore replaces is kept as
`<file>.previous-<time>`, with its `-wal` file where it had one, beside the target of the link when `<file>` is a
symbolic link; the log names it. To go back, stop the app, move `<file>`, `<file>-wal` and `<file>-shm` away and
rename the previous file to `<file>` and its `-wal` to `<file>-wal`. The newest three previous and three rejected
files are kept and every removal is logged. Before you try several restores one after the other, copy the original
database away, or it is removed by the fourth. Allow for up to four times the size of the database next to it, plus the prepared file while
it waits. You may delete them by hand, a database together with its `-wal`.

With `backup-blobstore` and `replication-sqlite` on the same file, list `replication-sqlite` before
`backup-blobstore` in `kestrel.config.modules`: after a lost disk the replica, which is usually newer than the
backup, then comes first. This order needs a filled replica: with an empty one, `replication-sqlite` creates an
empty database and `backup-blobstore` refuses the start, and on a persistent disk the next start runs on that empty
database. For the first start with an empty replica, list `backup-blobstore` first for one start (or restore the
database once yourself), let a sync fill the replica, then list `replication-sqlite` first. After a refused start,
move `<file>`, `<file>-wal` and `<file>-shm` away before that. In the other order every start warns while both have
`restoreOnStart` on, and a start that does fill a missing file from the backup although the replica holds data logs
an error and shows a health note.

Whichever of the two modules is set up first applies what `backup.restore` and `replication.prepareRestore` staged
for this file, before the database is opened, and logs it: a restore of the other module is applied only when its
marker shows that it was staged for this very file (`<file>.restore-marker`, `<file>.restore-staged`), so a
`<file>.restore` without one, staged by a release before 7.0 or put there by hand, is applied by
`replication-sqlite` alone. With both prepared, the one of `replication-sqlite` is applied and
`<file>.restore-pending` is renamed to `<file>.restore-superseded-<time>`, which the log and a health note name and
which is not removed; when the other file fails its check, the one of `backup-blobstore` is applied. Where something
else in the process already has the database open, nothing is applied, and the log and a health note say how to
discard the waiting restore; with no database, the start is refused. `backup.restore` answers `appliedOnRestart:
false` while a restore of `replication-sqlite` waits. A module that applies a restore the other one staged, also a
module that has been removed from the config since, logs a warning and shows a health note naming the
`<file>.previous-<time>` that keeps the replaced database.

A backup from the replica is only as current as the replica. When the sync of a running app stands still, for example
because a bucket policy refuses writes below the replica prefix, uploads and publishes keep working and every
scheduled backup is verified, but it holds the state of the last successful sync, and a restart loses what came after.
A running app writes a snapshot into a new generation at least every 24 hours by default. A newest generation older
than that needs a look at the server's own status. With the note `sync-behind`, with a `lastSyncAt` that is old or
null, or when the server does not answer, the sync stands still. With the note `write-back-failed` the disk of the
database takes no write, mostly because it is full, and snapshots pause: the replica is complete up to the time the
note names, and a start on an empty disk loses the rest. With the note `snapshot-failed` the store does not take the
snapshot: the replica is complete as long as `lastSyncAt` goes on. Do not restart the app to clear that note: the new
process ships nothing before its first snapshot is stored, and a start on an empty disk then loses everything saved
since the restart. Remove the cause first; when the fix needs a restart, such as a new access key, restart after it. The note `lock-lost` hides these three, and a server before 7.0
shows them without these codes, if at all, so there `lastSyncAt` and the log tell. Only with a `lastSyncAt` of the last
minutes and none of these notes is `snapshotSeconds` longer, or does the environments file name another replica prefix.

Set `app.replicaMaxAgeHours` in `kestrel.environments.json` to 26 (more when the app's `snapshotSeconds` is longer
than 24 hours): `kestrel status` then ends with exit 1 and names the generation and its age, and `kestrel backup
create` writes and verifies the backup, warns and ends with exit 1, so a monitored `status` or the scheduled backup
job fails visibly. Without the field both commands warn and end with exit 0. Set `backups.maxAgeHours` to the interval
of the backup schedule plus a margin to have `status` report a newest verified backup that is older, which a backup
job that no longer runs does not show by itself. The README of kestrel-ops lists what else makes `status` end with
exit 1. For the daily cases, see the [runbook](runbook.md).

### A start that refuses a gap in the replica

An app on an empty disk rebuilds its database from the newest replica generation. When that generation has no
`sealed.json` and its listing still lacks a WAL segment below a later one after ten listings, half a second apart,
the start refuses instead of applying the segments after the gap, which would build a state that never existed.
The static site stays online; the app does not start. To get it running again:

1. Read the start's error. It names the generation, the missing segment numbers and one command, such as
   `kestrel restore --at 2026-11-27T14:59:00.000Z`, whose time is that of the last segment before the gap.
2. When the blobstore only listed new keys late, a restart is enough: the start lists again and restores the
   whole generation.
3. Otherwise run that command with `--env <name>`. It warns that the restored state ends at the segment before
   the gap, asks for `unreadable-current`, since the current replica cannot be rebuilt for the loss report, and
   for `access-changes` in a `production` environment, writes a `pre-restore` backup, promotes the rebuilt
   database as the newest generation and starts the app, which restores from it.
4. Everything committed after the last segment before the gap is lost; the `pre-restore` backup keeps the
   originals and the delivery keys of the moment.

### Signed backups and replicas

Every backup of `backup-blobstore` and every snapshot and WAL segment of `replication-sqlite` has a checksum next
to it, which a restore compares before it writes anything. The checksum lies in the same store, so it protects
against a damaged or cut-off upload, not against someone who can write to the store: such a writer replaces an
object together with its checksum. Against that, give both modules the option `signingKey`, a secret of at least
32 characters. With it, every checksum they write also carries an HMAC-SHA-256 of the object's name, SHA-256 and
size under the key, and a restore refuses, with the same error as a damaged object, an object whose checksum
carries no signature or one that does not match the key. Without `signingKey` nothing changes. A signature
proves that a holder of the key wrote the object; it does not prove that the object is the newest one, so a writer
to the store can still put back an older, signed backup or remove objects.

`kestrel-ops` places replica generations for `restore`, `update deploy` and `update rollback` and rebuilds the
database from the replica for its backups. Give it the same key in `app.replicaSigningKey` of
`kestrel.environments.json`, as a credential source like the storage credentials (`{ "env": "<variable>" }` or
`{ "command": [...] }`): it then signs the snapshot it places and rebuilds only generations whose checksums carry a
signature of that key, so a changed replica cannot reach a backup that a later restore would sign again. Without
it, a placed generation is refused by an app that requires signatures.

`kestrel-ops` leaves `<prefix>replica.json`, which names the site of the replica, as it is. A backup records its
`siteId`, and `restore` and `update rollback` refuse, before they stop the app, to place it under a marker that names
another site or holds no readable one; this keeps a backup of one site out of another site's replica. A replica without
the file, and a backup that records no site, proceed with a line saying so. The check does not protect an environment
block that points at the wrong replica as a whole, since `update deploy` and `update rollback` back up and place the
same replica. After a deliberate move of the site, replace the file with `{ "siteId": "<new value>" }`.

`kestrel-ops` signs what it places, whatever it came from: for `restore --backup` and `update rollback` that is
the database of a backup in its own backup location, whose checksums carry no signature. The signature of a placed
generation is therefore only as trustworthy as the backup location: keep it out of reach of the app's credentials
(an explicit deny, which `kestrel status` checks as `protected from the app`) and of anyone who may write to the
replica but should not be able to restore.

Distribute the key like the other secrets of the app: as an environment variable or service binding that
`kestrel.config.ts` reads, never in a committed file, and to `kestrel-ops` through the
credential source of the pipeline that runs it. The app and `kestrel-ops` need the same key for the replica;
`backup-blobstore` can have its own. Keep a copy of the key outside the store: without it, the signed backups and
generations can only be restored with `requireSignatures: false`.

To introduce a key, or to replace one:

1. Remove `app.replicaSigningKey` from `kestrel.environments.json`, if it is set: `kestrel-ops` has no counterpart
   of `requireSignatures` and refuses every generation not signed with the key it holds. Without the field it
   checks only the SHA-256 and places unsigned generations. An app that still holds the old key refuses those
   until step 2 is deployed, so run no command that places a generation (`restore`, `update rollback`) between
   steps 1 and 2.
2. Set `signingKey` to the new key and `requireSignatures: false` in both modules, and deploy. A start that
   restores from a replica or backup written before then restores it once its SHA-256 matches and logs a warning;
   from then on every object written is signed with the new key.
3. Wait until the app has written a new replica generation (every start writes one, `replication.snapshot` too)
   and `backup.run` has written a new backup. Then set `app.replicaSigningKey` to the new key. From then on
   `kestrel-ops` refuses to rebuild the generations written before step 2, so `restore --at` reaches back only to
   the first generation signed with the new key.
4. Remove `requireSignatures: false` and deploy again. Older backup versions and generations written before step 2
   are now refused; they age out with `versions` and `retentionSeconds`.

While `requireSignatures` is `false`, a changed object passes as long as its checksum matches, so keep that step
short. After a key is exposed, replace it the same way and treat the objects written in the meantime as
untrusted: a holder of the old key could have signed them.

## Opening the database next to a running server

**On releases 6.0.0 to 6.1.0, do not open the database of a running server.** Not with `sqlite3`, with or without
`-readonly`, not with a script or a backup tool. Such a server drops its own locks on the files:

- A program that opens the database for writing and closes it again, which plain `sqlite3` does even for a `.backup` or
  a `SELECT`, can delete the `-wal` the server writes to. Health stays ok, syncs succeed and ship nothing until the next
  snapshot, which fails, and what the server writes is lost without a message.
- A program that opens it read-only, `sqlite3 -readonly` included, rebuilds the `-shm` the server has mapped, and the
  server dies with `SIGBUS` while it writes.

It takes a server that has read its own `-shm` once since it started, which happens after about 8 MiB of writes between
two syncs, or a snapshot or a start with a `-wal` of 4 MiB or more. Back a running server up with a replication
snapshot (`replication.snapshot`), and copy its files only once it is stopped.

**From 7.0 on** the database of a running server may be read from the same machine, as long as the program uses SQLite
to do it: `sqlite3 <db> ".backup <copy>"`, also with `-readonly`, or `kestrel check --db <db>`, which works on a copy
of the files. The instance lock refuses a second server on the file and `kestrel user`, unless
`allowConcurrentProcesses` is set; it does not see `sqlite3`, scripts or backup tools. Do not write to the database,
and never delete, move or replace `<db>`, `<db>-wal` or `<db>-shm` while the server runs.

### From 7.0 on: the server reports `wal-lost`

A server reports `wal-lost` when `<db>`, `<db>-wal` or `<db>-shm` was removed or replaced under it. It refuses writes
at once, and reads too when `<db>` itself is gone or replaced. It ships the writes the replica lacks out of the log it
holds open and seals the generation. No start replaces a database file because of this.

It does not notice a file copied over the database, such as `cp backup.db <db>`: the file stays the same file, so the
server writes its log into content it does not belong to, and the database is corrupt. Stop the server before any such
copy.

- **Health asks for a restart** (`restartRequired`): everything the server wrote is in the replica. Restart. On a disk
  that goes with the container the start restores the sealed generation.
- **Health is not ok and asks for no restart:** writes are still only in this process. The reason names the last failed
  attempt, such as an unreachable store. Do not restart, redeploy, scale or kill the process; repair the cause and wait,
  the server tries again, waiting longer each time, up to a minute. When shipping cannot succeed, or the reason says
  "This cannot be shipped", copy the data out with the steps under "Rescue a server whose log is deleted" and then stop
  the server. After the database file itself was replaced, that script exits with 2, since the log was renamed, not
  deleted. Copy by hand instead: in the list find the entry shown as `<db> (deleted)` and use its number as `<n>`.

  ```sh
  ls -l /proc/<pid>/fd
  cat /proc/<pid>/fd/<n> > rescue.db
  cat <db>.detached-<time>-wal > rescue.db-wal
  ```

  Check the pair as in step 3 of the rescue. The detached log alone is not enough: it holds only what was not yet
  copied into the old database file, which now exists only as that open descriptor.
- **Another file is at `<db>`.** The server moves its own log to `<db>.detached-<time>-wal` and leaves your file alone:
  the next start opens it. The health report names the sealed generation and the moved log. To return to the state the
  server had, call `replication.prepareRestore` with that generation and restart. If the store was unreachable and the
  server was stopped before it could ship, keep `<db>.detached-*-wal`: it holds what was not shipped. Kestrel never
  removes these files.

**The note `<db>.lost`.** The server writes it at the loss. A clean stop after a lost log writes that log back into the
database file and removes the note. If a start finds the note, because the server was killed, the file was replaced or
the log could not be written back, it opens the database as it is, logs a warning and carries the health note
`earlier-loss`, with health ok. The note names the generation that may hold later writes. To compare, call
`replication.prepareRestore` with that generation, which writes `<db>.restore`. **Any next start applies that file, a
start after a crash included, and applying it drops everything written since the loss.** Look at the file at once, then
restart to put it in place of the database, or delete it to keep the database. Once it was applied, or a missing
database was rebuilt from the replica, the start removes the note. The retention of the replica removes the generation
after `retentionSeconds`, so decide before then. Delete `<db>.lost` to dismiss the note.

A program that wrote to the database after the files were removed wrote into files of its own. Where a clean stop
writes the server's log back over the database file, or a restore takes its place, the outsider's rows are overwritten
without a message. Take them out of `<db>` before the stop if you need them.

A stop waits for the shipping. It has no deadline of its own, so a store that hangs holds the process until the
platform kills it, which loses what was not shipped. A server killed within the second before it notices that another
file is at `<db>` leaves its log beside that file: delete `<db>-wal` and `<db>-shm` before the next start when you know
that you replaced the file.

### Is a server affected

On the server, as the user it runs as or as root:

```sh
ls -l /proc/[0-9]*/fd 2>/dev/null | grep -- "-wal"
```

Every line of a healthy server ends in the path of the log, `-> /app/data/kestrel.db-wal`. A line that ends in
`-> /app/data/kestrel.db-wal (deleted)` means the server writes to a log that no other process can reach, and the
replica holds nothing written since.

### Rescue a server whose log is deleted

Do not stop, restart, redeploy or scale the server before you have the copy: where its disk goes with the container,
a stop loses everything written since the log was deleted, a clean one included. Do not open the database with
anything, read-only included. The server still holds both files open, and copying them through `/proc` takes no SQLite lock. These steps are written for 6.0.0 to 6.1.0.

1. Save this as `rescue.sh`. It copies the database first and then the deleted log, and copies both again if SQLite
   started the log over in between.

   ```sh
   #!/bin/sh
   # usage: rescue.sh <pid> <absolute database path> <output directory>
   PID=$1; DB=$2; OUT=$3
   fd() { for f in /proc/$PID/fd/*; do [ "$(readlink "$f")" = "$1" ] && { echo "$f"; return 0; }; done; return 1; }
   MAIN=$(fd "$DB") && WAL=$(fd "$DB-wal (deleted)") || { echo "no deleted write-ahead log held by $PID" >&2; exit 2; }
   mkdir -p "$OUT"
   for attempt in 1 2 3 4 5 6 7 8 9 10; do
     head -c 32 "$WAL" > "$OUT/wal-header"
     cat "$MAIN" > "$OUT/rescue.db"
     cat "$WAL" > "$OUT/rescue.db-wal"
     head -c 32 "$WAL" | cmp -s - "$OUT/wal-header" && { echo "copied at attempt $attempt"; exit 0; }
   done
   echo "the log started over during every attempt; run again" >&2; exit 1
   ```

2. Run it with the PID of the `ls -l /proc/<pid>/fd` line that showed the deleted log. The output directory needs free
   space for the database and the log, on a disk: `/tmp` is often memory.

   ```sh
   sh rescue.sh <pid> /app/data/kestrel.db /app/data/rescue
   ```

3. Copy `rescue.db` and `rescue.db-wal` off the machine, together, and check them there. The first command has to
   print `ok`; it also folds the log into `rescue.db`, which from then on is the whole database. Compare the counts
   with what the application shows.

   ```sh
   sqlite3 rescue.db "PRAGMA integrity_check; PRAGMA wal_checkpoint(TRUNCATE);"
   for t in $(sqlite3 rescue.db "SELECT name FROM sqlite_schema WHERE type = 'table'"); do
     echo "$t $(sqlite3 rescue.db "SELECT count(*) FROM \"$t\"")"
   done
   ```

The server may keep writing while the script runs: the copy holds every row committed before the attempt that
succeeded started. Under heavy writes every attempt can fail; run it again. Rows written after the copy are not in it.
These releases have no switch that stops writes. To lose as little as possible, take the traffic away from the server
at the platform, run the steps again and stop it then; scheduled pipelines keep writing until the stop. Do not freeze
the process with `SIGSTOP`: a health check that gets no answer restarts it and discards its disk.

If a program wrote to the database after the log was deleted, the copy mixes both and `integrity_check` can fail.
Then start from the replica, which is complete up to the deletion.

### Put the rescued database back

**The disk outlives the process.** Stop the server. Move `<db>`, `<db>-wal` and `<db>-shm` aside and delete
`<db>.restore` if it exists, copy the checked `rescue.db` to `<db>`, start, and call `replication.snapshot`.

The same holds before any change to the database of a stopped server, such as setting a password or resetting a
second factor with `kestrel user`: while `<db>.restore` exists, the next start replaces the file and the change with it. Start
the server once first, or delete that file if you do not want what it would restore.

**The disk goes with the container.** Place the database into the replica as a new generation, which the next start
restores (see "Replica layout" in the replication-sqlite README). Stop the app first and keep it stopped until the
three objects are written, `origin.json` last. Name the generation by the current UTC time, `YYYYMMDDTHHMMSSZ`:

```sh
GEN=$(date -u +%Y%m%dT%H%M%SZ)
SUM=$( (sha256sum rescue.db 2>/dev/null || shasum -a 256 rescue.db) | cut -d' ' -f1)
printf '{"sha256":"%s","size":%s}' "$SUM" "$(wc -c < rescue.db | tr -d ' ')" > snapshot.db.sha256
printf '{"kind":"restore","source":"rescue","requestedAt":"%s","nonce":"%s"}' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')" > origin.json
aws s3 cp rescue.db          "s3://<bucket>/<replica prefix>gen/$GEN/snapshot.db"
aws s3 cp snapshot.db.sha256 "s3://<bucket>/<replica prefix>gen/$GEN/snapshot.db.sha256"
aws s3 cp origin.json        "s3://<bucket>/<replica prefix>gen/$GEN/origin.json"
```

Then start the app and check the counts again. Any S3 client does; add the endpoint option your store needs.

From 7.0 on, an app with a `signingKey` refuses this generation, since its checksum carries no signature. Set
`requireSignatures: false` on `replication-sqlite` for that start, call `replication.snapshot`, which writes a signed
generation, and remove the setting again.

## Rendering images in a process of its own

With `isolation: { process: true }` on `images-default`, images are decoded and rendered in child processes, so that
one that runs out of memory or crashes ends alone. The option is off by default; the README of
[images-default](../packages/images-default/README.md#rendering-in-a-process-of-its-own) describes it. Count the memory
of the child processes into the limit of the service or container, since they run in it.

On Linux the kernel ends such a process before the server when the memory of the service runs out. Under systemd the
unit needs one more line for the server to go on then:

```ini
[Service]
OOMPolicy=continue
```

With the default, `OOMPolicy=stop`, systemd stops the whole unit as soon as the kernel has ended one of its processes
for lack of memory, the server included.

Even with that line the kernel can end the server. When it has just ended a render process, the memory of that process
is not free yet, and the server can be the only one left when the next request for memory comes. In 50 test runs with
49-megapixel pictures, limits from 250 to 400 MB and no `memoryLimitMb`, the kernel ended render processes about 190
times and the server once, when two pictures rendered at a time in 300 MB.

Do not plan with it: set `memoryLimitMb` so that the server and `renderConcurrency` + 1 processes of that size fit into
the limit of the service together. A process then ends itself before the kernel has to, which does not depend on
`OOMPolicy`. It looks at its memory every 20 milliseconds, so leave about 60 MB per process for what it takes in
between. With `memoryLimitMb: 150`, the kernel ended nothing in 40 runs of the same pictures, one at a time in 400 MB
and two at a time in 600 MB, while every one of the 36 renders per run went over the limit. In 300 MB with two at a
time, which is less than the rule asks for, it ended render processes in 1 of 20 runs. The server lived in all 60.

How Cloud Foundry and Kubernetes react when the kernel ends a child process inside a container is not measured. Either
may stop the whole container. Try it there with a picture that needs more memory than the container has before you rely
on the option, and set `memoryLimitMb`.

## Taking the data out

A backup is plain objects (`db.sqlite`, the lists `blobs.jsonl`, `site.jsonl`, `stored.jsonl` and `derived.jsonl`, and the
files under `objects/` and `stored/`), and a local copy turns one into files any SQLite tool reads:

```
kestrel backup create --env prod
kestrel restore --to local ./export --backup <id> --with-media --env prod
```

`./export/kestrel.db` is the database, `./export/blobs/<key>` holds every original under the key its media row
names, and the login sessions are removed from the copy unless `--keep-sessions` is given. `--with-media` belongs to
`--backup`; `--latest`, `--at` and `--generation` copy the database only. The public output (the delivery prefix) is
not part of the copy: it comes from the database and the originals. `POST /admin/publish-all/pages` writes the
pages again, and the sync steps of the media and image modules (`media.syncPublic`, `images.syncPublic`) write the
public media and image variant copies.

The format is that of this major, as the modules write it; it is not a separate promise:

- Each collection is one table with `id TEXT PRIMARY KEY`; booleans are `0`/`1` and `json` fields are text
  ([persistence-sqlite](../packages/persistence-sqlite/README.md)).
- A localized field has one column per locale, such as `title__de`
  ([content-default](../packages/content-default/README.md)).
- Timestamps are milliseconds since the epoch ([API](api.md)).
- An internal link inside a field is `kestrel:<type>:<id>`, which a site resolves to a public path
  ([site-default](../packages/site-default/README.md)).
- A media row names its original by `key`, `<prefix><id>/<name>`, and keeps it for good; renaming or moving an item
  never changes it ([media-default](../packages/media-default/README.md)). `POST /admin/media/export` writes every
  medium under a readable layout as well.

The copy holds personal data, among them `authn_users` (password hashes), `audit_entries` (client addresses) and
`mfa_factors` (sealed second-factor secrets). [Personal data](api.md#personal-data) lists where each kind is stored and how it
disappears; treat the copy like the database, or add `--scrub-accounts`, which empties `authn_users`, `mfa_factors`,
`audit_entries` and `events_queue` (pending events included) and clears the account ids in `authn_recoveries` and
`mfa_recoveries` before the file is written (nobody can sign in to such a
copy except through the `bootstrap` user of a local `authn-multi` configuration). The names kept as a snapshot stay in
such a copy: the author names in `revisions_entries` and `actorName`, `scheduledByName` and `byName` in
`workflow_history` and `workflow_schedules`.

## Moving an environment

Prefer building the content in the target environment from the start: nothing has to be moved, and a go-live
only switches the domain. A backup belongs to one environment, since its id carries the environment's name, and
`restore`, also with `--to local`, ends with exit 2 for a backup of another one; there is no restore from one
environment into another.

To move an environment to another bucket or space, keeping its name:

1. `kestrel update status --env <name>` shows no open run. Then `kestrel backup create --env <name>`, and stop the
   app.
2. Copy everything under `storage.prefix` with the same names and keys to the new store: the replica (the
   generations with their `origin.json`), the originals, the public site and every other file (`kestrel status` names the
   places; leave out `app.foreignPrefixes`), and the backup location `backups.prefix` (in `backups.storage` when it has a store of its
   own), which holds the backups and the journal of the update runs. Without it the existing backups are out of
   reach after the move. Keep the same `storage.prefix`; the media rows store the full key, so a different
   prefix of the media module would need the rows rewritten.
3. Point the app's own storage settings (blobstore and replication endpoint, bucket and credentials) and the
   environment's `storage`, `backups.storage` and, for a move to another space, `target` in
   `kestrel.environments.json` at the new store. Keep the environment's name.
4. Carry the secrets of the modules over unchanged: `secretKey` and `previousSecretKeys` of
   [mfa-totp](../packages/mfa-totp/README.md) and `deviceCookies.secretKey` of
   [ratelimit-memory](../packages/ratelimit-memory/README.md). With other keys every second factor needs a reset
   and every device cookie expires.
5. Start the app, run `kestrel status --env <name>`, then `POST /admin/publish-all/pages` to render the output
   again.

## Permissions of the database files

A database file holds the password hashes of the accounts. Every database file and every copy Kestrel creates is
readable and writable by its owner only (`0600`): the database with its `-wal` and `-shm`, a snapshot, a prepared or
applied restore, a database rebuilt from the replica or a backup, and the copy `kestrel-ops` places on a local target.
Where the directory already lets its group write and the file gets that group, the group reads and writes the new file
too (`0660`), since it could replace the file anyway. A file that takes the place of another one keeps the group
permissions of that one when the group is the same. Others never get any.

Existing files and directories are never changed. The only directories that get other permissions than the user mask
gives them are those `blobstore-filesystem` creates at or below its `privatePrefixes`. The data directory is yours to
close:

- Nothing but Kestrel reads below it: `chmod 700 <dataDir>`.
- A web server serves the published pages from `<dataDir>/blobs/site`: add its user to the group of the service and
  `chmod 750 <dataDir>`.

On a POSIX system a start warns, with the files and the fix, when other users of the machine reach a database file,
that is when the file grants them access and every directory above lets them in:

| Code | Cause | Fix |
|---|---|---|
| `database-readable-by-others` | files created before, or by another program | `chmod o-rwx <files>` |
| `database-permissions-not-kept` | the file system gives every new file the same permissions | change its mount options, or move the database |

The warning covers the files beside the database. It does not cover what a blob store holds. `blobstore-filesystem`
creates the files below its `privatePrefixes`, and the directories it newly creates at or below them, for their owner
only (`0700` directories, `0770` where the directory above lets the group write); name the prefixes of the replica, the backups and
the transfer files there. The setting changes no existing file, so close those once:
`chmod -R o-rwx <root>/replica <root>/backup <root>/transfer`, with the prefixes of your configuration.

A second process or a backup program that runs as another user can no longer read the new files. Run it as the user of
the service, or give both a shared group:

```sh
chgrp <group> <dataDir>
chmod 2770 <dataDir>
```

The `2` (setgid) gives every new file the group of the directory. Without it a new file gets the group of the process
that creates it, and only where that is the group of the directory does the group get access; otherwise the file is
`0600`. Both processes need the group, also for `-wal` and `-shm`. Files that exist keep what they have:
`chgrp <group>` and `chmod g+rw` them once. A lost group or a changed user id in a container has the same effect. Windows has no such permissions: nothing is set and nothing warns there.

## Permissions of the tool's credentials

The tool reaches the app's bucket with `storage.credentials`, and a backup location in a store of its own with
`backups.storage.credentials`. A deploy job runs `deploy`, `update prepare` when it prepares the update in the
job, and, after a hard failure, the automatic rollback. The places are those the modules of the project or
`kestrel.environments.json` name, as `kestrel status` shows them. Per place its credentials need:

| Place | List and read | Write | Delete |
|---|---|---|---|
| the whole store under `storage.prefix` | list; without that right the places below are listed one by one, and files outside them are unknown to `status` and missing in backups | no | no |
| the replica | yes | a promotion writes `gen/<generation>/snapshot.db` and `origin.json` (deploy, rollback, restore); with a backup location in a store of its own, `status`, deploy, rollback and restore write short-lived clock probes under `.kestrel-clock/` and `probes/` | no; with a backup location in a store of its own, the clock probes under `.kestrel-clock/` and `probes/` (see below) |
| the originals | yes | storage migrations write new keys, also as server-side copies (deploy); changed originals are copied back (rollback, restore) | no; only `update cleanup` removes originals |
| the public site | yes | the backup's keys are written back (rollback, restore) | yes: a rollback or restore removes the keys the backup does not hold |
| files the app writes again (`derived`) | yes | no | no |
| every other stored file | yes | missing or changed ones are copied back (rollback, restore) | no |
| `backups.prefix` | yes | every command but `backup list` and `update status`; `status` writes only short-lived probes under `probes/` and `.kestrel-clock/` | yes: `backup prune` removes the backups that are due (`backups/<id>/`) and the objects no backup refers to (`objects/`, `stored/`), and on every run without `--dry-run`, before its `prune-delete` question and also when nothing is due, the entries under `recent/<day>/` older than a day; `update cleanup` removes the code and the configuration its run saved (`updates/<env>/runs/<run>/droplet-*` and `configuration.json`), and the `retire` step of a verified deploy those saved for an earlier run that is closed and holds no pin; a deploy whose credentials may not delete there leaves them, which no rollback needs any more, with one warning naming the keys and still ends verified with exit 0, `update status` lists them, and `backup prune` removes them once they are a day old; a copy into `objects/` that failed is removed again; the clock and protection probes under `.kestrel-clock/` and `probes/` are deleted again |

A deploy, `update rollback`, `update abort` and an `update resume` that rolls back refuse with exit 1 before they
stop the app, with production unchanged, when this machine's clock is more than 30 s off the store's or the newest
replica generation is stamped more than 30 s after the store's time, since the promotion would refuse later with the
app down; run them from a machine whose clock is within the limit, or follow the hint about that generation. When the check refuses a rollback while the app is
already stopped, as for a deploy whose clock went off after its stop and whose new release never started, such as one
`update resume` continues on another machine, the rollback records its start
and changes nothing else: the run reads `rolling-back`, the app stays stopped, and `update resume` from a machine
within the limit, or once the hint about the generation is followed, rolls it back. The refusal of such a deploy names that, and `update abort` while nothing was
promoted, which starts the previous release on the unchanged replica. Once the new release started, the automatic
rollback measures the clock while that release runs; a refusal then stops nothing and leaves the run `halted`.

The store's clock is measured with a probe object that is written, listed and deleted again, under `.kestrel-clock/`
on an S3-compatible store and `probes/` on any other. `update prepare` measures the clock of the backup location's
store once, always below the backup location and with `backups.storage.credentials` when the backup location lies in a
store of its own. `status` once, a deploy at its gate and before its promotion, its swap and its start, and a rollback
and a restore before they stop the app and before their promotion measure the clock of the app's store: below the
backup location when it shares the app's store, otherwise below the replica's prefix with `storage.credentials`.
Credentials that may not delete the probe still get the measurement: the command warns once and goes on, and the probe
stays. `backup prune` removes probes older than an hour from both places where its credentials may delete them; a
probe they may not list or delete there stays, and prune warns once and still removes the backups and objects that are
due, so only credentials with delete rights under `.kestrel-clock/` and `probes/` clear such probes. `status` writes a
probe into `probes/` to find out whether the app's credentials can delete in the backup location, and deletes it with
the tool's; when those may not delete it either, `status` reports all the same and warns once, as for the clock probe.

## Updating a deployed environment

An update moves an environment to a new release: other package versions, storage shapes, content migrations or
only new code. It takes two commands:

1. **From the project or in the deploy job**, `kestrel update prepare --env prod`, or from the bundle `node
   .kestrel-ops/run.mjs update prepare --env prod`, checks the environment without changing it, plans the update on
   a copy of the newest replica generation, rehearses the migrations on that copy (pending content migrations
   through a local start of the new release), and writes a receipt into the backup location.
2. **In the deploy job**, `node .kestrel-ops/run.mjs deploy --env prod` stages the release, stops the app, takes
   a verified cutover backup, migrates a copy of its database, promotes it, starts the new release and verifies
   it. A hard failure after the stop rolls back on its own unless the new release already wrote.
3. **On a workstation**, `kestrel update accept --env prod` closes the run, or the next deploy accepts it.
   `kestrel update rollback --env prod` brings back the cutover state instead.

A deploy that changes package versions or finds a storage migration pending needs a receipt of this
environment with the same target versions and the same plan. An ordinary deploy, with neither, runs without a
receipt and still takes a verified cutover backup first; no migration starts without one. The versions the app
runs are those the newest verified deploy of the environment put there; before the first one, those the target
reports, and when it reports none, `prepare` counts the update as a version change and the deploy takes them from
the receipt its gate matched. A target's report never counts when it read the packages installed in the project the
command runs from or inside a release directory of its own, since those are the new release's: the Cloud Foundry
target reads its `dir`, `.` by default, which during an update holds the new release. Point `dir` at an
installation of the running release, such as a checkout of the deployed state with its dependencies installed, to
have prepare record the running versions in the receipt.

This kestrel-ops serves apps that run a release from 6 on. When the running versions name an earlier release,
`update prepare`, the gate of a deploy, `update rollback`, `backup create --freeze` and `restore` refuse with exit
1 before the app stops. An update that started below 6 must be finished, including `kestrel update cleanup`, with
the 6.x CLI (`npx @michaelthielemann/kestrel-cli@6`, while the project still installs kestrel-ops 6) before the
project switches to 7.

### prepare

`update prepare [--full-media]` runs from the project, with the new release installed, or from the bundle of the
deploy job (`node .kestrel-ops/run.mjs update prepare`), which supplies the host facts that `bundle.json` stored:

- **Preflight**: one instance, no active deployment of the platform, a target whose platform answers the reads the
  later steps make (the Cloud Foundry target asks for the app, its current droplet, droplets, revisions, environment
  variables, web process and recent audit events, and refuses with exit 1, naming the path, on an error or a document
  of another shape), a target that can check the release's readiness
  (one that would count any running instance as ready, such as the Cloud Foundry target without `readyUrl`, is
  refused with exit 2), a release configuration the target can apply (for the Cloud Foundry target, a source in
  `vars` for every placeholder of the manifest, refused with exit 2 otherwise; the sources are not resolved, since
  they may exist only in the deploy job), the readiness check of the running app (a running instance whose readiness
  URL answers with anything other than 200 or a 5xx, such as a redirect, 401, 403, 404 or 429, or gives no HTTP answer
  from this machine only warns, since the machine that deploys may
  differ), the type of the health check (anything but an http check warns; its path
  is not compared with the readiness path), and the clock skew against the store, measured with a probe object
  written into the backup location and deleted again. The plan step then needs a complete newest replica generation;
  how recent it is, is not checked.
- **Plan** on a copy of the newest replica generation: the storage migrations of the release's module packages
  (those the project depends on, and those its direct dependencies bring along, such as the module packages of a
  preset package; their versions count as the release's) that find their old form (detected and planned, nothing
  written), the content migrations the release brings that the copy's ledger does not hold, and the questions they
  ask. The release's content migrations are the ids the host facts list in `contentMigrations`. The plan hash covers
  the ids only, so an upload between prepare and deploy does not invalidate the receipt. A release whose storage
  migrations would keep stored SVGs as downloads for want of `kestrel-sanitize-svg` is refused with exit 2 and gets
  no receipt; the gate of a deploy plans the same way and refuses it with exit 2 before the app stops.
- **Rehearsal** on that copy: the storage migrations, whose blob writes stay in memory and whose copies only
  point at the source, so no key of the app's store changes; the release started on the migrated copy, where each
  problem a module marks as stopping a deploy is the question `database-check` (`--yes` does not answer it, and a
  receipt is written only for an answered question; the answered findings are stored in the receipt), and a release that refuses to start fails the check; the content migrations through a local start of the
  release when any are pending; a line for each field with stored content the release no longer declares, with the
  counts of [`data/undeclared-content`](upgrading.md#data-undeclared-content) and a warning for a value that is too large to be
  looked into, which is no question and needs the command to run from the project; an integrity check; and the referenced originals, every one of which must still
  be there after the migrations unless its row referenced no original already before. A sample of them is read
  back and compared with the checksum of its row; `--full-media` reads every one. The time each step took is
  recorded.
- **Receipt**: the version change and the plan hash, written once into the backup location. A receipt does not
  expire; a failed rehearsal check writes none and ends with exit 1.

### The deploy job

The build stage writes the bundle next to the build output; the deploy stage needs only Node, the platform's
command-line client and that directory:

```sh
# build stage, with the project's dependencies installed
pnpm exec kestrel update bundle

# prepare stage, from the build artifact
node .kestrel-ops/run.mjs update prepare --env prod --answers deploy-answers.json

# deploy stage, from the build artifact
node .kestrel-ops/run.mjs deploy --env prod --answers deploy-answers.json
node .kestrel-ops/run.mjs update status --env prod
```

The deploy needs a receipt as soon as package versions change, so a pipeline runs `prepare` as a stage of its own
before `deploy`, with the same answers file, and needs no run from a workstation. For production, put a manual
approval between the two stages: the approval lets someone read the plan and the rehearsal of the receipt before the
deploy touches the app. A `prepare` run earlier and on its own is worth it when the production data should be checked ahead of the deploy window, the rehearsal's
duration measured, or the release held at a point before production.

A deploy job has no terminal, so every question the deploy asks needs an answer from `--answers`; without one
the run stops at that question. `deploy-answers.json` answers the stop:

```json
{ "update-stop": "accept" }
```

Keep no standing `unsealed-stop` answer in that file: it would accept a stop that went without the release's
teardown and left no seal, and the cutover backup would then lack the frames that stop did not ship.

```json
{ "update-stop": "accept", "unsealed-stop": "accept" }
```

`--yes` answers `update-stop` as well, but never `unsealed-stop`.

`update bundle [--out <dir>]` writes `.kestrel-ops/` into the project (or `<dir>`): `run.mjs`, kestrel-ops and
the target package of every environment, the module packages of the release that export `./storage` with the
persistence and SVG sanitizer packages a migration needs, also when they come through a dependency of the
project such as a preset package that pnpm does not hoist, each with the packages it depends on, the
environments file and every target manifest it names at the same relative path, and `bundle.json` with the
versions of the release's kestrel packages, the lockfile hash and the facts the host project contributes, such
as its readiness path. `run.mjs` hands `deploy`, `verify` and `update <command>` to the update assistant and
every other command to `status`, `backup` and `restore`. `update.release.dir` is read relative to the project the
bundle was written from, which the bundle finds at the same place relative to `.kestrel-ops/` as when it was
written: with the default output the directory that holds `.kestrel-ops/`; with `--out <dir>` the artifact keeps
the project's layout around `<dir>`. Run one deploy job at a time per environment: the lock trace cannot exclude
two runs that start in the same moment.

A module's `./storage` export loads no native package, so the storage migrations of a bundle written on one
platform run on another; the image module's storage does not need `sharp`. A storage export that cannot load
ends the update command with exit 2, and the error names the package, the platform of the machine that runs it
(such as `darwin-arm64`) and the cause.

### Deploy steps

| Step | App | What happens |
|---|---|---|
| `gate` | serving | A target whose platform answers the reads the later steps make (exit 1 otherwise; the Cloud Foundry target names the path), a running app whose readiness check can be made from this machine (any answer other than 200 or a 5xx, such as a redirect, 401, 403, 404 or 429, a timeout that a second try repeats or no connection only warns; with `update.refuseUnreachableReadiness: true` in the environment it ends with exit 1, so the deploy is not stopped just to halt in `verify`), a target that can check readiness, a release configuration the target can apply with every source resolved, and `update.localBoot` when content migrations are pending (exit 2 otherwise), receipt, one instance, no active deployment, no earlier deploy run of this environment in an open state, also behind later runs the gate refused, and none whose older releases are not retired yet; the refusal names the command that finishes that run. A variable the host names in `requiredEnv` of its `ops` hook that has no value among the app's own variables and in the configuration of the release is the question `missing-env`, which `--yes` never answers; an empty value counts as none, and the hint shows the text the host gives for it. A value the app gets in any other way is not seen, on Cloud Foundry one from a running environment variable group, from a bound service or set in the start command: answer `"missing-env": "accept"` then, which prints a warning with the variables at every deploy that still lacks them. A target that does not tell which variables the configuration sets only gets that warning, and so does `update prepare`. A deploy that needs a receipt requires one whose rehearsal holds a passed `database-check`, and takes over the findings it accepted. Without storage migrations pending, the release is started on the copy of the replica the gate holds and each finding a module marks as stopping a deploy that the receipt did not accept, such as a field the content model stored and the config no longer declares, is the question `database-check`, which `--yes` never answers; a run whose question stays open ends before anything changed. A release that refuses to start on the copy ends the run too. `update.localBoot` is required: without it `prepare` and `deploy` refuse with exit 2 before anything is written. A clock of this machine within 30 s of the store's, and no replica generation stamped more than 30 s after the store's time. The newest earlier run that got past its gate is accepted on the way when it is verified. The gate records the places of the files in the journal, warns when they differ from the newest backup's, and ends with exit 2 when `kestrel.environments.json` names another place than the modules of the project. A refusal ends with exit 1 before anything changed. |
| `stage` | serving | The release is uploaded and staged while the app keeps running. A staging failure ends the run with exit 1; the app was never stopped. |
| `configuration` | serving | The app's configuration is recorded once: plain values verbatim, secret values only as salted fingerprints (a secret value is one whose variable name the host lists or `update.secretEnvNames` lists, or contains `SECRET`, `TOKEN`, `PASSWORD`, `KEY` or `HASH` in any case, or which the target fills from a credential source; any other variable, one set with `cf set-env` included, is recorded verbatim, so list a secret the rule misses (such as `*_PASS`, `*_CREDENTIALS`, `PRIVATE_*` or `DATABASE_URL`) in `update.secretEnvNames`; a rollback leaves a secret variable as it is, and reports it as not restorable when the release changed its value; also a plain value that contains one of the tool's own credentials of 16 or more characters, or a shorter one as a token of its own or as the user or password of a URL; a shorter credential stands as a token of its own where it is neither preceded nor followed by a letter, a digit, `_` or `-`, nor by a run of `.` and `/` with such a character beyond it, as in `minio:minioadmin`, `minioadmin.`, `minioadmin/`, `s3://minioadmin`, `Bearer <key>`, `--password <key>` or a JSON string; every other plain value is recorded verbatim, so a rollback restores it: for the access key `kestrel`, `kestrel-media`, `kestrel.example.net` and `https://kestrel.example.net/kestrel` stay verbatim, while `s3://kestrel` is a fingerprint), the health check, memory, disk, start command and instance count. A start command or health check endpoint that holds such a credential by the same rule ends the run with exit 2 before anything is recorded, since a rollback restores both verbatim and a fingerprint could not stand in for them; move the credential into an environment variable of the app. |
| `precopy` | serving | The originals, the public site and every other stored file are copied into the backup location, so only the difference is copied after the stop. |
| `stop` | **down** | After the `update-stop` answer. From here on the run is never cancelled, only resumed or aborted. When the stop itself fails after it stopped the app, the app is started again; if that fails too, the run stays open with exit 1 and `update abort` starts the previous release. A hard failure before the cutover backup is written makes the previous release current again and starts it on the unchanged replica; exit 3. A signal (SIGINT, SIGTERM) during the stop leaves the run to `update abort` alone, which starts the previous release; `update resume` refuses it. So does every later deploy until then, and a cancelled CI job has nobody who runs that command: after a deploy job that was cancelled, look at `update status` and run what it names. A signal after the stop ends the process with exit 1 and a message that says what state the app is in and which command continues or ends the run; so does Ctrl-C while a program of the platform runs, such as `cf`, which the terminal ends as well, and what that program was doing is done again when the run goes on; never start the app by hand while the run is open. |
| `seal` | down | Waits until the stopped replica's newest generation shows its seal, at most `update.sealTimeoutSeconds`. A replica without a seal, left by a stop that went without the release's teardown, needs the `unsealed-stop` answer; so does one whose seal was there before the stop, since the release had then shipped nothing since its start. Without the answer the previous release starts again; exit 3. |
| `cutover-backup` | down | A verified backup of the stopped state. Its manifest records the running versions; when they are unknown, the major of the Kestrel version the seal names (`kestrelVersion` in `sealed.json`), or 6 for a seal that names none, as a 6.0 release writes it, so `backup prune` keeps the newest backup of that major, up to `backups.retention.maxAgeDays` when that is set; a replica without a seal records neither, with a warning. A deploy that changes the major of Kestrel, runs on unknown versions or has a storage migration pending pins it for this run until `update cleanup`; otherwise the retention of `cutover` backups keeps it, and with `backups.retention.maxAgeDays` only until that age, after which `update rollback` of the run is refused. |
| `database-check` | down | Starts the release through `update.localBoot` on a throw-away copy of the cutover database, with the variable `KESTREL_BOOT_REPORT` naming a file the release writes the warnings of its boot into, and fails on a finding the gate did not accept, when the release ends before it is ready, and when the report does not say that the start is a local one; the automatic rollback follows (exit 3). Without storage migrations pending the copy is the cutover database, before `migrate`; with them it is the storage-migrated copy, inside `migrate`, after the storage migrations and before the content migrations. Its record names the tables with stored content that the release changed at that start (`wrote`), those of them no module names as the result of its own work (`unnamed`) and those that hold only instance state (`instanceStateTables`). |
| `migrate` | down | The migration of a copy of the cutover database, see below. |
| `promote`, `swap`, `start` | down | The migrated copy becomes the newest replica generation, the staged release becomes the app's code with its own configuration, and the app starts; one step with no question between them, so no old release starts on converted data. Without a migration, the database of the cutover backup is promoted as it was written and verified, without another `VACUUM INTO`; a migrated copy is copied with `VACUUM INTO` first. The snapshot is read back and checked either way. |
| `verify` | serving once the start became ready | See below. The new release serves editors and visitors while the deploy waits for its checks. The downtime ends with a start that became ready, or with a verification that passed after a start that was not ready yet. |
| `retire` | serving | Only after `verify` passed: the replaced release's code is saved into the backup location when the platform hands it out, then every older release of the app is deleted, so neither the platform's own rollback nor an old pipeline run can start it on the converted data. When the platform hands out no code or saving it fails, that release is deleted all the same and a warning says that a later `update rollback` brings back the cutover state with the app stopped; a release another open deploy run needs stays. When deleting an older release fails or is interrupted, the run stays verified but ends with exit 1, because the older releases can still be started; `update status` names `update resume`, and `update resume` or `update accept` retire them again. The step then deletes the code earlier deploy runs saved that are closed and hold no pin; when that fails, for credentials without delete rights in the backup location, the code stays with one warning that names its keys and `backup prune`, and the step ends as done. |

The app is down for a time that grows with the size of its database: the cutover backup rebuilds it from the
replica, copies it with `VACUUM INTO`, checks, uploads and downloads it again for its verification; `promote` uploads
it, reads it back and checks it; the start restores it. Measured with an S3-compatible store on the same machine and
no migration, a database of about 270 MB keeps the app down for about 9 s and one of about 1.1 GB for about 35 s:
about half of it in `cutover-backup`, a third in `promote`, the rest in `start`. A store reached over a network adds
the time of each transfer; a migration adds its own.

### Verification

Verification has three outcomes. **Passed**: every hard check held; the run ends with exit 0. **Failed**: a hard
check failed. The new release serves from its start on, so the automatic rollback begins only when that release wrote
no [stored content](#what-counts-as-stored-content). It then brings back the cutover state and verifies it; exit 3, or exit 1 when it had no
previous release to start and the app stays stopped. When the release wrote stored content, or when what it wrote
cannot be read, the run is held: the state is `halted`, the release is not stopped, and the command ends with exit 1
(see [Automatic rollback](#automatic-rollback)). **Unverifiable**:
the readiness check could not tell (403, 401, 404, a timeout or no connection), the release still answers that it
boots when the readiness window ends, or a check could not read the store or the platform; the run halts with exit
1, leaves the new release running, rolls nothing back and names the next command.

The hard checks: an instance runs and the platform recorded no crash since the start, both read once more after
every wait below ended, so a crash while verification waits fails it; the readiness path
answers 200 within `update.readyTimeoutSeconds` (503, a body with `ready: false` or another 5xx answer fails; a
503 whose JSON body has `state` or `code` `"booting"` counts as a release that has not finished its boot: the
check keeps waiting, and when the window ends first, the run halts instead of rolling back); within `update.syncWindowSeconds`
`applied.json` of the promoted generation names it and the nonce of its `origin.json` (the release writes it at its
first sync after the start, so the window has to cover the interval at which the project runs `replication.sync`);
the release's own generation, sorting after the promoted one, shows its first snapshot, and within
`update.syncWindowSeconds` a WAL segment of that generation or a later snapshot shows that its sync advances
(`origin.json`, `applied.json`, `synced.json`, `sealed.json`, `supersedes.json` and `abandoned.json` do not count; a release on which nothing is written writes a
segment without frames at its first sync after that snapshot, so the window has to cover two sync intervals); a
page of the delivery prefix written since the start (`<prefix>index.html` or `<prefix><path>/index.html`) shows within
`update.renderTimeoutSeconds` that rendering began. Index files such as `sitemap.xml`, `robots.txt`, `llms.txt` or a search index,
build assets and public media copies do not count, so a release that writes its index files before its first page is
waited for until that page appears or the window ends. When the `site.jsonl` of the run's cutover backup lists no such
page, there is nothing to render: the check is skipped and its detail says so. A delivery prefix without any key
only warns. No page or medium is fetched over the network.

#### The first start of a new release

A release can take longer than usual to report ready on its first start after an update, while it converts or
copies stored data the new major keeps in another shape; with many originals that takes minutes. The deploy waits
up to `update.readyTimeoutSeconds` for its start and, once more, for the readiness check of its verification, so
set the value of the environment to cover a first start with room to spare (at most 3600), measured on a copy of
production where you can. A release that is ready ends each wait at once; a higher value only delays the verdict
on a release that never becomes ready. A readiness path that answers a probe from the tool's machine with a 503
whose body names `"state": "booting"` lets verification tell a booting release from a broken one: a release that
still boots when the window ends halts the run with exit 1 instead of rolling it back, and `update resume`
verifies it once it is ready. Point the platform's own health check at a liveness path that answers while the
release boots, not at the readiness path: the platform restarts an instance whose health check fails for longer
than its own timeout, and no wait of the tool extends that.

#### The reference index after an update

The first start after a change of the content model, the locales or the config of `references-default`, or with a
newly applied migration, builds the reference index anew. The start waits up to one second for it. After that the app is ready and goes on
building beside its requests: pages, saves and the health path answer as always, while deletes that a reference
can forbid, usage lists, emptying the trash and the report of missing targets are refused with 503,
`Retry-After: 5` and the `details.reason` `reference-index-building`. The log has a warning when the start did
not wait for the end, and `references/default: index rebuilt` once the index is complete. `kestrel status` names
the state with its percentage as a warning and in `building` of `--json`, when the target has a `readyUrl` whose
answer passes on the `progress` of the health path, as `http.healthPath` does. A process that ends meanwhile
starts over at its next start.

The same holds from every call of `references.rebuild`, by a route or on `migrations.applied`, until it is complete,
and after a migration that was applied while the server runs, whether or not anything calls `references.rebuild`.

Several processes on one database, with `allowConcurrentProcesses: true`, refuse the same way while one of them builds the
index, and `details.cause` names the reason. After an update without a stop, the earlier release or configuration may
save entries whose references the new one has to read again: the first request that needs the index is refused with
`entries-outdated`, the server reads those entries, and the next one is answered. The log warns each time with the cause
and what ends it, which is to end the processes that still run with the other configuration.

While a migration is not applied, which only `mode: "off"` of `migrations-default` lets a start pass with, the same requests are
refused with the `details.reason` `reference-index-migration-pending`, and the start warns with `migration-not-applied`.
This does not end by itself: apply the migration with a start in `mode: "apply"` or a pipeline with `migrations.apply`.
`kestrel check --db <copy>` names every migration that database lacks with the same warning, also for a project whose next
start applies it.

The build needs nothing from you, but two things wait for a scheduled run, since a refused one is not repeated:

- A cron that needs the index, such as the purge of the trash or of expired media or `references.scan`, and starts during the
  build ends with the 503 and does its work at its next schedule. To have it earlier, run its pipeline again once the log says
  `references/default: index rebuilt`.
- A rebuilt index holds every reference as not yet checked, so the report of missing targets stays empty until
  `references.scan` has run. Run it once after the build when you need the report before the next scheduled scan.

Measured with the core, `persistence-sqlite`, `content-default` and `references-default` on an AMD Ryzen 9 7950X with an NVMe
SSD and Node 22.23, three runs each, while other work kept the 32 threads of the machine busy (load average 36 to 59). An entry has two
languages, about 17 KB and five references:

| | 2,000 entries, built during the start | 2,000 entries, built beside requests | 10,000 entries, built during the start | 10,000 entries, built beside requests |
|---|---|---|---|---|
| First answer of a host that listens before the boot | 2.8–3.6 s | 0.02–0.04 s | 7.7–12.6 s | 0.02–0.03 s |
| First answer of `/health` of the kestrel server | 2.9–3.7 s | 1.1 s | 7.8–12.7 s | 1.1 s |
| Longest pause of the event loop | 2.9–3.7 s | 36–63 ms | 7.8–12.7 s | 42–98 ms |
| Index complete | 2.8–3.6 s | 1.7–3.1 s | 7.8–12.7 s | 8.5–9.3 s |

6.0.0 to 6.1.0 build it during the start and answer nothing until it is complete, so on these releases the
health check of the platform has to allow for that time.

#### The path index after a change of the routes

Every start of a site with `routes` compares the stored paths with the content, beside the requests after the first second.
A start that finds nothing to change refuses nothing. After a change of the routes, `prefixPrimary`, `reservedPaths` or a
`liveWhen` the site goes on with the paths from before the change until all new ones are stored: pages, sitemap, `llms.txt` and redirects
stay as they are, nothing is rendered at a new path or removed from an old one, and saves and deletes of routed entries are refused with 503,
`Retry-After: 5` and the `details.reason` `site-paths-building`. The log has a warning when the start did not wait for the end,
and `site/default: paths rebuilt` once the new paths are in use. The next run of `site.resumePaths`, which a project
schedules every minute, announces the moves, so the pages are rendered at their new paths and the old ones redirect. `kestrel status`
names the state as `path index` with its percentage.

Several processes on one database, with `allowConcurrentProcesses: true`, must run with the same routes. A release
has other routes when it changes `routes`, also only their order, `prefixPrimary`, `reservedPaths`, `mountTarget`, `maxDepth`, the
languages, or anything in the definition of a slug or parent field, such as `required: true`; the README of `site-default` has the
list. During an update without a stop that changes them, the new release stores its paths at its start. The earlier one goes on serving and refuses with 503 and the
`details.reason` `site-routes-differ` (`Retry-After: 60`) what would store a path by its own routes, and its health note says so. Stop it once
the new release is up. When it restarts by itself meanwhile, its start stores its own paths again and the new release refuses;
restart the new release after the earlier one has stopped. A rollback needs a start of the earlier release, not just a process
of it that still runs.

A scheduled transition of `workflow-default` that such a process claims is refused like a save and stays claimed for `claimSeconds`
(600 by default); the next run of `workflow.emitDue` after that, in any process, tries it again. So an entry can go live late while both releases run.
When every attempt within `latenessSeconds` (86,400 by default) was refused, a transition into the live state is marked missed with `late`
and does not run any more: plan it again. End the update well before that.

Work inside such a process does not wait for `Retry-After`. `events-queue` repeats a failed subscriber after its own backoff and
leaves the event `dead` after `maxAttempts` (5 by default); `bulk-default` and `transfer-default` list an entry as failed with `retryable: true`
after theirs (3 by default). Once only the new release runs, repeat them with `events.retryDead`, `bulk.retry` and `transfer.retry`.

The start itself waits, however long it takes, when no complete paths for the configuration are stored: the first start, a new
language, a new routed type or another slug, parent or home field, or a process that ended while it was storing paths. With
10,000 entries that took 2 to 7 s and with 50,000 it took 11 to 19 s; let the health check of the platform allow for it. Meanwhile the
event loop is free, so a host that listens before the boot answers its liveness path.

6.0.0 to 6.1.0 compare and compute the paths during the start and answer nothing meanwhile, measured with the same entries:

| | 2,000 entries | 10,000 entries | 50,000 entries |
|---|---|---|---|
| Unchanged routes | 0.2–0.7 s | 1.0–1.6 s | 5.3–6.8 s |
| Changed routes | 0.6 s | 3.8 s | 55 s |
| First build | 0.6 s | 3.8 s | 100 s |

A process that is stopped before the new paths are stored keeps the earlier ones, logs `site/default: the process ended before
the paths were computed again`, and the next start begins anew. A job that boots the site, publishes every page and
stops is safe: `delivery.publishAll` waits until the paths are complete, for ten minutes at most, and otherwise answers 503 with
`paths-building`, `paths-failed` or `paths-stopping`, the cause and the fix, and renders nothing.

With several processes, one that is killed while it stores the paths leaves the others serving the earlier ones and refusing every save of a routed
entry with `site-paths-building`. No running process goes on with its work by itself: start the killed one again, restart one of the others, or run a pipeline with
`site.planRebuild` and `site.applyRebuild` in one that runs, which stores the paths by the routes of that process.

`site.planRebuild` and `links.rebuild` give requests their turn as well. With more than 1,000 changed paths `site.planRebuild`
stores them itself, and saves of routed entries are refused meanwhile, for about a second with 10,000 entries that all changed and
half a minute with 50,000.

The first start of 7.0 also stores [emptied texts as `null`](upgrading.md#an-emptied-text-is-stored-as-null), beside the running
server and once per database. It takes one row after the other and gives requests their turn between two of them, but converts the
JSON fields of a row in one go: an entry with two of them of 1 MB each kept every request waiting for a second.

### Rollback

A rollback reads the cutover backup's database, stops the app if it runs, waits for the seal, promotes that database
again before any old release can start, copies back originals whose key holds other bytes, sets the delivery prefix
to the backup's and lists it again until no key is newer than the start of the replacement, compares the derived
prefixes with the backup's listing, restores the recorded configuration verbatim without a question (a fingerprinted
value stays as it is and is reported when it changed), makes the previous release current again (uploading its saved
code when it was deleted), starts it and verifies it. Without a previous release or its saved code it ends with the
app stopped on the cutover state. The derived keys it finds added, changed or missing against the backup's listing
are printed as a warning and kept in the run's report; the release renders them again. Once the previous release
runs verified, or once there is none to start, the run's pin on the cutover backup is released.

The seal a rollback waits for is that of the release it stops: the run's target versions once the new release was
started, otherwise the versions the run moved from; the target's report never counts, so the seal is awaited even
while the target still reports an older installation.

The automatic rollback uses the cutover backup and the promotion the deploy knows, also when the journal's
listing does not show them yet. A rollback of a run without a cutover backup starts the previous release on the
unchanged replica; it refuses while the app's code is the staged release or while the newest generation was
placed by an update and no release acknowledged it, and `update resume` rolls back once the journal lists the
cutover backup.

The verification after a rollback proves within `update.syncWindowSeconds` that the started release restored the
promoted cutover state: its `applied.json` names the generation and its nonce, which appears at the first sync of
the release.

`kestrel update rollback` of a run whose new release started first checks what it needs while the app runs: this
machine's clock, the database of the cutover backup, by its hash and SQLite's `integrity_check`, the backup's lists of
originals, delivery keys and derived keys, the recorded configuration, and that the newest generation of the replica can
be rebuilt. What fails there leaves the app running, and the message ends in `nothing was stopped or changed`; the hint
names the object to bring back when one of the backup is missing or damaged.

When the newest generation cannot be rebuilt, the running app may hold the only sound copy of the database. Take a
new snapshot with `replication.snapshot` first, so that the current state can be compared and backed up. Without one
the command asks `unreadable-current` and then `rollback-accepted`, both before the stop and nothing after it;
without one of the answers the app keeps running. What the rollback discards cannot be listed then, nor can the
access changes, and the `pre-restore` backup holds the originals and delivery keys but no database, unless the
replica can be read once the app stopped.

When the replica can be rebuilt but is not current, the command asks `stale-replica` before the stop. The replica of a
running release is current while its newest snapshot, WAL segment or [proof of a
sync](#how-a-release-shows-that-its-replica-is-current) is no older than `update.syncWindowSeconds`; before `accept`
the release also has to have acknowledged the generation it started on. Later than 24 hours after its start, an app
whose replication stands still and one on which nobody saves look the same there. When the stop then leaves no seal,
what the replica lacks is lost, neither listed nor in the backup. A new snapshot with `replication.snapshot` answers
it: run the command again within the window, and it does not ask. After a snapshot that took long, wait for the next
sync before you run the command again: what was saved during the snapshot is not in it.

Then the command stops the app and waits for the seal, so nothing is written between the report and the stop. It
compares the stopped state with the promoted generation, and with the cutover backup after `accept` or once an earlier
attempt placed the cutover state again. When the new release wrote [stored content](#what-counts-as-stored-content), or
after `accept` always, it shows what would be lost and needs the environment's name as the answer to
`rollback-accepted`; without it the app is started again and the run stays as it was. Otherwise it asks nothing, and its
message names what it discarded and the backup that holds it. When the replica can no longer be read after the stop, the
report and the backup take the state rebuilt before it, and a warning names the time where that ends. In that case, and
when the stop left no seal and `unsealed-stop` was accepted, the message says up to which time the replica shows the
state: what the release saved after that is not known and in no backup. The message of a rollback that did not finish
names the backup and that time too, but nothing as discarded. Once `update resume` has finished that rollback, its
message names both and how many rows of which tables were discarded, also when the first process was killed. When a run
took more than one attempt, the message names the backup of each attempt and what it holds. Every such rollback takes a
verified `pre-restore` backup of the stopped app before it changes the store; once the command ended, its retention
keeps it like any other `pre-restore` backup.
`kestrel update abort` of a run whose new release started goes through the same steps.

Right before the stop the command records the step `rollback-guard` as started, so the run reads `rolling-back` from
then on: a process that ends between the stop and the end of the `pre-restore` backup leaves a stopped app and a run
that `update status` shows as `rolling-back` with `update rollback` as the next command, which `update accept` and
`update resume` refuse. The step ends as `done` with the reason of the rollback, the `pre-restore` backup, what that
holds and how many rows of which tables the release wrote; when the process ends after that and before the start of the
rollback, `update status` names `update resume`, which rolls back, without another question while the app is still
stopped as that backup found it. The step ends as `skipped` when no rollback follows and the app runs, which lets the
run read as it did before, and as `failed` when the app does not start again, which keeps it `rolling-back`.

#### Automatic rollback

A deploy that fails before the start of its new release is rolled back at once: the app was stopped all the time, so
nothing can have been written. Once the journal holds the `start` step, one rule applies to a failed verification, a
failed start step, a deploy that `update resume` continues, `verify` and `update resume` of a halted run: nobody
answers a question there, so the tool rolls back only after it has read that the new release wrote no
[stored content](#what-counts-as-stored-content) since its start.

1. While the release runs, the tool checks this machine's clock, the database and the lists of the cutover backup and
   the recorded configuration, rebuilds the newest generation of the replica and compares it with the promoted one. The
   replica counts only while it is current: the release has acknowledged the promoted generation with `applied.json`,
   and the newest snapshot, WAL segment or [proof of a sync](#how-a-release-shows-that-its-replica-is-current) of its own
   generation is no older than `update.syncWindowSeconds`. A newest generation that carries a seal does not count: an
   instance that stopped in order wrote it, and the one that runs has shipped nothing since. The tool waits up to that
   window for all of this and then compares again.
2. It stops the app, waits for the seal and compares once more, since the replica of a running app is behind by up to
   one sync interval.
3. It takes a verified `pre-restore` backup of the stopped app and rolls back. The message names what was discarded,
   with the number of rows per table, and the backup that holds it.

In every other case the run is held: it reads `halted`, the command ends with exit 1 and the new release keeps running.
What the first step finds stops nothing. When the second step finds a write, or cannot read what was written, the app
is started again. If it does not start or is not ready after a write, the message names a `pre-restore` backup that
holds what the release wrote. When the app does not start, the run stays `rolling-back`, and
`update status` names the command that asks and rolls it back.

| Why the run is held | Next command |
|---|---|
| The release wrote stored content. The message lists the tables with the number of rows. | `update resume`, which verifies the release again; once that passes, `update accept` keeps what it wrote. `update rollback` gives it up: it shows what would be lost, asks `rollback-accepted` and takes a `pre-restore` backup. |
| The replica of the running release is not current. | A new snapshot with `replication.snapshot`, then `update resume` and `update accept` as above. `update rollback` neither lists nor backs up what never reached the replica. |
| The replica of the running release cannot be read, or whether an instance runs is not known. | A new snapshot with `replication.snapshot` when an object of the replica is damaged, then `update resume` and `update accept` as above. After that `update rollback`; while the replica cannot be read, it cannot list what is lost. When no instance runs, no snapshot can be taken, and `update rollback` is the next command. |
| The clock of this machine is off, or an object of the cutover backup or the recorded configuration is missing or damaged. | `update resume` from a machine within the limit, or once the object is back, from an earlier version of it or from a copy of the backup location. A release that passes its verification by then can be accepted. |
| The stop left no seal of its own: the replica shows none or that of an earlier stop. The app was started again. | Anything saved between the time the message names and the stop is lost either way. `update rollback` asks before it discards what was written since, also `unsealed-stop` when its stop leaves no seal again, and takes a `pre-restore` backup. `update resume` helps when the release starts now and stays up; one that keeps crashing is held again each time. |

A release that ends during its boot leaves a replica without a seal. When no instance ran at the check and the replica
shows no sync of the release since its start, the automatic rollback goes on without the `unsealed-stop` answer. What
such a release saved before its first sync is in no backup: the message says so, and the `pre-restore` backup holds the
state the release started on.

A platform that ends an instance because it fails its health check lets it stop in order, so the replica ends with the
seal of the release. When no instance ran at the check, the command that started the release goes back on that seal. The
message names its time: the `pre-restore` backup holds the state up to then, and what another instance saved after it,
before its own first sync, is not known and in no backup. A later `update resume` or `update verify` does not go back on
such a seal, since the app can have been started by hand in between.

After any other stop without a seal of its own nobody can tell what the release saved last, so it is started again and
the run is held, also when the answers of the deploy hold `unsealed-stop` for the stop of the previous release.

For a script that deploys: exit 1 with the state `halted` can mean that a release that failed its verification still
serves.

#### How a release shows that its replica is current

A sync on which nothing was saved ships nothing, so a release that nobody uses leaves no newer snapshot or segment. For 24
hours after a start on a promoted or restored generation, the replication therefore overwrites the object
`gen/<generation>/synced.json` at the end of every complete sync. It counts the segments and holds how long the sync took.
The tool compares the count with the listing and takes the time the store keeps for the object minus that duration, so the
age is the one of the start of the sync. Where the newest generation holds the object, only a segment that it does not
count yet can be more recent. It shows the state up to that start only: what is saved after it is found by the comparison
after the stop.

- With a sync every minute this is at most 1,440 `PUT` requests for each update, rollback or restore, less than one cent at
  0.005 USD for 1,000 requests. In a bucket that keeps versions, each of them leaves a version of about 90 bytes. Nothing
  is written after the 24 hours.
- An object that cannot be read, that does not say how long its sync took, that counts a segment the listing lacks or that
  contradicts the segments is no proof: the run is held and the rollback by hand asks `stale-replica`, also while a segment
  is recent.
- When the store refuses only this object, the app logs one warning and its syncs go on. An automatic rollback is then held
  unless something else reached the replica within the window.
- Releases before 7 write no proof, and neither does a release after the 24 hours or after a restart that found the restore
  acknowledged. When nothing was saved within the window there, the replica does not show whether nobody saved or the
  replication stands still, and the run is held. Take a new snapshot and run `update resume`: when the verification fails
  again within the window, the release goes back by itself. When the verification takes longer than the window, the run is
  held again, and `update rollback` is the way back.

#### What counts as stored content

A release writes on its own from its start on: the outcome of a render, an index of references, a schedule that is due.
Every rollback of an update judges what it finds table by table, with the same rule for the automatic one and for
`update rollback`, `update abort` and `update resume`. A column that only one of the two compared databases has counts as
changed in every row where it holds a value other than its default, so a release that only adds columns changes nothing,
while a field a person filled there does. A default that is computed, such as a date, cannot be told from a value, so it
counts as one. A changed table counts as stored content unless it is one of these:

- `authn_sessions`: a rollback ends every login session anyway.
- `audit_entries`, while entries were only added or removed. Visitors add some without signing in, through failed logins.
  A changed entry counts, since entries change when a person is made anonymous.
- `content_migrations`, when both databases have the table and its rows differ in no column but `announced`, in which the
  first start of a release notes that it raised `migrations.applied`. A migration that was added, removed or changed in
  another column counts.
- a table that holds only instance state: each row comes from other stored data, the configuration or the build, and the
  app writes it again after a start on the earlier state. The modules of Kestrel name theirs themselves (`instanceState` of
  their definition), such as the path and reference indexes, the outcome of a render and the recorded content model. A
  project names those of its own modules the same way, or in `instanceStateTables` of its `ops` hook (see the
  [upgrade guide](upgrading.md#kestrel-ops-name-the-tables-that-hold-only-instance-state)).

`update prepare` and the gate of the deploy end with exit 2 when the names of the hook include a table of Kestrel whose
rows come from no other stored data: the media library with its folders, the accounts, the second factors, the audit log,
versions, the trash, approvals, scheduled publications, automatic redirects, messages, jobs, events that wait for their
delivery and every content type that the stored content model shows. In the definition of a module such a table counts as
stored content all the same, with a warning that names the module, the table and what to do. A table of another module
they cannot judge. The deploy records the names in the journal, so every later command judges by those of the release it
rolls back. For a table nobody named, any difference counts as stored content, and so does the loss of a named table that
only the earlier state has. A named table the release added counts as instance state. Everything the previous release
wrote after a rollback started it is stored content, apart from login sessions, added audit entries and that note in
`content_migrations`.

What a release changes in the stored content at its first start, without anybody saving, does not hold the run when its
modules name the tables: the deploy takes that work over from the copy before the promotion, see
[below](#migrating-the-cutover-copy).

### Migrating the cutover copy

The `migrate` step works on a copy and records its own steps in the journal (phase `contentMigrations`):

- `copy` copies the database of the cutover backup again, every time; a run that goes on elsewhere reads it from the backup
  location. A run killed in the middle of a migration that is not idempotent therefore starts again from the same state
  when it is resumed.
- `storage-migrations` runs the storage migrations of the release's module packages on the copy. A migration the
  plan does not name is refused. Blob writes reach the app's store only as server-side copies to keys that do not
  exist yet, or as new keys; a write over an existing key, a removal and a move are refused, so the keys the old
  release reads stay as they are. Stored SVGs are cleaned with the release's `kestrel-sanitize-svg`; without it
  prepare and the gate have refused the release already.
- `content-migrations` applies the pending content migrations by starting the release on this machine on the
  copy, through `update.localBoot`, and stopping it once it is ready. Nothing starts when nothing is pending; a
  pending migration without `update.localBoot` fails the rehearsal of prepare (exit 1, no receipt), and the gate of
  a deploy refuses it with exit 2 before the app stops. The local start gets an
  environment of exactly the host's `localBootEnv` and the `localBoot.env` values, never a variable of the
  deploy job's own environment, so it sees no credential of the tool. A start that applies a migration the plan
  does not name, or becomes ready without applying one it names, is refused. The tables that hold only instance state and
  the login sessions get back the rows they had before that start.
- `take-over` copies what the modules of the release did to the stored content at the start of the `database-check` into
  the copy of the cutover database, see below. It runs only without a pending content migration; `migrate` then runs
  without any migration, too.
- `migrate-check` refuses a storage migration still pending on the copy and a table the storage phase changed
  although no module converted anything, and records the tables that differ from the cutover copy, such as the
  content-migration ledger, the storage versions and the migrated collections. A table that the local start of the content
  phase changed and that nothing below accounts for is named in a warning.

```json
"update": {
  "release": { "dir": ".output" },
  "localBoot": {
    "command": ["node", "server/index.mjs"],
    "dir": ".",
    "env": { "DATABASE_FILE": "{database}", "BLOB_DIR": "{blobs}", "PORT": "{port}", "BUILD_ID": "{build}", "MIGRATIONS": "apply" },
    "readyPath": "/ready",
    "timeoutSeconds": 300
  }
}
```

`{database}` is the copy, `{blobs}` an empty local directory that stands in for the blob store, `{port}` a free
port on 127.0.0.1 and `{build}` a build identity of the local start's own. Pass `{build}` to the variable the
project reads its build id from, so the production start sees a new build and renders every output again. The
command runs in `dir`, relative to `update.release.dir`; `node` is the Node that runs the tool.

Another process can take the port before the release listens on it. When the release says so in one line on stderr, as
the `listen EADDRINUSE` of Node or the `listen-failed` line of `kestrel start` with the port in it, the tool stops it
and starts it again on another port, up to 5 starts. A content migration that was finished by then does not run again;
one that was still running 10 s after `SIGTERM` is cut off and runs again on every document, which its `up` must allow
(it must be [idempotent](../packages/migrations-default/README.md)). A command that keeps the server's stderr to itself
ends the step with exit 1 in that case. The tool takes a 200 as the answer of the release only once the release has
written its boot report (`KESTREL_BOOT_REPORT`, below); before that another process answers on the port, and the tool
goes on waiting. When there is no report after `timeoutSeconds` although the ready path answers, the tool stops the
release; when a migration or the report is missing then and the path still answers, the refusal names that address:
another process answers there, one that took the port or a server the start command left running.

A module may go on with work on the stored data beside its running server, such as a conversion. The deployed app reports
ready meanwhile. A local start waits for that work before it reports ready, so the copy holds the whole result. The wait
counts into `timeoutSeconds` and, for the start after the stop, into the time the app is down. When the work fails or does
not end in time, the start is refused with the module and the cause: `update prepare` writes no receipt then, and a deploy
goes back to the previous release (exit 3) without starting the new one. `update prepare` prints how long the release took to
be ready on the copy; a deploy waits for the same start while the app is stopped. With the reference configuration the first
start on the data of 6.1.0 took 3 s with a few entries, 4 s with 10,000 and 6 s with 50,000 short ones, a fifth of them
pages, without a conversion. The comparison that finds what the release wrote took 0.3 s then, and about 1 s with 860 MB in
50,000 entries. With a content migration pending, the release starts twice after the stop, for the check and for the
migration, and does such work twice.

A module names the tables that work changed. When the names cover everything in the stored content that the start changed,
the deploy takes these tables over, with their columns, their indexes and the storage version of their module, and the new
release finds the work done; nothing else of the copy goes along, so no page counts as delivered that only the copy has.
When the start changed one more table, or a module names none, the deploy takes nothing over and says so with a warning:
the new release does the work again after the promotion, and when its verification fails, the run is held, as after a
save. `update prepare` rehearses the same step and shows the same warning, so you see it before the app stops. In both
cases the way back leads to the cutover backup.

What an update keeps of the starts on the copy is a closed list:

- the storage migrations and the content migrations, with the list of the applied ones and the storage versions,
- the tables the modules name as the result of their work, as above,
- the events that the modules raised during a start for content migrations, when the release stores its events with
  `events-queue`. The new release delivers each of them once after the promotion; no start on a copy delivers one.
  `migrations.applied` is not among them: the start on the copy does not raise it, and the new release makes up for it
  once at its first start, whichever module delivers its events.

The tables that hold only instance state and the login sessions have the rows of the cutover backup again. A start for
content migrations works on the copy that goes live. Entries it added to the audit log (`audit_entries`) go live without a
warning. When it changes a table with stored content that is not in the list,
such as one of a module of your own, these rows go live too, and the run names the table in a warning.

A release that keeps its events in memory, as with `events-direct`, loses every other event that a module raised during a
start on the copy: the new release finds the work done and does not raise it again. The run names these events in a warning,
in `update prepare` already. Run once by hand what listens to them after the update. The pages do not depend on it: the new
release renders all of them again when it runs `delivery.checkBuild` with its build, also those a migration moved, and a
release that renders none fails its verification (`render-started`).

The note in `content_migrations` that the new release raised `migrations.applied` holds no run. What the pipelines that
listen to the event write may: after a migration that moved a page these are automatic redirects, and with `events-queue`
the events themselves in `events_queue`. Both are stored content, so when the verification fails after that, the run is
held, as after a save, and `update rollback` asks before it goes back. Every way back leads to the
cutover backup, which knows neither the migrations nor the event: the next update applies them again, and its release
raises the event again. A listener that acts outside the database therefore acts once for each of the two updates.

The gate and `update prepare` compare the free space of the directory the tool works in with four times the size of the
database, or five times for an update with storage migrations. The copies of a deploy and of its way back need at most 2.6
and 4.0 times that size, measured with a release that writes every row again; the deploy deletes each copy as soon as
nothing needs it any more, also with `--keep`. With less free space, the gate ends with exit 1 and `update prepare` warns.
When the disk fills up after the stop all the same, the deploy deletes the copies it made and goes back to the previous
release (exit 3). On Linux, free space there, or let `XDG_STATE_HOME` name a directory on a larger disk. On macOS the
directory is always below `~/Library/Application Support/kestrel`, whatever `XDG_STATE_HOME` says: free space on that disk.

A local start leaves no process behind, also when the tool itself is killed: the release and the processes it started in
its process group get `SIGTERM`, and `SIGKILL` 10 s later. A process between the tool and the release sees to that; only
when both are killed with `SIGKILL`, the release goes on, with its port and the database copy open, until it is ended by
hand.

`localBoot` is required for `update prepare` and `update deploy`: besides the content migrations, the release is
started through it on a throw-away copy of the data to check what is stored against what the release declares. Every
local start gets the variable `KESTREL_BOOT_REPORT`, the path of a file. A kestrel 7 host (`kestrel start`, and the
server of a host package) writes into that file whether the start is a local one and the warnings of its boot, with
module, check, text, what to do about it and whether the warning stops a deploy, before it answers its ready path with
200. A server entry of your own calls `writeBootReport(kestrel)` of `@michaelthielemann/kestrel` after `boot()` and
before it listens, as [examples/h3](../examples/h3/main.ts) does; without the variable the call does nothing. For the
check the tool reads the file once the start is ready and asks the question `database-check` about each warning that
stops a deploy, and shows what to do instead of accepting it below the question. An accepted warning is recorded and
compared by module, check and text. A start that ends before it is ready refuses the check, as it does for the content
migrations; a release that answers its ready path without writing the report does too, after `timeoutSeconds`, and so
does a report whose `localStart` is not `true`, since the host then did not pass the switch below to `boot()`. `update
prepare` then rehearses no content migration, which would start the release the same way a second time. `kestrel check
--db <copy>` stays the check for developers and CI.

Every local start of the release, for the content migrations and for the check, gets `KESTREL_LOCAL_START=1`, set by
the tool after `localBoot.env`. A host reads it with `localStartRequested()` and passes it on as
`boot({ localStart: true })`. The start then runs no scheduler and no event consumer and logs a warning that says so: no
queue worker drains the copy's queue and no cron or event-triggered pipeline, such as one that sends mail or calls an
outside service, runs on a copy of production data. Content migrations run at boot and are not affected.

The modules get `localStart` too and leave the blob store to the deployed app, so a configuration that names its store
directly is safe to start this way:

| Module | What a local start leaves out |
|---|---|
| `replication-sqlite` | the site marker, restores, syncs, snapshots, pruning and the seal; `replication.readStatus` has the note `local-start`, and the other `replication` steps that reach the replica answer 503 with `details.reason: "local-start"` |
| `backup-blobstore` | restores and the check of the newest backup; `backup.run`, `backup.restore` and `backup.listVersions` answer 503 with the same reason |
| `media-default` | finishing a delete an earlier process did not finish |
| `images-default` | rendering, and removing the variants of deleted items |
| `delivery-static` | the background loop that exports what is due, and the search for files of an earlier release |

What is due stays recorded in the database, and the next ordinary start does it. The instance lock of the database copy is
taken as usual. A pipeline that is called during a local start still runs with all its steps, so an upload or a publish
reaches the store the configuration names; the tool calls the ready path only.

Never set the variable for the deployed app: its database is then neither restored nor replicated nor backed up. Without a
database file, as on every start with an ephemeral disk, `replication-sqlite` and `backup-blobstore` refuse the start with
`local-start-without-database`, so the app does not run empty beside a replica that a later start would bring back. On a
disk that lasts the app runs on its file; the warning at the start and the notes of the health show that nothing leaves it.

### Interrupted runs

The journal of a run lives in the backup location, one object per step, so any machine with access to it can
continue it. `kestrel update resume` refuses with exit 2 to continue a deploy from a process that has another
release than the run: other versions of the kestrel packages, or other content migrations in the host facts
(`kestrel update` passes the host plugin's facts to `prepare`, `deploy`, `verify` and `resume`, `run.mjs` those of
the bundle; `accept`, `rollback`, `abort` and `cleanup` load no host plugin and take the places of the files from the
journal). It then checks the last finished step
and continues after it: a plan of the cutover database that differs from the receipt or from the plan the gate
recorded is refused, an unfinished cutover backup is taken again and the unfinished one loses its update pin, so
prune removes it, a run that stopped before its cutover backup takes the major the gate recorded for the stored
data the pending storage migrations convert, so its seal and cutover backup are those of the uninterrupted deploy
(a run whose gate entry records no major waits for the seal without one, and its cutover backup records the major
of the Kestrel version the seal names, or, when the seal names none, neither, with a warning), an unfinished
migration starts again from the cutover backup, a promotion whose generation is no longer the newest is refused, after `promote` it swaps and starts, after `start` it verifies. A rollback that
ended before it stopped the app goes through the checks, the stop, the `rollback-accepted` question and the `pre-restore`
backup of `update rollback` first; one that ended after the stop and before it started the previous release runs again
from its first step, and goes through the same question and backup when the app was started by hand since. A deploy
that ended before it started its release does not go on then, and an automatic rollback does not begin: `update resume`
refuses and names the command that `update status` shows as well. Before the promotion that is `update abort`, which
keeps what was saved on that app and ends the run, also when a rollback began and promoted nothing yet; after it, it is
`update rollback`, which asks and takes the backup. The same holds for a backup someone restored since the cutover,
also for the cutover backup itself: while the run promoted nothing, `update abort` keeps the restored state and what
was saved on it, and while that restore is unfinished it refuses and names it; run the restore again, then the abort.
When the run ended in the middle of a promotion, no release starts on what it placed, but an app that was started by
hand while that promotion was still uploading runs on the state before it, and what is saved there may not be in the
replica yet. While an instance of the app runs, also one that is not ready or whose readiness cannot be checked from
this machine, `update resume`, `update rollback` and `update abort` change nothing and refuse: stop the app by hand,
which ships what it saved, then `update status` names `update abort`, which keeps it. When what the app saved sorts
before the unfinished promotion, as with an app whose clock is behind, the message names the `kestrel restore
--generation` to run before that. When no instance runs, as for an app that was started after the promotion and
crashes on it, `update rollback` and `update abort` stop the app and roll back without that question, unless the app
shipped something until that stop: then they end with exit 1, the app stopped, and `update status` names `update
abort`. The same look after the stop finds an app that someone started again while a rollback of a started release
took its `pre-restore` backup or read the cutover backup: the rollback ends with exit 1, and `update resume` asks
before it discards what was saved since. A deploy that is not interrupted goes on over an app that was started and
stopped again while its promotion uploaded and whose clock is behind, and warns with the generation that app saved.
`update rollback` and then `kestrel restore --generation` bring it back on the previous release; before that rollback
the restore refuses, since the generation holds the data of the other release. A rollback warns the same way about an
app that ran while it uploaded the cutover state. When that generation holds the data of the release that was rolled
back, the warning names `update deploy` with that release before the restore. It names no command when an earlier
attempt of that rollback had placed the cutover state and was cut off before it set the previous droplet: the release
that was rolled back can then have written the generation on the state of the previous one, and what is missing is to
be entered again. Only an app that was also stopped by hand, before its first sync and without its teardown, leaves no
trace: what was saved on it is lost with that stop, and no message can name it.
A rollback that already started the previous release on the promoted cutover state is not promoted again while the app
runs that release: `update resume` waits for its readiness and verifies it again, and when that still fails it refuses
with exit 1 and leaves the release running, so what editors wrote on it since stays. When the app is stopped, its
instance has crashed or it runs other code, the rollback runs again through the same stop, question and `pre-restore`
backup as `update rollback`, which compare the stopped replica with the generation that rollback promoted. `update
rollback` and `update abort` on such a run make the same comparison.
A run whose failed verification is recorded but whose rollback did not begin, and a deploy
whose step after the stop failed before its automatic rollback began, go through that stop, question and
`pre-restore` backup too and are rolled back; a halted run is verified again, and a verified run whose retire did
not finish retires the older releases. A run that has not finished its stop is not resumed; `update abort` ends it.
An `update rollback` that ended before its `pre-restore` backup was finished, also one that ended between its stop and
that backup, and a verification that failed after `accept`, leave the run `rolling-back` with nothing for `update
resume` to continue; `update status` names `update rollback` for it, which goes through the stop, the question and the
`pre-restore` backup again and rolls back.
`kestrel update abort` ends an open run: before the promotion it starts the previous release on the unchanged
replica and releases the pin on the cutover backup, also on one that was not finished; after it it rolls back first.
From the start of that previous release on, editors can save again. When the abort does not end the run after that, such
as when the release is not ready in time, only `kestrel update abort`, run again, ends it; `update resume` and
`update rollback` refuse, since both would go back over what was saved since. The second abort waits for the readiness
check of the release that runs. When the check does not pass, also because the machine cannot reach it, the command ends
with exit 1 and the run stays open; once you know that the release serves, or accept that it does not, the answer
`"unready-previous": "accept"` ends the run. With that answer in the file from the start, the abort still waits for a
release that starts, and only leaves out the wait for a check the machine cannot make.

A run whose `swap` is still ahead checks the configuration it would apply with every source of the release
configuration resolved, so it continues only where those sources resolve, in the deploy job's environment or with
its bundle there; elsewhere `update resume` refuses with exit 2 and the app stays stopped.

A process that was killed leaves its lock behind. The command that continues its run therefore needs
`--break-lock` and the answer `"break-lock": "accept"`, given only once that process no longer runs:

```sh
kestrel update resume --env prod --run <id> --break-lock --answers break-lock.json
```

`kestrel update status` reads the runs of the environment from the backup location: the newest deploy run that
changed something, or the one `--run` names (a newer deploy the gate refused is named beside it), with its state,
the hosts its processes ran on, the version change, the cutover backup, the time of every step with the ones the
app was down for, the total downtime (until a start that became ready, a verification that passed or a verified
rollback), the derived keys of a rollback, the command to run next, every other run in an open state, and the code of
earlier releases that no rollback needs any more but a retire could not delete (`savedCode` with `--json`). It takes
no lock and writes nothing.

### Accept and cleanup

`kestrel update accept` closes a verified run; from then on a rollback discards what was written since. A pinned
cutover backup stays pinned. `kestrel update cleanup [--dry-run]`, at least `update.cleanupAfterDays` (default 14)
after the accept, removes the originals under the media prefix that no row of the current replica references and
that the cutover backup holds, after the `cleanup-delete` answer, releases the pin, so prune treats the cutover
backup like any other, and deletes the replaced release's code the run saved and the configuration the run recorded
(a configuration it cannot delete stays with a warning). A later deploy that passes verification deletes the saved
code and the recorded configuration of every earlier deploy run that is no longer open and holds no pin on its
cutover backup as well, so the code of the release before a major change stays until that run's cleanup. Where the
deploy's credentials may not delete in the backup location, they stay with a warning, `update status` lists them,
and `backup prune` with credentials that may delete there removes them once they are a day old (`savedCode` in its
`--json` document). A deploy
that accepts such a run on the way names its `update cleanup --run <id>`, and so does `update cleanup` when it
refuses a later run that is not accepted.

`kestrel update rollback` of a run that a later verified deploy superseded rolls back only while the run holds the
pin on its cutover backup, the way back across a major change, and never while a later deploy is open. The later
runs then read `rolled-back`, and what they wrote is part of the loss the rollback reports. When the app stays
stopped because no previous release was left to start, the output of the command and `update status` name a deploy
of that release with the bundle of its own build when it brings kestrel-ops (the bundle in the workspace of the
failed deploy job is the new release's and would deploy it again), and otherwise a deploy the way it was deployed
before the update.

### Exit codes and questions

| Code | Meaning |
|---|---|
| 0 | Done; for `deploy` and `resume` with the new release verified. |
| 1 | A gate or check refused before production changed, verification could not tell and the run halted, verification failed and the run halted because the new release wrote or because the tool could not read what it wrote, a question had no answer, a rollback could not finish, or a rollback brought back the cutover state with no previous release left to start, so the app stays stopped and `update status` names a deploy of the previous release. The output and `update status` name the state and the next command. |
| 2 | A usage or configuration error, such as a target that cannot run an update. |
| 3 | A hard failure after the stop, after which the automatic rollback brought back the cutover state and verified it; never while the new release still runs. |

With `--json` every command prints one document with a `schema` field such as `kestrel-ops/update-deploy@1`,
holding `exitCode`, `state`, `message` and the run's report. That document and every document the tool stores
(journal, manifests, receipts, the recorded configuration) hold no credential's value of the tool, except a plain value, the
start command or the health check endpoint of the recorded configuration when it holds a credential shorter than 16
characters neither as a token of its own nor as the user or password of a URL, which is kept verbatim; a token of
its own is neither preceded nor followed by a letter, a digit, `_` or `-`, nor by a run of `.` and `/` with such a
character beyond it (the `configuration` step gives examples). A plain value that holds a credential in any other
way is kept as a fingerprint, and a start command or health check endpoint that does ends the deploy with exit 2
before anything is recorded. The recorded configuration holds every other secret of the app verbatim unless its
variable name is one the `configuration` step names, and stays in the backup location until its run is closed and
holds no pin; the name rule misses `*_PASS`, `*_CREDENTIALS` and `PRIVATE_*`, and variables whose value is a URL that carries a password, such as `DATABASE_URL` or `SENTRY_DSN`, which `update.secretEnvNames` lists. Their schema, keys, names and
every other field stay as they are; only the free-text
fields `message`, `error`, `failure`, `detail` and `problems` are masked. In a message, a question and a line for the terminal, the text the tool writes itself
(questions and their ids, command names, flags, environment names, run, backup and droplet ids, step names and
states) stays as written, also when a credential equals one of its words: with the access key `update` and the
environment `prod`, a verified deploy still reads `verified; accept it with update accept --env prod, …`,
`update status` still ends with `next: kestrel update accept --env prod --run …`, and a deploy without `--yes`
or an answer stops with `stopped: "update-stop" needs an answer (--yes or --answers). stop prod now …`. A credential is
masked wherever it occurs in text that comes from elsewhere: an answer to a question, an error of the store, an
answer of the platform, the output of a command, or a name read from the data, such as a table, a user or the
host that holds the lock. A credential of 16 characters or more is masked everywhere. A pipeline takes the next command from `run.next` of
`update status --json`, which is never masked. The update questions are `update-stop` (before the
stop; `--yes` answers it), `unsealed-stop` (after a stop that left no seal, one that went without the release's teardown, also when the replica
still shows the seal of an earlier stop; never answered by `--yes`; without an answer the previous release starts again and the deploy ends with exit 3),
`break-lock` (with `--break-lock`; never answered by `--yes`), `stale-replica` (before a rollback stops a running release
whose replica is not current; never answered by `--yes`), `unready-previous` (`update abort` finds the previous release
started, but its readiness check does not pass; never answered by `--yes`), `missing-env` (at the gate: a variable the
host names as required for the start has no value where the update looks; never answered by `--yes`),
`rollback-accepted` (the environment's name, never answered by `--yes`), `cleanup-delete` (never answered by `--yes`)
and `database-check` (the stored data differs from what the release declares, in `update prepare` and at the gate;
never answered by `--yes`); `--answers <file>` answers them in a pipeline.

The `update` block of an environment also sets the waits: `sealTimeoutSeconds` (60), `syncWindowSeconds` (120),
`renderTimeoutSeconds` (600) and `readyTimeoutSeconds` (300). `restore --backup` waits up to `syncWindowSeconds`
for the app's acknowledgement as well. `readyTimeoutSeconds` bounds every wait for a start to become ready: the
deploy's start and, once more, the readiness check of its verification, the start of the previous release in a
rollback or an abort, the start again after a refused rollback, and the starts of `restore --backup` and of
`backup create --freeze`.
