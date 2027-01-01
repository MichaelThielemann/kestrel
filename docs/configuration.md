# Configuration

Reference for `kestrel.config.ts` — the operational wiring of an instance — and for the two
command line tools. Per-module settings are not here: every module documents its own config in its
README, and the generated table there lists each key with its type and default.

```ts
import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({ modules: [], triggers: [] });
```

`defineConfig` is only a typed identity function; the values are parsed against a Zod schema at
boot. The object is closed: an unknown top-level key aborts the boot.

## Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `modules` | `{ use, config? }[]` | required | The active modules, in dependency order |
| `triggers` | trigger[] | required | What starts which pipeline |
| `http` | object \| `null` | `{}` | The built-in HTTP server; `null` turns it off (embedded mode) |
| `cron.timezone` | string | time zone of the process | IANA time zone the cron expressions are read in, such as `Europe/Berlin` (see `triggers`) |
| `pipelinesDir` | string | `"./pipelines"` | Where the `kestrel` binary looks for pipeline files |
| `shutdownTimeoutMs` | integer | `30000` | Deadline for draining in-flight runs on `stop()`, see below |
| `longRunThresholdMs` | integer | `300000` | Run time from which a run is noted in `kestrel.health()` and a cron tick skipped behind it is an error |
| `stepLog` | `"all"` \| `"errors"` \| `"off"` | `"all"` | Which steps write a `step` log line (see Logging) |

`shutdownTimeoutMs` limits the drain, not the teardown; a value above 2147483647, the longest a timer of Node can wait,
counts as that. Each module's `teardown` is told what is left of it, at least
1 s. `events/queue` waits that long for a run of its worker that is still going, then leaves it behind and goes on.
`stop()` itself limits no teardown: a module that waits for work of its own can outlast the deadline, and the modules
torn down after it, the database among them, wait for it.

The grace period of the environment, after which it kills the process, has to cover `shutdownTimeoutMs`, that second and
the teardown itself, the upload of the seal of `replication-sqlite` included. Cloud Foundry gives 10 s by default, which
the default of 30000 does not fit into: set `shutdownTimeoutMs` to a value such as 5000 there.

## `modules`

```ts
{ use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data.db" } }
{ use: "./modules/my-authz/module.ts", config: {} }
```

`use` is a package name or a relative path; the file's default export must be a `defineModule()`
result. A package name is resolved from the project's `package.json`, a relative path against the
directory of the config file. Kestrel activates nothing implicitly — a module that is installed but
not listed here does not exist for the instance.

`config` is parsed against that module's `configSchema`; an invalid value aborts the boot naming
the module. Relative paths inside a module's config resolve against `deps.root`, the directory of
the loaded config file.

Setup order follows these rules, applied in order:

1. a module is set up after the provider of every contract in its `requires`;
2. and after the provider of every contract in its `optional` that is active;
3. and before the provider of every contract in its `before`;
4. and, if it declares a non-empty `emits` or has `emitsFromConfig`, after the module providing the event
   trigger hook, unless that module depends on it, so an event raised during setup can already be delivered;
5. otherwise, the listed order is kept.

A module that declares `before: [C]` is set up before the provider of `C`, regardless of where
either module sits in `modules`. Naming a contract whose provider depends on the declarer, directly
or transitively — including a module that both `requires` and declares `before` on the same
contract — is a contradiction and fails the boot as a dependency cycle, naming the path.

### One process per database file

`persistence-sqlite`, `replication-sqlite` and `backup-blobstore` keep a second process off the
database file their `file` names. Each one takes the instance lock on that file as the first thing
its `setup()` does: before it opens the file, applies a staged restore or rebuilds a missing file
from the replica or the backup. A second process that boots on the same file while the first one
runs therefore fails with `instance-locked` and leaves the database, its `-wal` and `-shm`, a
staged restore and the restore records next to it as they were. The reason names the host, PID and
start time of the process that holds the file (see [Error codes](#error-codes)).

The process needs to write the lock file. A lock on a file that cannot be written keeps nobody off, so
the start is refused with `instance-locked` there as well, for example after the user a container runs
as has changed.

The operating system holds the lock: a `BEGIN EXCLUSIVE` on the file `<file>.instance-lock` next to
the database, which is a SQLite file of its own and never a row inside the database. Nothing waits
for a timeout. The lock ends with the process, also after `kill -9`, a crash or a power loss, so the
next start takes it at once. The holder's host, PID and start time stand beside it in
`<file>.instance-lock.info`. Both files are not part of a snapshot, a replica or a backup, and they
are not restored with one: a fresh container that rebuilds the database from the replica takes a
new lock of its own. Leave both out of copies of the data directory. An in-memory database
(`:memory:`) takes no lock.

A process of another user cannot open a database Kestrel created, unless the directory lets a shared group write, see
"Permissions of the database files" in `docs/operations.md`.

The lock needs a local disk, as does the database itself: `persistence-sqlite` runs it in WAL mode,
which SQLite does not support on a network file system. On Cloud Foundry an instance does not see
the lock of another instance, so the lock does not keep two app instances apart there.

Nothing in the process may open the lock file, and nobody may delete or replace it: a read or copy
in the holding process, or removing the file, ends the lock without telling the holder.
A check every 5 s, which writes nothing, finds a deleted or replaced lock file and a holder record that
is missing or names another instance; `kestrel.health()` then reports `ok: false` with
`restartRequired: true`, and reads no file itself.

The modules of one process that name the same file share one lock, so `replication-sqlite` and
`persistence-sqlite`, or `replication-sqlite` and `backup-blobstore`, on one file boot together.
The lock files are removed when the last of them stops. `stop()` tears `persistence-sqlite` down
before `replication-sqlite`, so the lock is held until the replica has received its last WAL frames
and its seal. A module whose `setup()` fails gives its share up before boot reports the failure.

To run several processes on one file on purpose, for example with `events-queue`, set
`allowConcurrentProcesses: true` on every module that names the file. The setting has to match:
one module of the file with it and another without it fails the boot with
`invalid-module-config`, naming both modules. The mismatch is found when the second of those
modules is set up. `replication-sqlite` and `backup-blobstore` are set up before
`persistence-sqlite`, so when one of them has the setting and `persistence-sqlite` does not, it
has already run without a lock by the time the boot fails: it may have applied a staged restore or
rebuilt a missing file, and `replication-sqlite` ships and seals a generation when it is torn down
after the failed boot. This happens beside a process that holds the lock as well, so set the
option alike before the first start.

With routed types (`site-default` with `routes`), each of these processes reads the paths the others
stored before it answers an address or renders a page. This holds since 7.0.0; in 6.0.0 to 6.1.0 a
publish by the process that had not saved could remove the files of a renamed page.

A lost lock is `ok: false` with `restartRequired: true` for each module that shares it. The process
no longer holds the database alone and has to be restarted.

Worker threads of one process do not share the lock: a worker that takes it while the main thread
holds it is refused, naming this process.

A process of Kestrel 6 does not see this lock. While a `<file>.instance` heartbeat file of Kestrel 6
lies next to the database and its last heartbeat is younger than its TTL, a process of this version
refuses to start on the file with `instance-locked`. Stop the old process first. A file left behind
by a killed process of Kestrel 6 stops counting after its TTL (60 s by default) and can be deleted.

### Host-supplied defaults

A tool that writes module entries on the consumer's behalf can hand its values over as defaults
instead of as `config`:

```ts
{
  use: "@michaelthielemann/kestrel-delivery-static",
  defaults: { from: "my-preset", values: { dependencies: { render: "events" } } },
  config: { dependencies: { maxPerRender: 200 } },
}
```

`from` names the source (non-empty); `values` is an object. Boot lays `config` over `values` and
parses the result. An entry without `config` gets `values` as its config. When the merged config
is invalid, the boot error says `invalid config (with defaults from "my-preset")`, since the
offending key may come from either layer.

The merge follows three rules:

- Plain objects merge key by key, and `config` wins at every path. That includes map-shaped options
  such as a record of content types: an entry `config` gives for a key the defaults also have is
  merged into the default entry, not swapped for it.
- An array replaces the default array whole. To keep what the defaults list and add to it,
  `config` repeats the default entries; a host whose list must always survive keeps it out of
  `defaults`.
- `null`, a string, a number or any other non-object value in `config` replaces the default too.
  `null` does not bring back the schema's own default; to get that value, write it out.

The difference shows in `kestrel.describe()` and the insights manifest. A path only `values`
carries is reported as `status: "default"` with `source: "my-preset"`. A path `config` carries is
`set`, whether or not `values` also has it. Below a `config` value that replaced a default object,
such as `null`, no path reports a `source`: those paths fall back to the schema's own defaults.
Secrets are redacted the same way in both layers. See [api.md](api.md)
for the variable fields; `effectiveModuleConfig(entry)` from the package root returns the merged
config of an entry.

## `triggers`

Three forms, all equal-standing inputs to the same runner:

```ts
{ http: "GET /pages/:id",  pipeline: "readPage" }
{ event: "page.created",   pipeline: "invalidateCache" }
{ cron: "0 3 * * *",       pipeline: "cleanupSessions" }
```

- **http** — `<METHOD> <path>` with `GET|POST|PUT|PATCH|DELETE`. `:name` captures one segment,
  `*name` as the last segment captures the rest of the path; exact routes beat wildcards. Per
  segment the order is literal, then `:param`, then the end of the route, then `*rest`, so a literal
  route wins whenever it was registered. A `:param` is exactly one segment: a segment that decodes to `.`
  or `..`, or one holding a percent-encoded `/`, `\` or NUL, does not match, and neither does a
  `*rest` segment holding one of those three characters. Route parameters arrive as `ctx.params`.
- **event** — needs a module providing the event trigger hook (`events-direct` or
  `events-queue`; the bus module `events-inmemory` provides `events@1` but no hook); without one,
  configured event triggers abort the boot. An event that nothing emits is a boot warning, not an
  error.
- **cron** — five fields (minute, hour, day of month, month, day of week) with `*`, lists, ranges
  and `/step`. Numbers are decimal digits only, a range is `a-b` with a number on both sides, and
  an entry has at most one `/step`; any other form (`-5`, `1-2-3`, `0x1`, `+5`, `*/5/3`) stops the boot with
  `invalid-trigger`, the message naming the field and the part.
  The scheduler ticks once a minute; if the previous run of that pipeline is still going, the tick
  is skipped and logged as a warning, or as an error naming the pipeline and its run time once that
  run has been going for `longRunThresholdMs`. A run past that threshold also appears in
  `kestrel.health()` as a note (see `docs/architecture.md`); nothing ends it. Each minute is
  evaluated at most once, also when a timer fires a little early; minutes missed while the event
  loop was blocked are logged as a warning and not made up, nor are those of a time the process was
  down. When the system clock steps back, the scheduler logs a warning and evaluates the minutes
  from the new time on, so a minute can run again. The fields are read in the time zone of
  `cron: { timezone: "Europe/Berlin" }`, and without that key in the local time zone of the
  process. In a zone with daylight saving time, a time the clock skips does not run on that day,
  and a time the clock repeats runs twice; read the expressions in `UTC`, or choose a time outside the change, to
  avoid that. A name the runtime does not know, a fixed offset such as `+01:00` included, stops the boot with
  `unknown-time-zone`.

Only a pipeline with a trigger is reachable from outside. A pipeline without one can still be run
through `kestrel.run(name, input)` — that is how an embedded host calls it.

## `http`

Omitted, `http` behaves as `{}` and every key takes its default. `http: null` starts no server;
event and cron triggers still run.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `port` | integer 0–65535 | `3000` | `0` picks a free port |
| `host` | string | `"127.0.0.1"` | Interface to bind |
| `corsOrigin` | string | – | Single allowed origin; omitted means no CORS headers. The browser may send `Content-Type`, `Authorization` and `X-Request-Id` and may read `X-Kestrel-Run-Id`, `X-Request-Id` and `Retry-After` |
| `maxBodyBytes` | integer | `10485760` | A larger body answers 413, checked against `Content-Length` and while reading |
| `maxJsonBodyBytes` | integer | `1048576` | The limit for every JSON body, on every route, chosen by the declared `Content-Type` before reading, and for the fields of one `multipart/form-data` body together; it never raises `maxBodyBytes` |
| `maxBufferedBodyBytes` | integer | 8 × `maxBodyBytes` + 4 × `maxJsonBodyBytes` (`88080384`) | The most bytes of request bodies the server holds at the same time, 4 × `maxJsonBodyBytes` of them for JSON; a body that does not fit answers 503, see [Request bodies held at the same time](#request-bodies-held-at-the-same-time) |
| `multipart.maxParts` | integer | `120` | Parts per `multipart/form-data` body; one more answers 413 |
| `multipart.maxFiles` | integer | `20` | Parts with a `filename` per body; one more answers 413 |
| `multipart.maxFields` | integer | `100` | Parts without a `filename` per body; one more answers 413 |
| `trustProxy` | boolean | `false` | Read the client address from `X-Forwarded-For` of a trusted proxy |
| `proxyHops` | integer | `1` | Which `X-Forwarded-For` entry, counted from the right |
| `trustedHeader` | string | – | A header the trusted proxy sets to the client address; wins over `trustProxy` |
| `trustedProxies` | string[] | `["127.0.0.0/8", "::1"]` | Peers (addresses or CIDR ranges) whose forwarding headers count |
| `allow` | string[] | `[]` | IPv4/IPv6 addresses or CIDR ranges; empty means open |
| `healthPath` | string \| `null` | `"/health"` | Answers `{ ok, restartRequired, progress? }` from `kestrel.health()` without a pipeline |
| `inlineTypes` | string[] | `[]` | Content types served `inline` beyond the built-in safe set |
| `timeouts.requestMs` | integer | `30000` | `server.requestTimeout`, and how long a body may take to arrive after the headers; a body that takes longer answers 408. `0` turns `server.requestTimeout` off and leaves a body the default, 30 s |
| `timeouts.headersMs` | integer | `10000` | `server.headersTimeout` |
| `timeouts.keepAliveMs` | integer | `5000` | `server.keepAliveTimeout` |

`allow` is checked before routing, for health and CORS preflight too; an entry of `allow` or
`trustedProxies` that is neither an address nor a CIDR range aborts the boot. `image/svg+xml` in `inlineTypes` requires a module that
registers the step `sanitize.svg`, otherwise the boot aborts.

`healthPath` is a liveness probe and needs no authentication. It answers `{ ok, restartRequired }` from
`kestrel.health()` (see [`architecture.md`](architecture.md) § Module hooks and `kestrel.health()`),
read afresh on every request: 503 once a module reports `restartRequired: true`, because the process
cannot recover without a restart, and 200 otherwise — also while `ok` is false, since a module that is
not ok but needs no restart recovers on its own. While a module works on something in the background,
such as the index of `references/default` after an update, the body also has `progress`, a list of
`{ what, percent, failed? }`; `ok` stays true and the status 200. `percent` is whole and 99 at most, and
`failed: true` means that the last attempt failed and another one follows. The number of entries is left
out, since anyone may read this path. The body carries nothing else; which module is not ok, and why,
stays in `kestrel.health().modules`, for code that holds the booted `Kestrel` instance to expose behind
its own access check. A readiness probe routes on `ok`; a host that needs one answers its own route from
`kestrel.health()`. A probe from a trusted proxy that lacks the client address — without `trustedHeader`
under that option, or without any `X-Forwarded-For` under `trustProxy` alone — is checked against
`allow` by its peer address, since platform probes rarely carry those headers.

Request and response behaviour — headers, the `http` log line, client-address resolution, binary
results — is described in [`pipelines.md`](pipelines.md) § HTTP Operation.

### Request bodies held at the same time

`maxBufferedBodyBytes` limits the bodies of all requests together, so that many requests at once cannot use up the
memory of the process. It has two parts, and neither gives room to the other:

| Part | What counts in it | Size | Default | Memory of the process it can take |
|---|---|---|---|---|
| `json` | JSON bodies, and the fields of a `multipart/form-data` body, which a step may parse as JSON | always 4 × `maxJsonBodyBytes` | 4 MiB | 240 MiB, 200 MiB of it on the heap |
| `files` | `multipart/form-data` bodies without their fields | the rest of `maxBufferedBodyBytes` | 8 × `maxBodyBytes`, 80 MiB | 240 MiB, 80 MiB of it for the files themselves |

So signing in and saving go on while uploads use up their part. The last column is measured with parts filled to the
limit by the costliest content found:

- Parsed JSON is an object per value. A list of empty objects takes 21 times its bytes on the heap, and objects nested
  under a numeric key such as `{"34":{"34":…}}` take 50 times their bytes, the most of any content measured. Garbage of
  the parser comes on top of that.
- A file is held as its bytes. The copies made while it arrives and is taken out of its body stay in the process until the
  next garbage collection, which adds up to 2 times its bytes.

Both parts full at once took 430 to 480 MiB with the defaults. What a step makes of a body, such as the document it checks
or the pixels of a picture, comes on top and is not counted.

For a container with little memory, lower `maxJsonBodyBytes` first, as far as the largest document an editor saves allows:
the part for JSON is 4 times its value, and up to 50 times that part ends up on the heap.

| `maxJsonBodyBytes` | Part for JSON (4 ×) | On the heap (50 ×) | Memory of the process, measured |
|---|---|---|---|
| `1048576`, 1 MiB (default) | 4 MiB | 200 MiB | 240 MiB |
| `524288`, 512 KiB | 2 MiB | 100 MiB | 135 MiB |
| `262144`, 256 KiB | 1 MiB | 50 MiB | 80 MiB |

A heap limit of Node (`--max-old-space-size`) below the heap column plus what the application itself needs lets such
requests end the process. `maxBufferedBodyBytes` then limits the uploads: plan 3 times the bytes that are left for them.
Its smallest valid value has room for the `json` part and one body of `maxBodyBytes`, and a smaller one aborts the boot
with a message that names the smallest. A higher `maxBufferedBodyBytes` makes room for uploads only.

A body counts with the bytes that have arrived, from their arrival until its run has ended, also when the run fails or
the client has gone. The length a request declares takes no room; a request whose declared length does not fit is refused
before its body is read. A body that runs out of room on the way is read to its end without being kept, and refused then.
A body of a type the route does not accept answers 415 without being read or counted.

A refused request answers 503 `TRANSIENT` with `retryable: true`, `Retry-After: 5` and
`details: { reason: "body-budget", pot: "json", retryAfterSeconds: 5 }`, where `pot` is the part without room, and no
pipeline runs. Its `http` log line names the part, the bytes held in it, its limit and the option that raises it.

The limit protects the process, but not the routes that take a body from being blocked. A body is read before the
first step runs, so before any authentication: a client without an account can fill either part with bodies it sends
slowly. Signing in and saving, or uploading, then answer 503 until the read deadline ends those bodies with 408 and frees
their room; requests without a body are not affected.

| Body | Core server | h3 adapter |
|---|---|---|
| JSON | `timeouts.requestMs`, 30 s by default | `jsonBodyReadTimeoutMs`, 30 s by default |
| `multipart/form-data` | the same | `bodyReadTimeoutMs`; without it the request timeout of the host's server, 300 s by default in Node, which checks it every 30 s |

So with the defaults of the h3 adapter, each stalled upload keeps its room for about five minutes. While such uploads fill
their part, other uploads answer 503, and signing in and saving go on. A shorter fixed deadline would end large files over slow connections; set `bodyReadTimeoutMs`
to the time the slowest upload needs.

A reverse proxy that buffers requests keeps stalled bodies away from Node entirely: nginx passes a request on once its
whole body has arrived (`proxy_request_buffering`, on by default), and its `client_body_timeout`, `client_max_body_size`
and `limit_conn` limit what one address can send. A proxy or platform router that streams requests passes a stalled body
through, so only the read deadline ends it.

## Command line

The `kestrel` command lives in `@michaelthielemann/kestrel-cli`, a regular dependency of a backend
project. The package installs the same program under a second name, `kestrel-cli`, which is the one
`npx`/`pnpm dlx` run.

```
kestrel [start]
kestrel check    [--root <dir>] [--json] [--fail-on error|warning] [--run-setup <use>]... [--no-plugins] [--db <file>]
kestrel explain  <pipeline> [--json | --mermaid] [--depth <n>] [--root <dir>] [--run-setup <use>]... [--no-plugins]
kestrel explain  --event <name> [--json | --mermaid] [--depth <n>] [--root <dir>] [--run-setup <use>]... [--no-plugins]
kestrel manifest [--json] [--root <dir>] [--run-setup <use>]... [--no-plugins]
kestrel openapi  [--out <file>] [--title <t>] [--version <v>] [--server <url>] [--mount <path>]
                 [--root <dir>] [--run-setup <use>]... [--no-plugins]
kestrel upgrade  check|fix|data [options]
kestrel upgrade  migrate --db <copy> --blobs-dir <dir> [--root <dir>] [--plan] [--answers <file>]
                 [--media-prefix <prefix>] [--originals-gone] [--json]
kestrel status   [--env <name>] [--json]
kestrel backup   create [--freeze] [--kind manual|scheduled|cutover] | list | verify <id> | prune [--dry-run]
kestrel restore  --backup <id> [--no-safety-backup]
kestrel restore  (--at <time> | --generation <name>) [--no-safety-backup]
kestrel restore  --to local <dir> (--backup <id> [--with-media] | --latest | --at <time> | --generation <name>)
                 [--keep-sessions | --scrub-accounts]
kestrel update   prepare [--full-media]
kestrel update   accept | rollback | status | resume | abort [--run <id>]
kestrel update   cleanup [--run <id>] [--dry-run]
kestrel help [<command>] | kestrel --help | -h | kestrel --version | -v
```

Results go to stdout (text, JSON, Mermaid, OpenAPI); diagnostics go to stderr. A command whose reader closes
the pipe early, such as `kestrel manifest | head`, finishes its work and ends with its own exit code. When
stdout cannot be written for another reason, such as a full volume, it names the cause on stderr and ends with 1
where it would have ended with 0. Every command except `upgrade` refuses an unknown option or a missing value with exit 2 and its usage. `--version` is
global only as the first argument; after `openapi` it is the document's version.

**`start`** (also no command at all) takes no options. It loads `kestrel.config.ts`, the modules
named in `use` and every `*.ts` file in `pipelinesDir` (excluding `*.test.ts`), all relative to the
current directory, then boots and starts the triggers and logs `kestrel started`. Module configs
resolve their relative paths (a SQLite `file`, a blob store `root`) against the current directory
too, so run it from the project root; a systemd unit sets `WorkingDirectory=`. `SIGINT`/`SIGTERM`
run the shutdown; it exits 0 once drained and 1 when the deadline is hit or the shutdown fails, and
logs `unhandledRejection`/`uncaughtException` before stopping with exit 1. A signal that arrives before
`kestrel started` takes effect once the step under way has returned: no module's setup is cut off, nothing further is
started, and what was set up is torn down. A start that then waits for something that never happens, with nothing left
that could finish it, ends with exit 1 and `reason` `startup-abandoned`. A shutdown that waits for something that
never happens, with nothing left that could finish it, ends with exit 1 and `reason` `shutdown-abandoned`. After an
unhandled error the shutdown is also limited in time: the drain deadline in force (5 seconds, or `shutdownTimeoutMs`
when a signal had started the shutdown) plus 30 minutes for the teardown, then exit 1 with `shutdown-hung`. The teardown
gets that long because `replication-sqlite` may upload a first snapshot of the whole database in it, which is lost when
cut off on a disk that does not outlive the process; where the limit cuts one off and the disk is still there, start the
app on it again and it takes a new snapshot. To end the process sooner, send it the same signal twice. It keeps serving
when its output cannot be written, and ends as described here also then (see [Logging](#logging)). A boot failure logs one
`boot failed` line and exits 1. When it is `start()` that fails, such as on a port in use, the modules are set up by
then: they are torn down first, within the limits that hold after an unhandled error, and `boot failed` is the last line.
It runs the project's own installed `@michaelthielemann/kestrel`
and loads nothing else of the CLI: no inspection, OpenAPI or upgrade code. When that core is missing
or its major differs from the CLI's, it exits 2 before loading anything.

**`check`, `explain`, `manifest`, `openapi`** load the project named by `--root` (default: the
current directory) into a scratch copy, which is also the process's working directory while they
run, and remove the copy afterwards. Nothing is written into the project. The copy leaves out
`.env` files, database files and instance lock files (`<file>.instance-lock`, `<file>.instance` and their siblings), so a
module that takes the lock on a relative path takes it in the copy. Storage modules are
rewritten into the copy by the sandbox described below; a module the sandbox does not know runs its
`setup()` only when `--run-setup <use>` names it, and otherwise its pipelines are reported as not
checked.

- `check` runs `checkBoot()` of the project's core and lists every load issue, boot problem, warning
  and not-checked item with its module and cause, plus the problems a host package's plugin finds
  (see below). `--json` prints `{ schema: 1, tool, project, plugins, issues, errors, warnings,
  notes, notChecked, host, sandbox }`. Exit `0` when nothing is at or above `--fail-on` (default `error`;
  `warning` also fails on warnings and not-checked items), `1` otherwise, `2` when it could not run.
  It is a ready-made CI gate for the boot check.
  A condition a module marks `note` (see `ModuleWarning`: worth knowing and no fault) is printed as `note`, listed in `--json`
  under `notes` instead of `warnings`, and never counted.
  A `config/unset-env` warning names the environment variables that `kestrel.config.ts` or the project's
  other files read while loading and that have no value in the run; the result holds only for that
  assignment of the variables, so set them as the deployed environment does. In `--json` it sits in
  `warnings` with `variables` (`name` and `files`) and `message`.
  A `mixed-versions` warning names a backend package (`module`, in `--json` under `host`) whose installed
  version differs from the core's, with both versions in `reason`; the backend packages are released
  together, so update them to the same version. A package outside the backend package list is never
  compared, and `--fail-on warning` fails on it like on any warning.
  An `undeclared-content-delivered` warning (in `--json` under `host`, with `pipeline`) names a pipeline an HTTP trigger
  reaches that reads a type with `content.get`, `content.list` or `site.resolve` and does not run
  `content.dropUndeclared:<type>` after it, so that visitors get what the schemas of the type no longer declare. It counts as
  read by an editor, and is not named, when it requires a permission of the type beyond `<type>.read`, or when each role of
  `authz-roles` that passes, and `anonymous`, has one; a sign-in, or a permission for something else, does not count.
  With `--db <file>`, the project starts on a copy of that SQLite database instead of an empty one, so the check also
  compares what is stored with what the project declares. The file must exist and the project's persistence must be
  `@michaelthielemann/kestrel-persistence-sqlite`, else it exits `2`. The file is copied, with its write-ahead
  log, into the scratch directory and compacted there; the source is never opened, written or locked, and a running
  instance does not matter. A warning a module marks `stopsDeploy` (see `ModuleWarning`: safe to start with, not safe to
  deploy over production data) is an error then: it is counted in the exit code, printed as `error`, and listed in
  `--json` under `db.problems` (`{ file, problems }`, each problem a module warning with `severity: "error"`) instead of
  under `warnings`. The text output prints what to do about a warning or problem as a line `hint: …` below its text; `--json` has it in the field `hint`.
  Without `--db` such warnings stay warnings, and the comparison with stored data does not happen:
  the check starts on an empty database, where the first start of every module is silent. Check a copy of the real
  data, such as the newest replica generation, before a release.
  With `--db`, an `undeclared-content` note (in `--json` under `notes`) counts, per field, the stored parts that its schema no
  longer declares, and `--fail-on warning` does not fail on it; a value too large to be looked into, or a schema that cannot be
  used, is a warning with the same code under `host`. See [`data/undeclared-content`](upgrading.md#data-undeclared-content).
- `explain <pipeline>` prints the pipeline's triggers and steps (owning module, atomic group,
  `reads`/`writes`, the event an `events.emit` step emits, the `events.relay` step), the events its
  modules declare in `emits`, and for each event every listening pipeline with its delivery:
  `direct`, or `queue` with the lane and whether the request relays it, read from the effective
  config of `events-queue`. Lane names are read as names, so a lane called `auth` shows as such. When
  a manifest from another source redacts a lane's members, `explain` cannot tell the lane of a pipeline that is in no other lane, prints lane
  and relay as unknown and leaves `lane` and `relayed` out of `--json`. Listeners are followed up
  to `--depth` levels (default 4). The text output marks an edge back into the printed path as a
  cycle; `--json` and `--mermaid` mark every edge that closes a cycle within the shown graph `cycle`.
  `explain --event <name>` starts from an event: its senders, then its listeners. `--json` prints
  the graph with `schema: 1`, `--mermaid` a Mermaid flowchart. An unknown pipeline or event exits
  2 and names close matches.
- `manifest` prints what `describe()` returns for the checked project (modules, contracts,
  pipelines, routes, event triggers, crons, warnings) as tables, or `--json` exactly as `Manifest`,
  with every config variable of a module the sandbox rewrote marked `sandboxed: true`.
- `openapi` boots the sandboxed project without HTTP and writes an OpenAPI 3.1 document to stdout,
  or to `--out` (resolved against the current directory, followed by `wrote <file> (<n> paths)` on
  stderr). Title and version default to the project's `package.json`. A module outside the sandbox
  stops it with exit 2, naming the module, unless `--run-setup` names it, so it never opens the
  project's own database or files. A boot failure exits 1.

**`upgrade`** hands the rest of its arguments unchanged to `@michaelthielemann/kestrel-upgrade`; see
[`upgrading.md`](upgrading.md). `upgrade migrate` brings the storage shape of a copy of the database and of
the filesystem blob store to the installed release, in place and offline: it runs the storage migrations of the
module packages the project at `--root` has installed, writes new blobs before rows switch to them, never removes
the blobs it converted from, and continues where it stopped after an abort. `--plan` only counts. It neither takes
nor honours the instance lock of the copy. Exit `0` when every module is in the release's shape, `1` while a
migration is still pending, `2` when it could not start or a migration failed; see
[`upgrading.md`](upgrading.md) § 7.

**`status`, `backup`, `restore`, `update`** work on a deployed environment, described in
`kestrel.environments.json` in the current directory: its target (where the app runs), the bucket with its
replica, originals and public output, and the backup location. They come from
`@michaelthielemann/kestrel-ops`, which the CLI does not depend on and loads only when one of these commands
runs, so neither it nor its S3 client is installed with the CLI and the other commands never load it. Add it
to the project as a development dependency, with the target package the environments name, such as
`@michaelthielemann/kestrel-target-cloudfoundry`:

```
pnpm add -D @michaelthielemann/kestrel-ops @michaelthielemann/kestrel-target-cloudfoundry
```

The CLI resolves it from the current directory first, then from where the CLI itself is installed; without
it the command prints this hint and exits 2. The arguments go to kestrel-ops unchanged; its README
documents each option, the questions a run asks and the `--json` documents. Every command takes
`--env <name>` (optional when the file names one environment), `--json`, `--yes`, `--answers <file>`,
`--keep` and `--break-lock`.

- `status` reports the target's state, the newest replica generation, its seal and age, the backups, open runs,
  held locks, the clock skew against the store, and whether the app's own credentials can delete backups. It ends
  with exit 1 for a problem such as a replica older than `app.replicaMaxAgeHours` while the app runs, a newest
  verified backup older than `backups.maxAgeHours`, a lock or an update run no live process holds, or a clock more
  than 30 s off the store's.
- `backup create` writes a backup of the database, every original the media rows reference and the public
  output, then verifies it; `--freeze` stops the app for the copy and starts it again. `list`, `verify <id>`
  and `prune` read, check again and remove backups.
- `restore --backup <id>` restores a backup over the environment after a backup of the state it replaces;
  `restore --at <time>` or `--generation <name>` restores the database the replica held at a time, or a whole
  replica generation, over the environment (originals and the delivery prefix stay as they are);
  `--to local <dir>` writes a backup's database, the newest replica generation, or the replica's state at a time or
  of a generation, into a directory.
- `update prepare` checks the environment without changing it, plans and rehearses the update on a copy of
  the newest replica generation and writes the receipt a deploy needs; `accept` closes a verified run,
  `rollback` brings back its cutover state, `status` shows every update run of the environment with the
  downtime of each step, `resume` and `abort` continue or end an interrupted run, and `cleanup` retires what an
  accepted update left behind. Every command but `prepare` works on the newest deploy run unless `--run <id>`
  names one. The deploy itself runs in the pipeline from the bundle that `kestrel update bundle` writes:
  `node .kestrel-ops/run.mjs deploy --env <name>`. `prepare` and `bundle` hand the facts the project's host
  plugin returns from `ops()` to kestrel-ops. A kestrel-ops without an update assistant answers with exit 2.
  [`operations.md`](operations.md) describes an update step by step.

**Host packages.** A project a host package loads in its own shape is inspected through that
package's plugin. The package declares it in its own `package.json`:

```json
"kestrel": { "plugin": "./cli/plugin.mjs", "pluginApi": 9, "engine": "^6.0.0" }
```

The CLI reads this field only from the project's direct `dependencies` and `devDependencies`, as
data, before importing anything. A malformed field, or one whose plugin path leaves its package,
stops every command except `start` with exit 2 naming the package. A plugin built for another
version (`engine` not matching the CLI, `pluginApi` below the engine's minimum) is never run:
`check` reports it as `deps/host-outdated` and exits 1, the other commands exit 2. Two plugins that
both detect the project stop the command, naming both. `--no-plugins` loads no plugin and uses the
built-in loader; an outdated or refused host package still stops the command. `start` never loads a plugin; on a boot failure it names the dependency that
declares one. [`upgrading.md`](upgrading.md) § Registering a plugin has the details.

| Command | 0 | 1 | 2 | 3 |
|---|---|---|---|---|
| `start` | clean shutdown | boot failure, shutdown deadline, fatal error, a shutdown that cannot end | any argument; project core missing or another major | — |
| `check` | nothing at or above `--fail-on` | a problem at or above `--fail-on`, `deps/host-outdated` | could not run | — |
| `explain` | graph printed | — | bad arguments, unknown pipeline or event, could not run | — |
| `manifest` | printed | — | could not run | — |
| `openapi` | written | boot failure | bad arguments, a module outside the sandbox, could not run | — |
| `upgrade` | nothing at or above `--fail-on` | a finding at or above `--fail-on` | could not run, a refused plugin, `fix --write` or `data` with an outdated host package | — |
| `status` | no problem found | a problem found, such as a target with more than one instance, a stale replica or backup, or a stalled run | kestrel-ops missing, bad arguments, invalid `kestrel.environments.json` | — |
| `backup` | done | a check failed or a step was refused; `backup create` of a running app whose replica is older than `app.replicaMaxAgeHours`, after the backup was written and verified | kestrel-ops missing, bad arguments or configuration, a missing credential | — |
| `restore` | done, or nothing to do | a check failed or a step was refused | kestrel-ops missing, bad arguments or configuration, a missing credential | — |
| `upgrade migrate` | every module in the release's shape | a migration still pending, data too old or too new | could not start, a missing original without an answer, a migration failed | — |
| `update` | done; `deploy` and `resume` with the new release verified | a check failed, a step was refused or the run halted | kestrel-ops missing or without an update assistant, bad arguments or configuration, a target that cannot run an update | a hard failure after the stop, rolled back and verified |

"Could not run" means bad arguments, no `kestrel.config.ts` and no plugin that detects the project,
the project's core missing or of another major, a refused plugin, or more than one detecting plugin.

## Checking a boot without starting it

`checkBoot(input, { setup })`, exported from the package root, runs every check `boot()` runs —
config, module order, module config, setup, step registration, pipeline resolution, triggers,
dataflow, hooks, output declarations, attach — and returns every problem as data (`errors`,
`warnings`, `notChecked`) instead of throwing at the first one. The `warnings` of the input come first among the result's warnings, also when the
check stops early. `setup` has no default: `"none"`
runs no module code beyond `configSchema`, `"all"` runs every module's `setup()`, and
`{ only: [...] }` names the config `use` entries whose `setup()` may run, since `setup()`,
`attach()` and `teardown()` reach whatever storage a module's config names. A storage module
whose `setup()` runs, with `"all"` or named in `{ only: [...] }`, takes the instance lock on the
real database file while the check runs and gives it up before `checkBoot()` returns. A check
beside a running process therefore reports `instance-locked` and changes nothing there, and a
process that boots on the file while the check runs is refused with `instance-locked` naming the
checking process. `kestrel check --run-setup` runs those modules against a database in a
scratch directory and never takes the lock of the real one. Each problem's `code` is
covered by semver from 6.0.0 and a reader must handle one it does not recognize; `reason` and every
message text are not covered and may change in any release.

The result also carries `manifest`, what `describe()` returns for the checked engine (the same
shape as `kestrel.describe()`), taken before the modules are torn down. It is present whenever the
check got as far as resolving the modules, also when problems were found. A module whose `setup()`
did not run contributes no steps, so a pipeline using it is missing from `manifest.pipelines` and
listed in `notChecked`.

### Error codes

Every `BootProblem.code` `boot()` and `checkBoot()` can produce, grouped by what finds it. A future
minor release may add one; code reading `kestrel.warnings` or a `checkBoot()` result must handle a
code it does not recognize rather than assume this list is complete.

| Group | Codes |
|---|---|
| Config | `invalid-config`, `module-not-loaded`, `module-listed-twice` |
| Module order | `contract-provided-twice`, `before-and-requires`, `missing-provider`, `provides-itself`, `dependency-cycle`, `module-name-contract` |
| Module setup | `table-named-twice` (two modules name the same table as instance state), `invalid-config-schema`, `invalid-module-config`, `setup-failed`, `instance-locked`, `database-locked`, `pending-migrations`, `local-start-without-database`, `missing-methods` |
| Step registration | `steps-threw`, `invalid-read-path`, `invalid-write-path`, `invalid-effect`, `invalid-store-flag`, `step-not-function`, `step-registered-twice`, `step-undescribed`, `describe-shape`, `describe-threw`, `describe-unknown-step` |
| Pipeline resolution | `pipeline-defined-twice`, `pipeline-empty`, `unknown-step`, `step-argument`, `describe-threw`, `atomic-unsafe-step` |
| Triggers | `svg-without-sanitizer`, `invalid-allowlist`, `unknown-trigger-pipeline`, `invalid-trigger`, `unknown-time-zone`, `duplicate-route` |
| Dataflow | `unsatisfied-read`, `optional-read-order` |
| Hooks | `event-hooks-twice`, `event-hook-missing`, `atomic-scope-twice`, `atomic-scope-missing` |
| Output declarations | `undeclared-output`, `undeclared-required`, `output-fold-contradiction`, `terminal-output-misplaced` |
| Schema keywords | `unsupported-schema-keyword` |
| Attach | `attach-failed` |
| Local start (`boot({ localStart: true })`) | `settle-failed`: the work a module goes on with beside the running server failed on the copy of the data; the reason names the cause. `table-named-twice`: a module names a table as the result of that work that another one names as well, or that it names as instance state itself |
| Start (`start()`, not `boot()`) | `listen-failed`: the HTTP server cannot open `http.host` and `http.port`; the reason names the address, the cause and the setting. `start-after-stop`: `stop()` was called on the instance before; `boot()` a new one |
| Loading (`loadConfig`/`loadModule`/`loadPipelineFile`) | `load-failed`, `no-default-export`, `not-a-module`, `not-a-pipeline`, `module-unresolved`, `config-not-object`, `pipelines-not-directory` |

`boot()` and `checkBoot()` take `modules` as a record keyed by the `use` of each `config.modules` entry, such as
`{ "@michaelthielemann/kestrel-persistence-sqlite": persistenceSqlite }`; `loadModules()` returns that record.
`config.modules` alone decides what runs: a `use` without a key fails with `module-not-loaded`, naming the `use`,
and a key no entry lists is ignored. A module listed twice, by the same `use` or under two `use` strings that
resolve to the same module name, is `module-listed-twice`.

A module's `setup()` that throws is `setup-failed`, naming the module, unless it throws a
`KestrelBootError` whose `module` is that module's name: the problem then keeps that error's code,
module and reason. A `KestrelBootError` naming another module, such as a `load-failed` from a
`loadModule` call inside `setup()`, stays `setup-failed` and carries its message in the reason.
Boot recognizes a `KestrelBootError` created by another copy of the core loaded into the same
process as well; `isKestrelBootError` from `@michaelthielemann/kestrel` makes the same check.
`instance-locked` is one such code: a module that keeps a second process off its database file
throws it from `setup()` through `acquireInstanceLock` (`@michaelthielemann/kestrel-contracts/helpers/instance-lock`; `@michaelthielemann/kestrel/instanceLock` holds its types and `instanceLockFile`)
when another process holds the lock on the file. The reason names that process's host, PID and
start time and the module setting that allows several processes on purpose. A heartbeat lock file of
Kestrel 6 whose last heartbeat is younger than its TTL is refused the same way, naming the file.
`database-locked` is another: `persistence-sqlite` or `replication-sqlite` could not open the file, because another process
kept it locked for `busyTimeoutMs`, or for five seconds in `replication-sqlite`. Start again once that process has finished
its start, its restore or its backup.

Module code that throws while boot registers or resolves steps is reported like any other problem.
A module's `steps()` that throws is `steps-threw`, its `describe()` `describe-threw`, both naming
the module; a pipeline using a step of that module is listed in `notChecked`. A step factory that
throws for a pipeline's argument is `step-argument`, and a factory step's `describe()` that throws
for it `describe-threw`; both name the pipeline, the step and the module that registered it. When
either throws a `KestrelBootError` of its own, the problem keeps that error's code.

`kestrel check` (see Command line above) is the ready-made CI gate built on this. For a gate of
your own, `@michaelthielemann/kestrel-upgrade` (`docs/upgrading.md`) exports `sandboxBootInput()`,
which rewrites a loaded project's storage modules to write into a scratch directory, so
`checkBoot()` can run on a real project without touching it:

```ts
import { checkBoot } from "@michaelthielemann/kestrel";
import { sandboxBootInput } from "@michaelthielemann/kestrel-upgrade/sandbox";

const box = sandboxBootInput(input, { dir: scratchDir });
const result = await checkBoot(box.input, { setup: box.setup });
```

## Logging

The `kestrel` binary logs JSON lines: one `step` line per step (`runId`, pipeline, step, duration,
outcome) and one line with the message `http` per request, `error` from status 500 and `info`
below. `error` and `warn` lines go to stderr, the others to stdout. The
top-level `stepLog` decides which steps write their line:

| `stepLog` | `step` lines |
|---|---|
| `"all"` (default) | every step |
| `"errors"` | every step whose outcome is not `ok`: `fail(<CODE>)` or `error` |
| `"off"` | none |

`stepLog` only filters the `step` lines. The line of a step that failed (`error` when it threw or
answered 500 or above; below that a `warn`, only when the failure has a cause or a hint or rolled an
atomic group back), the `http` lines, run observers and everything built on them, such as insights
and the audit trail, are the same in every mode. What the keys of a failure say is in
[`operations.md`](operations.md#log-lines). Under high load `"errors"` or `"off"` saves one synchronous log
write per step; `"all"` is the setting for debugging. There is no other level or format setting: an
embedded host passes its own `Logger` to `boot({ logger })`.

No value in a line can start a line of its own or act on the terminal that shows it: a control character, U+2028 and
U+2029 are written as their JSON escape, such as `\u009b`. A program that parses the line reads the value unchanged. A
`Logger` of your own does the same with `printable()` of `@michaelthielemann/kestrel/logger`.

A line that cannot be written is lost and never stops the server: the process that read the log has ended and closed
the pipe, or the volume of the log file is full. The next line is tried again, so a log on a volume with free space
again goes on. Nothing reports the gap, so watch the log collector and the volume. `consoleLogger`, the default of
`boot()`, does the same in an embedded host: stdout and stderr each get an `error` listener unless they have one.

With `audit-persistence`, every audit entry it stores is also an `info` line with the message `audit` and a
`category` field (`security` or `change`); its fields are listed in that package's README,
"Log line".

The `http` line has the same fields in the core server and in `kestrel-h3`'s handler (given a
`logger`):

| Field | Value |
|---|---|
| `runId` | The `X-Kestrel-Run-Id` of the response; a refusal has one too, though no run exists for it |
| `requestId` | A valid incoming `X-Request-Id` (printable ASCII, at most 200 characters), echoed in the response; absent otherwise |
| `method`, `path` | The request method and URL path, without the query string |
| `pipeline` | The pipeline the route names; absent when no route matched |
| `status`, `ms`, `ip` | The response status, the time to answer, the client address (see `http`) |
| `reason` | Only on a request answered without running its pipeline, at most 200 characters |
| `declaredBytes` | Only on a 413, 408, `body-budget` or closed connection: the `Content-Length` the request declared |
| `pot`, `bufferedBytes`, `bufferLimitBytes`, `hint` | Only on `body-budget`: the part without room (`files` or `json`), the bytes held in it when the request was refused, its limit, and the option that raises it |

| Status | `reason` |
|---|---|
| 204 | core server only: `cors preflight` (an `OPTIONS` request with `corsOrigin` set; no `pipeline`) |
| 400 | `invalid path: dot segment` (no `pipeline`, `path` as sent), `invalid body: malformed JSON`, `invalid body: body must be a JSON object`, `invalid body: <part> is not UTF-8: no character begins at byte <n>; send it encoded as UTF-8`, `invalid multipart body: <cause>` |
| 400 | `invalid body: malformed HTTP framing` (the HTTP parser rejected the request's framing while the body was read; a connection that ends early stays `body not received: connection closed`) |
| 400 | `body not received: connection closed` (the client closed the connection before the body was complete, so no answer reaches it) |
| 400 | `body not read: <cause>` (reading the body failed for another reason; the answer says only that it could not be read) |
| 403 | core server only: `<ip> is not in http.allow`, `client address unknown, so not in http.allow` (fewer `X-Forwarded-For` entries than `http.proxyHops`), `header <name> missing` (the `http.trustedHeader`); the answer says `forbidden` only |
| 404 | `no route` (also an `OPTIONS` request through the h3 adapter, which answers no preflight, unless a trigger declares `OPTIONS`) |
| 408 | `body not received: request timeout` (the body did not arrive in full within the read deadline, `http.timeouts.requestMs` in the core server, or the server's request timeout ended the upload; in the second case Node answers the 408) |
| 413 | `body exceeds <n> bytes`, `multipart body has more than <n> <parts>`, `the fields of the multipart body exceed <n> bytes` |
| 415 | `unsupported content type`, `this route does not accept multipart/form-data` |
| 503 | `body-budget` (the bodies of other requests use up a part of `http.maxBufferedBodyBytes`; see [Request bodies held at the same time](#request-bodies-held-at-the-same-time)) |
| 500 | `handler failed` (the handler threw; the line `http handler failed` before it has the error, its causes and the stack, under the same `runId`) |

`ms` runs from the moment the request's header section has been read and the request handler
starts, so it includes the time the body took to arrive but not the time the header section took.
Node's request timeout counts from the first byte of the request instead, so the `ms` of a 408 line that Node
answered is at least `http.timeouts.requestMs` minus the time between the request's first byte and the start of
the request handler. A line
holds no body, no cookie, no query string and no header value except a valid `X-Request-Id`
(`requestId`), the declared `Content-Length` (`declaredBytes`) and the client address derived under
the peer policy (`ip`, which may come from `X-Forwarded-For` or the trusted header). The health path
writes no line, and neither does a request Node refuses before the request handler runs (header
section too large, malformed request line, header timeout): it never reaches kestrel, so the proxy's
log is its only record. A refusal starts no run, so it writes no `step` line and
does not reach a run observer such as `insights/default`; its `http` line is its only record. A
request that never reaches kestrel (refused or timed out by a proxy in front of it) is in that
proxy's log only; passing `X-Request-Id` through the proxy and writing it to the proxy's access log
lets both logs be joined on it.
