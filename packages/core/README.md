# @michaelthielemann/kestrel
The core: `defineContract`, `defineModule`, `definePipeline`, `defineConfig`, the boot check and
the pipeline runner with HTTP, event and cron triggers. It ships no contracts and no modules;
a config without modules boots as an empty shell. `boot()` reads the config, sorts modules by
`requires`, runs `setup()`, checks every provided contract's methods, registers steps, resolves
pipelines and validates triggers; any problem throws `KestrelBootError { module, reason }`. A
condition that boot does not treat as fatal — for example an event trigger whose event no
pipeline emits and no module declares in `emits` — is both logged through `logger.warn` and
returned as `kestrel.warnings: BootWarning[]`, so a caller can assert the list is empty even
against a logger that discards warnings; the same list is also in `describe().warnings`, so a
module's `attach()` hook and `insights.readManifest` see it without a separate channel.
`BootWarning` is a discriminated union on `code`;
today's members are `{ code: "unemitted-event", message, pipeline, event }`, `{ code:
"unwritten-optional-read", message, pipeline, step, key }` (an optional read, `"key?"`, whose key
no step of any booted pipeline writes and no trigger provides — almost always a typo) and `{ code:
"module-warning", message, module, check, pipeline? }` (a condition a module reported from its
`attach()` hook; `check` is the module's stable name for the check that found it), and a
future minor release may add further codes, so code reading `kestrel.warnings` must handle a
`code` it does not recognize. A step that writes `result` without declaring `output`,
`extendsOutput`, `extendsItems`, `binary: true` or, when its sole `result` write is optional
(`result?`), `terminalOutput`; an object schema among those that declares `properties` without a
`required` key; and an `extendsOutput`/`extendsItems` that cannot fold onto the active output
schema (another type, a type array, a union with a non-object branch, and more — naming the reason)
each fail `boot()` outright with a `KestrelBootError` naming the pipeline and the step. A schema
keyword the validator does not evaluate, a supported one with a value it cannot evaluate, or an
annotation in a place it does not belong (see `docs/pipelines.md`) in a step's `input`, `query`,
`output`, `extendsOutput`, `extendsItems` or `terminalOutput` fails `boot()` with
`unsupported-schema-keyword`, naming the module, the step and the keyword's JSON path.
The `kestrel` binary loads `kestrel.config.ts`, the modules named in `use` and `pipelines/*.ts`
from the current directory. `testing/runPipeline` runs a pipeline against fake steps or, with
`modules: [{ module, instance }]`, against a module's real steps and schemas. Before every step
the runner validates the body against the step's `describe().input` and the declared query
parameters against `describe().query` (coerced from strings), answering `VALIDATION` 400 with
`details.problems` on a mismatch — in every environment. A query parameter a step lists in
`describe().requiredQuery` must be present (`$.<name>`: "is required"), and boot fails a pipeline
with a cron or event trigger whose step lists one, since such a run never carries a query. `boot({ validateOutput: true })` (default
off) and `testing/runPipeline` (always on) additionally validate `ctx.result` after every step
that writes it against the pipeline's output schema folded up to that point
(`@michaelthielemann/kestrel/schema`'s `resolveOutputSchema`), failing with the step name and the
JSON path on a mismatch. A step that ends the run with `ctx.done()` declares that result's shape as
`terminalOutput` instead — never folded — and the same validation checks it against that schema.

## Introspection
`kestrel.describe()` is the static manifest of the booted instance, computed once: every module
with `use`, package version, contracts, config schema (JSON Schema from the Zod schema) and config
variables (path, type, required, default, secret, set — never a value; fields marked
`.describe("secret")` show no default), every step with owner and description, every pipeline with
its resolved steps, every trigger. `kestrel.observe(observer)` registers a `RunObserver`
(`runStart`, `runEnd`, `stepStart`, `stepEnd`) fed by the runner independently of the logger and
returns the unsubscribe. `kestrel.health()` aggregates every module's own `health()` hook,
synchronously and with no I/O: `ok: false` means a readiness probe should route no traffic here,
`restartRequired: true` means a liveness probe should restart the process rather than retry.
While a run has been going for at least the top-level config `longRunThresholdMs` (default
300000), it adds one entry `{ module: "kestrel", ok: true, note }` naming each such run, which
changes neither. A module reaches all three through its
`attach(instance, { describe, observe, health, warn })` hook (`AttachContext`), called at the end
of boot; a returned function runs on `stop()`. `warn({ check, message, pipeline? })` reports a
non-fatal condition as a `module-warning`: the core sets `module`, logs it through `logger.warn`
and adds it to `kestrel.warnings`, to `checkBoot()`'s `warnings` and to the manifest's `warnings`,
also to a manifest a module already took from `describe()` earlier in the attach phase. A call after
the attach phase throws. `warn` is optional in the type, so an `Introspection` built by hand still
serves as `attach`'s argument; a module calls it as `kestrel.warn?.(…)`.

## Checking a config without booting
`checkBoot(input, { setup })` runs every check `boot()` runs and returns every problem in
`errors` instead of throwing at the first, sharing `boot()`'s engine so the two check the same
things the same way; it never starts a trigger. `setup: "none"` runs no module code beyond
`configSchema` and reports anything that needed an instance in `notChecked`; `setup: "all"` runs
every module's `setup()`/`attach()`/`teardown()`; `{ only: [...] }` runs them for the named `use`
entries only.

## Entry points
The package exports a fixed list of subpaths; everything else (boot internals, registry, sorting,
trigger implementations, tests) is private and not importable. `@michaelthielemann/kestrel` (the
root: `boot`, `checkBoot`, `defineContract`, `defineModule`, `definePipeline`, `defineConfig`, the
HTTP helpers an adapter needs, the error and result vocabulary) and `@michaelthielemann/kestrel/<name>`
for `atomic`, `cast`, `catalogue`, `context`, `defineConfig`, `defineContract`, `defineModule`,
`definePipeline`, `errors`, `instanceLock`, `load`, `logger`, `reads`, `result`, `runner`, `schema` and
`testing/runPipeline`. `instanceLock` (`acquireInstanceLock`, `instanceLockFile`) keeps a second process off a
database file: the lock is a sidecar `<file>.instance` next to the database, never a row inside it, so it never
travels with a replica, snapshot or restore. A lock whose heartbeat (every 10 s) is older than its TTL (60 s, at most
365 days; the lock file records the holder's, and the longer of that and the caller's applies) is taken over,
and so is one whose process on the same machine and in the same PID namespace is gone. On Linux that is judged by
PID and process start time; on macOS and Windows by the PID alone, so a lock whose PID went to a new process waits for
the TTL. "The same machine" means the same Linux boot id, or the same hostname where the system has none. Any other
lock makes `acquireInstanceLock` throw a `KestrelBootError` with code `instance-locked` at once. For a readable lock
the reason names the holder's host, PID and start time and the time from which the lock is taken over; an unreadable
lock file is refused while it was written within the TTL, and the reason names the file and says so. Both reasons name
the module setting given as `optOut` that lets several processes share the database on purpose.
After an unclean stop (a crash, `kill -9`, a power loss, a container restarted in a new PID namespace, a restart of
the machine) the next start is therefore refused until the old lock's TTL (60 s by default) has passed since its last
heartbeat, unless the old process is provably gone on this machine: the lock was written on this machine and in this
PID namespace, and its process no longer runs. On Linux a restart of the machine changes the boot id, so its lock always
waits for the TTL. Only when the kernel gave a restarted container's new namespace the old one's id is its lock judged by
PID and start time and taken over at once. A supervisor should restart the service with a delay; for systemd,
`Restart=on-failure` with `RestartSec=15s`, so that the retries during the TTL do not reach `StartLimitBurst`. A clean
stop releases the lock at once: the last holder's `release()`, which a module calls when the instance stops, deletes the
lock file, and the next start takes it without waiting. A process that exits on its own, through `process.exit()`
or an uncaught exception gives up the lock of its main thread on exit, and a worker thread that ends on its own gives
up its share. A share that a worker thread still holds when it is terminated or when the process ends stays behind,
as does the lock of a killed process. Several holders in one process share the lock, also across worker threads and
whatever hostname the lock records, since the process is told by its PID and start time; the file goes with the last
release, and within one thread the first holder's options apply.
In-memory and temporary databases (`:memory:`, an empty name, `file:` URIs whose last `mode` is `memory` or whose
last `vfs` is `memdb`, as SQLite reads them) take none and `instanceLockFile` returns `undefined` for them; on Windows
`file:///C:/data/app.db` names the same lock as `C:\data\app.db`. `health()` turns `restartRequired` once another instance
took the lock over, or once the lock file was gone at a heartbeat that came more than the TTL after the previous one
(a suspended or blocked process), since another process may have taken the lock and released it in between. Processes
that take over an abandoned lock at the same moment are kept apart by a takeover marker. A marker of a process on this
machine is cleared once that process is gone, and after 5 s where the system cannot show the start time of the process
that now has its PID; only while a marker left behind is being cleared can two processes both win, in a window of two
system calls, and the one overwritten reports `restartRequired` at its next heartbeat. The lock file and the marker
appear complete through a hard link; on a file system without hard links, such as FAT or exFAT, they are written in
place, and a process that reads the lock file in that moment refuses as for an unreadable one.
`reads` (`observeReads`, `noteRead`, `unobserved`) lets a caller see what the providers
answered while a function ran, in the same process and async context; `delivery-static` uses it to record what a
render read (see `docs/contracts.md`). The core imports no contract, no module and no host framework; ESLint
enforces that for `core`, `contracts` (only the core) and the `h3` adapter (only `h3` and the core).
Binary results are served `inline` for a built-in safe set of content types plus any listed in `http.inlineTypes`.
`http.inlineTypes` with `image/svg+xml` needs a module registering the step `sanitize.svg`
(`sanitize-svg`), otherwise boot fails.

## HTTP config
`http` takes `port`, `host`, `corsOrigin`, `maxBodyBytes`, `maxJsonBodyBytes` (the lower limit for a body
that is not multipart, default 1 MiB, never above `maxBodyBytes`), `multipart`, `trustProxy`, `proxyHops`, `trustedHeader`,
`trustedProxies`, `allow`, `healthPath`, `inlineTypes`
and `timeouts: { requestMs, headersMs, keepAliveMs }` (defaults 30000 / 10000 / 5000), which map to
`server.requestTimeout`, `server.headersTimeout` and `server.keepAliveTimeout`. An incoming
`x-request-id` header of short printable ASCII becomes `ctx.requestId`, appears in the `http` log
line and is echoed as the `x-request-id` response header next to `x-kestrel-run-id`.

## Logging
The runner writes one `logger.step` entry per step. The top-level config `stepLog` (or the
`stepLog` option of `runPipeline` from `@michaelthielemann/kestrel/runner`) narrows that to the steps whose outcome is not `ok` (`"errors"`)
or to none (`"off"`); the default `"all"` writes every one. Run observers and the lines for a
thrown step or a failure with a cause do not depend on it: a thrown step and a cause from status
500 write `logger.error`, a cause below status 500 writes `logger.warn` with its stack.

`consoleLogger` stamps every line with ISO 8601 and the local UTC offset rather than `Z`: it runs on
one machine, and the offset keeps the line readable in local time without losing the absolute point.

## Shutdown
`stop()` first calls every module's `quiesce()` hook, once, synchronously and in reverse boot
order, so a module that starts work of its own (a queue worker claiming jobs) stops doing so before
the shutdown waits for anything; a hook that throws is logged and the shutdown goes on. It then
stops the cron trigger, so no tick starts a run during the shutdown, closes the listener, waits for
the in-flight runs and for connections still sending a request or receiving a response, then drops
the remaining connections, stops the event triggers and tears the modules down in reverse boot
order. Once `stop()` has drained and begins tearing modules down, `kestrel.run()` answers with status 503, code `TRANSIENT` and
`retryable: true` without running a step; an unknown pipeline name still throws. Runs that start
while `stop()` is draining are accepted as before. The deadline is `stop({ timeoutMs })`
or the top-level config `shutdownTimeoutMs` (default 30000); the returned `{ drained }` says whether
everything finished inside it. The `kestrel` binary wires SIGINT/SIGTERM to `stop()` (exit 1 when the
deadline is hit) and logs `unhandledRejection`/`uncaughtException` before stopping and exiting 1.
