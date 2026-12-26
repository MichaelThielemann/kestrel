# kestrel-target-cloudfoundry
A target for `kestrel-ops` (and so for `kestrel status`, `kestrel backup`, `kestrel restore` and
`kestrel update`) that stops, starts, describes and updates one app in a Cloud Foundry space through the `cf`
CLI. Besides `cf`, the target starts
only the commands of `{ "command": [...] }` sources in `vars`; `cf` must be on `PATH` and logged in.

```
pnpm add -D @michaelthielemann/kestrel-ops @michaelthielemann/kestrel-target-cloudfoundry
```

Requires Node 22.18 or later and cf CLI 8.

## Configuration
The `target` block of an environment in `kestrel.environments.json` names this package as its adapter:

```json
{
  "target": {
    "adapter": "@michaelthielemann/kestrel-target-cloudfoundry",
    "app": "site-api",
    "org": "example-org",
    "space": "production",
    "readyUrl": "https://site-api.example.net/api/ready",
    "manifest": "deploy/manifest.yml",
    "vars": {
      "storage_secret": { "command": ["pass", "show", "example/storage-secret"] },
      "session_secret": { "env": "SESSION_SECRET" }
    }
  }
}
```

| Key | Meaning |
|---|---|
| `app` | The app's name in the space. Every `cf` call names this app or its guid and no other; an app that serves the public output next to it, such as a static web server, is never stopped, started or changed. |
| `org`, `space` | Where the app lives. The target reads `cf target` and refuses with exit 2 while cf targets another org or space; it never switches the target itself. Stop, start and the droplet change go to the app's guid through the v3 API, so switching cf to another space during a run cannot redirect them; before `cf apply-manifest` and `cf logs`, which take the app's name, the target reads `cf target` and the app's guid again and refuses with exit 2 when either changed. |
| `dir` | The directory of the deployed app's `package.json`, relative to the environments file (default `.`). The installed versions of its dependencies, and of `kestrel-replication-sqlite` and `kestrel` they bring along, are recorded in each backup and tell `kestrel-ops` whether the runtime seals its replica. Run the commands from a checkout of the deployed state. Only packages that this `package.json` declares, and the runtime packages they bring along, count; without a `package.json` in `dir`, as in the bundle that `kestrel-ops` writes, nothing is recorded and the runtime version is unknown. The description names the directory as `packagesFrom`; an update ignores the versions read from the project it runs in, which then holds the new release. |
| `stopGraceSeconds` | Optional, default 15, at most 600. How long a stop waits after the stop request when it sees no instance shut down; see Stop below. Set it to at least the platform's graceful shutdown interval (10 s unless the operator changed it). |
| `readyUrl` | Optional for status, backup and restore; required for `kestrel update`, whose prepare and gate refuse with exit 2 without it. After an instance reports `RUNNING`, the target waits until this URL answers 200, and verification tells 200, 503 and 403 apart through it; a 200 whose body is not a JSON object, for instance one a proxy cut, still counts as ready, and verification warns about it. The gate of a deploy asks it once from the deploying machine while the app runs and warns when that cannot be made (any answer other than 200 or a 5xx, such as a redirect, 401, 403, 404 or 429, a timeout that a second try repeats, or no connection); see `update.refuseUnreachableReadiness` of `kestrel-ops`. `kestrel status` reads from the `progress` of its answer what the app still builds in the background. |
| `manifest` | Optional. A manifest that holds the app's entry, read by `applyManifest()`. |
| `vars` | Where each `((name))` placeholder of the manifest gets its value: `{ "env": "NAME" }` or `{ "command": ["argv", "..."] }`, as for storage credentials. A name consists of letters, digits, `_` and `-`; cf reads a dot as a field path. |

## Behaviour
- **Status** reads the app's state, the desired instance count of its `web` process and the state of each
  instance through the v3 API (`cf curl`). An app reads `stopped` once it reports `STOPPED` and no instance is
  in any state but `DOWN` or `CRASHED`; an instance that is `STARTING` or `STOPPING` counts as running.
- **Refusals.** `kestrel-ops` reads the target in `status`, `backup create` and `restore` into the environment; a live
  backup only describes the app, a frozen backup and a restore also stop and start it. `backup list`,
  `backup verify`, `backup prune` and `restore --to local` never read it. An app scaled to more than one
  instance, or one with an active deployment (a rolling or canary push), ends each of these reads with exit 1
  before anything is stopped or started, the live backup included: two instances would write to the same
  replica. So does an app scaled to 0 instances, started or stopped, naming `cf scale <app> -i 1` and
  `cf stop <app>`: no instance would ever become ready, so a restore ends before it changes anything.
- **Stop** sends the stop action to the app and waits until it reads `stopped` with no instance; a status read
  that fails during the wait is repeated until the stop timeout (120 s). The Cloud Controller answers the stop
  request before the instance receives its stop signal, so the instance's shutdown, in which the replica is
  synced and sealed, runs after the answer. A Cloud Controller with the `STOPPING` instance state (property
  `cc.app_instance_stopping_state`) lists the instance as `STOPPING` until its container is gone, and the
  target waits for that. Without that state the instance reads `DOWN` at once; when the target sees no
  instance shut down, it waits until `stopGraceSeconds` have passed since the stop request. When cf answers
  the stop request with an error but the app reads `STOPPED` afterwards, the target goes on waiting as after
  an answered stop. When the stop request fails otherwise or the wait fails, the error says that the app may
  stay stopped and names `cf start` to start it again.
- **Start** repeats a failing status read for up to 30 s, then sends the start action; when cf answers that
  request with an error but the app reads `STARTED` afterwards, the start counts as done. Readiness is an
  instance in state `RUNNING`, and then `readyUrl` answering 200 when it is set; a failing read during that
  wait counts as not ready yet and is repeated until the wait ends. A `cf curl` that does not finish within
  120 s or ends by a signal counts as a failing read.
- **Repeated reads.** Every read of the v3 API (a `GET` through `cf curl`), `cf target` and `cf app --guid` is
  tried up to three times, 2 s and 5 s apart, when cf exits with an error, or when `cf curl` answers no JSON (such
  as the error page of a gateway, with exit code 0), a document of another shape, `CF-ServiceUnavailable` or
  `CF-RateLimitExceeded`. So one such answer while the app is stopped for an update, during its verification or
  during a rollback does not end the step. A call that writes (`POST`, `PATCH`, `DELETE`, `cf apply-manifest`) is
  never repeated, nor a call that did not finish in time or ended by a signal, nor another error the API names
  (such as `CF-ResourceNotFound`), nor a `cf target` that names another org or space. A wait with a deadline (stop,
  start, readiness) can run past it by the pauses of its last read. A `cf curl` that exits with an error just before
  `callTimeoutMs` runs out is repeated as well, so one read can take up to three times `callTimeoutMs` (120 s each by
  default) plus the pauses. The last try of a read asks for the response
  headers (`cf curl -i`), so its error names the HTTP status.
- **Describe** records the app's guid, its current droplet (null only when the platform answers that the app
  has none), its newest revision (guid and version, or null) and the names of its environment variables,
  never their values, next to the installed package versions. A read that fails ends the description with
  exit 1.
- **Evidence** for a stop without a seal lists the app's recent stop and crash events and, from
  `cf logs --recent`, the lines that report a teardown or replication failure.
- A backup or restore promotes a replica generation: an app instance starts on an empty disk and restores the
  newest generation of its replica.

Messages name the cf command and its exit code, never what cf printed; the one exception is an answer of
`cf curl` that is no JSON, whose first 200 characters the message quotes, never a response header, and never a body
that begins like JSON (`{` or `[`) but does not parse, which is only counted. An answer of another shape than expected
is named by its fields, without the values.

What cf wrote to standard error about a failed call stands on a line `output: …` of its own, on standard error of the
command only: it is in no message, no `--json` document and no journal. It is one line of at most 300 characters, and
every secret the run has read, such as the storage credentials, is masked in it before anything is cut. After that only
known forms are shown: plain words, numbers of up to five digits, guids, times, host names with a port, and URLs
without user, query and fragment. Every other word reads `[redacted]`: a key, a base64 or URL-encoded value, an e-mail
address, also a long number or a name such as `site2` that mixes letters and digits. After `key=`, a flag, JSON, or the
name of a variable or a credential with a colon the rest of the line is left out, since a value can go on over several
words. The name after `as`, `user` or `username` and a path in a home directory are masked too, since they name a person.

A secret that the run does not know and that has no such sign before it is not recognized when it has one of the shown
forms: a plain word, words joined by `-`, `_`, `.` or `/`, camel case such as `CorrectHorse`, up to 14 capital letters,
a number of up to five digits, or a guid.

It is shown only for calls that carry no value of the app: `cf target`, `cf app`, `cf create-package`,
`cf download-droplet`, and `cf curl` without a request body of the app itself, its web process and instances, droplets,
revisions, start and stop, of a droplet, of deployments and of audit events. For a read of the app's variables,
`cf apply-manifest`, `cf stage-package`, `cf logs` and every other call it is dropped; the messages of
`cf apply-manifest` and of a `cf curl` with a request body say so. The details the platform gives for an error of the API,
and for a droplet that ended as `FAILED` or `EXPIRED`, are shown the same way.

Colored and trace output are switched off, also when `CF_TRACE` is set in the caller's environment. A failing `cf app <app> --guid` is reported as a
missing app or an expired cf session, which `cf target` does not reveal.

## Manifest and variables
`applyManifest()` (an update step; the target refuses unless the app is stopped) reads the manifest as cf
does, as YAML 1.1 with `<<` merge keys and `yes`/`no` booleans, with unquoted dates and clock times such as
`2026-11-14` and `03:00` kept as strings and integers kept digit for digit, also beyond the exact range of a
JavaScript number, and reduces it to its `version` and the app's resolved entry, so the
other applications and blocks a shared manifest describes stay untouched. Placeholders are found as cf finds
them, `((name))` and `((!name))`. It runs `cf apply-manifest -f <manifest> --vars-file <vars>`. The values of
the placeholders that entry uses are resolved from `vars`, written into a file only the current user can read
(mode 0600, in a directory with mode 0700) and removed when the call ends, also when it fails, the process
exits or SIGINT, SIGTERM or SIGHUP arrives during the call. No value is ever passed on a command line, and the
target never runs `cf set-env`. A placeholder without a source in `vars`, a placeholder with a dot (cf reads
`((db.url))` as the field `url` of the variable `db`), an entry that sets `instances`, or the `instances` of
its `web` process, to anything but 1, or a manifest without the app ends with exit 2 before cf runs.
`setDroplet(guid)` makes a staged droplet current, also only while the app is stopped.

## Updates
The target implements the update interface of `kestrel-ops`, which `kestrel update` and the deploy job's
`node .kestrel-ops/run.mjs deploy` drive (see the repository's `docs/operations.md`):

- **Preflight** reports the desired and running instances, an active deployment and the health check type, so the
  update's gate can name what is wrong. It also makes, as reads that change nothing, the requests the later steps of
  an update make (the app, its current droplet, droplets, revisions, environment variables, the web process and the
  audit events of the last minute) and refuses with exit 1, naming the path, when the platform answers one of them
  with an error or an unexpected document; `update prepare` and the gate of every `update deploy` end there, before
  anything is stopped.
- **Staging** uploads the release directory (`update.release.dir`) as a package of the app and stages it into a
  droplet while the app keeps running; a staging failure leaves the app as it was.
- **Configuration**: the app's variables, health check, memory, disk, start command and instance count are read
  before the update changes them, the values of secret variables (those the host names, those `vars` fills, those
  `update.secretEnvNames` of `kestrel.environments.json` lists and every variable whose name contains `SECRET`,
  `TOKEN`, `PASSWORD`, `KEY` or `HASH` in any case) only as salted fingerprints, and every other value as the app
  has it, also one set with `cf set-env`, one a placeholder filled before the manifest dropped it, and one the name
  rule misses (`*_PASS`, `*_CREDENTIALS`, `PRIVATE_*`, a URL with a password such as `DATABASE_URL`). The record
  stays in the backup location until `update cleanup`, or a later verified deploy, deletes it once its run is
  closed and holds no pin. The release's configuration is applied from `manifest` while the app is stopped,
  and a rollback puts the recorded configuration back verbatim. Before anything changes, `update prepare` checks
  that every placeholder of the manifest has a source in `vars`, and the gate of a deploy also resolves every
  source, so a missing source or an unset variable ends with exit 2 while the app still runs; `update resume`
  refuses with exit 2 to swap in a release whose manifest or sources differ from those the gate checked.
- **Swap**: `setDroplet()` makes the staged droplet current, only while the app is stopped; promotion of the
  migrated database, the swap and the start run as one step of the update.
- **Verification** probes the readiness of the app (200 ready; 503 with a JSON body whose `state` or `code` is
  `"booting"` still starting; any other 503 or another 5xx not ready; any other answer, such as a redirect, 401,
  403, 404 or 429, a timeout or no connection unverifiable) and reads the crash events since the start. Point the app's health check at a liveness path that
  answers while the app boots: Cloud Foundry restarts an instance whose health check fails for longer than its
  timeout, also during a long first start after an update.
- **Retiring** lists the app's droplets and revisions and deletes every droplet but the current one once the new
  release passed verification, after its bits were saved into the backup location, so neither `cf rollback` nor
  an old pipeline run can start an old release on converted data. A droplet of a container image has no bits to
  save and is deleted all the same. A download that fails is tried three times; when all three fail, the previous
  droplet is deleted all the same, and a later `update rollback` brings back the cutover state with the app
  stopped.

## API
`createTarget(config, { root, clock })` is the factory `kestrel-ops` imports. `cloudFoundryTarget(config, deps,
options)` builds the same target with another environment for cf (`env`), other waiting intervals
(`pollMs`, `stopTimeoutMs`, `readTimeoutMs`), another limit for one `cf curl` (`callTimeoutMs`) and other pauses
between the tries of a read (`retryDelaysMs`, `[2000, 5000]` by default; `[]` tries each read once).

## Testing
The package's tests put a stub `cf` first on `PATH` that hands each call to a fake space in the test process,
and run backup and restore end to end through `kestrel` against MinIO (`pnpm test:s3`).

Not included: apps with more than one instance, rolling or canary deployments, other process types than `web`.
