# Kestrel – Architecture

## Goal

A CMS backend assembled from interchangeable building blocks. Two kinds of wiring:

- **Operational** (`kestrel.config.ts`): *which* building blocks are active, with what settings.
- **Functional** (`pipelines/`): *how* the building blocks work together, in what order.

Kestrel itself is a registry of steps, pipelines and triggers, plus a runner.

## Terms

| Term | Meaning | Where in the repo |
|---|---|---|
| **Contract** | `defineContract(name, methods)` + interface, e.g. `persistence@2`. Domain-neutral. | Package `kestrel-contracts` or with the consumer |
| **Module** | Just a name segment, no code. Groups submodules of the same contract. | Prefix in the package name |
| **Submodule** | Implementation of a contract. Plugin pattern. One package. | `packages/<module>-<submodule>/` |
| **Step** | Pure function `(ctx) => Promise<Result<Context, KestrelError>>`, provided by a submodule. Success is `ok(ctx)`/`ok({ ...ctx, … })`, an expected failure is `ctx.fail(...)`; `throw` is reserved for wiring errors. | in the submodule |
| **Pipeline** | Ordered list of steps. Contains the business logic. | `pipelines/` |
| **Trigger** | HTTP endpoint, event, cron. Starts a pipeline. | `kestrel.config.ts` |
| **Kestrel** | Registry, boot check, runner. | Package `kestrel`, `packages/core/` |
| **Adapter** | Binds a booted instance's triggers to a foreign runtime (e.g. h3/Nitro). Knows neither contracts nor modules. | its own package, e.g. `kestrel-h3` |

## Packages

Without modules, Kestrel is an empty shell. Every building block is its own npm package; a
consumer installs exactly what it uses. Someone authenticating against an external identity provider never installs `authn-single`.

| Package | Contents |
|---|---|
| `@michaelthielemann/kestrel` | Core: `defineContract`, `defineModule`, `definePipeline`, `defineConfig`, boot, runner, triggers. Knows not a single contract. |
| `@michaelthielemann/kestrel-contracts` | The standard contracts, with contract tests. |
| `@michaelthielemann/kestrel-<module>-<submodule>` | One submodule each, e.g. `-persistence-sqlite`, `-authn-single`. Depends only on the core and the contracts. |

Repository (pnpm workspace):

```
packages/
  core/src/            @michaelthielemann/kestrel
  contracts/src/       @michaelthielemann/kestrel-contracts
  <module>-<submodule>/  one submodule per folder: module.ts, impl.ts, impl.test.ts, README.md
examples/
  minimal/             first consumer: kestrel.config.ts, pipelines/
```

The complete, current package list lives in the table in `../README.md` — it grows with every
new submodule and is deliberately not duplicated here.

Consumer project:

```
my-site/
  kestrel.config.ts    operational wiring: which packages, which triggers
  pipelines/           functional wiring: your own flows
  modules/             optional: your own submodules (own or third-party contracts)
```

## Modes of operation

The HTTP server in the core is just *one* trigger. An instance can be used in two ways:

1. **Standalone**: `kestrel` (CLI) boots from `kestrel.config.ts`, starts the HTTP, event and
   cron triggers. Clients speak HTTP (see `api.md`); `http.allow` closes the server to a list of
   addresses or CIDR ranges (see `pipelines.md` § HTTP Operation).
2. **Embedded**: A host (Nuxt/Nitro, Express, a script) imports the core, modules and pipelines
   statically, calls `boot()` and then `kestrel.run(pipeline, input)` directly — without an
   HTTP round trip. `http: null` in the config turns off the built-in server; event and cron
   triggers keep running after `start()`. `kestrel.triggers.http` + `matchRoute()` map the
   configured routes onto the host's requests. An **adapter** such as `kestrel-h3` does exactly
   that for a given framework: it hands each request to `handleHttp()`, which refuses a dot
   segment, an unknown route, a multipart body for a route without files and an unreadable body
   the way the built-in server does, runs the pipeline and returns the response. Example:
   `../examples/embedded`.

In both cases: only pipelines with a trigger are reachable from outside.

## The five rules

1. **Submodules don't know each other.** Only contracts are the shared language. ESLint holds a
   module's imports to the core, the contracts, its own files, Node and its package dependencies;
   test files may reach for another module the package declares as a devDependency, and pnpm's
   non-hoisted `node_modules` still rejects anything undeclared.
2. **Contracts are domain-neutral.** Test question: "Would a shop or a forum need the same
   interface?" If not, domain knowledge has slipped into the wrong layer.
   Example: `persistence@2` knows nothing about users. `authn/multi` brings its own schema.
   Routing vocabulary — home slug, language prefix in URLs, path ↔ document,
   `kestrel:<type>:<id>` in public paths — therefore lives in `site@1`, not in `content@1`;
   `content@1` is generic document CRUD.
3. **Submodules provide steps, not triggers.** No submodule has a route or throws events. The
   one exception: a submodule emits from its own code when the fact arises without a pipeline
   (`apply()` also runs at boot; a variant set changes in a background job), when a partial
   failure of a contract method has already produced the fact (a `fail` would end the pipeline
   before an `events.emit` step), or when one step produces a number of facts a single
   `events.emit` step cannot express. Such an event is the module's own fact, declared in its
   `emits`, or through `emitsFromConfig` when its name depends on the module's config; an event name has exactly one producer, so a module never raises an event that belongs
   to another module or to a pipeline. The one exception to that is a lockout recovery:
   `authn/multi` raises `user.passwordSet` and `mfa/totp` raises `user.secondFactorReset`, names
   that pipelines raise too, because it is the same fact about the account and the triggers a
   project has for it have to see it; a recovery is applied in `setup()`, where no pipeline runs.
   The event table of `pipelines.md` is the one list of these
   events: each has a row there naming the module that raises it and why.
4. **Business logic lives in pipelines.** A pipeline file shows the complete flow.
5. **Errors at boot, not at runtime.** A missing contract, a missing method, an unknown step,
   a cycle → Kestrel doesn't start, and names the module and the cause.

## Boot sequence

1. Read `kestrel.config.ts`.
2. Load active submodules. `use` is a package name or a relative path, so it never equals the
   module name; boot reduces both to name tokens to check that config and module agree. A `use`
   naming no loaded module at all is not an error, since a third-party package need not be named
   after the module it ships. Submodules are then sorted topologically by `requires`; `optional`
   additionally orders a submodule after the provider of a contract if that provider is active,
   but a missing optional provider is not a boot error — `deps.find(contract)` then returns
   `undefined` instead of throwing.
3. For every submodule: check `requires` against the registry, call `setup(config, deps)`, confirm
   the return value matches the contract type, then register it under `provides`.
4. Add every submodule's steps to the step registry (`authn.requireUser` etc.); every step needs
   a `describe()` entry with `summary`, `reads`, `writes` (required, otherwise
   `KestrelBootError`); a factory's `describe(arg)` is called once with the placeholder argument
   and a throw is a `KestrelBootError` too.
5. Load pipelines, resolve every step string against the step registry, then check each
   pipeline's data flow (`checkDataflow`): every `reads` path of a step must overlap the
   `writes` of an earlier step or the context's baseline (`CONTEXT_KEYS`: `payload`, `headers`,
   `files`, `ip`, `params`, `body`, `query`, `requestId`, `runId`, `trigger`), otherwise boot
   aborts; the shape of the written value is not checked. A `params.<p>` read is satisfied when
   every HTTP route of the pipeline binds `<p>`, always under an event trigger and in a pipeline
   without any trigger, and never in a pure cron pipeline; `payload.*` reads are not checked (see
   `pipelines.md` § `reads`/`writes`). Boot also rejects a pipeline whose atomic group has no
   scope provider (or more than one), and a step inside a group whose `describe()` does not
   declare `atomicSafe` (see `pipelines.md`).
6. Check and register triggers (HTTP server, event bus, cron). Event triggers need a module with
   `triggers.event` — the core ships none and therefore knows no contract name for it. An event
   trigger whose event no pipeline emits (`events.emit:<name>`) and no module declares in
   `emits` or `emitsFromConfig` is logged as a warning, not a boot error.
7. Call every module's `attach(instance, { describe, observe, health, usage, warn })` with the read-only
   view of the booted instance: `describe()` is the static manifest (`kestrel.describe()`),
   `observe()` registers a run observer that sees every run and step start and end
   (`kestrel.observe()`), `health()` is the aggregate instance health (`kestrel.health()`, see
   below), `usage()` is what the modules have spent (`kestrel.usage()`, see below), and `warn()`
   adds a `module-warning` to the boot warnings; a returned function runs on
   `stop()`. `insights/default` is the module that uses `describe`/`observe`/`usage`; `authz/roles`
   checks there that every pipeline running an `anonymous: "required"` step lets anonymous callers
   through, and that every pipeline an anonymous caller reaches over HTTP ends with `authz.fields`
   and fits the field grants, and that no HTTP pipeline its `publicWrites` does not name lets a
   caller without an identity reach a step whose `effect` is `write` or missing, and, while a
   module registers `ratelimit.check`, that every pipeline in `publicWrites` its
   `unlimitedPublicWrites` does not name runs that step first; it warns through
   `warn()` about an HTTP pipeline that needs a signed-in caller but runs no `authz.require` step
   that its `permissionlessPipelines` does not name, and about an exception list entry that names
   no pipeline. `mfa/totp` refuses a pipeline that runs `authn.login` without `mfa.check` right
   after it.

If any step fails: abort with `KestrelBootError { module, reason }`.

## Module hooks and `kestrel.health()`

A module registers with `defineModule`, which accepts a fixed set of lifecycle hooks next to
`setup`: `steps`/`describe` for pipeline steps, `triggers.event` for the event bus (with `triggers.undelivered` for one
that holds events in memory),
`atomicScope` for the transaction boundary, `attach`/`quiesce`/`teardown` around the instance's
lifetime, `settled` for work that goes on beside the running server, `health` for its own state, and
`usage` for what it has spent.

`settled(instance)` resolves with the tables it changed once that work is done and rejects when it failed. The
core knows nothing about the work. Only a [local start](operations.md#migrating-the-cutover-copy) waits for it before
`boot()` resolves, and fails with `settle-failed` when it rejects; any other start answers requests
meanwhile.

`quiesce(instance)` is synchronous and runs once, at the very start of `stop()`, before the
in-flight runs drain, in reverse boot order. It is where a module stops starting work of its own:
a queue worker claims no further job, a poller schedules no further poll. Work already started is
left to finish, and what the module holds open stays open until `teardown`, which runs after the
drain and is told what is left of the deadline (`{ timeoutMs }`, at least 1000). A hook that throws is logged and the shutdown goes on. The order of `stop()` is therefore:
`quiesce` of every module, stop the cron trigger, close the HTTP listener, drain the in-flight runs
and connections, stop the event triggers and the functions `attach` returned, `teardown` of every
module. The event triggers stay until after the drain so that runs still in flight keep their
listeners; no cron tick starts a run once `stop()` has begun.

`health(instance)` is synchronous and does no I/O: it reads state the module already tracks (a
flag, a counter), never the result of a call it would have to make. It returns a `ModuleHealth`:
`{ ok: true, note?, progress? }` when the module can serve, or
`{ ok: false, reason, restartRequired }` when it cannot. `progress` is `{ what, done, total, failed? }` for work the module still does in
the background, such as building an index; what needs the result refuses with `TRANSIENT` meanwhile. With `checking: true` the
module only compares what it serves with its sources and refuses nothing; `http.healthPath` leaves such an entry out.
A module never reports transient contention (a busy lock, a retryable timeout) through this hook —
that is what the pipeline's own error path is for; `health()` reports a standing condition, not the
outcome of one attempt.

`kestrel.health()` aggregates every module that declares the hook into one `InstanceHealth`:
`{ ok, restartRequired, modules }`, where `modules` lists `{ module, ...ModuleHealth }` for each
declaring module; a module without the hook is left out. While a run has been going for at least
the top-level config `longRunThresholdMs` (default 300000), `modules` also lists
`{ module: "kestrel", ok: true, note }`, the note naming each such pipeline and its run time; the
entry never changes `ok` or `restartRequired`. `ok` is false if any listed module is
not ok; `restartRequired` is true if any listed module reports it. A readiness probe reads `ok` —
false means route no traffic here — and this never depends on lock contention, since no module
hook may report the outcome of a call. A liveness probe reads `restartRequired` — true means the
process cannot recover on its own and needs a restart, not a retry. The built-in HTTP server's
`http.healthPath` is that liveness probe: it answers only `{ ok, restartRequired }` and, while a module works in the
background, `progress` as percentages, with 503 while `restartRequired` is true and 200 otherwise. A host with a health
route of its own gets the same list from `publicProgress(kestrel.health().modules)`.

A `health()` hook that throws does not make `kestrel.health()` throw: the module is listed as
`{ ok: false, reason: "health() threw <ErrorName>; the server log has the error", restartRequired: false }`,
and the error is logged once per module. A broken hook thus takes the instance out of rotation without restarting it in a loop.

`usage(instance)` is for a module that runs its calls one after another, such as a store with one
connection. It is synchronous, does no I/O and returns a `ModuleUsage`, counters that only ever
grow: `busyMs`, how long its calls ran on the thread of the event loop, and `waits`
(`{ count, over10Ms, timedOut, totalMs, maxMs }`), how long the calls outside an atomic group
waited for their turn. `kestrel.usage()` lists `{ module, ...ModuleUsage }` for every module that
declares the hook. A hook that throws, or answers something else than these numbers, leaves its own module out and no
other, and that is logged once per module.
The counters say nothing about who caused the calls.

## Errors loud and cheap – four levels

| Level | Mechanism | Cost |
|---|---|---|
| Compile | Types, ESLint import rules, step-name types, no unsafe casts (see below). | immediate |
| Test | One contract test per contract, every implementation must pass it. | seconds |
| Boot | Registry check as above; `describe()` is required for every step, and `checkDataflow` proves that an earlier step writes each `reads` path or an overlapping one, not the shape of the value (see `pipelines.md` § `reads`/`writes`). | at startup |
| Value (runtime) | Expected errors are `Result` values, not a `throw`: every async contract method and every step returns `Result<T, KestrelError>` (`{ code, status, message, retryable, details?, cause?, hint? }`, a code-→-status table `STATUS_OF`); `throw` is reserved for wiring errors and becomes a 500 `INTERNAL`. Details: `pipelines.md` § Errors as values, `contracts.md`. | per call |

### Compile-time guarantees

Contracts are TS interfaces, and `setup()` returns the contract type, so a submodule that doesn't
implement its contract fails to compile. ESLint's `no-restricted-imports` forbids submodule→submodule
imports and, in adapted form, any contract or module import in `core`, anything but the core in
`contracts`, and any contract or module in the `h3` adapter; the core package exports a fixed list of
subpaths, so boot internals are not importable at all. Step names are a type: `StepCatalogue<Modules>`
plus `pipelineDefiner<Known>()` turn an unknown or mistyped step in a pipeline file into a `tsc` error
instead of a boot error (`pipelines.md` § Step catalogue). `@typescript-eslint/no-unsafe-type-assertion`
is enforced in every package, so a narrowing `as T` on an `unknown` value has to become a type guard or
a `boundaryCast<T>(value, boundary)` at the untyped source.

## Config and context

Two separate data flows that a submodule never mixes:

- **Config** is static. It's read once at boot from `kestrel.config.ts`, parsed per submodule
  against its `configSchema` (Zod), and passed as the first argument to `setup(config, deps)`.
  It doesn't change during an instance's runtime.
- **Context** is dynamic. The runner builds it fresh per run (`runner.ts`) and passes it through
  a pipeline's steps; it carries `trigger`, `payload`, `params`, `headers`, `files`, `ip` and
  `result` (see `pipelines.md`).

A submodule never reads config from the context, nor context from the config — `setup()` closes
over the config, every step gets its runtime data exclusively via `ctx`.

## Workflow state: status in the schema, delivery state in its own table

The editorial status (`published`, `draft`, or other consumer-defined values) is an `enum` field
the consumer defines in the content schema. "Public only shows `published`" is a fixed pipeline
filter (`content.list:pages?status=published`), not a state machine of its own.

Without a workflow module the status is a plain schema field: every value is reachable from every
other value, and the right to write a document is the right to set its status. When the write events
trigger `delivery-static`'s publish pipeline, saving a document whose status is the published value
publishes it.

`workflow-default` (`workflow@1`) adds a state machine over that same field for the collections it is
configured for: states are the enum options, each transition is a pipeline of its own with
`authz.require` of the transition's permission, and `workflow.guard` before every content write of
the collection refuses a status change outside a transition. The field stays the only state:
delivery, filters and revisions keep reading it, and the module's history and schedule tables record
what happened and what is planned, never a second copy of the state. A transition writes the field
through `content@1` and ends like a save (`<event>.updated`), so delivery reacts to it unchanged.

Separately, `delivery-static` keeps its own table `delivery_publish_status` with one row per
document and language (`state: live | error | draft`, see `api.md`). This is deliberately *not*
a duplication of the same state, but two different things: the status in the schema is the
editorial *intent* ("this should be published"), `delivery_publish_status` is the *result* of
the last render/write attempt into the blobstore. Rendering can fail while the editorial status
stays `published` — the editor then sees `error` with a cause, instead of a silently stale
delivery state.

## What is deliberately not done

- No layered folders (`domain/`, `application/`, `infrastructure/`) inside submodules. The
  hexagonal separation happens at the contract boundary, not below it.
- No `shared/`, `utils/`, `helpers/` folders inside a submodule. Whatever two submodules need is a
  contract, a runtime helper in the contracts package (`@michaelthielemann/kestrel-contracts/helpers/<name>`,
  see `contracts.md`), or belongs in Kestrel.
- No dependency-injection framework. `setup(config, deps)` is enough.

## Where to go next

`getting-started.md` builds an instance from scratch, `configuration.md` is the reference for
`kestrel.config.ts`, `pipelines.md` covers writing steps and pipelines, `contracts.md` covers
defining a contract, and `submodule-template.md` covers packaging a submodule.
