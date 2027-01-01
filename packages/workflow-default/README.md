# workflow/default

**What.** `workflow@1` on `persistence@2` and `content@1`: a declarative state machine per collection
over an `enum` status field of the documents, with a permission per transition, conditions, a history
of every transition and transitions planned for a later time.

**Why.** Most sites need publish and unpublish and nothing more; some need a second person to approve
what goes live, or a translation to wait for the default language. One declarative definition per
collection covers both, and the simple case stays one word of configuration.

**The state is the field.** The state of a document (per locale, when the status field is localized)
is its status field and nothing else. Delivery, filters and revisions keep reading the field. The
module's two tables, `workflow_history` and `workflow_schedules`, record what happened and what is
planned; they are never read back to decide the state. A document that reached its state before the
module was configured, by a migration or by an import, has a correct status and an empty history.

**Config.**

```ts
{
  use: "@michaelthielemann/kestrel-workflow-default",
  config: {
    collections: {
      pages: "review",
      news: "default",
      articles: {
        live: "online",
        initial: "idea",
        states: { legal: { locked: true } },
        transitions: {
          write: { from: "idea", to: "draft", permission: "articles.write" },
          check: { from: "draft", to: "legal", when: ["complete"], comment: "optional" },
          clear: { from: "legal", to: "online", permission: "articles.legal", when: [{ notBy: ["check"] }], schedulable: true },
          back: { from: ["legal", "online"], to: "draft", permission: "articles.legal", comment: "required" },
        },
      },
    },
  },
}
```

A collection entry is a template name or a definition. A definition may name a `template` and override
or add to it: `field` (default `status`), `initial` (default the template's, else the first option),
`live` (default `published`), `states` (every enum option is a state; this only sets `locked`) and
`transitions` (`false` removes a template transition). A transition's `permission` defaults to
`<collection>.<transition>`, `schedulable` to `false`, `comment` to `"none"`. Further keys:
`latenessSeconds` (86400), `claimSeconds` (600), `dueBatch` (50), `scheduleMarker` (`"schedule"`, the
name a scheduled run is recorded under).

| Template | Transitions | Permission | Conditions |
|---|---|---|---|
| `default` | `publish` (draft, finished → published), `unpublish` (published → draft), both schedulable; with a `finished` option also `finish` and `reopen` | `<c>.publish`; `finish`/`reopen` `<c>.write` | `publish`: `complete` |
| `review` | `submit` (draft → review), `approve` (review → published, schedulable), `reject` (review → draft, comment required), `unpublish` (published → draft, schedulable); `review` is locked | `<c>.submit`, the rest `<c>.approve` | `submit`: `complete`; `approve`: `notBy: ["submit"]` |

Setup fails, naming the collection and the cause, when the collection is not a multi type of the
content model, the field is not an enum, a state or transition names something unknown, or a
condition does not fit the field. `expandDefinitions(config, model)` from
`@michaelthielemann/kestrel-workflow-default/definitions` is the same expansion as a pure function, for a
pipeline composer that runs before boot.

A transition that is schedulable and requires a comment is refused at boot: a scheduled run carries no comment.

A comment is stored as it was sent, white space and line breaks included; one of white space alone does not count as the
comment a transition requires, and an empty one or `null` is no comment. U+0000 and a surrogate without its partner are
removed, and `workflow.apply` names that in
`_corrected` (see [api.md](../../docs/api.md#corrected-values)).

A transition with `comment: "none"`, the default, takes no comment. One that is sent is refused with 400 and
`details.reason` `comment-not-taken`, white space alone included; an empty one, `null` or none at all is fine. Leave the
comment out, or set `comment` to `"optional"` for the transition.

Several transitions in one pipeline read the same body, unless a step between them puts another one in its place. If one of
them takes no comment, the pipeline refuses every comment. Boot fails for a pipeline in which another transition needs one,
since no request could succeed, and warns (`comment-taken-by-some`) for one in which another takes one. Set `comment` to
`"optional"` for the transition that takes none. With each transition in an atomic group of its own, those in front of the
refusing one stay stored.

**Conditions.** `"complete"`: no required place of the document is empty in the locale, see below. `{ defaultLocaleIn: [...] }`:
a locale other than the default one may take the transition only while the default locale is in one of
these states; it needs a localized status field. `{ notBy: [...] }`: the caller is not the person who ran
the latest of these transitions on the document and locale. When no such transition is on record — the
document got its state before the module ran, or by a migration or an import — nobody can show a second
person and the condition blocks with `unknownActor`; the transitions back stay available. A blocked
transition answers `409` with `details: { reason: "blocked", code }`; `status` lists it with the same
code. Codes: `incomplete`, `defaultLocale`, `sameActor`, `unknownActor`, `markup-too-deep`, `frames-too-complex` and
`formatting-too-complex` for a text in HTML that a rule of its field cannot read (see [Nesting limit](../../docs/api.md#nesting-limit)), and for schedules
`state`, `gone`, `late`.

**Required fields.** Every transition into the live state is refused with `incomplete` while a required place is empty,
whether its `when` names `"complete"` or not. Naming it asks for the same on the way to another state, as `submit` of
the template `review` does. A document that is live is never judged: the state it is in when the transition runs
decides, so a transition whose `from` holds the live state and others takes an incomplete live document offline and
refuses an incomplete draft. It is the last condition to be judged; an answer that names another one says nothing about
the fields.

A place is empty when it is missing or holds `null`, `""` or `[]`. The content model says which fields are required.
With a `completeness@1` provider, such as `validate-jsonschema`, the places inside a field it knows count too; without
one the fields alone are judged. The stored document is judged without the fallback to the default locale. When the
status field is not localized the transition publishes every language, so the default locale and each locale with a
translation (`_translations`) are judged. The block's `details` are:

```json
{
  "locale": "de",
  "gaps": [
    { "locale": "de", "paths": ["/title", "/body/2/props/title"], "total": 2 },
    { "locale": "en", "paths": ["/title"], "total": 1 }
  ],
  "total": 3
}
```

`gaps` has one entry per locale with empty places, `paths` JSON Pointers from the document down, at most 50 over all
locales, and `total` the number of places, also of those no path names. `locale` is the first locale with a gap. Without
locales in the content model no `locale` is given. A `409` carries this object under `details.details`; an option of
`workflow.status` and a missed schedule have it under `blocked.details`.

**Live documents and a second person.** No template locks the live state. Saving a published document
therefore puts the change online at once, without a second person, also with `review`. The strict
variant locks the live state, so a published document can only be changed after taking it offline:

```ts
pages: { template: "review", states: { published: { locked: true } } }
```

**Permissions.** A transition is a pipeline of its own with `authz.require:<permission of the
transition>`; the module never checks a role itself. At attach the module fails boot when a pipeline
runs `workflow.apply`, `workflow.schedule` or `workflow.unschedule` without that `authz.require` and `authn.requireUser`
before it, and when `workflow.apply` is not in an atomic group. In a pipeline without a route, `authn.identifyActor` may take
the place of `authn.requireUser`: in a run an event starts it identifies the user the run acts for and refuses a run without
one. It refuses every request, so a pipeline behind a route needs `authn.requireUser`.

**The guard.** `workflow.guard:<collection>` runs before every content write of a workflow collection,
in the same atomic group. A new document, or a new translation of a localized state, starts in
`initial`; any other value is `409` (`reason: "transition-required"`). A save that changes the stored
state is `409` with the stored state; a write while the locale is in a locked state is `409`
(`reason: "locked"`). A restore (`revisionParent` on the context) keeps the stored state instead of
refusing. For a caller whose field grant leaves the status field out (`keptFields` on the context), the guard refuses a
sent state with `kept-field` and leaves the state out of its answers, and `workflow.apply`, `workflow.schedule` and
`workflow.unschedule` refuse every transition. `workflow.status` then answers no state, transition or plan and
`workflow.history` an empty page. Where only another field is hidden, `workflow.status` says that a required field the
caller does not see is empty (`details.reason: "kept-required"`, `gaps` empty) or that such a field was refused, and names
none. Both carry `notice: { code: "withheld-fields", message }`. Put `authz.keepFields:<collection>` in front of them.
Before a translation removal the guard runs as `workflow.guard:<collection>?write=removeTranslation`
and refuses to remove a locale in the live state (`reason: "live"`), so taking a translation offline
needs the unpublish permission. `workflow.translationRefusals:<collection>?deletedBy=<pipeline>` answers the same
beforehand: after `content.translationRefusals`, it adds `{ reason: "live", step, type, id, locale }` to
`result.translation.refusals` when `<pipeline>` runs that guard and the locale is live. A status field that is not
localized refuses no removal. Boot warns (`translation-refusals-without-workflow`) for a started answer that lacks
this step while the delete pipeline runs the guard of a localized workflow. Import pipelines run it as `?origin=import`: a created document starts in
`initial` whatever the file says, an updated one keeps its stored state. An import does not pass a lock: the
update of a document in a locked state is refused with `409` (`reason: "locked"`) like any other write.

**Migrations.** A migration job runs the same import pipelines; the step that loads its entry marks the run
with `transferJob.mode: "migration"` (no trigger can set it). With `?origin=import` the guard then lets a created
document, or one whose locale has no stored state, keep the file's state when it is `initial` or when `identity`
(the job's creator) holds, through `authz@1`, the permission of a transition whose `to` is that state. The
transition's conditions are not evaluated. A state the workflow does not know, a run without an identity, or an
instance without an `authz@1` provider starts the document in `initial`. A migration onto a stored document keeps
the stored state, and a locked state still refuses the write. Every state not kept is reported through
`transferJob.report` as `{ reason: "state-not-kept", document, locale, field, value, written }`, which the job
report shows on the entry. No mode writes a history row. A write without `?origin=import` ignores `transferJob`.

**Restoring from the trash.** The pipelines that put a document or a translation back from the trash run the
guard as `?origin=trash`. The write keeps the stored state when it is `initial` or when `identity` holds, through
`authz@1`, the permission of a transition whose `to` is that state; any other caller, a run without an identity and an
instance without an `authz@1` provider bring the entry back in `initial`. The state is never refused, so a restore
does not fail for want of the transition right: it comes back as a draft. A restore does not write a history row.
Only `identity` and the `authz@1` permission of the transition decide; the `when` rules of the transition (`notBy`,
`complete`) are not evaluated for a restore. The guard declares the read of `identity` under
`?origin=trash` and `?origin=import`, and the one of `transferJob` under `?origin=import` alone.

At attach the module fails boot for a pipeline that writes a workflow collection without the guard
before the write (in the same atomic group, when the write is in one), or with a guard of the wrong
kind. A write is recognised from the manifest: a step of a module providing `content@1`, whose
argument names the collection, whose `effect` is `write` or not declared, that writes `result` and declares
an `input` schema or a `409` error (`isContentWrite` from
`@michaelthielemann/kestrel-contracts/helpers/content-writes`). A step that declares `effect` `read` or
`none` is never taken as a write, nor is one that declares `storesDocument: false`; a delete, which declares `write` but stores no
document, is not checked.
`content-default` follows that convention on every write step; a `content@1` provider that declares
neither marker on a write is not caught.

**Stale transitions.** `workflow.apply` runs only inside an atomic group; at attach the module fails boot
for a pipeline that runs it outside one. `?expectedUpdatedAt=` on a transition makes it compare the value
with the stored `updatedAt` before it writes, in the same transaction as the write, and answer `409`
(`reason: "stale"`) when the document changed since the caller read it.

**Schedules.** A schedulable transition can be planned for a later time with `workflow.schedule`, which needs the
same signed-in caller and permission as the transition. Planning it again replaces the earlier plan. Put
`workflow.schedule` into an atomic group, `{ atomic: ["workflow.schedule:pages?transition=publish"] }`: planning writes the
new plan and removes the earlier one, and only a group keeps the earlier plan when a write fails and leaves one plan when
two processes plan at once. Boot warns (`schedule-outside-atomic-group`) for a pipeline that runs it outside one, where a
module offers an atomic scope; a failed removal or two plannings at once then leave both plans, and the earlier time
runs. An embargo window
is two plans (`publish` at X, `unpublish` at Y). The cron pipeline runs `workflow.emitDue` (every minute is the
intended rhythm): it takes the pending schedules that are due, oldest first and at most `dueBatch`, claims each one for
`claimSeconds` with a conditional update, and raises one `workflow.due` event per schedule it won, so several processes
on one store run a schedule once. Each event is raised on its own: an emit that fails is listed in the step's
`result.failed`, and its schedule is emitted again once the claim expired. It needs an `events@1` provider; without one boot fails. Each collection's pipeline
on `workflow.due` runs `workflow.applyScheduled:<collection>` in an atomic group, followed by the steps a save has
(`revisions.record:<collection>?author=schedule`, the `updated` event):

```ts
definePipeline({ name: "emitDueTransitions", steps: ["workflow.emitDue", "workflow.emitMissed"] });
definePipeline({
  name: "runScheduledPagesTransition",
  steps: [{ atomic: ["workflow.applyScheduled:pages", "revisions.record:pages?author=schedule", "events.emit:page.updated"] }],
});
```

Planning does not judge the conditions, so a publish can be planned before the document is complete; `workflow.status`
shows what would refuse it now. The run checks state and conditions again, with the person who planned it as
`scheduledBy` (so `notBy` judges that person), and records the actor `{ id: null, name: "schedule" }` (`scheduleMarker`). It does not check the planner's
permission again. A schedule that cannot run is kept as `missed` with its reason (`gone`, `state`, or the condition's
code, with the `details` an option of `workflow.status` has) and ends the run with `{ skipped: "missed" }`; a schedule of another collection or one that is gone ends it with
`{ skipped }` and writes nothing. A schedule of a transition into the live state more than `latenessSeconds` overdue
is marked `missed` with `late` instead of running, both when it is claimed and when its event arrives, so nothing goes
online unexpectedly after a long outage or a slow delivery; a
transition out of the live state runs however late it is. A run that fails transiently leaves the schedule pending, and a run that
stopped half-way outside a transaction leaves it taken; either way the next run after the claim expired takes it again. Missed schedules stay until they are removed with
`workflow.unschedule` or with the document. The schedules of a deleted account keep running, anonymised by
`workflow.reassignActor`. `workflow.emitDue`, `workflow.emitMissed`, `workflow.applyScheduled` and
`workflow.loadMissed` must not have an HTTP trigger; boot fails otherwise.

**Missed schedules.** `workflow.emitMissed` and `workflow.loadMissed:<collection>` tell the person who planned a
transition that it did not run. They and the event `workflow.missed` belong to this module, not to the step set of
`workflow@1`: another provider need not have them.

`workflow.emitMissed` runs in the cron pipeline behind `workflow.emitDue`, needs an `events@1` provider, and raises
`workflow.missed` once per schedule marked `missed`, whatever the reason. The payload is fixed and names no person:

| Member | Value |
|---|---|
| `eventId`, `scheduleId` | the id of the schedule |
| `collection`, `id`, `locale` | the document |
| `transition` | the planned transition |
| `plannedAt` | when it was to run, in milliseconds since the epoch |
| `blocked.code` | why it did not run: `gone`, `state`, `late`, `invalid`, or the code of a condition |
| `blocked.details` | an object with `locale`, `total` and `latenessSeconds`, each only where the reason has it |
| `params` | `{ id, locale }` |

The full reason, such as the gaps of `incomplete`, is in `schedules` of `workflow.status`. For `invalid`, the module
logs one warning with the schedule and the text of the refusal, whether a pipeline runs `workflow.emitMissed` or not.

The write that marks a schedule `missed` also marks it as not reported. `workflow.emitMissed` claims such schedules for
`claimSeconds`, oldest first and at most `dueBatch`, raises the event and records it as raised. When the emit fails or
the process ends in between, the event is raised again after the claim expired, with the same `eventId`; a receiver that
must act once compares it, as `inbox.deliver` does. The step adds `missed: { emitted, failed }` to the result.
Only a schedule marked `missed` while a pipeline runs `workflow.emitMissed` is reported. One that was missed before, by an
earlier release or without the step in a pipeline, never is, so adding the step raises no events for the past. The
process that marks a schedule decides this by its own pipelines, so every process on one database needs the same ones.

Boot warns (`schedule-event-without-trigger`) for a pipeline that runs `workflow.emitDue` or `workflow.emitMissed`
without a trigger on the event it raises, and for each collection with a `workflow.schedule` step whose
`workflow.applyScheduled` or `workflow.loadMissed` no trigger on that event runs. It stays silent about collections when
a triggered pipeline has neither step, since that one may take every collection, and it cannot see a module that
subscribes with `events.on`. It also warns (`missed-schedules-not-reported`) for a pipeline that runs
`workflow.loadMissed` while no pipeline runs `workflow.emitMissed`.

A pipeline per collection turns the event into a message. Two of these steps in one pipeline, or two
`workflow.applyScheduled`, end the run for each other's collection, and boot does not warn about it:

```ts
definePipeline({
  name: "notifyMissedPages",
  steps: [
    "workflow.loadMissed:pages",
    "authn.checkRecipient:userId?permission=pages.manage",
    "inbox.deliver:workflow.missed?to=userId&params=collection,id,locale,transition,plannedAt,blocked.code,blocked.details.locale,blocked.details.total,blocked.details.latenessSeconds",
  ],
});
```

`workflow.loadMissed` reads the schedule again and puts the account that planned it into the payload as `userId`; after
`workflow.reassignActor` that is the successor. It ends the run with `{ skipped }` for an event of another collection
(`collection`), a schedule that was removed, planned anew or deleted with its document (`gone`), and a schedule whose
account was removed without a successor (`no-planner`). When the event arrives after the account was deleted and before
`workflow.reassignActor` ran, `authn.checkRecipient` finds no account and nobody gets a message, the successor neither.
A failure to read it fails the run. `events-queue` repeats a failed run; `events-direct` does not, so there the message
is lost.

**Without locales.** When the content model declares no locales, targets and history use the locale `*`.
When the status field is not localized, every locale of a document shares one state; the module answers
and records it under the default locale.

**Personal data.** History and schedules hold account ids and names. `workflow.reassignActor` on
`user.deleted` replaces them by the verified target account or the anonymous actor; comments stay. A route that runs
it again for a deleted account needs `authn.requireAbsentUser` before it; without it a caller could take the place of an account
that still exists and pass a rule that wants two persons, so `kestrel check` reports `reassigns-existing-account`. The event
`workflow.missed`, the result of `workflow.emitMissed` and the log name no account.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-workflow-default` – module `workflow/default`: provides `workflow@1`; requires `persistence@2`, `content@1`; optional `events@1`, `authz@1`, `completeness@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `collections` | record | yes | – |
| `latenessSeconds` | integer | no | `86400` |
| `claimSeconds` | integer | no | `600` |
| `dueBatch` | integer | no | `50` |
| `scheduleMarker` | string | no | `"schedule"` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `workflow.guard:<arg>` | Before a content write of <arg>: refuse a change of the workflow state, keep the stored state on a restore or an import, start a migrated document in the file's state only where the job's creator may move it there and report every state not kept, put a document or translation back from the trash in its state only where the caller may move it there, and refuse to remove a live translation | `params.id?`, `params.locale?`, `payload`, `revisionParent?` | `payload?` | ?locale: string | – | 409 the write would change the workflow state, the document is in a locked state, or the translation is live | portable | yes |
| `workflow.translationRefusals:<arg>` | Add "live" to result.translation where the <arg> translation is live, so workflow.guard of the pipeline ?deletedBy names refuses to remove it | `params.id?`, `result.translation?` | `result.translation.refusals?` | – | { … } | – | beside | yes |
| `workflow.apply:<arg>` | Run the transition named by ?transition= on a <arg> document: check staleness, state and conditions, write the state, record the history entry under _workflow | `params.id`, `identity` | `result` | { comment?: string \| null } ?locale: string, expectedUpdatedAt: integer | { _workflow: object, _corrected?: object, … } | 400 missing id, unknown locale, a malformed expectedUpdatedAt, a missing required comment (`details.reason` `comment`), or a comment the transition does not take (`comment-not-taken`); 404 no such document; 409 stale, the state does not allow the transition, or a condition blocks it | portable | yes |
| `workflow.status:<arg>` | The workflow state of a <arg> document and locale, the transitions it allows for the caller and its schedules | `params.id`, `identity` | `result` | ?locale: string | { collection: string, documentId: string, locale: string, state: string \| null, options: object[], schedules: object[], notice?: object, … } | 400 missing id; 404 no such document or locale | portable | yes |
| `workflow.history:<arg>` | The transitions of a <arg> document and locale, newest first | `params.id` | `result` | ?locale: string, limit: integer, offset: integer | { items: object[], total: number, notice?: object, … } | 400 missing id | portable | yes |
| `workflow.schedule:<arg>` | Plan the transition named by ?transition= on a <arg> document for a later time, replacing an earlier plan of it | `params.id`, `identity` | `result` | { at: number } ?locale: string | { id: string, collection: string, documentId: string, locale: string, transition: string, at: number, by: object, createdAt: number, state: "pending" \| "missed", blocked: object \| null, … } | 400 missing id, a time not in the future, or a state the caller does not see (details.reason "kept-field"); 404 no such document or locale; 409 the transition does not start from the state the document will be in | portable | yes |
| `workflow.unschedule:<arg>` | Remove the plan of the transition named by ?transition= on a <arg> document | `params.id` | `result` | ?locale: string | { removed: boolean, … } | 400 missing id, or a state the caller does not see (details.reason "kept-field") | portable | yes |
| `workflow.emitDue` | Claim the due schedules and raise workflow.due once per schedule, each on its own; a failed delivery is listed in failed and runs again once its claim expired; mark a schedule into the live state that is too late as missed | – | `result` | – | { emitted: number, late: number, failed: object[], … } | – | portable | no |
| `workflow.applyScheduled:<arg>` | On workflow.due for <arg>: run the planned transition with the planner as scheduledBy and delete the schedule, or mark it missed | `payload` | `result` | object | { _workflow: object, … } (ends: { skipped: "collection" \| "gone" \| "missed", blocked?: object \| null, … }) | 400 no scheduleId in the event payload | portable | yes |
| `workflow.emitMissed` | Raise workflow.missed once per schedule marked missed, each on its own, and add the count to the result as missed; an event that failed or could not be recorded is listed in failed and raised again under the same eventId once its claim expired | – | `result.missed` | – | { missed: object, … } | – | beside | no |
| `workflow.loadMissed:<arg>` | On workflow.missed for <arg>: read the schedule again and put the account that planned it into the payload as userId; end the run when the schedule was removed or planned anew, or names no account | `payload` | `payload`, `result?` | object | – (ends: { skipped: "collection" \| "gone" \| "no-planner", … }) | 400 no scheduleId in the event payload | beside | yes |
| `workflow.remove:<arg>` | After a <arg> document or translation was removed: drop its history and schedules | `params.id`, `params.locale?` | – | ?locale: string | – | 400 missing id | portable | yes |
| `workflow.reassignActor` | Replace the account in `params.id` or the event payload's `id` in workflow history and schedules with the `verifiedUser` a preceding step verified, or with the anonymous actor | `params.id`, `payload`, `verifiedUser` | `result` | object | { from: string, to: object \| null, workflow: number, … } | 400 no user id, or the former actor again | portable | yes |

Used by 17 of 151 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Reasons

`WORKFLOW_REASONS` lists the values that stand in `details.reason`. A value is never renamed, a minor release may add some,
and a client treats one it does not know as `unknown`. A `TRANSIENT` failure of the storage behind the module carries the
storage reason in `details.reason`, which is none of these.

| Reason | Situation |
|---|---|
| `blocked` | a condition of the transition refuses it; details.code names the condition |
| `comment` | the transition needs a comment |
| `comment-not-taken` | a comment was sent, and the transition takes none; details.transition names it |
| `stale` | the document was changed since it was read |
| `state` | the transition does not start from the state of the document |
| `live` | the translation to remove is live |
| `locked` | the document is in a state only a transition leaves |
| `transition-required` | a write would change the state, which only a transition does |
| `no-workflow` | the collection has no workflow |
| `unknown-locale` | the locale is none of the content model |
| `kept-field` | the request sends a field it must not change |
| `kept-required` | a required field the request must not change is empty |
| `unknown` | the failure names no reason of this list |
