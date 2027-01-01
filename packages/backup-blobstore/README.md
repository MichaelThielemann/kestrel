# backup/blobstore
Copies one local file (typically a SQLite snapshot) to `blobstore@1` and restores it to `file`.
`source` is required: it is what gets uploaded, the snapshot written by `persistence.snapshot:<source>`, so
the backup is transactionally consistent. The file of a running `persistence-sqlite` database is not a
consistent copy: it runs in WAL mode, and the transactions still in `<file>-wal` are not part of it. A
`source` that names `file` itself, or a `createBackupBlobstore` caller that leaves it out, gets
`Err(INTERNAL)` from `backup()` while `<file>-wal` holds data, with nothing uploaded. With
`restoreOnStart` (default) the file is restored during setup when it is missing – for hosts with
ephemeral disks such as Cloud Foundry. This module declares `before: [persistence@2]`, so it is set
up before `persistence-sqlite` by declaration, regardless of where either module sits in
`kestrel.config.ts`. If the file already exists and holds a restore point when `setup()` runs, was
not itself just restored, and was created during this very boot (judged by birth time against the
start of this boot; where the file system reports none, the order is not checked here), `setup()`
fails: that proves another module opened the file first. Move the named
file aside and start again – an ephemeral disk clears it for you on the next restart, a persistent
volume does not, so move it by hand there: a stale file left over from an earlier, unrelated
failure predates this boot, so this check stays quiet about it and the file still has to be moved
aside as instructed above. The pending restore's staged file and marker are left untouched either
way. When either this module or `replication-sqlite` restores the file, it writes
`<file>.restored-at` next to it: `{ "restoredAtBootStartedAt": <epoch ms this boot started> }`, plus
`"reported": true` when the restored file can be older than what was derived from the database before
it; `@michaelthielemann/kestrel-contracts/helpers/restore-sidecar` defines the format. The sidecar is
written atomically, before the restored file is moved into place, so a boot that
stops in between restores the file again on the next start. The other module, if configured on the same file, recognizes a matching boot as "this
boot already restored the file" and skips its own check — neither module has to know the other
exists. The next restore overwrites the sidecar.

`backup.checkRestored` tells the rest of a pipeline about the latest reported restore of the file: it
adds `_databaseRestoredAt` to the result, the start of the boot that restored it, or `null` when the
sidecar records none. Every restore this module does is reported: a prepared one (`backup.restore`) and
the restore of a missing file under `restoreOnStart`, since both bring back a periodic backup that can
be older than anything derived from the database since then. On an ephemeral disk that is every start.
A prepared restore of `replication.prepareRestore` is reported as well. The value stays the same in
every later boot until the next restore, so a step that keeps output derived from the database stores
the last value it acted on and treats any other one as a restore; a boot that stops before acting on it
leaves it to the next one. The member is a shared convention: `replication.checkRestored` writes the
same one, and `delivery.checkBuild` of delivery-static reads it to render every page again after a
restore. Put the step directly before that check in the pipeline that runs it at boot, for example
`["backup.checkRestored", "delivery.checkBuild", "delivery.requestIndexes"]`, and only when `file` is
the database: a step in between that writes `result` replaces it and drops the member. A file copied into place by hand is not reported; restore through `backup.restore`
instead, or render everything again yourself (for delivery-static, `delivery.markAll` for every
delivered type).

In a local start (`boot({ localStart: true })`, a start of the release on a copy of the data) the module neither reads nor
writes the blobstore: a missing file refuses the start with `local-start-without-database`, a prepared restore is left for the next ordinary start, `health()`
carries a note, and `backup.run`, `backup.restore` and `backup.listVersions` answer `TRANSIENT`, not retryable, with
`details.reason: "local-start"`.

Runs of `backup.run` in one process go one after the other, in the order they were started, also when a schedule and a
request overlap; each uploads `source` as it is when its turn comes.

`versions` (default 24) keeps timestamped copies `<key>.<iso-time>` next to the latest one and
prunes older ones; `backup.restore` takes an optional `key` from the payload to restore a specific
version, `backup.listVersions` lists them. Only names of this form count as versions: another file whose name
begins with `<key>.` is neither listed nor removed. The time in the name is when the backup was written, raised where
needed to one millisecond past the newest version in the store, so the newest version sorts last also after the clock
went back. When that puts a name more than a minute ahead of the clock, `backup.run` logs a warning with the version
that caused it, and `backup.listVersions` shows a wrong time for the new one. Each further version is named after the one
before it, so this does not end when the first of them is pruned. Check the clock of every server that backs up here;
when they are right, move all versions named after a time to come and their checksums out of the store and restart the
server.

**Checksums.** Every backup and every version gets a checksum next to it, `<key>-sha256` for `<key>` and
`<key>-sha256.<iso-time>` for `<key>.<iso-time>`, holding `{ "sha256": <hex>, "size": <bytes> }`; they sit outside the
`<key>.` prefix the versions are listed by, and the rotation removes a version's checksum with it. `backup.run`
writes, in this order, the checksum of the new version, the version, `<key>` and the checksum of `<key>`. A restore,
`backup.restore` as well as the restore of a missing file under `restoreOnStart`, compares the downloaded backup with
its checksum before anything is written next to `file`. `<key>` passes when it matches its own checksum or, when that
checksum is missing or differs, the checksum of any kept version: a `backup.run` that stopped after its upload of
`<key>` leaves the checksum of the backup before next to it, and the version it wrote first vouches for the new bytes.
Two processes that back up at the same time, or an upload of `<key>` that failed and that the store finished later,
can leave another state in `<key>` than the newest version holds. The restore then takes the newest version that
matches its own checksum instead, names it as `key` in the answer and logs a warning. When `<key>` matches its own
checksum, it is restored also when the newest version holds another state, since someone may have copied an older
version there on purpose; a warning then names that version. When no kept version vouches for `<key>`, as after a
failed upload of `<key>` that arrives once its version is pruned, or with `versions: 1` and two processes, the restore
takes the newest version if it matches its own checksum and holds the state that `<key>-sha256` names, with a warning;
keep a copy of `<key>` before the next `backup.run` replaces it. When a start on an empty disk logs one of these
warnings, its `health()` also carries it as a note, with `ok: true`, until the next start: it names the restored
version, the object that holds the other state and how to use that one. A backup that passes neither, unless the
newest version takes its place as described above, or a checksum that cannot be read, is read again with its checksum:
when they still differ, the restore is refused with `Err(CONFLICT)` (not retryable) naming both keys; when the second
reads pass, a backup ran at the same time and the restore is refused with `Err(TRANSIENT)`. A backup without a
checksum, as releases before 6.1 wrote them, is refused with `Err(CONFLICT)` carrying `details.missing: true`; a
checksum missing at the first read is read once more first. At the start each is a boot error, and no file is created;
the error names a way that needs no running app: copy the newest version that matches its checksum over `<key>`, and
its checksum over `<key>-sha256`, after keeping a copy of `<key>` to compare with. On a running app the next
`backup.run` writes the backup with its checksum again.

**What the checksums cannot tell.** A blobstore only overwrites, and an upload that was reported as failed can still
arrive at any later time, so no name, clock or checksum proves which of two states is the newer one. The warnings above
say that two states differ; to find out which one you want, download both and compare their content.

- With `versions: 0`, a late upload of `<key>` and a late one of its checksum, from failed runs with the same content,
  replace a later good backup, and the restore brings back the older state without a warning.
- When the clock ran ahead during a failed run and was corrected after a restart, the version of that run can arrive
  later and sort as the newest one; with `<key>` and its checksum of the same content arriving as well, the restore
  brings back that state without a warning.
- Let only one process back up to one `<key>`: of two at the same time, the one that read the database first can write
  last, and its state is restored with a warning; two that name a version in the same millisecond write over each other,
  and the restore can be refused although both reported success.
- When `<key>` holds a state no version vouches for and `<key>-sha256` does not name the newest version, the restore is
  refused, as after a late upload of `<key>` and one of its checksum from two failed runs, or after one late upload of
  `<key>` and a later run that stopped once it had written its version; the copy described above repairs it.

Each of these ends with the next `backup.run` that succeeds after the last late upload.

With `versions: 0` there is no version to vouch for `<key>`: a `backup.run` that stops between its upload of `<key>`
and of its checksum leaves a backup that the start refuses, and a restore that reads between the two uploads is
refused the same way. The boot error then names a repair in the store: download `<key>`, look at its newest entries,
since it can be an older backup whose upload arrived late, check it with SQLite's `integrity_check`, and write
`{"sha256": <hex of the file>, "size": <bytes>}` over `<key>-sha256`, or put the file in place yourself. With
`signingKey` set `requireSignatures: false` for that start, since a checksum made by hand has no signature. Do not
start with `restoreOnStart` off and an empty database to run `backup.run`: it replaces the only backup. Setup warns
when `restoreOnStart` is on with `versions: 0`. The checksum guards against a damaged or cut-off upload, not against
someone who can write to the blobstore: they can replace the checksum along with the backup.

**Signatures.** With `signingKey`, a secret of at least 32 characters, every checksum written also holds `hmac`, an
HMAC-SHA-256 under the key of the object's key without `<key>` in front, its SHA-256 and its size. A restore then also
requires that signature, compared in constant time: a checksum without it, or with one that does not match, is refused
with `Err(CONFLICT)` carrying `details.signature` (`missing` or `mismatch`), and at the start it is a boot error, so a
writer to the blobstore without the key cannot replace a backup together with its checksum. A version that is restored
in place of `<key>` always carries a valid signature, whatever `requireSignatures` says. A version signed for another
version does not pass either. `requireSignatures: false` restores such a backup once its SHA-256 matches and logs a
warning, while a key is introduced or replaced; it has no effect without `signingKey`. A signature does not tell the
newest backup from an older one. Introducing and replacing the key is described in "Signed backups and replicas" of
the operations guide.

`backup.restore` never writes over the running database. It downloads the blob to `<file>.restore-pending` and then
writes the marker `<file>.restore-marker` containing the key; the next start on the same disk applies them, keeps
the replaced file as described below, removes the marker and logs `applied pending restore`. A staged file without a
marker, an interrupted download, is not applied. The step result is `{ key, size, file, pending: true,
appliedOnRestart }`; **restart the process** for it to take effect. `appliedOnRestart` is `false` while a restore of
`replication-sqlite` is prepared for the same file, which the next start applies instead. Preparing a restore twice
keeps the newer one. The staged file and the marker live on the local disk, so only a start on the same disk applies
them. On an ephemeral disk, such as Cloud Foundry, a restart is a new instance with an empty disk: the staged
restore is gone and `restoreOnStart` brings back the latest backup instead. Restore a deployed app there with
`kestrel restore --backup <id>` of `kestrel-ops`.

The next start checks the staged file before it moves anything: where `backup.restore` staged a SQLite database
or `file` is one, the staged file has to pass `quick_check` and hold a table; otherwise it only has to hold something. A file that
fails is renamed to `<file>.restore-rejected-<time>`; the start goes on with the current file, logs an error and
shows a health note, and without a current file it is refused, naming the staged file. The replaced file is
renamed to `<file>.previous-<time>` with its `-wal`, and a symlinked `<file>` is followed to its target. The newest
three previous and three rejected files are kept, so the disk needs room for up to four copies besides the staged one.

With `replication-sqlite` on the same `file`, list `replication-sqlite` before `backup-blobstore`: after a lost disk
the replica, which is usually newer than the backup, then comes first. This order needs a filled replica: with an
empty one, `replication-sqlite` creates an empty database and `backup-blobstore` refuses the start, and on a
persistent disk the next start runs on that empty database. For the first start with an empty replica, list
`backup-blobstore` first for one start (or restore the database once yourself), let a sync fill the replica, then
list `replication-sqlite` first. After a refused start, move `<file>`, `<file>-wal` and `<file>-shm` away before
that. In the other order every start warns (`restore-order`) while both have `restoreOnStart` on, and when this
module fills a missing file although the replica holds data, `replication-sqlite` logs an error and shows a health
note.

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

**One process per file.** The first thing `setup()` does is take the instance lock on `file`, the
lock `<file>.instance-lock` next to it, which the operating system holds for the process: before it applies a pending restore or restores a missing file.
While another process holds the file, `setup()` fails with `instance-locked`, naming that process's
host and PID, and leaves `file`, its `-wal` and `-shm`, `.restore-pending`, `.restore-marker` and
`.restored-at` as they are; with `restoreOnStart` it creates no file and reads no backup. The lock files are
never uploaded with a backup. `persistence/sqlite` and `replication/sqlite` on the same file in the
same process share it, and teardown gives this module's share up; a `setup()` that fails gives it up
before boot reports the failure. `health()` answers `{ ok: true }` while the lock holds and `ok: false`
with `restartRequired: true` once the lock file was deleted or replaced, or another instance is recorded as its holder. `allowConcurrentProcesses: true`
skips the lock; it has to be set alike on every module that names the file, otherwise boot fails
with `invalid-module-config`. This module is set up before `persistence/sqlite`, so with the option
here and not there the mismatch shows only after this module has run without a lock, also beside a
process that holds one, and it may have applied a pending restore or restored a missing file.

Every step returns a `Result`. A blobstore `Err` (`Err(TRANSIENT)`, 503, `retryable`) passes
through unchanged; `backup.run` answers `Err(INTERNAL)` (500, not retryable, nothing uploaded) when no snapshot is
the source and the `-wal` file next to the database holds data, and when there is no file to back up
(`details.reason: "source-missing"`). A disk that refuses to read that file, or to take a restore, is `Err(TRANSIENT)`
with the cause in `details.reason`; no answer names the file, the log line does. A backup without a checksum or one that does not match it is `Err(CONFLICT)`, `backup.restore` with an unknown or missing backup key is `Err(NOT_FOUND)`
(`no backup at <key>`), an unrecognised `key` in the payload is `Err(VALIDATION)`.
`restoreWhenMissing` and the prepared restore (both in `setup`) still throw on a real blobstore or
filesystem failure – a boot error, not a request.

| Step | reads | writes | errors |
|---|---|---|---|
| `backup.checkRestored` | – | `result._databaseRestoredAt` | – |
| `backup.run` | – | `result` | `INTERNAL`, `TRANSIENT` |
| `backup.restore` | – | `result` | `VALIDATION`, `NOT_FOUND`, `TRANSIENT` |
| `backup.listVersions` | – | `result` | `TRANSIENT` |

Typical trigger: `{ cron: "*/15 * * * *", pipeline: "backupDatabase" }` with steps
`["persistence.snapshot:./data/snapshot.db", "backup.run"]`. Provides no contract.
Not included: continuous replication (see `replication-sqlite`), restore without restart.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-backup-blobstore` – module `backup/blobstore`: provides no contract; requires `blobstore@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `file` | string | yes | – |
| `source` | string | yes | – |
| `key` | string | yes | – |
| `restoreOnStart` | boolean | no | `true` |
| `versions` | integer | no | `24` |
| `allowConcurrentProcesses` | boolean | no | `false` |
| `requireSignatures` | boolean | no | `true` |
| `signingKey` | string | no | *(secret)* |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `backup.checkRestored` | When the latest restore of the file was a prepared restore or a restore of a missing file from a periodic backup, by this module or another one (adds `_databaseRestoredAt`, the start of the boot that wrote it or null, to the result) | – | `result._databaseRestoredAt` | – | { _databaseRestoredAt: number \| null, … } | – | – | no |
| `backup.run` | Back up the file | – | `result` | – | { key: string, size: number, versions: string[], … } | 500 source names file itself and its -wal file holds data, or there is no file to back up; nothing was uploaded | – | no |
| `backup.restore` | Stage the latest or a chosen version next to the file; applied on the next start on the same disk (unless appliedOnRestart is false), lost on an ephemeral disk | – | `result` | { key?: string } | { key: string, size: number, file: string, pending: true, appliedOnRestart: boolean, … } | 400 unknown version; 404 no backup; 409 the backup has no checksum, does not match it or, with signingKey, carries no valid signature | – | no |
| `backup.listVersions` | List backup versions | – | `result` | – | { versions: string[], … } | – | – | no |

<!-- kestrel-docs:end -->

## Blob areas

`blobAreas(config)` names the parts of the blob store the module writes, each with what its files are to a backup. A
host collects them in `blobAreas` of its `ops` hook, so `kestrel backup`, `restore` and `update` know them without an
entry in `kestrel.environments.json`. It reads only the settings that place files,
so it also answers for a configuration that lacks a value only the server has.

| Prefix | Role | Files |
|---|---|---|
| `key` | `derived` | the copy of the database, its versions and their checksums; a backup lists them and holds the database itself. The pattern in `rest` matches only the names the module writes, so another file whose name begins with `key` is stored content |
