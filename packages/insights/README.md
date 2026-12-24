# insights/default
`insights@2`: one view of the running instance. `manifest()` is the core's `kestrel.describe()`
(modules with version, contracts, config schema and variables, steps with their descriptions,
pipelines with step order, triggers, and boot warnings) — static, computed once. A boot warning is
`{ code, message, hint?, ...context }`: `message` says what is wrong and why, `hint` what to do about it when that is
certain, and every context field is a string, except `stopsDeploy: true`; a code this module does not know is
passed through unchanged, so a future one needs no change here;
`stats()` aggregates the core's run observer in this process: count, failed (every non-ok
outcome), errors (5xx), p50/p95 and the longest duration in ms per pipeline and per step spec, active runs, uptime,
event-triggered runs per event name, the atomic groups per pipeline (`groups`), and two ring buffers of the last failed runs, one for
server-side failures (status 500 and above, and every run that is not HTTP-triggered) and one for
the remaining failures, so a flood of 401s never pushes out a 500
(`recentFailures`, both rings merged, newest first: time, run id, request id, pipeline, trigger, status, duration,
code, reason, step and the message the caller received — truncated, never a stack, a cause, a hint or who sent the
request). The request id is the one the caller got with the answer; the server log has the causes under it. The module hooks in through the
core's `attach` lifecycle hook and detaches on `stop()`. Numbers are per process and start at
zero on every boot.
An entry of `groups` says for one atomic group how often it ran (`count`), how often a failed step rolled it back
(`rollbacks`), how often the store failed it at its begin, its commit, its rollback or its time limit (`failed`), how long
it held the store (`holdP50Ms`, `holdP95Ms`, `holdMaxMs`, commit or rollback included) and the longest it waited for it
(`waitMaxMs`). The percentiles cover the newest 1000 runs of a group, step or pipeline, counts and maxima every one since
the start. Counts and times are kept per pipeline, step and group; none of them names an account, an address or a request.
Every config variable in the manifest carries its effective value: `value` is what the config sets,
otherwise the default, `null` when nothing applies, and `status` says which of the two it is. The
value is a JSON snapshot — functions, class instances and Buffers become type labels, long strings
and large arrays/objects are cut with a marker. A secret is never in it: `redacted: true` with
`value: null` covers everything the schema marks secret and everything whose key name or value looks
like a credential, nested keys inside a shown value included (`"[redacted]"`). A module author marks
a secret with `.describe("secret")` on the zod field (the core's `SECRET` constant); a config schema
written as JSON Schema marks it with `writeOnly: true`, `format: "password"` or `x-secret: true`.
Because values are on show, `insights.readManifest` belongs behind a login and `insights.read` — as
in the example pipelines below.
Config: `{ recentFailures }` — how many failed runs each of the two rings keeps (default 50, `0` turns both
off); `recentFailures` in `stats()` therefore holds up to twice that. Steps: `insights.readManifest` (adds `generatedAt`),
`insights.readStats`; both write `result` and read nothing — guard them with
`authn.requireUser` and `authz.require:insights.read` in the pipeline.
Not included: routes (the consumer's `kestrel.config.ts` wires them), persistence or time series
(OpenMetrics/Prometheus is the way there), rate limit buckets, numbers across processes.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-insights` – module `insights/default`: provides `insights@2`.

| Config | Type | Required | Default |
|---|---|---|---|
| `recentFailures` | integer | no | `50` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `insights.readManifest` | The static manifest of this instance: modules, contracts, config schemas, steps, pipelines, triggers and boot warnings | – | `result` | – | { generatedAt: number, core: object, contracts: string[], modules: object[], steps: object[], pipelines: object[], triggers: object, warnings: object[], … } | – | – | no |
| `insights.readStats` | Live counters of this process: runs, pipelines, steps, atomic groups, events, and the most recent failed runs | – | `result` | – | { generatedAt: number, process: object, runs: object, pipelines: object[], steps: object[], events: object[], groups: object[], recentFailures: object[], … } | – | – | no |

Pipelines in `examples/minimal` using these steps:

- **insightsManifest** (GET /admin/insights/manifest): `authn.requireUser` → `authz.requireRole` → `authz.require:insights.read` → **`insights.readManifest`**
- **insightsStats** (GET /admin/insights/stats): `authn.requireUser` → `authz.requireRole` → `authz.require:insights.read` → **`insights.readStats`**

<!-- kestrel-docs:end -->
