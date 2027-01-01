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
today's members are `{ code: "unemitted-event", message, hint?, pipeline, event }`, `{ code:
"unwritten-optional-read", message, hint?, pipeline, step, key }` (an optional read, `"key?"`, whose key
no step of any booted pipeline writes and no trigger provides — almost always a typo) and `{ code:
"module-warning", message, hint?, module, check, pipeline?, stopsDeploy?, note? }` (a condition a module reported from its
`attach()` hook; `check` is the module's stable name for the check that found it). `message` says what is
wrong, why and what follows from it; `hint` is what to do about it, absent when no fix is certain. A
future minor release may add further codes, so code reading `kestrel.warnings` must handle a
`code` it does not recognize. A step that writes `result` without declaring `output`,
`extendsOutput`, `extendsItems`, `binary: true` or, when its sole `result` write is optional
(`result?`), `terminalOutput`; an object schema among those that declares `properties` without a
`required` key; and an `extendsOutput`/`extendsItems` that cannot fold onto the active output
schema (another type, a type array, a union with a non-object branch, and more — naming the reason)
each fail `boot()` outright with a `KestrelBootError` naming the pipeline and the step. A schema
keyword the validator does not evaluate, a supported one with a value it cannot evaluate, or an
annotation in a place it does not belong (see `docs/pipelines.md`), or a `pattern` without
`maxLength`, in a step's `input`, `query`,
`output`, `extendsOutput`, `extendsItems` or `terminalOutput` fails `boot()` with
`unsupported-schema-keyword`, naming the module, the step and the keyword's JSON path.
The `kestrel` binary loads `kestrel.config.ts`, the modules named in `use` and `pipelines/*.ts`
from the current directory. `testing/nestedRepetition` finds a nested repetition in a step
declaration's `pattern`, for a test. `testing/runPipeline` runs a pipeline against fake steps or, with
`modules: [{ module, instance }]`, against a module's real steps and schemas. Before every step
the runner validates the body against the step's `describe().input` and the declared query
parameters against `describe().query` (coerced from strings), answering `VALIDATION` 400 with
`details.problems` on a mismatch — in every environment. A query parameter a step lists in
`describe().requiredQuery` must be present (`$.<name>`: "is required"), and boot fails a pipeline
with a cron or event trigger whose step lists one, since such a run carries a parameter only when an earlier step
declares that it writes `query` or `query.<name>`. `describe().requiredUnless` names a context key with which the
required members of the body are not asked for, because the step judges them itself. `boot({ validateOutput: true })` (default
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
A module that still works on something in the background, such as building an index, stays ok and adds
`progress: { what, done, total, failed? }`; `publicProgress(kestrel.health().modules)` answers it as percentages, as
`http.healthPath` does. `checking: true` in it marks a comparison that refuses nothing, which `publicProgress` leaves out.
While a run has been going for at least the top-level config `longRunThresholdMs` (default
300000), it adds one entry `{ module: "kestrel", ok: true, note }` naming each such run, which
changes neither. A module reaches all three through its
`attach(instance, { describe, observe, health, warn })` hook (`AttachContext`), called at the end
of boot; a returned function runs on `stop()`. `warn({ check, message, hint?, pipeline?, stopsDeploy?, note? })` reports a
non-fatal condition as a `module-warning`: the core sets `module`, logs it through `logger.warn` (`hint` in the data of the line)
and adds it to `kestrel.warnings`, to `checkBoot()`'s `warnings` and to the manifest's `warnings`,
also to a manifest a module already took from `describe()` earlier in the attach phase. A call after
the attach phase throws. `warn` is optional in the type, so an `Introspection` built by hand still
serves as `attach`'s argument; a module calls it as `kestrel.warn?.(…)`. `note: true` marks a condition that is worth
knowing and no fault, because a project settles it only by giving something up: it is logged through `logger.info`, and
`kestrel check` lists it as a note that fails no run.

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
`testing/runPipeline`. `instanceLock` (`instanceLockFile`, the types `InstanceLock` and `InstanceLockOptions`) names the
lock that keeps a second process off a database file: the lock file `<file>.instance-lock` next to the database, never a
row inside it, so it never travels with a replica, snapshot or restore. It is a SQLite file whose `BEGIN EXCLUSIVE` the
operating system holds for the process, so a process that ends, also through `kill -9`, gives it up at once and the next
start takes it without waiting. `instanceLockFile` returns `undefined` for in-memory and temporary databases
(`:memory:`, an empty name, `file:` URIs whose last `mode` is `memory` or whose last `vfs` is `memdb`, as SQLite reads
them), which take no lock; on Windows `file:///C:/data/app.db` names the same lock as `C:\data\app.db`. The core holds no
lock itself: `acquireInstanceLock` of `@michaelthielemann/kestrel-contracts/helpers/instance-lock` takes it, and
`heartbeatLockFile` names the `<file>.instance` file that Kestrel 6 wrote, which a start refuses while its last
heartbeat is younger than its TTL.
`reads` (`observeReads`, `noteRead`, `unobserved`) lets a caller see what the providers
answered while a function ran, in the same process and async context; `delivery-static` uses it to record what a
render read (see `docs/contracts.md`). The core imports no contract, no module and no host framework; ESLint
enforces that for `core`, `contracts` (only the core) and the `h3` adapter (only `h3` and the core).
Binary results are served `inline` for a built-in safe set of content types plus any listed in `http.inlineTypes`.
`http.inlineTypes` with `image/svg+xml` needs a module registering the step `sanitize.svg`
(`sanitize-svg`), otherwise boot fails.

## HTTP config
`http` takes `port`, `host`, `corsOrigin`, `maxBodyBytes`, `maxJsonBodyBytes` (the lower limit for a
JSON body and for the fields of a multipart body, default 1 MiB, never above `maxBodyBytes`), `maxBufferedBodyBytes` (the
limit for the bodies of all requests together, default 84 MiB, 4 × `maxJsonBodyBytes` of it for JSON and the rest for
uploads, past which a request answers 503 with `details.reason` `body-budget`), `multipart`, `trustProxy`, `proxyHops`, `trustedHeader`,
`trustedProxies`, `allow`, `healthPath`, `inlineTypes`
and `timeouts: { requestMs, headersMs, keepAliveMs }` (defaults 30000 / 10000 / 5000), which map to
`server.requestTimeout`, `server.headersTimeout` and `server.keepAliveTimeout`; `requestMs` is also the time a body has to
arrive, 30 s when it is `0`. An incoming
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
order. `teardown(instance, { timeoutMs })` is told what is left of the deadline, at least 1000: a module that waits for
work of its own should give up after that, since `stop()` itself limits no teardown. Once `stop()` has drained and begins tearing modules down, `kestrel.run()` answers with status 503, code `TRANSIENT` and
`retryable: true` without running a step; an unknown pipeline name still throws. Runs that start
while `stop()` is draining are accepted and waited for like the others, also one that starts when every
earlier run has ended and only connections are left. The deadline is `stop({ timeoutMs })`
or the top-level config `shutdownTimeoutMs` (default 30000); the returned `{ drained }` says whether
everything finished inside it. The instance shuts down once: every further call, also one after a failed shutdown,
waits for the same teardown and gets the same result or error, with the deadline of the first call. A call while
`start()` is still opening the listener waits for it and then closes it. Once `stop()` was called, `start()` rejects
with `start-after-stop`. A `start()` that rejects for another reason, such as `listen-failed`, leaves every module set
up and the triggers it had started running: a host awaits `stop()` before it ends the process. After a `boot()` that
rejects there is nothing to stop: it has torn down the modules it had set up. `stop()` has no limit as a whole, only
one on the drain, so a host that has to end in time sets its own. A module must not await `stop()` from its own
`quiesce` or `teardown`, which the shutdown waits for. The `kestrel` binary wires SIGINT/SIGTERM to `stop()` (exit 1
when the deadline is hit) and logs `unhandledRejection`/`uncaughtException` before stopping and exiting 1, also when
the error is thrown while it already stops. The same signal sent twice ends the process at once, without waiting for
the teardown; the other one of the two waits for it. It exits 1 when a shutdown cannot end, and limits the shutdown
after an unhandled error (see `start` in [configuration](../../docs/configuration.md#command-line)). A log line that
cannot be written raises neither: `consoleLogger` gives stdout and stderr an `error` listener unless they have one.
