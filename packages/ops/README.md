# kestrel-ops
Verified backups, restore and updates for a Kestrel instance that keeps its SQLite database in a
`replication-sqlite` replica and its media in an S3-compatible bucket. A backup holds the database, every
original the media rows reference and the public output of the delivery prefix; a restore brings all three
back in one run, after a backup of the state it replaces; an update moves the instance to a new release with a
verified cutover backup, a migrated copy of its database and an automatic rollback.

The package is a library and a runner. `runOps(argv)` and `runUpdate(argv)` from
`@michaelthielemann/kestrel-ops/run` take a command line and return its exit code; `writeBundle()` writes a
self-contained `.kestrel-ops/` directory that a deploy job runs with nothing but Node and the platform's client:

```
node .kestrel-ops/run.mjs status --env prod
node .kestrel-ops/run.mjs backup create --kind scheduled --env prod
node .kestrel-ops/run.mjs deploy --env prod
node .kestrel-ops/run.mjs update status --env prod
```

Requires Node 22.18 or later. The only external programs it starts are the app command of a `local`
target, `ps` where `/proc` cannot tell a local app's start time, the commands of `{ "command": [...] }`
credential sources and the local start of a release that `update.localBoot` configures, each without a shell;
other targets come as their own packages.

## Commands

| Command | What it does |
|---|---|
| `status` | Target state, newest replica generation, its seal and age, where the site keeps its files and what the store holds besides them, backups, open runs, held locks, clock skew against the store, whether the app's own credentials can delete backups, and what the running app still builds in the background, as a percentage. Exit 1 when it finds a problem: see below for what counts. |
| `backup create [--freeze] [--kind manual\|scheduled\|cutover]` | Writes a backup and verifies it. `--freeze` stops the app first and starts it again afterwards; without it the database comes from the replica of the running app, and a stale replica of a running app is reported after the backup is written (see below). |
| `backup list` | Every backup of the environment, with its verification state and pins; one that lacks stored files is marked (`lacksFiles` in the JSON document). |
| `backup verify <id>` | Verifies a backup again from what the backup location holds and records the result next to it. Exit 1 names the failing part or key; stored files the backup lacks since it was taken are named in a warning each and do not change the result; an id the location holds nothing under is reported, and nothing is written under that id (the run leaves its journal entries and lock trace like every writing command). |
| `backup prune [--dry-run]` | Removes backups beyond the retention of their kind, the objects nothing refers to any more and the saved code and recorded configuration of earlier releases that no rollback of an update needs any more. |
| `restore --backup <id> [--no-safety-backup]` | Restores a backup over the environment. |
| `restore (--at <time> \| --generation <name>) [--no-safety-backup]` | Restores the database the replica held at a time, or a whole replica generation, over the environment; originals, the public site and every other stored file stay as they are (see [Restore from the replica](#restore-from-the-replica)). `<time>` is ISO 8601 with its offset, such as `2026-11-27T14:59:00Z`, or epoch milliseconds. |
| `restore --to local <dir> (--backup <id> [--with-media] \| --latest \| --at <time> \| --generation <name>) [--keep-sessions \| --scrub-accounts]` | Writes a backup's database, the newest replica generation, the replica's state at a time or a whole generation to `<dir>/kestrel.db` without login sessions. The copy holds the user accounts with their password hashes, the second factors and the audit entries with client addresses, so keep it as private as the database. `--scrub-accounts` empties `authn_users`, `mfa_factors`, `audit_entries` and `events_queue` (every queued event, pending ones included, whose payloads carry client addresses and usernames) before the file is written, so no deleted row stays readable in it, and cannot be combined with `--keep-sessions`; nobody can then sign in except through the `bootstrap` user of a local `authn-multi` configuration, which the start creates in the empty `authn_users`, and an event the copy had not delivered yet is gone. The rows of applied lockout recoveries (`authn_recoveries`, `mfa_recoveries`) stay without their account id, and no event is sent for them. The copy still holds the names other tables keep as a snapshot, which can be sign-in names: the author names in `revisions_entries` and, with `workflow-default`, `actorName` and `scheduledByName` in `workflow_history` and `byName` in `workflow_schedules`. With `--keep` the working directory's `local-source.db` still holds the deleted rows in its free pages; the directory is created with mode 0700, and the file is not vacuumed again. The JSON result names the removed rows per table in `scrubbed`. `--with-media` needs `--backup`; `--latest` skips an unfinished placement of a failed restore on top of the replica, names it, and copies the generation before it; `--with-media` adds the originals under `<dir>/blobs/` after the `confirm` answer, asked before anything is written, directories included, and refuses first, naming `blobs.jsonl`, when that list holds another number of entries than the manifest counts; when the backup holds originals whose keys differ only in case (as 5.x media keys can) and `<dir>` lies on a file system that does not tell such names apart (macOS by default), it refuses first, naming both keys. Files are written with mode 0600, new directories with 0700; a run that fails removes the files and the directories it created. |

Every command takes `--env <name>` (optional when the file names one environment), `--json` (one JSON
document on stdout, with a `schema` field such as `kestrel-ops/restore@1`), `--yes`, `--answers <file>`,
`--keep` (keep the local working directory) and `--break-lock`, and only the options its line above names.
Exit codes: 0 done, 1 a check failed or a step was refused, 2 a usage or configuration error, such as an
invalid `kestrel.environments.json`, or a project `package.json` that is not JSON when `backup create` or
`restore` records the project's package versions in a manifest. An option the
command does not take, a malformed backup id, or one of another environment ends the run with exit 2 before
it resolves credentials, loads the target or writes anything. With `--json`, a failure prints
`kestrel-ops/error@1` (`message`, `element`, `code` when the cause has one of its own, and `backupId` when a backup was written and verified before the
failure, such as a frozen backup whose app does not become ready again), usage errors included; a journal
entry that cannot be written after the work is done is a warning on stderr and changes neither the document
nor the exit code.

An error or a warning names what failed and the cause; `cause unknown`, followed by the technical text, stands for a
cause the tool does not know. Where the app was stopped or the store changed, it also says what state is left behind.
Below it follow, on stderr only, `hint: …` with the fix when one is known, and `output: …` with what a program said,
for a target that hands it on. A fix that can lose something names it: `hint: check the site, or restore the
pre-restore backup prod-…, which discards what was saved since`. Neither line is part of the `--json` document or the
journal, so read the `message` there and stderr for the fix.

Every rebuild of a replica generation (a backup, a restore, the plan and the loss reports of an update) checks the
snapshot and segments against their checksums. A generation whose `sealed.json` names a Kestrel version is rebuilt
only from objects with a checksum and refused otherwise; in any other generation, which a release before 6.1 or a
placement wrote, an object without a checksum is applied unchecked, while every checksum that exists is still
checked. Such a rebuild is reported once per generation and run on stderr (`generation <name> was rebuilt with at least <n>
object(s) that carry no checksum, …`), and the `--json` document carries `uncheckedRebuilds: [{ generation, count
}]`, `count` being the most objects one rebuild of the generation applied unchecked; the field is absent when every
object was checked.

## kestrel.environments.json
One file in the project root describes every environment. It holds no secret values, only where they come
from.

```json
{
  "environments": {
    "prod": {
      "production": true,
      "target": { "adapter": "local", "dir": "../app", "database": "data/kestrel.db", "command": ["node", "server.mjs"], "disk": "ephemeral", "readyUrl": "http://127.0.0.1:4100/ready" },
      "storage": {
        "bucket": "example-bucket",
        "endpoint": "https://s3.example.net",
        "region": "eu-central-1",
        "credentials": { "accessKeyId": { "env": "OPS_ACCESS_KEY" }, "secretAccessKey": { "command": ["pass", "show", "example/ops"] } }
      },
      "app": {
        "replicaMaxAgeHours": 26,
        "credentials": { "accessKeyId": { "env": "APP_ACCESS_KEY" }, "secretAccessKey": { "env": "APP_SECRET_KEY" } }
      },
      "backups": { "prefix": "kestrel-backups/", "maxAgeHours": 25, "retention": { "cutover": 5, "scheduled": 14, "manual": 10, "pre-restore": 5, "maxAgeDays": 90 } }
    }
  }
}
```

- `storage` is the app's bucket, reached with the tool's own credentials. `prefix` (default empty) is the
  `prefix` of the app's `blobstore-s3`: every key below, and every key a media row stores, is relative to it.
  `requestChecksumCalculation: "WHEN_REQUIRED"` leaves out checksum trailers a store may reject. `region` is
  required next to an `endpoint`; without an endpoint it may come from `AWS_REGION` or the AWS config file.
  Without `credentials` the AWS SDK's default chain applies: the `AWS_*` variables, `~/.aws/credentials` or
  the instance's role. A request to either store that opens no connection, or sends and receives nothing, for 60 s
  fails as a timeout and is tried again up to three attempts in all, so a store that stops answering ends the
  command with exit 1 instead of holding it; a transfer that keeps moving data, such as a large droplet, is never
  cut off. A store that answers a server-side copy only once the copy is done (AWS S3 answers early) therefore
  fails the copy of an object that takes longer than 60 s.
- `app` describes what the app writes. Where the files are comes from the modules of the project, and
  `replicaPrefix`, `mediaPrefix`, `deliveryPrefix` and `derivedPrefixes` are only needed when no module names a
  place; see [Where the files are](#where-the-files-are). `foreignPrefixes` (default `[]`) lists prefixes of the same
  store that another system writes: no command reads, backs up or changes what lies there. `media` (default `{ "collection": "media_items", "keyField":
  "key", "checksumField": "checksum" }`) says where the rows keep an original's key and its sha256.
  `app.credentials`, when given, are only used by `status` to prove that the app cannot delete backups.
  `app.replicaMaxAgeHours` (a positive whole number) is how old the newest replica generation of a running app may
  get before `status` and `backup create` report it as stale; see "Stale replica and old backups".
  `app.replicaSigningKey`, a credential source like the storage credentials, is the `signingKey` of the app's
  `replication-sqlite`: with it, every generation the tool places carries a signed checksum, and a rebuild from the
  replica, for a backup, `restore --at` or an update, refuses an object whose checksum carries no signature of the
  key. Every command reads it when it is set, and exits 2 when its source gives nothing. See "Signed backups and
  replicas" in the operations guide for introducing and replacing the key.
  A backup records the `siteId` of `<prefix>replica.json`, the marker `replication-sqlite` writes, in its manifest;
  `restore` and `update rollback` refuse to place it under a marker that names another site or holds no readable
  one, before they stop the app. That keeps a backup of one site out of another site's replica. It does not protect an
  environment block that points at the wrong replica as a whole, since `update deploy` and `update rollback` back up
  and place the same replica. The tool never writes the marker.
- `backups.prefix` is the backup location; `backups.storage` puts it in another bucket. It must lie outside
  every app prefix and outside anything served publicly: a backup holds the whole database, password hashes
  and second factors included. The app prefixes must not lie inside each other either. While either rule is
  broken, `backup`, `restore`, `update prepare` and `update deploy` stop with exit 2 before they write anything,
  `backup list` excepted, and `status` lists the problem. The commands that continue or end an update run take the places
  from its journal and go on. `maxAgeHours` (a positive whole number, not set by default) is how old the newest
  verified backup may get before `status` reports a problem. Give the app's credentials an explicit deny on the
  location; `status` reports `protected from the app: yes` only when a delete with them is refused.
  `retention` holds the counts of backups `prune` keeps per kind and the optional `maxAgeDays` (a positive whole
  number, not set by default), the age after which `prune` removes a backup whatever the counts say; see
  "Retention and prune". A file that sets `maxAgeDays` needs this version of kestrel-ops or later: the schema of
  earlier versions rejects an unknown key and stops with exit 2. Several environments may share one location: prune
  keeps every object a backup of any of them refers to.
- `production` (default `true`) makes every restore that changes something ask for the `access-changes` answer.
- A credential is `{ "env": "NAME" }` or `{ "command": ["argv", "..."] }`, run without a shell, its standard
  output taken as the value with one trailing newline removed. A command that is not on `PATH`, does not
  finish within 60 s (a password manager waiting to be unlocked), prints more than 1 MiB or exits with an
  error stops the run with exit 2, naming which of these happened but never what it printed. Values stay in
  memory. Every line the tool writes to the terminal, questions included, passes a redactor that masks them,
  also where one is part of other text. A control character of a stored value, such as a user name, or of a command's output is
  printed as its escape, such as `\u001b`, in the `--json` output too. The documents it stores (journal, manifests, verifications, receipts,
  the recorded configuration) and the `--json` output hold names, ids, keys and hashes, never a credential's
  value. A plain value of the recorded configuration is kept as a fingerprint when it holds a credential of 16 or
  more characters, or a shorter one as a token of its own or as the user or password of a URL, and verbatim
  otherwise; a shorter credential stands as a token of its own where it is neither preceded nor followed by a
  letter, a digit, `_` or `-`, nor by a run of `.` and `/` with such a character beyond it. So `minio:minioadmin`,
  `minioadmin.` and `s3://minioadmin` are fingerprints, while `kestrel-media`, `kestrel.example.net` and
  `https://kestrel.example.net/kestrel` stay verbatim for the access key `kestrel`, and `s3://kestrel` is a
  fingerprint. A rollback restores the start command and the health check endpoint verbatim, so no fingerprint
  can stand in for them: when one of them holds a credential by the same rule, the deploy ends with exit 2 before
  it records anything. The recorded configuration is kept in the backup location until its run is closed and holds
  no pin: it holds a secret of the app verbatim unless the variable's name contains `SECRET`, `TOKEN`, `PASSWORD`,
  `KEY` or `HASH` in any case or is listed by the host or in `update.secretEnvNames`. The name rule misses
  `*_PASS`, `*_CREDENTIALS` and `PRIVATE_*`, and variables whose value is a URL that carries a password, such as
  `DATABASE_URL` or `SENTRY_DSN`; list those in `update.secretEnvNames`. Their schema, keys, names and every other
  field are written as they are; only the free-text fields
  `message`, `error`, `failure`, `detail` and `problems` are masked, since a failed call may quote what it was
  sent. A credential that is part of a fixed text, such as an access key `kestrel`, therefore never changes a
  schema, key or name. In terminal lines, questions and messages, what the tool writes itself (questions and
  their ids, command names, flags, environment names, run, backup and droplet ids) stays as written even when a
  credential equals one of its words, so `next: kestrel update accept --env prod --run …` stays copyable with
  the access key `kestrel`; a credential is masked wherever it occurs in text from elsewhere, such as an answer
  to a question, an error of the store, an answer of the platform or a table, user or host name read from the
  data, and a credential of 16 characters or more is masked everywhere. `run.next` of
  `update status --json` names the next command for a pipeline.

- `update` (optional) configures updates: `release.dir` (default `.`), the directory a target stages as the new
  release, relative to the environments file; `localBoot`, the start of a release on this machine that applies
  content migrations to a database copy (`command`, `dir`, `env` with the placeholders `{database}`, `{blobs}`,
  `{port}` and `{build}`, `readyPath`, `timeoutSeconds`); and the waits `sealTimeoutSeconds` (60),
  `syncWindowSeconds` (120), `renderTimeoutSeconds` (600), `readyTimeoutSeconds` (300) and `cleanupAfterDays`
  (14); `refuseUnreachableReadiness` (optional, default off), which makes the gate of a deploy end with exit 1 before the
  stop when the readiness URL of the running app answers anything other than 200 or a 5xx, such as a redirect,
  401, 403, 404 or 429, times out twice or cannot be reached from the machine that deploys, instead of only warning (a file that sets it needs this version of kestrel-ops or later); and `secretEnvNames`, a list of variable names of the app whose values a deploy records only as a
  fingerprint, besides the names the host lists and every name that contains `SECRET`, `TOKEN`, `PASSWORD`, `KEY`
  or `HASH` in any case (every other variable is recorded verbatim). A file that sets `secretEnvNames` needs this
  version of kestrel-ops or later. See [Update](#update). `restore --backup` also waits up to `syncWindowSeconds`
  for the app to acknowledge the restored generation (see [Promotion](#promotion)), and every start the tool makes, also those
  of `restore --backup` and `backup create --freeze`, waits up to `readyTimeoutSeconds` for the app to become
  ready.

### Where the files are
A module that stores files names the parts of the blob store it writes, from its own configuration. The project's host
plugin collects them in `blobAreas` of its `ops` hook, each with a prefix, a role and the module. A prefix that ends with
`/` stands for every file under it, any other one for the one file of that name, so `redirects.json` does not cover
`redirects.json.old`. An area may add `rest`, a regular expression that what follows the prefix has to match as a whole:
`backup-blobstore` names the versions and checksums of its copy that way, and `.*` makes a prefix without `/` stand for
every file that begins with it.

| Role | Files | In a backup | `restore --backup` | `update rollback` | `update cleanup` |
|---|---|---|---|---|---|
| `replica` | the database | rebuilt into `db.sqlite` | a new generation | a new generation | untouched |
| `originals` | uploaded files | those a media row references | puts back what is missing or differs | the same | deletes those only the cutover backup references |
| `delivery` | the public site | all | sets the public site to the backup's | the same | untouched |
| `derived` | files the app writes again, such as image variants | listed, not copied | untouched | untouched | untouched |
| `transient` | files of running work, such as an import that waits for its confirmation | left out | untouched | untouched | untouched |
| any other role, and every file in no area | stored content | all | puts back what is missing or differs, deletes nothing | puts back what is missing, deletes nothing | untouched |

A file belongs to the longest area that holds its key. Files in no area are never dropped in silence: `status` and
`backup create` name their number, size and place, a backup holds them, and no command deletes them. When they belong to
a module of the project, name its area; when another system writes them, add the prefix to `app.foreignPrefixes`. The
backup location and the clock probes are never part of a backup. `restore` replaces a stored file that changed since the
backup only when its `pre-restore` backup holds the present version; otherwise, also with `--no-safety-backup`, the file
stays and a warning names it.

The settings of `kestrel.environments.json` and the areas of the modules work together per place (`replicaPrefix`,
`mediaPrefix`, `deliveryPrefix`):

| Setting | Modules | What happens |
|---|---|---|
| absent | name one place | that place applies |
| set | name the same place, or none | the setting applies |
| set | name another place (`area-differs`) | a command that writes ends with exit 2 before it changes anything; the message names both prefixes and the module, the hint the line to remove. `status` reports it as a problem |
| absent | name several places (`area-several`) | the same; set the one that applies |
| absent | name none (`area-unnamed`) | the same; the message says which place is missing and why the modules did not name it |

A module whose prefix is empty (`area-whole-store`) is refused the same way, since its files cannot be told from every
other file of the store. The code stands in `code` of `kestrel-ops/error@1`. `derivedPrefixes` adds to the derived areas
of the modules.

A project whose configuration does not load cannot name its areas. The settings then apply, a warning names the reason,
and a place without a setting ends the command. So an emergency restore works from a broken project: enter the three
prefixes, which `areas` in the `manifest.json` of the newest backup names. `update rollback`, `abort`, `accept`, `resume`
and `cleanup` ask neither the modules nor the settings: they take the places the gate of the deploy recorded in the
journal, and the settings only for a run of a release that recorded none. `app.foreignPrefixes` is the exception: with an
entry added since the deploy, the `pre-restore` backup leaves the files there out as well. The rollback still puts back a
file there that the cutover backup holds and the store lacks, because the release it undoes may have deleted it.

When only some modules could name their areas, for example because the host finds no file for one of them, the named
places apply, a warning gives the reason, and the files of the others are stored content.

A stored file the store does not hand out, for example because access to it is denied, ends `backup create`, and a deploy in
its `precopy` step before the stop, with exit 1 and the code `stored-file-uncopied`; the message names the file. The `pre-restore` backup, which
`restore` and `update rollback` take of what they replace, goes on without it: a warning and `stored.unreadable` in its
`manifest.json` name the file and the reason. In the same way a restore or rollback goes on when a stored file cannot be
compared or put back. It never reports that nothing differed when it could not compare a stored file, left a changed one in
place or left one out. The warning names the first five files, the
journal all of them: those that could not be compared or put back, those that changed and stay, and those a restore leaves
out because the areas of today keep something else there. They stand in `failed`, `kept` and `left` under `stored` of the
`restore-delivery` record of a rollback, which `update status` shows, and in `storedFailed`, `storedKept` and `storedLeft`
of a restore. The database, the originals and the public site are not covered by this: a
failure there ends the command, and running it again repeats the step.

`backup create` and the gate of a deploy warn when a place differs from the newest backup's, which happens when the
project they run in is of another release than the app. After a module moves to another prefix the files under the
earlier one are stored content, and backups keep holding them until you delete them.

Credentials that may list only parts of the store work as well: the areas are listed one by one, and a warning says that
files outside them are unknown. The manifest keeps the reason in `stored.incomplete`, as it does when the listing of the whole
store fails for another reason during a `pre-restore` backup. `backup verify` names what a backup lacks for one of these
reasons in `lacks` and in a warning each; that alone does not make it fail. `backup list` marks such a backup, and
`restore --backup` and a rollback warn before they stop the app that they do not bring these files back; the journal has
all of them in `lacks` of the `restore` or `rollback` record.

## Targets
A target stops, starts and describes the app. `local` runs it on this machine: `command` is started in `dir`
in the background as its own process group with only the variables in `env` (and `PATH`), its pid kept in
`.kestrel-ops.pid` with the process's start time (from `/proc` on Linux, from `ps` elsewhere, such as macOS). A
stop sends SIGTERM to the whole group and resolves once no process of the group is left, so a wrapper that ends
at once, such as `sh -c` running several commands, does not hide an app still in its teardown; while any process
of the group runs, the app counts as started. A command that cannot be started, such as a missing program, ends
the run with an error instead of a crash, exit 2 when the program is missing or not executable. A pid file
written before the machine last booted, or whose pid now belongs to a process that started at another time,
names no running app and nothing is signalled. A pid of another user's process, or one whose start time is
missing in the file or cannot be read, reads as `unknown`, and the tool refuses to stop it or to restore over it.
`disk: "ephemeral"` removes the database before each start, so the app restores the newest replica
generation, as a container with an empty disk does; a restore then promotes a generation. `disk:
"persistent"` keeps the file, and a restore places the database as `<database>.restore`, which
`replication-sqlite` applies at the next start. Any other `adapter` is a package name, resolved from `root`
(then from where kestrel-ops is installed) and imported; it must export `createTarget(config, { root, clock })`.
A package that cannot be found stops the run with exit 2 as not installed, one that fails to load with exit 2
and the cause; `writeBundle()` copies each adapter the environments name, with
its dependencies, into the bundle. `root`, against which relative paths such as `dir` resolve,
is the directory that holds `kestrel.environments.json`; in a bundle that is `.kestrel-ops/` itself.

## Backups
```
<location>backups/<id>/manifest.json
<location>backups/<id>/db.sqlite          VACUUM INTO, integrity-checked
<location>backups/<id>/blobs.jsonl        per original: key, size, etag, sha256 of its row, object, objectEtag
<location>backups/<id>/site.jsonl         per key of the delivery prefix: key, size, etag, object, objectEtag
<location>backups/<id>/stored.jsonl       per stored file outside both: key, size, etag, object, objectEtag
<location>backups/<id>/derived.jsonl      per key of a derived prefix: key, size, etag (not copied)
<location>backups/<id>/verify/<time>.json each verification result
<location>backups/<id>/pins/<run>.json    a run that keeps the backup from prune until it ends
<location>objects/<key>@<etag>            the bytes, shared by every backup that has this version
<location>stored/<key>@<etag>             the same for the files of stored.jsonl
<location>runs/<run>/…                    the journal, one object per step
<location>locks/<run>/…                   the lock trace
<location>recent/<yyyymmdd>/<n>.json      the id of each backup written that day, numbered from 0
<location>placements/<env>/<generation>/<run>.json  a generation a restore began to promote
```

The id reads `<env>-<yyyymmddThhmmssZ>-<kind>-<4 hex>`. Every key is written once and never overwritten: a
verification, a pin, a journal entry or a lock heartbeat is a new key, so a store whose overwrites are only
eventually consistent never serves a stale version of any of them. `manifest.json` is written last; a backup
without one is incomplete.

The database comes from the replica, rebuilt from the newest generation, so it is the state the app shipped,
not a file copied from a disk. The instance-lock files a running app keeps next to its database
(`instanceLockFile()` of `@michaelthielemann/kestrel/instanceLock` and the `.info` file beside it) are therefore never part of a backup, and no
restore writes or removes them: the `local` target places a restored database as `<file>.restore` and the app
applies it at its next start. The originals are the keys the media rows reference, copied server-side into
`objects/` through the admin client of `kestrel-blobstore-s3` (`createS3Admin().copy` with `ifMatch` set to the
listed ETag): the store refuses the copy when the original changed in between, a store that ignores
`x-amz-copy-source-if-match` is caught by reading the source's ETag again, a store that refuses the header even
while the source has the listed ETag gets that and every later copy of the run without it, checked by comparing
the source's ETag before and after, and a copy whose size or ETag does not
match is removed. The key is then listed again and the new version is copied. A copy whose ETag differs while the
source still has the listed one is kept (a multipart or KMS-encrypted source has no MD5 ETag). `objectEtag` in
`blobs.jsonl` and `site.jsonl` records the ETag the copy got. When `backups.storage` names another bucket or
other credentials, the bytes are read with `If-Match` and written with the source's Content-Type, and an
original that does not hash to the checksum of its row stops the backup. A referenced original missing in the
store is recorded in `missingAtBackup`. A `pre-restore` backup takes a damaged original as the store holds it
instead of stopping: it hashes the originals that verification samples, records every original whose bytes do not
match the checksum of its row in `mismatchAtBackup` with the sha256 it found, warns about each, and verification
accepts that sha256 for them. So a restore that repairs an overwritten original still writes its undo backup.
Stored files outside the originals and the public site are copied the same way, into `stored/`. One that changes each
time it is copied does not stop the backup: a warning names it, and `stored.changing` of the manifest lists it.
`manifest.json` records in `areas` where the files were and in `stored` how many other files the backup holds, by place.
With `--freeze` all of them are copied once while the app runs and only the
difference after the stop. While an instance runs, the newest generation of the replica is rebuilt and checked before
that: when it cannot be, the backup could not be written and an app on an empty disk could not start again, so the
command ends with exit 1 and `nothing was stopped or changed`. Take a new snapshot of the running app with
`replication.snapshot`, then run the backup again.

A frozen backup records how the replica proves the stop was complete. A runtime that seals its replica
writes `gen/<generation>/sealed.json` at teardown: the backup reads `sealed`, whatever version the target
reports, once a listing shows every WAL segment the seal counts, and builds the database from that listing; a
listing that keeps lacking one stops the backup with exit 1. A seal can also name the version of
`@michaelthielemann/kestrel` the app ran (`kestrelVersion`, see the replica layout of kestrel-replication-sqlite);
when the versions a backup records tell no Kestrel major, its manifest takes `major` from that field. A seal
without the field, as 6.0 releases write it, still reads `sealed`, and its backup then records `major` 6. Without a
seal the backup reads `unsealed` (the process stopped without teardown, so frames written after its last sync may
be missing); it shows the time of the last shipped segment and needs the answer `unsealed-stop`. The same holds when
the seal of the newest generation was there before the stop: the app that was stopped had shipped nothing since its
start, and the seal is that of the stop before. Backups that
earlier releases of the tool wrote may read `unsupported` or `unknown`; they restore like any other. A frozen
backup of an app whose target reports a replication runtime before 6 is refused with exit 1 before the app stops:
such a runtime seals nothing; back it up live, or finish its update to 6 with the 6.x CLI first. A newest generation reads `placed` when a restore of this environment recorded its placement,
it has the plain time name of a promotion, holds `origin.json` but neither a WAL segment nor `applied.json`, and
the journal of the restore that placed it shows no start of the app after the promotion: no app started from
it, so its snapshot is the whole database and no answer is needed. A generation the app began itself, which
carries a copy of `origin.json` until the restore is acknowledged, and a promoted generation the restore started
the app from are `unsealed` after a kill like any other. A backup of a running app reads `live`. A runtime numbers the segments of a generation
consecutively, so whatever the seal, a listing that shows a later segment without an earlier one is listed
again, and a gap that stays stops the backup with exit 1, naming the missing number. The `local` target reads the runtime version from
the packages the app resolves, also when it gets `replication-sqlite` through another package.

Verification works only from what the backup location holds: it downloads `db.sqlite`, compares its sha256
with the manifest, runs a full `integrity_check`, counts the rows of every table, checks that `blobs.jsonl`,
`site.jsonl` and `stored.jsonl` hold as many entries as the manifest counts and that the delivery keys hash to its `pathsSha256`
(a list cut at a line boundary still parses, so only the manifest tells it is short), checks that every original
a row references has an entry and an object of the recorded size and that every delivery key and stored file has one, and
hashes a sample of originals (25 or 2 %, whichever is more, at most 200) against the checksum of their row.
Listings may lag behind writes: an object the listing does not show yet is looked up with a HEAD before it
counts as missing, a backup copies a key only after a HEAD found no object under it (an object there whose size differs from
the source's is damaged: the backup stops with exit 1 and names it, and never writes over it), and the delivery prefix
is listed until two listings agree.

### Stale replica and old backups

A running app writes a snapshot into a new replica generation at least once per `snapshotSeconds` of its
replication (24 h by default). `status` and `backup create` without `--freeze` measure the age of the newest
generation while the target is started; a stopped target is not checked, and a generation stamped after the clock is
not stale. A newest generation that is much older has a cause the object store alone does not show, so the message
names the signs in the server's own status (`replication.readStatus`, the health route or the system page of an
admin). More than one can stand there at a time:

| Sign in the server's status | Cause | What it means | Fix |
|---|---|---|---|
| the note `sync-behind`, a `lastSyncAt` that is old or null (also without a note, when no sync runs at all), or no answer from the server | the sync stands still | uploads and publishes still work, but a start on an empty disk loses what was written since, and every backup taken from the replica lacks it too | the last error that the note or the log of the app names |
| the note `write-back-failed`, also beside `sync-behind` | the disk of the database takes no write, mostly because it is full, so snapshots pause | the replica is complete up to the time the note names, and a start on an empty disk loses the rest | free space on that disk, or fix the reason the note names |
| the note `snapshot-failed` | the store does not take the snapshot, for example because the upload takes longer than its client waits | the replica is complete as long as `lastSyncAt` goes on | the fix the note names; then wait for the time it names, or call `replication.snapshot`; do not restart the app to clear the note, since a new process ships nothing before its first snapshot is stored |
| the note `lock-lost`, or a server before 7.0 | `lock-lost` hides the three notes above, and a server before 7.0 shows them without these codes, if at all | open until `lastSyncAt` and the log of the app tell | as the log of the app says |
| a `lastSyncAt` of the last minutes and none of these notes | `snapshotSeconds` of the app is above the limit, or the place of the replica (`files:` in `status`) is not the prefix the app writes to | with a wrong prefix, `backup create` backs up the wrong replica | raise `app.replicaMaxAgeHours`, or correct the place (see [Where the files are](#where-the-files-are)) |

Raise the limit only in the last case: in every other one it silences the finding while the replica falls behind.

- With `app.replicaMaxAgeHours` set, an older generation is a problem: `status` ends with exit 1 and lists it,
  and `backup create` writes and verifies the backup as usual, then warns and ends with exit 1, with `ok: false`
  in its `--json` document. The run counts as done in the journal.
- Without it, the limit is 26 hours (the 24 h default snapshot interval plus a margin) and the finding is a
  warning with exit 0 in both commands, so a project whose app uses a longer `snapshotSeconds` does not fail.
  Set `app.replicaMaxAgeHours` to report it as a problem; use a value above `snapshotSeconds` in hours.
- `status --json` lists what the running app still builds in the background, such as the reference index after an update, as
  `building: [{ what, percent, failed? }]`, read from the `progress` of the answer of the target's `readyUrl`; `null` when the
  app does not run, the target has no `readyUrl` or the URL answers no JSON object. It is a warning and not a problem.
- `status --json` carries the age as `replica.ageMs` and the warnings as `warnings`; `backup create --json` carries
  `replica` with `generation`, `lastFrameAt` and `ageMs`, measured against this machine's clock. `backup create` writes
  no probe into the app's store for it.

`status` also ends with exit 1 when the store's clock differs by more than 30 s from this machine's; when a held lock
has no heartbeat for three intervals (30 minutes), which a run that is still working never shows; when an update run
stands in an open state (`deploying`, `down`, `verifying`, `halted`, `rolling-back`) and neither its own process nor a
process that continued it holds a lock with a recent heartbeat, with the command `update status` names as next; and,
with `backups.maxAgeHours` set, when the newest verified backup of any kind is older than that, or no verified
backup exists. A running scheduled backup or update, whose lock beats, is no problem.

## Restore
1. The backup is verified again and its database downloaded, then the app is stopped and must report stopped with no
   instance. What ends the restore before the stop leaves the app running, and the message ends in `nothing was
   stopped or changed`: a clock or a target that could not take the restored database, a store that does not answer, a
   missing answer, and a cancel with SIGINT or SIGTERM up to the moment the stop begins. When an instance runs, the
   newest generation of the replica is rebuilt too, since an app on an empty disk starts from it again when the
   restore ends early. When it cannot be rebuilt, the running app may hold the only sound copy of the database: the
   restore says so and asks `unreadable-current`, and `access-changes` in a `production` environment, before the stop.
   After it, `unreadable-current` is not asked again, and `access-changes` only when the replica can be read then,
   with the changes it lists. A new snapshot with `replication.snapshot` makes the replica readable first. When such a
   restore fails after the stop and the app cannot start from the replica, run the same restore again: it brings back
   the chosen state without that replica. A target that reports no instance for a running app gets these questions
   after the stop. A backup taken while the public site was under another prefix is refused before the stop,
   and so is a backup
   of another Kestrel major than the environment runs, unless the answer `other-major` accepts it. The backup's
   major is the one the versions in its manifest name, else its recorded `major`; the running one is the one the
   newest deploy run of the update journal left running (its target versions once verified, its starting versions
   or its cutover backup's major once rolled back or aborted), else the one the target reports. When either is
   unknown, the restore warns and goes on. Before the stop it also compares the app's secret environment variables
   with the salted fingerprints `backup create` recorded in the manifest (`secrets`). A variable the host names in
   `storedDataSecretEnvNames` (the keys that seal second factors and known devices) that differs or is gone stops the
   restore unless the answer `secrets-changed` accepts it, which `--yes` never gives: the restored second factors and
   known devices of every account stop working then, and a single administrator is locked out; put the earlier value
   back first. Any other differing variable is a warning. A backup without fingerprints, or a target that cannot
   compare them, is reported as not checkable; a target that cannot read the app's variables, such as `local`,
   records and compares nothing. When the host plugin gives no facts, because it is refused, fails or is built for
   another kestrel, it is unknown which variables the stored data depends on, so every differing one needs the
   answer; the message names the reason. `update rollback` reports a secret it cannot put back the same way, as an error for
   a name in `storedDataSecretEnvNames`, and goes on without a question.
2. The stopped replica is rebuilt and compared with the backup. The report counts, per table, the rows the
   restore drops, reverts and brings back, the audit entries the backup does not hold, and the access changes: users
   created, deleted or deactivated, changed roles and reset second factors. A restore that would bring back
   revoked access, or any restore of a `production` environment, needs the answer `access-changes`.
   A users or factors table that only one side holds counts as empty on the other, so every user of the backup is
   listed as brought back when the stopped replica has none. When neither side has the users table (a site
   without login), the report says `access changes not checked: no authn_users table` instead of `none`, and its
   `loss.access.checked` is `false`; no question follows from that. When the stopped replica has `authn_users`
   without `authn_sessions` or the other way round, or a login table lacks a column the comparison reads, the report
   cannot be built: the restore warns, writes `loss: null`, and asks `access-changes` in every environment before it
   goes on, as for an unreadable replica. An update rollback then lists nothing and asks for the environment's name.
   When the stopped replica has no generation or its newest one cannot be rebuilt (a listing that does not settle,
   or a segment that stays missing, also against its seal), there is nothing to compare:
   the restore goes on only with the answer `unreadable-current`, asked here when step 1 did not, and a missing seal
   asks nothing more. A store operation that fails
   while the replica is read, such as a timeout, or a signal that arrives then, ends the restore before it
   changed anything and starts the app again.
3. A `pre-restore` backup of the stopped state is written and verified, so the restore itself can be undone
   with `restore --backup <that id>`. Only `--no-safety-backup` skips it; when the `pre-restore` backup fails,
   the restore ends before it changed anything and its error names that flag. Over an unreadable replica it holds
   every original under the media prefix, the delivery keys and the stored files but no database (`db` is null in its
   manifest); `restore` refuses such a backup, and its `blobs.jsonl`, `site.jsonl` and `stored.jsonl` name the objects.
4. Every original of the backup whose key is missing or holds other bytes is copied back. No original is
   deleted; ones uploaded after the backup stay and are listed. A copy back over a key is a single CopyObject
   request (or a write, across buckets) that never removes the key when it fails or reads back late.
5. The public site is set to the backup's: keys that differ are written, then keys the backup does not
   know are removed. This, `update cleanup` and `backup prune` are the only places the tool deletes data.
   A key whose size matches but whose ETag is neither the recorded one nor the copy's (a store that encrypts
   with KMS gives every write a new ETag) is compared by its sha256, so a second restore stays a no-op there
   too; a written delivery key counts as read back once a HEAD shows its size with an ETag other than the one before.
6. Every other stored file of the backup that is missing is copied back, and one that differs is replaced when the
   `pre-restore` backup holds its present version. None is deleted; see [Where the files are](#where-the-files-are).
7. The login sessions of the restored database are emptied: everyone signs in again.
8. The database is promoted as the newest replica generation, or placed as `<database>.restore`, and the app
   is started. `<database>.restore` is copied under a temporary name next to it, flushed and then renamed, so a
   start never finds a partial file.

When nothing differs from the backup apart from login sessions, the restore asks nothing more, starts the app
again and changes nothing; the sessions stay. When it stops
before its first write to the app's store (a copy or removal in step 4 to 6, or the promotion or placement in
step 8), it says the store is unchanged and starts the app again; after that write, until step 8 started the app,
the app stays stopped and the output says so, naming the `pre-restore` backup when there is one. Once the app was started, the output says
that instead: an app that does not become ready ends the restore with exit 1, while a check that fails once the
app runs again, such as reading its acknowledgement or writing a journal entry, is a warning: the restore ends
with exit 0, `unconfirmed` when the acknowledgement could not be read.

Before it writes the snapshot of its promotion, a restore records the generation under
`<location>placements/<env>/`. A restore that stops between the snapshot and `origin.json` leaves an unfinished
placement: a recorded generation with a snapshot and nothing else, which a runtime that understands
`origin.json` refuses to start from. Only a recorded generation counts; one a runtime wrote, such as the
generation holding only a snapshot that an app wrote, never does. `status` names an unfinished placement as a problem, and `backup create` refuses while it is the newest
generation. The next restore warns about it, reads the generation before it as the current state, never ends as
a no-op while it is the newest, and promotes a complete generation after it. A restore that stops after
`origin.json` but before the app started leaves a complete placement (`placed`); the next run starts the app from
it and ends as a no-op. A no-op that starts the app from a promoted generation the app has not acknowledged (one
with `origin.json` and no `applied.json`, such as a placement) waits like a promotion until the store's time and
this machine's clock have reached the second after its name (see below).

### Restore from the replica
`restore --at <time>` rebuilds the database the replica held at that time: the newest generation whose snapshot
was taken at or before it, with its WAL segments up to the first one stamped after it. `restore --generation <name>`
rebuilds a generation with every segment it holds. An unfinished placement of an earlier restore and a generation with
`abandoned.json` are never chosen; naming one with `--generation` is refused. A time before the snapshot of the oldest generation, a name the replica
does not hold, a segment number that stays missing in the listing among the segments up to the time (for
`--generation`, anywhere in the generation), and a point that holds the data of another release than the one that
runs end with exit 1 before the app stops, as does a replication runtime before 6, which this tool does not serve. A point's release is the one the newest generation an update placed at or before it brought:
the `promote` of a deploy brings the release it deploys, the `re-promote` of its rollback the release it rolls back
to, as the update journal of the backup location records them; a generation placed with `origin.json` of kind
`upgrade` that the journal does not record brings an unknown release. When such a placement lies between the point
and the newest generation, the point's release must be the known release of the newest one. A point from before an
update that was rolled back needs no known release when that rollback placed the last of them: both hold the data of the
release before that update. An unrecorded placement right before the point still refuses it. A redeploy without
`kestrel update` leaves no record in the journal, so a point from before it passes this check. Segment numbers that
stay missing right after the last segment up to the time, before the first one stamped after it, cannot be placed
before or after the time: after the warning and the `confirm` answer the restore rebuilds the generation without the
segments from the first missing number on, so the restored state ends at the last segment before them. Given
together, `--backup`, `--latest`, `--at` and `--generation` are a usage error (exit 2).

The state is rebuilt and checked with SQLite's `quick_check` while the app still runs, so a damaged or missing object of
the replica, or a signature that does not match, ends the restore with exit 1 and the app goes on as before. Until the app
stops it still saves. What it saves after `--at` is discarded, as asked for. With `--generation <name>` of the generation
it writes to, or a time that is not over yet, the restore reads the replica again after the stop and takes that too. When
this second rebuild fails, the restore goes on with the state rebuilt before the stop, and a warning, also in the
`warnings` of `--json`, names the time where that ends; what was saved after it is lost. A state the app could not add to
any more, such as an earlier generation, is complete, and nothing is lost when it cannot be read a second time. When the point lies in another generation after the stop, or other segments
are missing there, the restore ends with exit 1 and starts the app again; when the replica could not start the app again,
it goes on with the state rebuilt before the stop and the same warning.

The replica reaches back as far as `replication-sqlite` keeps generations, `retentionSeconds` (48 hours by
default); raise it to reach further. `--at` is compared with the times in the segment names, which the app stamps
by its own clock in whole seconds: a time inside a second includes the segments stamped with that second, and an
app whose clock runs off shifts the point by as much. The restore takes the whole database back to that time and discards everything
written since, on every collection.

Before the `confirm` answer the restore warns, and the JSON document lists in `warnings`, that it changes neither
originals nor the delivery prefix: outputs of documents created or moved after the time stay online until they are
removed, since the app renders again only the outputs its restored database knows, and an original deleted for good
after the time stays missing. Otherwise it runs like [Restore](#restore) steps 1, 2, 3, 6 and 7, with the rebuilt
state in place of the backup: it stops the app, reports what the restore discards (asking `access-changes` in a
`production` environment or for access changes), writes the `pre-restore` backup, empties the login sessions, promotes
the database with `origin.json` of kind `restore` and source `<generation>@<time of the last segment applied>` (or
installs it on a target that keeps its disk) and starts the app. Its `kestrel-ops/restore@1` document carries `point`
(`generation`, `requestedAt`, null for `--generation`, `lastFrameAt`, the time of the last segment applied, and
`segments`), `warnings`, `loss`, `safetyBackup`, `sessionsDeleted`, `promoted` and `acknowledgement`. `backupId` is
absent, as are `noop`, `originalsRestored`, `newerOriginals` and `delivery`, which only `restore --backup` carries.

### Promotion
A promoted generation is a `VACUUM INTO` copy without `-wal`, named `gen/<yyyymmddThhmmssZ>/snapshot.db` by
the store's time rounded up to the next second and at least one second after the newest generation, one without a
snapshot or with `abandoned.json` included, since the store may still finish its snapshot. That
plain time name is listed and restored by every replication runtime, which takes the newest generation by
name. Its checksum `snapshot.db.sha256` is written before the snapshot. Next to it, written after the snapshot as
the last file of the placement, `origin.json` (`{ kind,
source, requestedAt, nonce }`, `requestedAt` as ISO 8601) lets a runtime that understands it
report the restore through `replication.checkRestored`, so `delivery.checkBuild` renders every output again,
and acknowledge it with an `applied.json` in the promoted generation carrying the same nonce once the run that
read the report ended without failure. A runtime writes it at the end of its first successful `replication.sync`
after the start, which a cron trigger runs up to a minute later. Once the app is ready, the tool reads that file
for up to `update.syncWindowSeconds` of the environment (120 s by default, also without an `update` block) and
reports `applied`, or `unconfirmed` with a warning that names the key to look for when it does not appear in that
time; the runtime then reports the restore once more on its next start, which renders the output one more time.
`restore --backup` and `restore --at` refuse with exit 1, before the app stops, a target that reports a
replication runtime before 6, which writes no `applied.json`. The three files follow the formats `replication-sqlite` defines (its README,
"Replica layout"). A runtime that ignores
`origin.json` still restores the generation; the restored delivery prefix then stands for the rendered
output.

Promotion refuses unless the target is stopped with no running instance, when this machine's clock is more
than 30 s off the store's, and when the newest of these generations is stamped more than 30 s after the store's time,
since the app could only start once the store's time passed the new name; the restore checks all three before it writes the `pre-restore` backup, so a
refusal leaves the store as it was and starts the app again. The store's time comes from the `LastModified` of
a probe object found by listing (`createS3Admin().serverTime`, the probe lies under `.kestrel-clock/` and is
removed again; credentials that may not remove it get the measurement all the same and a warning, once per
command), since some stores send no usable `Date` header. It is measured at the store
the replica lives in: in the backup location when that shares the app's store, otherwise below the replica
prefix, outside the keys a runtime reads. `status` shows the same measurement. The generation is listed until it is the newest in
consecutive listings, then read back, hashed and integrity-checked; the app starts once both the store's time
and this machine's clock have reached the second after its name. A runtime names every generation it starts after
the ones it listed, so the generation the app starts sorts after the promoted one.

## Update
| Command | What it does |
|---|---|
| `update prepare [--full-media]` | Preflight, plan and rehearsal on a copy of the newest replica generation; writes the receipt a deploy with a version change or a pending storage migration needs. |
| `deploy` | In the deploy job: gate, staging while the app runs, recorded configuration, precopy, stop, seal, verified cutover backup, migration of a copy of its database, promotion, swap and start as one step, verification; after a passed verification the older releases are deleted, after a failed one the cutover state comes back when the new release wrote no stored content (login sessions, added audit entries and the tables that the modules of the release or `instanceStateTables` name as instance state are none; what a module of the release changes at its first start and names in `settled` is taken over from the copy before the promotion), otherwise the run is `halted` and the release keeps running. |
| `verify` | Verifies the running release of a halted run again. |
| `update accept`, `rollback`, `resume`, `abort` | Close, roll back, continue or end the newest deploy run, or the one `--run <id>` names. |
| `update status` | Every update run of the environment from the backup location, with its hosts, state, next command and the time and downtime of each step, and the saved code and recorded configuration of earlier releases that a retire could not delete and `backup prune` removes. Takes no lock. |
| `update cleanup [--dry-run]` | After `cleanupAfterDays`: removes the originals only the cutover backup still references and releases its pin. A deploy pins its cutover backup only for a change of the major, unknown running versions or a pending storage migration; a rollback or an abort that brought the previous release back releases the pin as well. |
| `update bundle [--out <dir>]` | Writes `.kestrel-ops/` with the release's versions, the target manifests, the module packages whose storage migrations a deploy runs and the host facts `RunOptions.host` passes. |

`runUpdate` takes the same `RunOptions` as `runOps`, plus `releaseRoot` (the directory `update.release.dir` is
relative to), `host` (the facts a host plugin contributes) and, for tests, `updateSteps` and `updateCommands`. It
refuses a target that does not implement `UpdateTarget` with exit 2, takes the lock for every command but `status`,
writes into the journal of the deploy run it continues, and exits 0, 1 (also for a run that is `halted`), 2 or 3 (rolled back automatically); with
`--json` it prints `kestrel-ops/update-<command>@1`. The migration of the cutover copy downloads its database again
on every run, writes blobs to the app's store only as server-side copies or new keys, and applies content
migrations through `update.localBoot` with an environment of exactly its configured values. The repository's
`docs/operations.md` describes an update step by step.

## Questions
| Id | Asked | `--yes` |
|---|---|---|
| `confirm` | before a restore stops the app, before `--with-media` downloads | answers yes |
| `unsealed-stop` | a stopped replica without a seal, or with one that was there before the stop | never |
| `access-changes` | a restore of a production environment that changes something, one that brings back revoked access, or one whose access changes cannot be listed; before the stop when the replica of the running app cannot be rebuilt | never |
| `unreadable-current` | a restore over a replica without a generation or with one that cannot be rebuilt; before the stop when an instance of the app runs. `update rollback`, `update abort` and an `update resume` that rolls back a started release ask it over such a replica too, always before the stop | never |
| `stale-replica` | `update rollback`, `update abort` or an `update resume` that rolls back a started release, before it stops a running release whose replica shows neither an object nor a proof of a sync younger than `update.syncWindowSeconds`: a stop without a seal would lose what the replica lacks | never |
| `unready-previous` | `update abort` before the promotion, when the previous release was started already and its readiness check does not pass or cannot be made from this machine; the answer ends the run all the same, and with the answer in `--answers` the command does not wait for a check this machine cannot make | never |
| `missing-env` | `update deploy`, before the stop, when neither the app's own variables nor the configuration of the release give a variable the host names in `requiredEnv` a value; `update prepare` warns about it. A value from anywhere else, such as a variable group, a bound service or the start command, is not looked at: accept when the app gets it there. An answers file that is kept for later updates also accepts a variable a later release starts to need | never |
| `prune-delete` | before prune deletes | answers yes |
| `break-lock` | `--break-lock` finds a lock another run holds | never |
| `update-stop` | before a deploy stops the app | answers yes |
| `rollback-accepted` | `update rollback` or `update abort` after accept, or before it once the stopped new release holds stored content it wrote since its start; `update resume`, `update rollback` or `update abort` of a rollback that already started the previous release, once the stopped replica holds what that release wrote since; any of them once the app was started by hand after the run had stopped it, when it saved something; the answer is the environment's name | never |
| `cleanup-delete` | before `update cleanup` removes originals | never |
| `other-major` | a restore of a backup another Kestrel major wrote than the environment runs | never |
| `secrets-changed` | a restore of a backup taken with another value of a secret variable the host names in `storedDataSecretEnvNames` than the app has now, before the stop; the `--json` result lists the variables in `secrets` | never |

`--answers <file>` is a JSON object from id to answer (`"yes"` or `"accept"`); a relative path is read from
the directory the tool is called in, and a file that is missing or not JSON stops the run with exit 2. Without a terminal and
without an answer, the run stops at the question with exit 1.

## Retention and prune
`backup prune` keeps the newest verified backups of each kind (default `cutover` 5, `scheduled` 14, `manual`
10, `pre-restore` 5); only verified backups count. A failed or unverified backup stays while it is newer than the
oldest verified one kept, or, when its kind has no verified backup, while it is among the newest of the count.
Prune also keeps every backup pinned by a run that has not ended (a run without an end entry, active in the last
two hours), every backup an update pinned until its pin is released, and the newest verified backup of each Kestrel
major (named by the manifest's versions, or by its `major` when it records no versions), then removes the objects
no kept backup refers to.

A backup holds the whole database, so an account, a password hash, a second factor or a media original deleted in the app
lives on in every backup taken before, and a restore of such a backup brings it back. The counts alone bound only
the number of backups, not their age: on a quiet site the kept ones can be old, and without `maxAgeDays` the newest
verified backup of each Kestrel major stays without end, such as the last one of the major before an upgrade.
With `backups.retention.maxAgeDays` set, a backup whose id is older than that many days is kept neither by the count
of its kind nor as the newest of its major. The age is that of the backup, not of its latest verification. The newest
complete verified backup of the environment that holds a database, one a restore can use, stays whatever its age,
so a failed schedule never empties the location, and the pin of an update or of a run that has not ended and the
one-day limit below (measured by the newest write under a backup, which a verification renews) still keep a backup. A deploy within a major that has no storage
migration pending pins nothing: its cutover backup is then kept by the `cutover` count only, goes after
`maxAgeDays`, and `update rollback` of that run is refused from then on. A deploy that pins its cutover backup until
`update cleanup` keeps it for that long. Backups of other environments at the same location are not touched, and the
objects they refer to stay.
The `pre-restore` backup of a failed restore stays pinned in `backup list`, but once that run ended it counts
towards the retention of its kind like any other. Nothing younger than a day is removed. A backup reuses an object it finds
under `objects/` or `stored/` without writing it again, so the object's age does not protect it; a backup the listing does
not show yet still counts, since prune reads the backups of today and yesterday from `recent/`, which it finds
by key, not by listing, and forgets older days there. It refuses while another run is open (a journal
without an end entry, active in the last two hours) or holds the lock, and when the `blobs.jsonl`, `site.jsonl` or `stored.jsonl`
of a backup it keeps cannot be parsed or holds another number of entries than its manifest counts, since the
objects that backup refers to are then unknown. A backup's
verification state is the result of its newest verification; a `manifest.json`, `blobs.jsonl`, `site.jsonl` or `stored.jsonl`
that cannot be parsed fails it. Interactive runs ask before deleting;
`--dry-run` only lists. Prune deletes a backup's `manifest.json` before its other keys, so a prune that stops
halfway leaves a backup that `backup list` shows as `incomplete` and the next prune removes. A run that deletes also removes, after the backups and objects that are due, the clock and
protection probes older than an hour that a refused delete left under `.kestrel-clock/` or `probes/` of the backup
location, and below the replica prefix when the backup location lies in a store of its own; a probe its credentials
may not list or delete there stays, and the prune warns once and ends as it would without it. Prune also removes the
code and the configuration of earlier releases that update runs of the environment saved
(`updates/<env>/runs/<run>/droplet-*` and `configuration.json`) and no rollback needs any more: those of a run that
is closed, holds no pin and that a later deploy superseded by retiring the older releases. That deploy's `retire`
and `update cleanup` of the run delete them themselves and leave them, with a warning, only when their credentials
may not delete in the backup location. `--dry-run` and `--json` list it as `savedCode`.

The journal under `runs/<run>/` and the lock trail under `locks/<run>/` of every run stay until prune removes them.
Prune removes both for a run of the environment that no update opened, once its last entry is older than
`backups.retention.runDays` (a positive whole number of days; without it `maxAgeDays`, else 90) and the run ended
(an end entry, or none for two hours). It keeps the trail of a run while a backup the run wrote or pinned stays after
the prune, while the run pins a backup without a release, and while a placement record of a restore names the run,
since the next backup reads it to tell whether the placed generation was started from. A lock trail without any
journal goes after the same number of days. The journals of update runs stay: `update status`, `rollback` and
`resume` read them. `--dry-run` and `--json` list the runs as `runs`; the lock trail and then the journal go, the
entries that name a run's command and backups last, so a prune that stops halfway leaves a trail the next one
recognises.

## Lock and journal
A writing command takes the lock: a start entry under `locks/<run>/`, a heartbeat every ten minutes and a
release entry. When a lock of another run stands there, the command looks once more after a short wait before it
refuses, since a store can list the start of a lock before its release. A lock without a heartbeat for two hours is stale, and `status` reports one without a heartbeat for
thirty minutes as a problem; `--break-lock` releases a lock whose run
ended without releasing it, after the answer `break-lock`. Without a conditional write the trace
cannot exclude a second operator who starts at the same moment, so serialize runs where they are started
(one operator, or an exclusive deploy environment). The journal records each step with its inputs and
outputs (ids, hashes, counts) under `runs/<run>/`, mirrored into the local working directory:
`$XDG_STATE_HOME/kestrel/runs/<run>` on Linux, `~/Library/Application Support/kestrel/runs/<run>` on macOS,
mode 0700, removed after the run unless `--keep`.

SIGINT or SIGTERM (Ctrl-C, or a CI job that is cancelled or times out) ends a writing command at its next
store operation, or at once while it waits at a question, with exit 1 and `interrupted by <signal>`. While it waits for
the local start of a release it ends that release first, which takes 10 s when the release ignores `SIGTERM`. What a
failure at that point does then happens: a frozen backup, or a restore that has not changed the store yet,
starts the app again, and the run releases its lock and ends its journal. A command that stops the app looks for a
signal once more right before the stop, so one that arrived until then stops nothing, and the message says so.

Ctrl-C also ends the program a step runs at that moment, such as `cf`. A command counts a step that fails after the
signal as interrupted and not as failed, and prints the failure as a warning. An update whose stop began stays open,
and the message names the command that goes on with it: `update resume` in most cases, and while the app is being
stopped only `update abort`, which starts the previous release. An `update abort` that has started that release ends the
run all the same, unless Ctrl-C also ended the `cf` it waits for the readiness check with: it then ends with exit 1, and
the run stays open for another `update abort`.

A second signal ends the process at once, with exit 130 after SIGINT and 143 after SIGTERM: none of this happens then, and
the lock stays, so the next command needs `--break-lock`.

## Testing
`@michaelthielemann/kestrel-ops/testing` exports `MemoryBucket` and `memoryStore`, an in-memory object store
that records every write and can lag listings, ignore `copy-source-if-match` or change a key just before it is
copied.

The repository's tests run backup and restore against the upgrade fixture of 6.0.1. `pnpm test:published-runtime`
installs the replication package of that release from the npm registry and runs the fixture on its module: it
rebuilds the replica as the published code does at a start without a database file, a frozen backup reads the seal
its teardown writes as `sealed`, a restore is acknowledged in `applied.json` and the published code starts from the
promoted generation and names its own generation after it, and an update to this version rolls back onto it. It needs network access and runs in CI as a job of its own.

Not included: other persistence engines than SQLite with `replication-sqlite`, more than one instance,
backups of secret values.
