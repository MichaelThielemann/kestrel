# events/direct
Inline delivery for event-trigger pipelines: subscribes the configured `{ event, pipeline }` entries
to the `events@1` bus and runs each matching pipeline within the emitting request. Today's
implementation runs the pipelines subscribed to one event one at a time, in registration order,
and isolates them from each other — a throwing pipeline is logged like a failed one and does not
stop the rest — but this is not a guarantee: **the pipelines subscribed to one event are
independent of each other; work that must happen in sequence belongs in one pipeline.**
`events.emit:<name>` builds the shared envelope
(`{ eventId, event, at, runId, identity, params, id }`, plus `ids`/`result`/`requestId` where they apply) and
waits for every subscribed handler. A subscribed pipeline that answers with a status ≥ 400 does not
fail the emit step: it is logged (from status 500 by the line of its failed step), counted towards
`events.readDeliveryStatus`, and recorded for `events.relay` to report — the emitting run still answers 200 (or whatever its own steps return)
with `_events` naming the failure. Only a subscribed pipeline that *throws* escalates: the step
answers 500 `INTERNAL` with the aggregated failure as `cause`, so it shows up in the run's log line
and in `describe().errors` instead of being logged and ignored.

Requires `events@1` (`@michaelthielemann/kestrel-events-inmemory` or another bus module) and
provides the core's `triggers.event` hook, so exactly one of `events/direct` or `events/queue` must
be configured whenever a pipeline has an event trigger. Not included: delivery across processes or
restarts, retries, or a dead-letter list — for those, use `events/queue`.

An event raised before `start()`, for instance in a module's `setup()`, is held in memory, and
`emit` resolves at once. `start()` delivers the held events to their pipelines in the order raised,
one at a time, without making the caller wait; an event raised after `start()` is delivered at once and can overtake
held ones. At most 1000 are held: a further one is dropped, `emit` still resolves, and `start()`, or a `stop()` before
it, logs each dropped name once with its count. Nothing held is stored: if the
process ends, or the boot fails, before `start()`, or `boot({ localStart: true })` leaves event
triggers off, those events are never delivered. A `stop()` in these cases logs one `warn` naming
them; a process that is killed logs nothing. `kestrel.undelivered` and the boot report of a local start name them too, and
`kestrel update` shows them for work it takes over from such a start. All this also holds for the `user.passwordSet` and
`user.secondFactorReset` a lockout recovery raises: `authn-multi` and `mfa-totp` count them as sent once `emit`
resolved, so one lost here or dropped beyond the 1000 gets no audit entry, and the warning the applying start logged remains the record.

`events.relay`, placed after a pipeline's last `events.emit:`, reports what that run's own emits
already delivered — the subscribed pipelines have run by the time it executes, inline, during
`events.emit`. It adds `_events: { status, pipelines: [{ event, pipeline, status, attempts, dead,
error }] }` to the result: `status` is `"done"` when a subscribed pipeline answered under 400,
`"error"` when it answered ≥ 400 or threw (`attempts` is always `1`, `dead` is always `true`,
because nothing here retries). A run whose emits had no subscriber, or whose relay never ran,
reports `{ status: "done", pipelines: [] }`. Recorded outcomes older than 60 seconds are dropped on
the next emit with one `warn` naming the count, so the map cannot leak past a stuck relay.

This module has no `relayPipelines` config and needs none: delivery is inline by nature, every
subscribed pipeline has already run by the time `events.relay` reports on it, so there is nothing
to keep in the request versus hand to a worker.

`events.readDeliveryStatus` answers `{ dead, scope: "process", since, lastDeadAt }`: the
deliveries the process answering the request gave up on, counted since it started. Nothing here
retries, so every failed delivery is final and counted at once; a restart starts the count over,
and a site behind several processes has one count per process. The number never reaches
`kestrel.health()` or a readiness probe — a failed delivery does not take the instance out of
rotation.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-events-direct` – module `events/direct`: provides no contract; requires `events@1`; provides the event trigger hook.

Config: `{}` – nothing to set.

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `events.emit:<arg>` | Emit event "<arg>" to every subscribed handler pipeline and wait for them | `identity?` | – | – | – | 500 a subscribed handler failed | portable | no |
| `events.relay` | Report how the events this run raised were delivered (adds `_events` to the result) | – | `result._events` | – | { _events: object, … } | – | portable | no |
| `events.readDeliveryStatus` | Failed deliveries of the process that answers, since it started; inline delivery never retries, so each one is final | – | `result` | – | { dead: integer, scope: "store" \| "process", since: number \| null, lastDeadAt: number \| null, … } | – | portable | no |

Used by 33 of 150 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->
