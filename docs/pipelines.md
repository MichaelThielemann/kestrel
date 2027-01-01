# Pipelines – Functional Wiring

Pattern: **Pipes and Filters** / middleware chain (like Express, Koa, Hono).
This is where all business logic lives. A pipeline file shows one complete flow.

## Context

Each step receives a `Context` and returns a `Result<Context, KestrelError>`
(details: [Errors as Values](#errors-as-values)). The context is shallow-frozen: fields of
the input object cannot be overwritten (a `TypeError` in strict mode); on success a step
returns either the input object unchanged (`ok(ctx)`) or a copy with changes
(`ok({ ...ctx, result })`). The contents of `payload`, `params`, `headers` and `files` are not
frozen; neither is `result`, except the answer `authz.fields` cuts, which is frozen so that later
steps and in-process callers of `kestrel.run` can read it but not change it.

```ts
// @michaelthielemann/kestrel/context
export interface Context {
  readonly runId: string;               // assigned by the runner, never derivable from payload or headers
  requestId?: string;                   // from the X-Request-Id header, if short printable ASCII
  trigger: { kind: "http" | "event" | "cron"; name: string; deliveryId?: string }; // deliveryId: same on every redelivery of one event to one pipeline, from a bus that redelivers
  payload: Record<string, unknown>;     // { ...query, ...body } for HTTP, event data, ...
  body: Record<string, unknown>;        // the HTTP body alone (the payload for other triggers)
  query: Record<string, unknown>;       // the HTTP query parameters alone, as strings (empty for other triggers)
  params: Record<string, string>;       // route parameters
  headers: Record<string, string>;      // HTTP headers (lowercased), empty otherwise
  files: UploadedFile[];                // multipart uploads: { field, filename, contentType, data }
  ip?: string;                          // client IP (behind a proxy only with http.trustProxy/trustedHeader; absent when refused)
  result?: unknown;                     // set by the last business step; binaryResult() for downloads
  fail(code: CoreCode, message: string, details?: Record<string, unknown>): Err<KestrelError>;
  fail(error: KestrelError): Err<KestrelError>;   // passes a contract's error through unchanged
  done(result: unknown): Ok<Context>;   // ends the pipeline successfully with result, no step after it runs
}
export type StepResult = Result<Context, KestrelError>;
export type Step = (ctx: Context) => Promise<StepResult>;
export type StepFactory = (arg: string) => Step;
```

A step never returns a bare `Context`, always a `Result` — see
[Errors as Values](#errors-as-values).

The core context knows nothing about identity or tokens. Contracts that need this extend
the context through the global `Kestrel.ContextExtensions` namespace (declaration merging,
like `NodeJS.ProcessEnv`) — so a project with no login never sees these fields:

```ts
// @michaelthielemann/kestrel-contracts/authn.ts
declare global {
  namespace Kestrel {
    interface ContextExtensions { token?: string; identity?: Identity }   // set by authn.requireUser
  }
}
```

## Pipeline File

```ts
// pipelines/createPage.ts
import { definePipeline } from "../modules.ts";   // bound to the step catalogue, see below

export default definePipeline({
  name: "createPage",
  steps: [
    "authn.requireUser",
    "authz.require:pages.write",
    "validate.check:pages.body",
    "validate.sanitize:pages.body",
    "validate.check:pages.body",
    "references.check:pages",
    "content.create:pages",
    "references.index:pages",
    "links.extract:pages",
    "delivery.publish:pages",
    "events.emit:page.created",
  ],
});
```

Steps are strings that Kestrel resolves against the step registry at boot. A pipeline lives in a
`.ts` file under `pipelines/`, or an embedded host passes `PipelineDefinition` objects to `boot()`.
An unknown step aborts boot. A step may appear more than once:
`validate.check` comes before `validate.sanitize` (sanitizing needs a schema-conformant
structure; where the schema marks link addresses, this run corrects them as well) and once more after it, so the stored body is guaranteed schema-conformant.

A pipeline that stores a field whose schema marks HTML (`format: "html"`) and does not run `validate.sanitize` and
`validate.check` for it before the write stops the boot; without the check, HTML in a value of another shape than the schema
has would pass the cleaning. The `rawHtml` config of `validate-jsonschema` states a field that may be stored as it was sent,
with the reason. The boot reads pipelines, so it does not see:

- **Migrations.** An `up` of `migrations-default` writes through `content@1`, at the start and in `migrations.apply`. The start
  and the result name each `richtext` field a migration wrote, see its README.
- **A module of your own that calls `content@1` directly.** Such a module cleans the HTML itself, or its site escapes it.
- **Bringing back a backup or a replica.** The database comes back as it was, with the HTML it held.
- **A program that hands an entry to `kestrel.run`** for a pipeline only a cron or an event of Kestrel starts.

What counts as cleaning and what is reported instead of refused is in the
[README of `validate-jsonschema`](../packages/validate-jsonschema/README.md#fields-no-pipeline-cleans).

### Atomic Groups

An entry of `steps` may also be `{ atomic: [...] }`, a run of steps the runner executes inside
one all-or-nothing scope: either every write inside it commits, or none does.

```ts
steps: [
  "authn.requireUser",
  "authz.require:pages.write",
  { atomic: ["references.check:pages", "content.create:pages", "references.index:pages", "links.extract:pages"] },
  "delivery.publish:pages",
  "events.emit:page.created",
],
```

Rules:

- A group must not be empty and must not nest another group; `definePipeline` rejects both at
  the point the pipeline arrives (in a pipeline file or a definition passed to `boot()`).
- A pipeline may have several groups; each is a separate transaction, run in list order.
- Every step inside a group must declare `atomicSafe: true` in its `describe()` (default
  `false`). It means: the step writes only through the scoped `persistence@2` and has no effect
  outside it, so a rollback undoes everything it did. It reaches nothing else, issues those calls
  from its own async flow (not a queue, timer or worker pool of its own), starts no work it does
  not await and never runs another pipeline. It says nothing about how long the step runs: a step
  whose work grows with a collection, such as `events.purgeDone` or `references.report`, is
  atomic-safe too. Boot rejects a step inside a group that does not declare it, naming the
  pipeline and the step.
- A group holds the store's write lock for its whole duration. On `persistence/sqlite` every call
  made outside the group, reads included, waits in one queue until the group commits or rolls
  back. A call or another group still waiting for the connection after `acquireTimeoutMs` gives up
  with `TRANSIENT` (503) and never runs afterwards. A group still open `scopeTimeoutMs` after its
  `BEGIN` rolls back and answers 503 `TRANSIENT` with `details: { reason: "scope-timeout", pipeline }`,
  which bounds how long a group holds the lock and tells that answer apart from the one for a call
  that waited for the connection (no `reason`).
  Both budgets are timers enforced when the event loop gets a turn: synchronous SQLite work blocks
  the loop, so a budget that runs out during a statement takes effect once it returns, and neither
  covers SQLite's own busy wait on a lock another connection holds, which `busyTimeoutMs` bounds.
  Group only the steps that must commit together; a step whose work grows with a collection holds
  the lock that long.
- A group needs a module that provides the scope (the `atomicScope` hook on `ModuleDefinition`,
  next to `attach` and `triggers.event`) — in practice the module providing `persistence@2`. Boot
  rejects a grouped pipeline with no such module, and rejects two modules that both provide one.
- `ctx.done()` inside a group **commits**: the work up to that point is intentional, and treating
  an early, successful exit as a rollback would make `done()` mean two different things depending
  on where it is called. It also ends the run right there, so `events.relay` (placed after the
  group) does not run — see "`events.relay`" below for what that means with each delivery module.
- An `Err` or a `throw` inside a group rolls the group back and reports the same outcome the
  client would see outside a group — same status, code, retryable and step. The database is
  simply unchanged in addition.
- A contended or timed-out group answers 503 `TRANSIENT`, which is retryable; the runner never
  retries a group itself, because steps before it (validation, sanitizing) already ran and would
  re-run against a context they already mutated.
- Nothing inside a group can tell it is inside one: no step function, no logging line, no step
  event of an observer and no validation rule changes because of grouping. An observer gets one
  `groupEnd` when the scope has ended.

### Required Fields of Live Content

`content.complete:<type>?<field>=<live>&initial=<state>` stands last before a content write, in the same atomic group,
and refuses with 400 a write after which a live document would have an empty required field:

```ts
{ atomic: ["references.check:pages", "content.complete:pages?status=published&initial=draft", "content.update:pages"] }
```

A draft passes. A type without a status field is always live and takes no argument (`content.complete:settings`). Put it
in every pipeline that creates, updates or sets a document of a type visitors see, with `&origin=new` before
`content.create`, `&origin=trash` where an entry comes back from the trash, which the write behind it carries as well
(`content.createWithId:<type>?origin=trash`), and `&origin=revision` where a revision is restored; boot refuses a place or
an origin that does not fit the write, and a step between the two that changes the payload, such as `workflow.guard`.
Transitions of `workflow-default` judge the fields themselves. What is judged, and for which language, is in the content-default README.

### Companions of a Content Write

`revisions/default`, `references/default` and `links/default` keep an index or a history beside the
documents, so each pipeline that changes a document of a type they keep needs their step for the same
type. At boot each of them warns (a `module-warning` in `kestrel.warnings`, whose `hint` names the step to add; the boot goes on) for a
pipeline that leaves its step out:

| Change of type `<t>` | `revisions/default` | `references/default` | `links/default` |
|---|---|---|---|
| a save (`content.create`, `content.update`, `content.set`, …) | `revisions.record:<t>` after it | `references.check:<t>` before it, `references.index:<t>` after it | `links.extract:<t>` after it |
| `content.remove:<t>` | `revisions.remove:<t>` | `references.unindex:<t>` | `links.unextract:<t>` |
| `content.removeTranslation:<t>` | `revisions.removeTranslation:<t>` | `references.index:<t>` after it | `links.extract:<t>` after it |

A step "after it" may stand anywhere later in the pipeline, also outside the atomic group of the save, and one
"before it" anywhere earlier; the others may stand anywhere in it. `references.index` and `references.unindex` belong into
the atomic group of the change: when the process ends between the two, the index lacks what the entry refers to, and what
only that entry uses can be deleted as not used until `references.rebuild` runs. `revisions.remove` belongs into the
atomic group of the delete or after `content.remove`: before it and outside a group, a working copy somebody saves between
the two stays without its entry. A pipeline that runs them apart is warned
of with the `check` `reference-index-outside-atomic-group`, provided a module offers an atomic scope. A save is a step of a module providing `content@1` that writes
`result` and declares an `input` schema or a `409` error. Only types some pipeline names in one of the
module's steps are checked, so a type the module is not used for never warns. `references.check` is the exception: it is
asked for every type with a `ref` field, since without it such a field stores any text, and nothing else judges it. The
warning names the pipeline and the missing step; its `check` is `write-without-revision`, `write-without-reference-index`,
`write-without-reference-check` or `write-without-link-index`.

### Correcting a Value and Saying So

Names and addresses are what kestrel finds something by, and a space or a control character in one is invisible. The
steps that write a user name, a role name, a redirect or a folder name correct such a value first and judge the corrected
one after that, and the answer of the write names every correction in `_corrected`. What is corrected is in the README of
each module; the form of the member is in [api.md](api.md#corrected-values).

The address of a link is one of these: where a schema says `"x-kestrel-address"`, `validate.check` corrects the string,
notes it and judges the corrected value (see the README of `validate-jsonschema`). Its manifest declares that write only
for a field whose schema has the mark, so `corrections-not-answered` names only pipelines in which an address is
corrected.

What an editor writes as text is stored as sent, white space and control characters included. Two characters are the
exception, because no text column and no browser holds them: U+0000 and a surrogate without its partner. The steps that
store such a text remove them and name them in `_corrected`, in a text field and inside a JSON field alike. A step of your
own does the same with `correctSentTexts(ctx)` of `helpers/corrections.texts`, which returns the context with the body
corrected and the corrections noted. A value that nobody typed, such as a path or the text of an error, is not corrected:
give the store to such code as `maskedPersistence(db)` of `helpers/persistence.masked`, which writes the two as `\u0000`. Without either,
`persistence-sqlite` refuses the write with the reason `text-not-storable`.

HTML and SVG are cleaned by an allowlist. `validate.sanitize`, `validate.sanitizeHtml` and `sanitize.svg` note each text and
file they took an element, an attribute or an address out of, with the change `disallowed-markup` and the names of what is
gone, and nothing while the markup is only written another way. The two `validate` steps also correct the `href` of each
link in such a text, without control characters and white space at its edges, and note that for the text. A cleaning step of your own passes the names it took out as
`markup`, `[{ element, attribute?, count }]`; `noteCorrections` bounds them, since they come from what was sent, and never
repeats the text.

A step that corrects notes it in the context, and the step whose `result` is the answer adds it. Both use
`@michaelthielemann/kestrel-contracts/helpers/corrections`:

```ts
// the step that corrects: before the write, or the write itself
const corrected = correctName(sent);
const noted = noteCorrections(ctx, [{ path: pointerTo("label"), ...corrected }]);
return ok({ ...noted, payload: { ...ctx.payload, label: corrected.value } });

// the step that answers
return ok({ ...ctx, result: withCorrections(ctx, stored) });
```

The first declares `NOTES_CORRECTIONS` in its `writes`, the second passes its `output` through `correctedOutput()`. Pass
the context the value was sent in: during an import `noteCorrections` also writes the value of the file and the stored one
into the report of the job, as a note with the reason `corrected` and the members of the correction. A value longer than
1024 characters stands in neither, and neither does one that markup was taken out of.
A place counts once: when a later step notes the same `path` again, its changes are added to the entry, and the later value is
the stored one. A step that stores nothing for a part of the request, such as one file of several that it refuses, takes back
what was noted at a place and inside it with `withoutCorrections(ctx, paths)`.
The answer names the first 50 corrections in the order of the body and counts all of them. The report names the same 50 for
an entry, and when there are more, a last note with the reason `corrected-more` gives the number of all in `total` and
the number of each change in `counts`. So a step notes
every correction, those of one field in the order the field holds them, and leaves the limit to `noteCorrections`. A step
that may correct very many places in one value gives each as `{ within, key }`, a `Place` linked to the one it is in,
instead of a pointer: a string for each would repeat the names above it every time. `boundedPointer(place)` is the pointer
an answer, a report or a log names, exact up to 1024 characters.

`redirects.validate` notes, and `content.create`, `content.createWithId`, `content.set` and `content.update` add what the
steps before them noted. The steps of `authn-multi`, `media-default` and `revisions-default` do both, and so do the
`content.*` steps, `persistence.createOne` and `persistence.updateOne` for the texts they store. `workflow.apply` answers
what it corrected in the comment and notes nothing for a later step. A pipeline of your own that corrects and
does not say so gets a boot warning, a `module-warning` that names the pipeline and the step: `corrections-not-answered`
when no step adds the corrections or a later one replaces the answer, and `corrections-cut` when `authz.fields` at the end
leaves `_corrected` out for a role. Grant `_corrected` where a write ends with `authz.fields`. The modules look after
their own steps; for yours, call `unmergedCorrections(kestrel.describe(), "<your module>")` in `attach` and pass
what it returns to `kestrel.warn`.

A pipeline that a job runs for each of its entries, such as one of `bulk-default`, answers nobody. There the pipeline that
starts the job corrects the value once, stores the corrected one with the job and says so in its own answer: `bulk.start`
does it with the folder of a move, and adds to its answer what a step in front of it noted. Without that the boot warns
with `corrections-not-reported`. The boot finds the start by its argument: the step that starts the job names the pipeline
there, as in `bulk.start:bulkMoveMedia`. A job whose start does not name the pipeline, or that nothing starts, gets the
warning as well. What the start cannot know, such as a text the trash holds, a link address that `validate.check`
corrects in the body of an entry or HTML that `validate.sanitize` cleans there, a step behind the correcting one keeps with the job, and the job answers it:
`bulk.recordCorrectedWrite` and `bulk.recordRestore` do it for `bulk.job`. Such a step names `corrections?` in its `reads`, and the
boot does not warn. A step behind it that corrects the payload is warned about.

### Step Arguments

`name:arg` passes a fixed argument. `authz.require:pages.write` calls the step
`authz.require` with `"pages.write"`. The argument is everything after the first colon; a
step may parse it further, e.g. `content.list:pages?status=published` (type plus a fixed
filter the client cannot override). With `liveWhen` in the `content/default` config, the boot refuses a
`content.get` or `content.list` that an HTTP trigger reaches without such a filter, unless `authn.requireUser`
runs first or `unfilteredPipelines` exempts the pipeline (see the content-default README). A step with an argument is a factory in `module.ts`,
marked with `stepFactory()` from `@michaelthielemann/kestrel/context` — that's the only way
the core tells a factory apart from a plain step at boot (both are single-argument
functions). A factory with no argument, or a plain step called with one, fails at boot. If a
step doesn't change the context it returns `ok(ctx)` (the case here); otherwise
`ok({ ...ctx, … })` with the changes — see [Errors as Values](#errors-as-values):

```ts
steps: (authz) => ({
  require: stepFactory((permission: string) => async (ctx) => {
    if (!ctx.identity) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
    const can = await authz.can(ctx.identity, permission);
    if (isErr(can)) return ctx.fail(can.error);
    if (!can.value) return ctx.fail("FORBIDDEN", permission);
    return ok(ctx);
  }),
}),
```

## Anonymous and Logged In: One Pipeline

`ctx.identity` means "proven to be logged in" — there is no fake "anonymous" user. Instead,
authz knows the permissions for *nobody*: `anonymous: ["pages.read"]` in the config.
`authz.require:<permission>` lets a request without an identity through if `anonymous` has
that permission, otherwise 401; an identity without the permission gets 403. Ahead of it
sits `authn.identifyUser`, which sets an identity if a valid token is present but never
aborts (`requireUser` enforces login).

```ts
steps: ["authn.identifyUser", "authz.require:pages.read", "content.list:pages?status=published", "content.dropUndeclared:pages", "authz.fields:pages?shape=list"]
```

### What an Anonymous Caller Receives

The same pipeline serves both callers, so its answer is cut at the end.
`authz.fields:<resource>?shape=<shape>` keeps of `result` only the members the caller may see:
`anonymousFields` in the authz config names them for a caller without an identity and for a
signed-in one without a configured role (`pages: ["id", "slug", "title", …]`), `fields` names them
for a role that should see less than everything, and a signed-in caller one of whose roles has no
such grant keeps the whole answer. The parameter says where the items are: `item` (one document,
also one with an `items` member of its own; boot refuses it on a bare `{ items, total }` answer),
`list` (every element of `items` in `{ items, total }`; `total` stays), `array` (every element),
`file` (bytes, type and name stay; the grant names response headers as `headers.<name>`). Boot
checks that the pipeline's declared output fits it. A path reaches into an item —
`provenance.origin`, `variants[].path` — and a map or a free-form value (`_translations`, a `json`
field) is granted whole.

A list answer is ordered before it is cut, so the step also checks the request's `sort`: a caller
kept to a grant may sort only by a member the grant names whole or by `id`, `createdAt` and
`updatedAt`; any other name answers `400 VALIDATION`, which keeps the order of a list from showing
what the grant withholds. A caller whose roles have no grant for the resource sorts by anything.

Boot fails for a pipeline an anonymous caller reaches over HTTP that does not end with the step, for
a resource without an anonymous grant and for a grant naming a field no pipeline declares, so a field
the grant does not name — one a module adds later included — never reaches a visitor. An answer a
step ends the run with before the cut (`resolvePage`'s redirect hit) must be closed and fully granted.

### What a Role with a Field Grant May Write

A role `fields` names for a resource changes only the fields it receives whole. A pipeline that writes an entry
says so in two places:

```ts
steps: ["authn.requireUser", "authz.require:pages.write", "authz.keepFields:pages", { atomic: ["content.update:pages"] },
        "revisions.record:pages", "authz.fields:pages?shape=item"]
```

`authz.keepFields:<resource>` stands in front of the first step that handles the entry, also of `content.loadTrash`,
`validate.check`, `references.check`, `workflow.guard` and `revisions.restore`. Every step behind it leaves the fields
the caller does not see as they are, refuses a request that sends one, and names none in an answer.
`authz.fields:<resource>?shape=item` ends the pipeline, because a write answers the whole entry. The boot refuses a
pipeline such a role is sure to reach without them.

A pipeline that only reads needs one of the two: `authz.fields` at the end when it answers the entry itself or a list, and
`authz.keepFields` in front of a step that shows it in a form of its own, such as `revisions.read`, `content.listTrash` or
`workflow.status`. See the [README of `authz-roles`](../packages/authz-roles/README.md).

### Content the Site No Longer Declares

A block type that is taken out of the schema of a `json` field, or a member of a block, a row or a slot, stays in the
stored entries: nothing rewrites them. `content.dropUndeclared:<type>` leaves it out of what a visitor reads, from one
document or from each item of a list, for every field a `completeness@1` provider such as `validate-jsonschema` looks into.
A value that only breaks a rule, such as a text that is too long, stays.

- Every read a visitor reaches carries it. The order is the read (`site.resolve`, `content.get`, `content.list`),
  `site.omitHiddenBlocks` where the document has blocks that can be hidden, `content.dropUndeclared`, `site.resolveLinks`; the
  boot refuses any other. `kestrel check` warns about a read without the step (`undeclared-content-delivered`). The mark `hidden` of a block can be undeclared itself, so it is read before anything is taken out,
  and `_links` would otherwise name targets that only the part left out links to.
- A block with `hidden: true` whose schema does not declare `hidden` is left out as a whole, also in a read without
  `site.omitHiddenBlocks`, so that no hidden block comes back as a visible one.
- Only `additionalProperties: false` says that an object has no other members. One closed by `unevaluatedProperties: false`
  counts as open, and visitors still get what it does not declare.
- A read an editor loads a document from to save it must never carry it: the save would delete what the read left out, and
  nobody would be asked.
- A value above `maxDepth` or `maxNodes` of the provider cannot be looked into. Such a document is never given out as it
  is: the read of one answers `404` with `details.reason` `value-too-large`, a list goes without it while `total` still counts
  it, and the log names the entry, the field, the cause and the fix.

`delivery-static` does the same for the rendered pages and for the files it writes, without a step.

A form shows only what the schema declares, so a save would delete the rest and nobody would know. `content.update` and
`content.set` therefore compare each value they replace with the new one, in every pipeline, without a step of its own. When
the new one lacks undeclared parts, nothing is written and the answer is `409` with `details.reason` `undeclared`: `places`
names the first 20 parts (`path`, `kind`, `name`), `total` counts all of them, and `unhidden` counts the blocks visitors see
afterwards because their mark `hidden` is among the parts. The same request with `?dropUndeclared=<total>` deletes them, and
`_droppedUndeclared` of the answer says how many. Another number than the one that is right by then is refused again.

| What replaces the entry | What happens |
|---|---|
| a save | refused; the next request agrees with `dropUndeclared` |
| a `content.set` that leaves the field out | the same, because it empties the field |
| a translation | the same, for the language that is written and the fields without languages; the first save of a new language deletes nothing |
| a working copy | `revisions.saveCopy` asks nothing, since the entry stays as it is; the pipeline that applies the copy is refused and takes `dropUndeclared` |
| an older version | the pipeline with `revisions.restore` is refused and takes `dropUndeclared` |
| a translation out of the trash | `content.update:<type>?origin=trash` is refused when the language has been written again since, and takes `dropUndeclared`; the entry stays in the trash until then |
| an import | the check names the entries, their parts and the numbers before anything is written; the import skips them (`undeclared-content`) unless `transfer.confirm` says `removeUndeclared` for the whole run. The same goes for an entry that holds such parts in the file (`undeclared-in-file`), which is then stored without them. A field with the same value in the file and in the stored entry is not written |
| a bulk action | never deletes such parts: an action that does not write the field, such as publishing, runs and leaves a working copy where it is; one that does is refused per entry like a save, and the job lists the entry with the reason and the fix and ends. `bulk.start` refuses `dropUndeclared`, whose number stands for one entry |

Sending the parts back does not keep them: `validate.check` refuses a value with a part the schema does not declare. Only a
restore brings them back, of an entry of the trash (`validate.check:<type>.<field>?origin=trash`) or of an older version
(`?origin=revision`); its answer names them in `_undeclared`. To keep
them through a save, declare them again. Code that calls the methods of `content@1` itself is not asked.

### What a Client Can Rely On

A client never gets the pattern matcher. `authz.describePipelineAccess`, behind
`authn.requireUser`, answers per booted pipeline whether the caller passes its
`authz.require:<perm>` steps: `granted`, `denied`, or `unknown` when the pipeline has no such step.
Rendering a control means checking the pipeline it calls, not hardcoding role names or expanding
patterns client-side.

The instance's configured role names are a separate, narrower fact: `authz.listRoles` writes
`result.roles` (config order) and `result.grantableRoles`, those of them the caller may give to an account. The role table itself is gated like any other admin data — put
`authz.listRoles` behind whatever permission a deployment already uses for user management
(`examples/minimal` uses `authz.require:users.manage`), not behind bare `authn.requireUser`.

Whether a route is public, and what it answers a visitor, is therefore decided by the authz
config, not by a second pipeline.

### Validating Role Names on Write

A user-writing module (such as `authn-multi`'s `createUser`/`updateUser`) does not know the role
table and accepts any role string it is given. `authz.validateRoles:<path>` reads
`payload.<path>`, checks every entry against the configured role names, and fails with 400
`VALIDATION` and the unknown names in `details.unknown` if any entry is not configured; an absent
value passes, since an update may omit roles. Put it in the pipeline after `authz.require:*`,
before the step that writes the roles:

```ts
steps: ["authn.requireUser", "authz.require:users.manage", "authz.validateRoles:roles", "authn.createUser"]
```

A role name counts in the form an account stores it in, so `"editor "` passes as `editor`. A pipeline that omits this
step still runs; it simply does not reject an unknown role name.

## Triggers (in `kestrel.config.ts`)

This section covers what a trigger does to a run. Every config key with its type and default is in
`configuration.md`.

```ts
export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data.db" } },
    { use: "@michaelthielemann/kestrel-authn-multi", config: { identifier: "email" } },
    { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
    { use: "@michaelthielemann/kestrel-events-direct", config: {} },
    { use: "./modules/my-authz/module.ts", config: {} },   // local submodule instead of a published package
  ],
  triggers: [
    { http: "POST /login",       pipeline: "login" },
    { http: "POST /pages",       pipeline: "createPage" },
    { http: "GET /pages/:id",    pipeline: "readPage" },
    { event: "page.created",     pipeline: "invalidateCache" },
    { cron: "0 3 * * *",         pipeline: "cleanupSessions" },
  ],
});
```

Routes: `:name` captures one segment, `*name` as the last segment captures the rest of the
path (possibly empty); exact routes win over wildcards, and per segment the order is literal,
`:param`, end of route, `*rest`. A percent-encoded `/`, `\` or NUL inside a segment never matches, neither in a
`:param` nor in the `*rest` part, because it would make the rest of the path indistinguishable from a
deeper one or reach a file system or shell as a separator; a `:param` does not match a segment that
decodes to `.` or `..` either. `use` is a package name or a
relative path; the default export must be a `defineModule()`. Only installed or listed
modules are active — Kestrel brings nothing along implicitly.

HTTP, event and cron are equal-standing inputs. An event trigger is served by the module
that supplies the `triggers.event` hook — the one configured delivery module, `events-direct`
(here) or `events-queue`, never the bus module `events-inmemory` itself; if none is present, boot
aborts. Boot also warns (once per trigger, never aborting) when an event trigger names an
event that no pipeline emits through an `events.emit:<name>` step and no module declares in
its `emits` — the symptom of a typo like `auth.logedIn`, whose listener pipeline would
otherwise never run; an event emitted from a contract method instead of a pipeline
(`migrations.applied`) is covered by the module's `emits`, and a name the module builds from its config by the
names its `emitsFromConfig` returns for the parsed config. An endpoint has no logic of its
own, it only starts a pipeline with the query parameters and the body as `payload` (a body
member wins over a query parameter of the same name; [Payload Validation](#payload-validation)
refuses a query parameter that names a member of a step's body schema) and the route parameters
as `params`. JSON bodies land in `payload`,
`multipart/form-data` puts text fields in `payload` and files in `files`
(`http.maxBodyBytes`, default 10 MB, otherwise 413: a declared `Content-Length` over the limit is
refused before any byte of the body is read, and a body without one stops being read the moment it
passes the limit). The body is read and parsed before the first step runs, so before any
authentication step. `http.maxJsonBodyBytes` (default 1 MiB) sets a lower limit for every JSON body, on every
route, also on one whose pipeline reads files, and for the text fields of one `multipart/form-data` body together; the
declared `Content-Type` picks the limit before the body is read, and multipart keeps `http.maxBodyBytes`. A body of any
other type answers 415 without being read.
`http.maxBufferedBodyBytes` limits the bodies of all requests together, each until its run has ended; a body that does
not fit answers 503 with `details.reason` `body-budget` and runs no pipeline (see [`configuration.md`](configuration.md)
§ Request bodies held at the same time). A multipart body is parsed part by part against the one `boundary` parameter of a well-formed
`Content-Type`; a malformed or repeated parameter, a missing boundary or a body that never reaches its
closing delimiter answers 400. The first part past `http.multipart` (`maxParts` 120, `maxFiles` 20,
`maxFields` 100 by default) answers 413 before it is decoded, so the rest of the body is never parsed.
Multipart is accepted only by a route whose pipeline has a step that reads `files`; any other route
answers 415 (`UNSUPPORTED`) to a `multipart/form-data` body without reading it, so a request that
fails authentication later never has its parts parsed. If `ctx.result` is a
`binaryResult(data, contentType, filename?)`, the HTTP trigger responds with the raw bytes
instead of JSON — with `nosniff` and a sandboxed CSP; `inline` only for known image/audio/
video types plus `http.inlineTypes` from the config, otherwise `attachment` (uploads run on
the app origin; SVG is only inline if it was sanitized on upload). The core enforces this:
if `image/svg+xml` is in `http.inlineTypes` without a module registering the step
`sanitize.svg`, boot aborts.

`trigger.name` for HTTP triggers is method plus path relative to the mount (e.g.
`GET /pages`), not the raw `url.pathname` — an instance embedded under
`mountPath: "/api"` sees the same name as a standalone one. Trailing slashes are stripped
in the process: `GET /pages/new/` matches the route `GET /pages/:id`, and a wildcard path
without a trailing slash yields `path: "foo"` instead of `"foo/"`. Repeated query
parameters (`?tag=a&tag=b`) land as `string[]` in the payload (`{ tag: ["a", "b"] }`), a
single value stays a `string` (`{ tag: "a" }`). The core and the h3 adapter parse this
identically. Steps expecting a scalar value get it via `first(value)` from
`@michaelthielemann/kestrel/context` (returns the string, for arrays the first element,
otherwise `undefined`); array-valued headers are discarded — except `cookie`, which
survives as a comma-separated string, which is why cookie auth works.

### HTTP Operation

Every response carries `X-Kestrel-Run-Id` (error responses also in the body),
`X-Content-Type-Options: nosniff` and, by default, `Cache-Control: no-store`. A binary result may
set headers of its own. They add to the mandatory ones and never replace `X-Content-Type-Options`,
`Content-Type`, `Content-Length`, `Content-Disposition` or the sandboxing
`Content-Security-Policy`, which are written last. `Cache-Control` is the one header a binary result
decides itself: when it sets one, that value is sent (`media.serve` marks an original
`immutable`, `delivery.readIndexFile` sends `no-cache` next to an `ETag`); when it does not, the response
stays `no-store`. A 200 answer to `GET` or `HEAD` that carries an `ETag` becomes an empty 304, with the
`ETag` and the cache headers kept, when the request's `If-None-Match` matches it (weak comparison per RFC 9110:
a list of tags, `W/` prefixes ignored, `*` matches any); a tag that differs, no `ETag` and every other status or
method leave the answer as it is. A step may also leave
`responseHeaders` (a `Record<string, string>`, declared in its `writes`) on the context; the headers
it holds after the last step go out with the response the same way, under the same mandatory ones —
this is how `authn.login` sets the session cookie. A response that needs more than one cookie takes
the further `set-cookie` values from `responseCookies` (a `string[]`, declared in `writes` like
`responseHeaders`), each sent as a header of its own; `ratelimit.rememberDevice` adds the device
cookie this way next to the session cookie. A submitted
`X-Request-Id` shows up as `requestId` in the context, in the `http` log line and again in
the response header. Each request produces one `http` line; its fields and the
refusal reasons are in [`configuration.md`](configuration.md) § Logging. `http.timeouts` sets `requestMs`
(30 s), `headersMs` (10 s) and `keepAliveMs` (5 s) on the server. `http.healthPath` (default
`/health`, `null` disables it) answers without running a pipeline, with `{ ok, restartRequired }`
and the `progress` of work in the background from `kestrel.health()`: 503 once a module reports `restartRequired`,
200 otherwise.

**Dot segments.** A request target whose path has a `.` or `..` segment, literal or
percent-encoded (`%2e`), with `/` or `\` as separator, answers 400 on the core server and in the h3
adapter. A URL parser would resolve the segment and route a different path than the one the request
named, which a host's own path checks in front of the adapter would not see.

**Client address.** `ctx.ip` (also used in the `http` log line and by `http.allow`) is the socket
peer. Forwarding headers count only when that peer is a trusted proxy: an address in
`http.trustedProxies` (default loopback, `["127.0.0.0/8", "::1"]`). A connection without a peer
address, such as a Unix domain socket or an in-process call, counts as loopback. A request from any
other peer is attributed to the peer itself, whatever headers it sends, so a client that reaches the
port directly cannot choose its own address for `http.allow` or a rate limit. From a trusted proxy,
with `http.trustProxy`, `ctx.ip` is the `X-Forwarded-For` entry `http.proxyHops` (default 1) counted
from the right — the end proxies append to, never the client-supplied left end; a chain shorter than
`proxyHops` yields no address. `http.trustedHeader` (a header the proxy sets to the client address,
e.g. nginx's `proxy_set_header X-Real-IP $remote_addr;` or a platform's trusted-client header) wins
over `trustProxy`: the value the proxy set last is the client, so with `X-Forwarded-For` as the
trusted header it is the rightmost entry. The core server answers `403 forbidden` to a request from a
trusted proxy that lacks the trusted header, with or without `http.allow`; the proxy is expected to
set it on every request. The one exception is a `GET` of `http.healthPath`: a liveness probe from a
load balancer or the platform rarely carries the header, so it is answered and judged by its peer
address against `http.allow`; its body is only `{ ok, restartRequired }`. Under `trustProxy` without
`trustedHeader`, the same holds for such a probe from a trusted proxy that sends no `X-Forwarded-For`
at all; with a chain shorter than `proxyHops` it has no address and `http.allow` refuses it. A request from a peer outside
`trustedProxies` that carries the header the policy reads is attributed to the peer, and the server
logs `forwarding header from <peer> ignored` once per peer and hour, so a proxy missing from the list
shows up in the log (`forwardingWarner` gives a host the same warning). A request with `X-Forwarded-For` to a server
that sets neither `trustProxy` nor `trustedHeader` is attributed to the peer as well, and the server logs
`forwarding header from <peer> ignored: no forwarding header is trusted` once per peer and hour, naming `trustProxy` and
`trustedHeader`; behind a proxy every client then shares the proxy's address, and with it one rate-limit key. On a server without a proxy in front, the line is expected for visitors whose forward proxies send `X-Forwarded-For`, and `trustProxy` must stay off there, since enabling it lets clients set their own address. An in-process call counts as
loopback, so forwarding headers it passes on are believed; a host that forwards a client's headers into
such calls should not rely on `ctx.ip` there. `clientIpResolver(options)` compiles the same policy for a
host of its own and reports these cases as `missingHeader`, `forwardingIgnored` and `forwardingUnconfigured`.

**IP allowlisting.** `http.allow` (default `[]`, meaning open) restricts the whole server to a list
of IPv4/IPv6 addresses or CIDR ranges, e.g. `["203.0.113.0/24", "2001:db8::/32", "10.0.0.5"]`.
Every request — health check, CORS preflight, or a normal route — is checked against it before
routing. An IPv4-mapped IPv6 peer (`::ffff:10.0.0.5`) counts as IPv4, and an IPv6 zone id
(`fe80::1%eth0`) is stripped first, so both sides compare the same address family. No address, or
one outside the list, answers `403 forbidden` with no further detail; an entry that's neither a
valid address nor a CIDR range stops the boot and names the bad entry.

Rate limits are a step: `ratelimit.check:login` before `authn.login` (module `ratelimit-memory`).
A bucket counted per account can give each device the account signed in from before a budget of its
own (`knownDevices`, with `ratelimit.rememberDevice` after the login), so a third party who blocks the
account for unknown devices does not lock its owner out; the module's README shows the pipeline.

## Runner Behavior (in the core, `runner.ts`)

For every run:

1. Build a new `Context`, assign a `runId` and put it on the context.
2. Run the steps in order. Before every step the body and the query are checked against
   that step's `describe().input` and `describe().query`
   (see [Payload Validation](#payload-validation)); a violation ends the run with
   `VALIDATION` 400 before the step runs.
3. Log per step: `runId`, pipeline, step name, duration in ms, `ok | fail(<code>) | error`;
   every JSON log line starts with `time` (local ISO-8601 time with milliseconds and UTC
   offset). If the run was triggered by another run (an event trigger), that run's id also
   appears as `parentRunId` in every line of the run, and the id of the request it goes back to
   as `requestId`. A run without request headers takes that id from the input's `requestId`, or
   from the run `parentRunId` names while that one is active.
4. A step returns a `Result<Context, KestrelError>` (no `throw`, no bare `Context`).
   `ctx.fail(...)` returns an `Err` — the run ends immediately, and the result carries the
   status from `STATUS_OF[code]`. `ctx.done(result)` returns an `Ok<Context>`, which ends
   the run immediately with status 200 and `result`. No step after it runs. Details:
   [Errors as Values](#errors-as-values).
5. An unexpected `throw` (a bug, not an expected error message), a step that doesn't
   return a `Result<Context>`, or a step whose writes do not match its declaration
   ([reads/writes](#readswrites)) → status 500, code `INTERNAL`. The answer says
   `"<pipeline>/<step>: unexpected <ErrorName>"`; the thrown text, its causes and the stack are
   in the log. Every failure of status 500 or above leaves one line that names pipeline, step,
   error and cause; its keys are in [`operations.md`](operations.md#log-lines).
6. Every error result carries `code`, `retryable`, `step` (the step it originated in) and —
   if the `KestrelError` has any — `details`; all four appear in the HTTP error body
   (`api.md`).
7. After the run ends: `ctx.result` is returned to the trigger (HTTP response, event
   result).
8. Independently of the logger, every observer registered with `kestrel.observe()` (or through
   a module's `attach` hook) sees `runStart`, `stepStart`, `stepEnd` (duration, status,
   `ok | fail(<code>) | error`) and `runEnd` (duration, status, `ok | fail | error`, code, `retryable`, step,
   message and details of a failure, the client `ip` and the `identityId` known at the end), and
   `groupEnd` once per [atomic group](#atomic-groups) (pipeline, number of the group, `waitMs` until
   it began, `holdMs` until its scope ended with the commit or rollback, `verdict`, or the phase in
   `failed`; no run, request or caller) — the
   source of `insights` stats and of `audit-persistence`'s security entries. A throwing observer is logged and never touches
   the run.

This makes pipelines **traceable** (a log line per step), **testable** (steps are pure
functions, a pipeline can be tested with a fake context) and **measurable** (duration per
step).

## Errors as Values

Expected errors are values, not a `throw`. `@michaelthielemann/kestrel/result` exports
`Result<T, E> = Ok<T> | Err<E>` with `ok`, `err`, `isOk`, `isErr`, `match`, `unwrapOr` — no
`unwrap()` that throws. The call idiom for a contract is two lines:

```ts
const row = await content.get(type, ctx.params.id);
if (isErr(row)) return ctx.fail(row.error);
```

`@michaelthielemann/kestrel/errors` defines the one error model:

```ts
export interface KestrelError<C extends string = string> {
  readonly code: C;
  readonly status: number;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
  readonly hint?: string;      // what the operator can do about it; written to the log line only
}
```

The core code (`CoreCode`) and the single code-to-status table (`STATUS_OF`) — no other
place in the code maps codes to HTTP status:

| Code | Status | retryable |
|---|---|---|
| `VALIDATION` | 400 | no |
| `DANGLING_REF` | 400 | no |
| `UNAUTHENTICATED` | 401 | no |
| `FORBIDDEN` | 403 | no |
| `NOT_FOUND` | 404 | no |
| `CONFLICT` | 409 | no |
| `PAYLOAD_TOO_LARGE` | 413 | no |
| `UNSUPPORTED` | 415 | no |
| `RATE_LIMITED` | 429 | yes |
| `INTERNAL` | 500 | no |
| `TRANSIENT` | 503 | yes, unless its cause is not |

`TRANSIENT` means "could not be carried out for a reason outside the call"; only `retryable` says
whether the same call can succeed without a change. A full disk is `TRANSIENT` with
`retryable: false`: the call was fine, and repeating it fails until somebody frees space. Code that
decides whether to repeat a call reads `retryable`, never the code or the status. `Retry-After` is
sent only with `retryable: true`.

`failure(code, message, options?)` builds a `KestrelError<CoreCode>` (the status comes from
`STATUS_OF`). A `TRANSIENT` failure whose `cause` is itself a `TRANSIENT` failure, or an `Error`
with one behind it, keeps that failure's `retryable` and `details.reason`, so a wrapper cannot turn a
permanent cause into a retryable one; no other detail of the cause is taken over.
`customFailure(code, status, message, options?)` is for codes a contract defines itself (the status lives in the contract file, never at the call site) — see
`contracts.md`. A contract may extend the code union with its own string literals (e.g.
`MigrationsCode = "CONFLICT" | "TRANSIENT" | "MIGRATION_FAILED"`).

Inside a step, `ctx.fail` builds the `Err`:

```ts
ctx.fail(code: CoreCode, message: string, details?: Record<string, unknown>): Err<KestrelError>
ctx.fail(error: KestrelError): Err<KestrelError>   // passes a contract's error through unchanged
```

There is no status parameter — the status follows from `code` alone. A step that
needs a different status (e.g. `MIGRATION_FAILED` with 500) passes a ready-made
`KestrelError` from a contract's `helpers/*` error constructor:
`ctx.fail(migrationFailed(message, details))`.
Success is `ok(ctx)` or `ok({ ...ctx, result })`; `ctx.done(result)` remains the only way to
end a pipeline *successfully* ahead of time.

### What may stand in `message`

`message` leaves the process three ways: in the HTTP error body, in the log, and — for a
failed run — in `runEnd.message`, from where `insights` keeps it in its ring buffer of recent
failures and the admin UI shows it. A module author therefore writes only text a logged-in
admin may read: no connection strings, server paths, raw rows or text of a library. The runner
truncates the message at 500 characters, and an unexpected `throw` contributes only
`"<pipeline>/<step>: unexpected <ErrorName>"` to the event — the thrown text and the stack stay
in the log.

| Member | Says | Reaches |
|---|---|---|
| `message` | what failed and to what | the answer, the observers, the log |
| `details.reason` | the cause as a fixed word a program can compare | the answer, the observers, the log |
| `cause` | the caught error, unchanged | the log only |
| `hint` | what the operator can do, as one imperative that may name a setting or a path | the log only |

The text of a caught error goes into `cause`, not into `message`:
`failure("TRANSIENT", "media: could not store the file", { cause: error })`. The log line walks the
`cause` chain, joins its texts and takes the first `reason` and the first `hint` it meets, so the
outer one wins. A hint is not copied into `message`, `details` or a stored record.

A boot warning (`kestrel.warn({ check, message, hint? })`) is split the same way: `message` says what is wrong, why and
what follows from it, `hint` what to do. That hint is the one that leaves the log: it is in `kestrel.warnings`, in the
manifest and in the answer of `insights.readManifest`, so it names settings and steps, and no account, no key of a
store and no path of the server. A fix that can lose content names that first, and a warning without a certain fix has
no hint. Credentials
(passwords, tokens, API keys) belong nowhere: not in a message, not in a cause a module builds, not in
a line it logs. A module that logs a failure itself passes
`errorData(error)` of `@michaelthielemann/kestrel` beside its ids, which gives its line the same keys.

`throw` stays reserved for wiring bugs (a bug, not an expected runtime error message): an
unknown contract type, a step running without a precondition the boot dataflow check was
supposed to guarantee, a step returning something other than a `Result<Context>`. Both
become status 500 with code `INTERNAL`.

## Errors and Side Effects

An atomic group (see [Atomic Groups](#atomic-groups)) changes what "the request failed" means
for the steps inside it, and is deliberately narrow about what it does not cover:

- It guarantees one database: `persistence@2`'s writes inside the group either all commit or
  all roll back. It says nothing about a second system — a blob store, a rendered static
  artefact, an outbound webhook, another process. No `delivery.*` step that renders or writes
  the published output is atomic-safe for exactly this reason: a render plus blob I/O under the process's only write lock is the failure
  the design exists to prevent, not a case it should also cover. A failed publish after a
  committed write leaves the database consistent and the published artefact stale; the existing
  repair path (`delivery.publishAll` / a status read) fixes that independently.
- No step inside a group can call the runner again (start a nested pipeline run). On
  `persistence/sqlite` a nested run's writes would join the same transaction through the ambient
  store, which is almost never intended and is why the rule is enforced structurally: no step
  that may call the runner is `atomicSafe`, so boot rejects it in a group.
- A group is not retried. A contended or timed-out group answers 503 `TRANSIENT`; retrying is
  the client's decision, not the runner's, because steps before the group already ran.

## Step Catalogue

Step names are a type, not a plain string: `ModuleDefinition<Name, Steps>` carries the
module name and step map in its type, `StepsOf<M>` / `StepCatalogue<Modules>`
(`@michaelthielemann/kestrel/catalogue`) build the union of every registered step name from
a module list or the record `boot()` takes, keyed by `use` (factory steps as `` `<prefix>.<step>:${string}` ``), and
`pipelineDefiner<Known>()` binds `definePipeline` to that union:

```ts
// modules.ts
import { pipelineDefiner, type StepCatalogue } from "@michaelthielemann/kestrel";
import contentDefault from "@michaelthielemann/kestrel-content-default";
// … further modules

const modules = { "@michaelthielemann/kestrel-content-default": contentDefault /* … */ } as const;   // keyed by config.modules[].use
export default modules;
export type KnownStep = StepCatalogue<typeof modules>;
export const definePipeline = pipelineDefiner<KnownStep>();
```

Every pipeline file imports `definePipeline` from `../modules.ts` instead of from
`@michaelthielemann/kestrel/definePipeline`:

```ts
// pipelines/createPage.ts
import { definePipeline } from "../modules.ts";

export default definePipeline({ name: "createPage", steps: ["authn.requireUser", "content.create:pages"] });
```

A typo or a step that wasn't loaded is then a `tsc` error instead of a boot error:

```
pipelines/createPage.ts:5:12 - error TS2322: Type '"authn.requireUsr"' is not assignable to type
  '"authn.login" | "authn.identifyUser" | "authn.requireUser" | … 90 more …'.
```

The part after the `:` stays a boot check (`` `content.get:${string}` `` type-checks for
any string), as do duplicates and `describe()` names that don't reference a step.

## `reads`/`writes`

Every step declares in `describe()` what it reads from and writes to the context —
mandatory fields, may be `[]`:

```ts
export interface StepDescription {
  summary: string;
  reads: readonly ContextPath[];
  writes: readonly ContextPath[];
  effect?: "none" | "read" | "write";
  // … input?, output?, extendsOutput?, extendsItems?, query?, errors?, security?, multipart?, binary?
}
```

`effect` says what the step does outside the run's context: `none` touches nothing beyond the context
and its module's configuration, `read` reads state (stored data, files, the instance's own state, a
remote system) and changes none, `write` creates, changes or removes state or makes something else do
so: it emits or relays an event, starts work, changes a remote system or counts the request towards a
limit (`ratelimit.check`). Resolving a session is a read, also where the lookup extends the session.
Every step of every kestrel module declares it. A step without it counts as `write` wherever a reader
needs to know: `authz-roles` refuses to boot a pipeline an HTTP trigger runs in which a caller without
an identity reaches such a step (see its README). Boot refuses any other value with `invalid-effect`.

A `ContextPath` is a context key, optionally followed by dotted sub-keys
(`^[a-zA-Z][A-Za-z0-9]*(\.[A-Za-z0-9_-]+)*\??$`); a trailing `?` is allowed in both `reads` and
`writes`. In `writes` it means "may write" (`authn.identifyUser` writes `identity?`) — an optional
write never satisfies a read. In `reads` it means "may be absent"
(`revisions.reportRestore` reads `restoreReport?`) — an optional read does not need an earlier step,
or the trigger, to supply the key. A read on `a.b` is satisfied if an earlier step wrote `a.b` or
`a`; a read on `a` is satisfied if an earlier step wrote `a` or any `a.x`. A `result` write with no
sub-key replaces the whole object, and with it every previously written `result.<key>`.
`payload.*` reads are never checked (the client owns the payload; [Payload
Validation](#payload-validation) checks it against `describe().input`/`query` instead).

After resolving each pipeline, boot runs a dataflow check (`checkDataflow`, from
`@michaelthielemann/kestrel`): for every step in order, each field it reads must already
have been written by an earlier step, or boot aborts with a `KestrelBootError` naming the pipeline,
step, path, and the writes seen so far. An optional read is exempt from that rule, but not from
ordering: if no earlier step supplies the key but a *later* step in the same pipeline writes it
(with or without `?`), boot aborts, naming the pipeline, the reading step, the writing step and the
key — the read would silently see nothing on every run, which is what an unordered pair of steps
almost always means, not what "optional" is for. A key nothing in the pipeline ever writes is fine;
the step is expected to run stand-alone as often as chained. If no step of *any* booted pipeline
ever writes the key and no trigger provides it either, `boot()` adds an `unwritten-optional-read`
entry to `kestrel.warnings` naming the pipeline, the step and the key — almost always a typo, since
a step genuinely meant to run stand-alone still names a key some other pipeline populates. Once a
step passes the check, its `writes` are applied.

What's available from the start: `payload`, `headers`, `files`, `ip`, `params`, plus `params.<p>`
for every route parameter that all of the pipeline's HTTP routes bind. Under an event trigger, any
`params.<p>` read counts as satisfied, since the envelope can carry arbitrary params. In a pure
cron pipeline, or when no HTTP route binds a given parameter, that read is never satisfied —
except in a pipeline with no trigger at all (reachable only via a direct `run()` call, as in a
test), where the caller supplies the params itself. Only HTTP params go through the router: an event
envelope or a direct `run()` call can set any `params`, so a step cannot rely on a param being one
path segment.

The check proves only that an earlier step writes an overlapping path (the path itself, a parent of
it or a path below it); it does not look at the shape of the value. A `result` write satisfies a
read on `result.id` whether or not that value has an `id`, so a step that reads a field below a
key checks the value at run time. For a hard read, a missing value means the pipeline is wired
wrong, which is a bug: `links.extract:<type>` declares `reads: ["result.id"]` and throws when the
result has no string `id` (after `content.list:<type>`, whose `result` is `{ items, total }`, for
example), and the runner answers 500 `INTERNAL` with the step name in the response and in the log.
An optional read treats the absence as an expected case: the step falls back to another source or a
default, and only when it cannot work without the value does it answer with a `Result` failure.
`delivery.publish:<type>` reads `result.id?`, takes the id from the event payload when the result
has none, and answers 400 `VALIDATION` only when both are missing.

The runner holds a step to that declaration at run time, in every environment (like the
payload validation). After a step returned `Ok<Context>` it compares the context it passed in
with the one it got back, key by key (`Object.keys`, `!Object.is`, no deep comparison):

- A top-level key whose value changed must be the root of a declared `writes` path (with or
  without `?`), otherwise the run ends as `500 INTERNAL` with
  `step "<name>" writes "<key>" without declaring it`.
- Every declared path without `?` must exist afterwards, walked segment by segment
  (`Object.hasOwn`; a `null` or `undefined` value counts as written as long as the property is
  there), otherwise `step "<name>" declares writes "<path>" but did not write it (declare
  "<path>?" for a conditional write)`.

Both are wiring errors, not client errors: the stack is logged, the step name is in the error
object, and observers see `stepEnd` with status 500, outcome `error`. A step that writes only
on some paths (`validate.sanitize` when the field is absent, `redirects.lookup` when nothing
matches) declares the `?` form; a step that replaces `ctx.result` wholesale declares `result`.

## Payload Validation

Every step declares the input it reads in `describe()`: `input` is a JSON Schema for the
request body (`ctx.body`), `query` a map of query-parameter name → JSON Schema (`ctx.query`).
The runner checks both before the step runs, in every environment, so a request that does not
match the step's own declaration never reaches the step:

- The body is validated against `input` as it is. Body schemas state `additionalProperties`
  explicitly; `false` is the rule, `true` only for steps that deliberately accept open objects
  (a consumer document in `persistence.createOne`, the field a consumer JSON schema governs in
  `validate.check`). Body values are never converted.
- A query parameter whose name is a member of `input.properties` is refused (`VALIDATION`,
  `$.<name>`: "is a body member and must not be sent in the query") unless the step lists the
  same name in `query`. `ctx.payload` merges the query with the body, so without this rule
  `?roles=admin` and an empty body would give a step the value its `input` never checked. The
  step then sees a body member only where the body sent it. Query parameters that `input` does
  not describe stay unchecked, as below.
- A query parameter the step lists in `requiredQuery` (each a key of `query`) must be present: a run without it
  fails with `VALIDATION`, `$.<name>`: "is required". The OpenAPI output marks such a parameter `required`. Boot
  fails a pipeline with a cron or event trigger whose step lists one (`unsatisfied-read`), since such a run carries a
  parameter only when an earlier step declares that it writes `query` or `query.<name>`.
- `requiredUnless` names a context key. In a run where an earlier step set it, the check does not ask for the members
  the top level of `input` lists as `required`, because the step judges them by what is stored. The `content.*` writes
  name `keptFields`: the caller cannot send a required field it does not see.
- Query parameters arrive as strings (repeated keys as string arrays). For the check the runner
  builds a coerced copy of the declared keys only: `"10"` → `10` for `integer`/`number`,
  `"true"`/`"false"` → boolean, a single string → `[string]` for an `array`; text that does not
  convert stays a string and fails the declared type. Undeclared query parameters are ignored
  (cache busters, tooling). The context is not touched: steps keep reading strings through
  `first()` and their own parsers.
- A violation is a client error: `ctx.fail("VALIDATION", "<step>: payload does not match
  schema (…)", { problems })` with `details.problems: [{ path: "$.field", message }]`, `step`
  set, log outcome `fail(VALIDATION)`; a key a closed schema refuses is also listed in `details.unknownProperties`
  (`[{ path, property }]`, `path` the object that carries it). Because the check runs per step, it happens after
  `authn.requireUser` and `authz.require:*`: an anonymous client still gets 401, not 400.
- Semantic validation stays with the modules (`content@1` `validate()`: unknown fields,
  uniqueness, references; `authn` `credentials()`): the schema catches shape and type, the
  module catches meaning.

The validator is `@michaelthielemann/kestrel/schema` (`validateSchema(schema, value)`,
`coerceQuery(query, values)`), not ajv: it evaluates `type` (including `"integer"` and the array
form), `properties`, `required`, `additionalProperties` (`false`, `true` or a schema every key
`properties` does not name must match), `maxProperties`, `items`, `minItems`, `maxItems`, `enum`,
`const`, `oneOf`, `anyOf`, `pattern`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
`minLength` and `maxLength`, and every one of them has a positive and a negative test.

A `pattern` needs a `maxLength` at the same node (with zod: `.max(n)`), and it is run only on a string whose length
holds `minLength` and `maxLength`. It runs on the regular expression engine of JavaScript, where a nested repetition
such as `(a+)+$` takes exponential time on a text that does not match: do not nest repetitions. For a free pattern,
such as one an editor or a client writes, check the value with `validate-jsonschema`, which matches in linear time.
`findNestedRepetition(pattern)` from `@michaelthielemann/kestrel/testing/nestedRepetition` returns such a group, for a
test over your own declarations. It is a hint, not a proof: `undefined` does not say that a pattern is fast, since
overlapping alternatives such as `^(a|aa)+$` are not found, and some harmless groups such as `([a-z]+-)*` are reported.

A declaration may also carry annotations: `description`, `title`, `default`, `examples`, `format`,
`$comment`, `deprecated` and `x-*` anywhere; `writeOnly` only in `input` and `query`; `readOnly` only
in `output`, `extendsOutput`, `extendsItems` and `terminalOutput`; and `$schema` only at the root of
a declaration, with `https://json-schema.org/draft/2020-12/schema`,
`https://json-schema.org/draft/2019-09/schema` or `http://json-schema.org/draft-07/schema#`, each with or without the trailing `#` (under
2020-12 an array-form `items` is refused, since that dialect spells a tuple `prefixItems`).
Annotations do nothing: neither the validator nor the runner reads them, so `readOnly` does not
protect a field from being written and `writeOnly` does not hide one from an answer.

Any other keyword in `input`, `query`, `output`, `extendsOutput`, `extendsItems` or `terminalOutput`
(`allOf`, `not`, `$ref`, `$id`, `uniqueItems`, `patternProperties`, …), an annotation outside the
place above, and a supported keyword whose value the validator cannot evaluate (`exclusiveMinimum:
true`, `maxItems: "10"`, an unknown `type`, a `pattern` that is no regular expression), and a `pattern` without
`maxLength`, fail
`boot()` with `unsupported-schema-keyword`, naming the module, the step and the JSON path of the
keyword (such as `$.input.allOf`), once per step however many pipelines use it; `kestrel check`
lists every one. Property names under `properties` and the values of `enum`, `const`, `default` and
`examples` are not read as keywords. Only steps a booted pipeline uses are checked, and
`checkBoot()` does not check a step of a module that was not set up.

Two checks keep the declarations honest: a static test in the core's suite parses every
`packages/*/module.ts` and fails when a step whose handler (or a helper it calls) reads
`ctx.payload` has neither `input` nor `query`, or when a literal object `input` leaves
`additionalProperties` unstated; and every module with steps has a `module.test.ts` that runs
each step once through `testing/runPipeline` with `modules: [{ module, instance }]`, so the
real schemas apply to a representative payload.

## Output Validation

A step whose `writes` touches `result` declares the shape of what it produces: `output` (a JSON
Schema, replacing whatever the pipeline's result schema was so far), `extendsOutput` (merges into
it — becomes the output if there was none yet), `extendsItems` (merges into
`properties.items.items` of a list output, or at the root otherwise), `binary: true` for a step
whose result is a binary body rather than JSON (`media.download`, `images.serve`), or — only when
the step's sole `result` write is optional (`result?`) — `terminalOutput` alone (see below). A step
that writes `result` with none of these fails `boot()`, naming the pipeline and the step
(`"step writes result without declaring output, extendsOutput, extendsItems or binary: true
(terminalOutput alone only covers an optional "result?" write)"`).

An object schema inside `output`, `extendsOutput` or `extendsItems` — the schema itself, a nested
property, an array's `items`, an object-valued `additionalProperties` or a `oneOf`/`anyOf`/`allOf`
branch — that declares `properties` without a `required` key fails `boot()`, naming the pipeline,
the step and the JSON path of the offending schema (`"output schema at $.output… declares
properties without declaring required"`). `required: []` is a schema's explicit statement that
none of its properties are guaranteed; it satisfies the check like any other `required` array.

`extendsOutput` merges into an active object schema, or into every branch of a `oneOf`/`anyOf` (the
keyword itself is kept); `extendsItems` merges into `properties.items.items` of a list-shaped
schema, or at the root of a non-list object schema, and onto a union applies whichever of the two
to each branch. Anything else — another `type`, a type array, an `allOf` schema, a schema without a
declared `type`, a union with a non-object branch, a union with no list-shaped branch for
`extendsItems`, or an extension that is not itself an object schema — fails `boot()`, naming the
pipeline, the step, which keyword it used, the reason, and the earlier step that set the active
schema when there was one (`"step "<s>"'s extendsOutput cannot fold onto the active output schema:
type "<t>", not "object" (set by step "<earlier>")"`).

`@michaelthielemann/kestrel/schema` folds a pipeline's step descriptions, in order, into the
schema its result ends up matching (`resolveOutputSchema`, from the `schema` subpath) — this is
what `kestrel openapi` uses for a route's response schema. Passing `validateOutput: true` to
`boot()` (off by default) applies the same fold at runtime: after every step that writes `result`
— except a step whose write is declared optional (`result?`) and left `ctx.result` unchanged —
it validates the result against the schema folded up to that point and fails the run naming the
step and the JSON path, the way a `writes` mismatch already does. `testing/runPipeline` always
validates this way, so a module's own tests catch a mismatch before it ships; turn the same check
on in a running deployment by passing `validateOutput: true` to `boot()`.

A step that may end the run with `ctx.done()` declares the complete shape of that result as
`terminalOutput`, never folded with any other step's `output`, `extendsOutput` or `extendsItems`
and never applied to a run that continues past the step. `resolveResultSchema` (also from the
`schema` subpath) reports every shape a successful run can end in: the fold above, then each
step's distinct `terminalOutput`, as one `anyOf` — this is what `kestrel openapi` publishes as a
route's 200 when a pipeline can end more than one way, for example `redirects.lookup`'s
`{ redirect: { to, status } }` next to the page a resolver otherwise returns. A `ctx.done()` at a
step without `terminalOutput` fails the run with `INTERNAL` in every mode, so no early answer is
ever undeclared. Under `validateOutput`, a `ctx.done()` whose result does not match its
`terminalOutput` fails the run naming the step, and a step that declares only `terminalOutput` (no
`output`) but changes `result` without calling `ctx.done()` fails as well. **Boot cannot see a
`ctx.done()` call; a missing `terminalOutput` is found at run time and by
`kestrel upgrade`'s source scan, a wrong one only under `validateOutput`.** Boot does reject `terminalOutput` on a step
with no write to `result`, and `terminalOutput` together with a `binary` step in the same pipeline.

These checks, like the dataflow check above, run after every module's `setup()` has already
run, so a boot that fails on one of them can still leave behind what `setup()` created — a database
file, a migration, a seeded user.

## Pipeline Test

```ts
// pipelines/createPage.test.ts
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import createPage from "./createPage";

it("rejects without identity", async () => {
  const res = await runPipeline(createPage, { payload: { title: "x" } }, { steps: fakeSteps });
  expect(res.status).toBe(401);
  expect(res.code).toBe("UNAUTHENTICATED");
});
```

`fakeSteps` is a step registry of stand-ins, no database needed. A stand-in is registered with
`writes: ["result?"]`, so it may set `ctx.result` or leave the context alone; one that seeds
another key (an identity, a param) declares it through `writes: { "<module>.<step>": ["identity"] }`
next to `steps`, since the runner checks every step against its declaration. To run a module's
real steps with their `describe()` schemas, pass `modules: [{ module, instance }]` (the instance
from `module.setup(...)` against fakes) instead of or next to `steps`.

## Vocabulary

A developer should never have to guess what something is called.

| What | Form | Example |
|---|---|---|
| Contract | Noun, `@major` | `persistence@2` |
| Step | `<contract>.<verb>[Object][:arg]`, camelCase. Object only if the verb alone would be ambiguous. | `authn.login`, `authn.requireUser`, `persistence.createOne:pages` |
| Pipeline | Imperative, camelCase, globally unique | `login`, `createPage` |
| Event | Fact in the past tense, `<subject>.<participle>` | `auth.loggedIn`, `page.created` |
| Collection | Plural noun, snake_case with a module prefix when a submodule owns it | `pages`, `authn_sessions`, `audit_entries` |

Even a pure read is a verb: `read<Thing>` for a single object, `list<Things>` for a
collection — never a noun-like step name such as `status` or `sizes`. Collections are
prefixed with the module segment (`delivery_`, `images_`, `media_`, …), even when the
segment differs from the word in the collection name (`delivery-static` creates
`delivery_publish_status`, not `publish_status`).

Events are facts, not hooks. There is no "before X": whoever wants to check or intervene
before an action writes a *step* ahead of it in the pipeline. Events can't prevent
anything.

Steps are named after the *contract*, not the submodule: `authn/single` and `authn/multi`
both register `authn.login`. Pipelines say *what*, config says *with what*. Swapping a
submodule changes no pipeline.

## Pipelines Live Only in `pipelines/`

Submodules supply steps, not pipelines. A submodule's README may recommend what a typical
flow looks like; the consumer creates the file for it themselves. That way there is exactly
one place to read any flow in full, and no naming collisions between submodules.

## Event Data

`events.emit:<name>` sends `{ eventId, event, at, runId, identity, params, id, ip }` for the
running pipeline; `ip` is the client address of the run, `null` for a cron or event run. `eventId` is a fresh UUID per emit (a dedup key for consumers like
`audit.record`), `runId` is the id of the triggering run; the pipeline started by the event
receives it as `parentRunId` and logs it in every step line. Cron runs have no parent. A run that goes
back to a request also sends `requestId`; the started pipeline takes it over, however much later the
event is delivered, so one id finds the request and everything it set off in the log. The
raw `payload` (request body) is never passed on, and `result` is absent by default — the
event payload therefore doesn't depend on `ctx.result`, nor on which steps (e.g.
`delivery.publish`) ran before it. `id` is derived from `ctx.result.id` →
`ctx.result.document.id` → `ctx.params.id` → `null`. If `ctx.result` additionally carries
`ids: string[]` (e.g. a bulk upload of several files), that appears as `ids` in the
envelope too — `id` then stays `null`, since no single document is meant. `identity` is the
resolved identity (`{ id, claims }`), never a token or session secret. A pipeline started by
an event receives this data as its `payload`.

| Event | `id` is |
|---|---|
| `auth.loggedIn` / `auth.loggedOut` | user id |
| `page.created` / `page.updated` / `page.deleted` / `page.restored` | document id |
| `media.uploaded` / `media.updated` / `media.deleted` | document id (for a bulk upload of several files: `null`, plus `ids: string[]` — the newly stored items only; after a folder delete or `media.purge`: `null`, plus the `ids` deleted, which may be empty when every selected item was skipped) |
| `media.trashed` / `media.restored` | `null`, plus `ids: string[]`: every requested id that is trashed (`media.trash`) or ready (`media.restore`) after the step, including those that already were (`unchanged`), and for `media.trashFolder` every item of the subtree in the trash afterwards; never the skipped ones and never an id the step could not move (`failed`), but also an id whose public copy stayed or was not written (`copyFailed`). A repeated request therefore raises the event again for the same ids, so a subscriber that records each move compares with what it recorded. A pipeline that marks the pages showing a medium subscribes to both, as it does to `media.deleted` |
| `user.created` / `user.updated` / `user.deactivated` / `user.deleted` | document id |
| `user.passwordSet` / `user.secondFactorReset` | user id; from a lockout recovery, raised by `authn-multi` / `mfa-totp` themselves through `events@1` (declared in their `emits`) with `identity: { id: "recovery" }`, `params: {}`, `ip: null`, no `runId`, and `at` the time of the recovery. An exception to the rule that an event name has exactly one producer (`architecture.md` § The five rules): a pipeline raises the same name for the same fact, and a recovery runs no pipeline |
| `images.variantsChanged` | `null`, plus `ids: string[]` (the items whose variants changed, at most 200 per event), with `identity: null` and `params: {}`. Raised by `images-default` itself through `events@1` whenever what a page shows of an item's variants changed: it placed an item (made it `available`), a size-set change or `images.prune` touched it, `images.setFraming` changed its focus, a render with a changed crop reached its path, or any render gave a variant a new `?v=` (a changed size or format, a repair by `images.resume`, `images.retryFailed`, a size registered again after a prune). A size change therefore raises it once for each chunk the sync job placed and once more, for that item alone, after each render that replaced earlier bytes. Most of that happens in its background job or sync, outside any pipeline, so no `events.emit` step could raise it; the module declares it in `emits`. It is not `media.updated`: that name belongs to the pipeline that edits a medium. A pipeline that marks the pages showing a medium subscribes to both |
| `migrations.applied` | – (no envelope: the `migrations/default` module sends its own `{ migrations: [id], documents }` after a run, and again for a migration whose event was not raised because the process ended or `emit` threw, so a listener may get the same ids twice; deliberately no `page.updated` per document it migrated). Raised by `migrations-default` itself through `events@1`, an exception to the rule that submodules provide steps and emit nothing themselves (`architecture.md` § The five rules): `apply()` is a contract method that also runs at boot, and after a partial failure the event still has to cover the migrations already applied — an `events.emit` step after a failing `migrations.apply` would never run. The module declares it as `emits: ["migrations.applied"]`, so a trigger on it boots without the warning above |
| `delivery.outputStale` | – (no envelope: `delivery-static` sends its own `{ type, docId, locale, coalesceKey }`, the output to re-render and its status id as the coalescing key). Raised by `delivery-static` itself through `events@1` with `dependencies.render: "events"`, once per output that `delivery.markDependents:<type>` or `delivery.resumeStale` marked: one step marks any number of outputs, and each needs a job of its own, which an `events.emit` step (one event per run) cannot express. The module declares it in `emits`; boot fails unless a trigger runs a pipeline with `delivery.republishOutput` on it |
| `delivery.indexesStale` | – (no envelope: `delivery-static` sends its own `{ coalesceKey: "indexes" }`). Raised by `delivery-static` itself through `events@1` with `dependencies.render: "events"`, from `delivery.requestIndexes`, from a `delivery.resumeStale` run that finds the index files behind (a failed, cut-off or missing export, a page or a request the last export did not see, another configuration, or a file that may hold anything but what it wrote), and after a re-render by `delivery.republishOutput` that moved an output or made it start or stop serving a file, so `sitemap.xml`, `robots.txt` and `llms.txt` are exported outside the request; the re-render path runs in a job, and the recovery pass in a cron run, neither of which could end in an `events.emit` step. Coalescing keeps the first event of a window, so the export reads the current state. The module declares it in `emits`; boot fails unless a trigger runs a pipeline with `delivery.exportIndexes` on it |
| `delivery.llmsStale` | – (no envelope: `delivery-static` sends its own `{ coalesceKey: "llms" }`). Raised by `delivery-static` itself through `events@1` with `dependencies.render: "events"` and `llms.full`, from `delivery.requestIndexes`, after every re-render by `delivery.republishOutput`, and from a `delivery.resumeStale` run that finds `llms-full.txt` behind in the same way, so `llms-full.txt` is exported once after a run of re-renders instead of inside each. The module declares it in `emits`; with `llms.full`, boot fails unless a trigger runs a pipeline with `delivery.exportLlmsFull` on it |
| `delivery.searchStale` | – (no envelope: `delivery-static` sends its own `{ coalesceKey: "search" }`). Raised by `delivery-static` itself through `events@1` with `dependencies.render: "events"` and `search.enabled`, from `delivery.requestIndexes`, after every re-render by `delivery.republishOutput`, from a `delivery.resumeStale` run that finds the search index behind in the same way, and from `delivery.exportIndexes` when it took entries out of a file because it could not tell whose text they held. The search index files are so exported once after a run of re-renders instead of inside each. The module declares it in `emits`; with `search.enabled`, boot fails unless a trigger runs a pipeline with `delivery.exportSearchIndex` on it |
| `delivery.dataStale` | – (no envelope: `delivery-static` sends its own `{ type, coalesceKey }`, the collection whose data files show a change and `"data:<type>"`). Raised by `delivery-static` itself through `events@1` with `dependencies.render: "events"` and `data.collections`, once per collection that shows the changed type: from `delivery.markDependents:<type>`, from `delivery.requestIndexes` for the collections that show the path of a page, when a page starts or stops being delivered or moves, and from `delivery.resumeStale` for those whose last export failed or used another configuration, other stored entries or other paths of the pages they show, or whose files may hold anything but what it wrote; the first `delivery.requestIndexes` or `delivery.resumeStale` of a process raises it for every collection. One step names any number of collections, and each needs a job of its own, which an `events.emit` step cannot express. The module declares it in `emits`; with `data.collections`, boot fails unless a trigger runs a pipeline with `delivery.exportData` on it |
| `delivery.pathsChanged` | – (no envelope: `delivery-static` sends its own `{ coalesceKey: "paths" }`). Raised by `delivery-static` itself through `events@1` after renders that changed at which address a page is served, and about a second after a start, so that a list which waits for the delivery follows, such as `redirects.json` with `waitForDelivery`. Most of these renders run in the background loop, outside any pipeline, so no `events.emit` step could raise it. The module declares it in `emits`; boot fails when a pipeline stores what a step after `delivery.deliveredPaths` answers and no trigger runs such a pipeline on it |
| `redirects.stale` | – (no envelope: `redirects-default` sends its own `{ coalesceKey: "redirects" }`). Raised by `redirects-default` itself through `events@1`, from `redirects.requestRefresh`: `redirects.json` may be behind the automatic redirects, and a pipeline with `redirects.export` writes it. The module raises it itself because the envelope of `events.emit` carries no `coalesceKey`, and without one a queue would run the export once per moved page |
| `workflow.due` | – (no envelope: `workflow-default` sends its own `{ id, locale, collection, transition, scheduleId, params: { id, locale } }`, `id` being the document id). Raised by `workflow-default` itself through `events@1`, once per due schedule that `workflow.emitDue` claimed: one cron run finds any number of due schedules, and each needs a run of its own, which an `events.emit` step (one event per run) cannot express. The module declares it in `emits`; boot fails when a pipeline runs `workflow.emitDue` and no module provides `events@1`. Each collection's pipeline with `workflow.applyScheduled:<collection>` takes it; a schedule of another collection ends that run with `{ skipped: "collection" }` |
| `workflow.missed` | – (no envelope: `workflow-default` sends its own `{ eventId, id, locale, collection, transition, scheduleId, plannedAt, blocked: { code, details }, params: { id, locale } }`, `eventId` being the schedule id and `details` holding at most `locale`, `total` and `latenessSeconds`; it names no person). Raised by `workflow-default` itself through `events@1`, once per schedule that was marked missed, by `workflow.emitMissed` in the cron pipeline: the run that marks a schedule may be rolled back or stop before it could raise anything, so the event comes from what was stored, and is raised again with the same `eventId` when it is not certain that it got out. The module declares it in `emits`; boot fails when a pipeline runs `workflow.emitMissed` and no module provides `events@1`. Each collection's pipeline with `workflow.loadMissed:<collection>` takes it; a schedule of another collection ends that run with `{ skipped: "collection" }` |
| `transfer.finished` | – (no envelope: `transfer-default` sends its own `{ jobId, userId, kind, counts, failed }`, `kind` being `import` or `export`, `counts` the job's summary per area, `failed` the number of entries of an import that ended `failed`, 0 for an export). Raised by `transfer-default` itself through `events@1` once, when a job reaches its final phase, outside any pipeline: in the background after its last entry or chunk ended, or by the cron run of `transfer.advance`. The module declares it in `emits` |
| `transfer.failed` | – (no envelope: `transfer-default` sends its own `{ jobId, userId, kind, reason }`, `reason` being the short code of the job's `failure`, such as `checksum` or `forbidden`). Raised by `transfer-default` itself through `events@1` once, when a job ends in phase `failed` instead of finishing: an upload whose bytes or archive are refused, or an export that cannot be read or packed. It is not raised for an import that ran and left entries `failed`; `transfer.finished` carries their count. The module declares it in `emits` |
| `transfer.<pipeline>.scheduled` | – (no envelope: `transfer-default` sends its own `{ jobId, entry, pass, nonce, generation, coalesceKey }` for an import or check pipeline, `{ jobId, nonce, generation, coalesceKey }` for an export pipeline). One name per derived import pipeline, per check pipeline (the import pipeline's name with `import` replaced by `check`) and per export pipeline of the module's `routes` and `exports` config, raised for each entry or chunk the module schedules, in the background after a request or the end of another run, or by `transfer.advance`, and each name triggers only its own pipeline. The names depend on the config, so the module declares them with `emitsFromConfig` and `deriveTransferPipelines` returns the event triggers; boot lists the names in the manifest and the unemitted-event warning stays quiet |
| `bulk.finished` | – (no envelope: `bulk-default` sends its own `{ jobId, userId, action, collection, state, failed }`, `state` being `finished`, `cancelled` or `stopped`, `failed` the number of entries that failed; it names nobody but the user who started the job, and says neither when the job started nor how long it took). Raised by `bulk-default` itself through `events@1` once, when a job ends with failures or stops before its end, outside any pipeline: in the background after its last entry ended, or by the cron run of `bulk.advance`, which also raises it again, with the same `eventId`, when the process ended before it was raised or `emit` threw. A job that ends without a failure raises none. The module declares it in `emits` |
| `bulk.<pipeline>.scheduled` | – (no envelope: `bulk-default` sends its own `{ jobId, entry, generation, coalesceKey }`). One name per derived pipeline of the module's `routes` config, raised for each entry of a job, in the background after a request or the end of another run, or by `bulk.advance`, and each name triggers only its own pipeline. The names depend on the config, so the module declares them with `emitsFromConfig` and `deriveBulkPipelines` returns the event triggers |

Whatever the bus delivers is a shallowly frozen copy of the emitted data, like the context between
steps: a handler cannot change what the next handler sees, and assigning to the object throws in
the handler (which `emit` reports in its `AggregateError`). Nested objects are shared, not frozen.

A step that changed nothing can keep the emit from happening at all: `ctx.done(result)` ends the
pipeline successfully right there, so no later step runs — including `events.emit`. `media.upload`
uses this for an idempotent re-upload (same folder, same filename, same bytes): it answers 200 with
the item that was already stored and no `media.uploaded` goes out, so nothing regenerates variants
for a file that did not change. The alternative — emitting anyway and asking every listener to
recognise the repeat — would spread one module's knowledge across all of them. A step that suppresses
an event this way says so in its `describe().summary`, because the pipeline file does not show it,
and declares the shape of that early result as `terminalOutput` (see "Output Validation" above).

`events.emit:<name>?with=result` additionally adds `result: ctx.result` unchanged (a
deliberate opt-in, not the default). **Careful:** the shape of `result` then depends on the
steps that ran before `events.emit` in the triggering pipeline (e.g. `delivery.publish`
merges `_delivery` into it) — an event pipeline that consumes `with=result` is coupled to
that pipeline's step order and can vary per consumer configuration.

`events-inmemory` is the `events@1` bus and nothing else: it registers no step and delivers
nothing. Every instance additionally configures exactly one **delivery** module, `events-direct`
or `events-queue`, which owns `events.emit` and the event trigger hook.

With `events-direct`, `emit` is synchronous: the step calls the bus, the triggering pipeline waits
for every listener pipeline, and the HTTP response only goes out afterward. A listener pipeline
that ends with a failure status, or a programmatic `events.on` handler that throws, makes the
`events.emit` step itself answer 500 `INTERNAL` with the failure as `cause`; long-running work
belongs in a job the listener starts (like `images.sync`). An event raised before `start()`, for
instance during another module's `setup()` (for example `migrations.applied`), is held in memory
and runs its pipelines once `start()` does; a process that ends before that loses it.

With `events-queue` instead (same steps and envelope), `emit` writes one row per pipeline
subscribed to the event directly to the `events_queue` collection of `persistence@2` and returns
immediately, without touching the bus; the HTTP response goes out before any listener runs. A
programmatic bus subscriber therefore sees only events raised through `events@1` by a module (for
example `migrations.applied`), never an event a pipeline step emitted.

A worker in the same process claims due rows every `pollMs` and runs the pipeline named on each
row. If that run ends with a failure status or throws, or the process has no pipeline of that name (an update removed
or renamed it, or processes of different releases share the store), that row's attempt failed: it is requeued after
`backoffSeconds[attempt - 1]`, and after `maxAttempts` it moves to the dead-letter state (managed
via the admin steps `events.readQueueStatus`, `events.listDead`, `events.retryDead:all|one`,
`events.listRunning`, `events.abandon`, `events.purgeDone`; each dead-letter entry names its
`pipeline`). A row stuck at `running` because
its process ended is picked up again after `lockTtlSeconds`; if its pipeline had started, that run
counts as a failed attempt with the error `process ended while the handler ran`, so an event that
ends the process on every run reaches the dead-letter state after `maxAttempts`. A claimed row that
had not started yet goes back to `pending` without counting, at once when the worker ends its batch early. With `exclusiveStore: true`, for a store
no other process uses, a process reclaims those rows as it starts instead of after `lockTtlSeconds`; a store that
reports other processes may open it, such as `persistence-sqlite` with `allowConcurrentProcesses: true`, fails the
boot with it. `events.abandon` moves a `pending` or
`running` row, such as one whose run hangs, to the dead-letter state; a run of it that still ends
leaves it there. While that run goes on in the process that started it, `events.retryDead:one` refuses the row
with a 409 `RUN_ALIVE` and `events.retryDead:all` leaves it dead and counts it in `skipped`, so the delivery never runs twice at once. With `runTimeoutSeconds`, a run of this process that has gone on that long counts a
failed attempt and `events.readQueueStatus` reports its lane, or the main loop, as `blocked` until the
run ends; the run is not cut off. **No ordering is guaranteed between
the pipelines subscribed to one event:** each is its own row, claimed and retried independently.

**With either delivery module, the pipelines subscribed to one event are independent of each
other; work that must happen in sequence belongs in one pipeline.** `events-direct` happens to run
them one at a time, in registration order, and isolates a throwing one from the rest — that is an
implementation property of today's inline delivery, not a guarantee to build on.

### `events.relay`

Both delivery modules also register `events.relay`, placed as its own entry immediately after a
pipeline's last `events.emit:` — after the `COMMIT` when that emit sits inside an atomic group,
since the step is not `atomicSafe` and boot rejects it inside one. It adds `_events: { status:
"done" | "error" | "pending", pipelines: [{ event, pipeline, status, attempts, dead, error }] }` to
the result, one entry per pipeline the run's own emits raised (an entry's own `status` also takes
`"queued"` with `events-queue`, see below); a run whose emits had no subscriber reports `{ status:
"done", pipelines: [] }`. The summary status is `"error"` if any entry is `"error"`, else
`"pending"` if any entry is `"pending"` or `"queued"`, else `"done"`. `events.relay` always answers
`ok`: a failed delivery is reported in `_events`, never turned into a failure of the run that raised
it. When `ctx.result` is `undefined` the relay creates an object for it; a defined non-object result
(an array, for example) is left untouched, with one `warn` logged, since there is nothing to merge
into.

With `events-direct`, the subscribed pipelines have already run inline, during `events.emit`; the
relay only reports what the wrapper saw (`status`/`attempts`/`dead` are always `1`/`true` on an
error, since nothing here retries). With `events-queue`, the relay **delivers**: it claims this
run's own rows by id — the ones `events.emit` just wrote — and runs each one through the exact
`attempts`/backoff/dead-letter machinery the worker uses, before the response goes out. Whatever it
does not reach within the config key `relayMs` (default 5000 ms, checked before every claim
including the first, never enforced mid-pipeline) is reported `"pending"` and stays for the worker,
which takes it once its row's `availableAt` (`createdAt + relayMs` for a row belonging to a run,
except a delayed pipeline's, see below) comes due — the head start that keeps a live worker from racing the relay for the same row.
`relayMs: 0` disables the relay entirely: every row is immediately the worker's. A run that
enqueued nothing costs the relay no persistence query.

`events-queue`'s config key `relayPipelines` narrows which subscribed pipelines the relay is
allowed to claim: an array of pipeline names, or `"all"` (the default, the behaviour described
above for every subscribed pipeline). A row of a pipeline left out of the list is written with
`availableAt = createdAt` instead of getting the head start, and the relay never claims it by id —
it is the worker's from the moment the response goes out, immediately available rather than waiting
`relayMs`. `_events.pipelines` still names it, with `status: "queued"`, so a client can see that
delivery is still pending without the relay having attempted it. This is the setting for a
subscriber whose work is too heavy for the request (rendering image variants on upload, writing a
login audit) while another subscriber of the same event still gets its head start (publishing the
page). Naming a pipeline unknown to the booted manifest, or one no event trigger runs, fails boot
at `attach()`, once every pipeline is resolved, naming the module, the pipeline(s) and which of the
two it is.

A save can be answered before its page is rendered. With `events-queue`, put `publishPage` into a
lane of its own. The relay never claims a lane row, so the lane is enough:

```ts
{ use: "@michaelthielemann/kestrel-events-queue", config: { lanes: { render: ["publishPage"] } } }
```

Leave `unpublishPage` where it is: it renders nothing, so a lane saves no time, and in a lane a page
that was deleted stays served until the lane runs.

`PATCH /pages/:id` then returns once the atomic group has committed and the event row is written;
the lane's worker claims the row on its next poll (`pollMs`) and renders it, so the response time no
longer includes the renderer. The poll can still fall into the time the request spends delivering
other subscribers through the relay; with `relayPipelines: []`, or only short relayed subscribers,
that window shrinks to the span between writing the row and sending the response. The response says so: `_events.status` is `"pending"` and the
`publishPage` entry has `status: "queued"`. The wiring is a choice of `events-queue` alone,
`events-direct` always delivers inline. `relayPipelines` stays at its default `"all"` here, which
still lets the relay deliver every other subscriber of the event inside the request. Set it to an
array to narrow that (`[]` hands every subscriber to the worker); boot fails at `attach()` when
that array names a pipeline that is also in a lane.

What this does and does not change:

- Only the response of the saving request is decoupled. Visitors still wait for the same renders,
  and a render still occupies the process's CPU while the lane runs it, so request latency for
  visitors is not reduced by this setting.
- `_events` of the save response tells whether delivery is still pending. A client that needs its
  own write to be visible cannot conclude it from `GET /admin/publish-status/pages/:id` alone: a
  `publishedAt` newer than the save only shows that some render finished after the save, and that
  can be the render of an earlier save that read the document before this one. Wait until
  `events.readQueueStatus` reports no `pending` and no `running` rows, then read the
  status; for a single save, `publishedAt` newer than the save at that point is reliable.
- Delivery is at least once for the queue row, not for the render. A render that fails
  (`RENDER_FAILED`, a timeout, a reserved path, a failed blob write) is recorded on the status row
  as `state: "error"` and the step still succeeds, so the queue row is done and the queue does not
  retry it. A renderer failure, a timeout or a reserved path keeps the previous output, unless a late render of
  another page had replaced its file: that file is removed, and the row has no `path`. A failed
  blob write does not: files written before the failure (the pages of earlier formats, or a page
  whose gzip copy could not be written, which is then live without its copy) can already hold the new render while
  the row reports `error`. Only a failing step, such
  as a `TRANSIENT` from `content@1`, `site@1` or the persistence, is retried with `backoffSeconds`
  and ends dead after `maxAttempts`. `delivery.publish` is idempotent, so a repeated run writes the
  same output. The failed render marks its output for a re-render and counts as its first attempt,
  unless the output already carried a mark, which it keeps with its attempts. The output is rendered
  again with `backoffSeconds` and `maxAttempts` of the `dependencies` settings of `delivery-static`,
  and sooner when a change to something it read, `markAll` or a new build marks it again. While it
  waits, its status row reports `stale: true` with the cause in `staleError`, and
  `delivery.readStaleStatus` counts it under `stale`, or under `failed` once `maxAttempts` renders
  failed; `delivery.retryStale` starts those again.
- Without a `coalesceKey` on the event, every save writes its own row and runs its own render, so
  five quick saves of one page render five times, one at a time and in creation order within one
  process; with several processes sharing the queue, rows of one lane run in parallel and can finish
  in any order. Rows are not merged.
- No order is guaranteed between the pipelines subscribed to one event, nor between lanes. Anything
  that has to run after the page is written (an export, a notification) belongs in the same
  pipeline after `delivery.publish`, not in a second subscriber.

A pipeline with a delay above `0` in `events-queue`'s `delayMs` is never relayed, whatever
`relayPipelines` says: its row is written with `availableAt = createdAt + delayMs`, the relay never
claims it, and `_events.pipelines` names it with `status: "queued"`. The worker takes it once that
window ends. An array `relayPipelines` that names a delayed pipeline fails boot at `attach()`.

A relayed delivery is an ordinary run: it carries `parentRunId`, so it appears in the logs and in
insights' recent failures linked to the request that raised it, and a delivery pipeline that hangs
hangs the request — exactly as an inline `delivery.publish` does today. `ctx.done()` before the
relay (see below) skips it: with `events-queue` the rows stay `pending` for the worker and the
response has no `_events` member; with `events-direct` the pipelines have already run and only the
report is lost.

Guarantees: at-least-once delivery, no ordering across events — so a listener pipeline must be
idempotent (the envelope's `eventId` is the dedup key, guaranteed present on every delivered event
including one raised through `events@1` directly). If persistence itself fails on write, the
`events.emit` step fails with 503 `TRANSIENT` rather than silently dropping the event. Payload
rules are unchanged: no tokens (only `identity`), a frozen shallow copy per handler.

### `events.readDeliveryStatus`

Both delivery modules also register `events.readDeliveryStatus`, one portable step with one shared
shape: `{ dead, scope, since, lastDeadAt }`. It answers the deliveries the module gave up on —
"dead" reuses the vocabulary `events.relay`'s `dead` already has — but what each field means depends
on the module, named by `scope`. `events-queue` answers `scope: "store"`: `dead` is the dead-letter
count across every process, the same number `events.readQueueStatus.dead` already carries, lowered
by `events.retryDead`; `since` is always `null`. `events-direct` answers `scope: "process"`: `dead`
counts the failed deliveries of the process that answers, since it started at `since` — another
process of the same site keeps its own count, and a restart starts at 0, because nothing here
retries and every failure is final at once. Neither number is a readiness or liveness signal:
`kestrel.health()` never reads it, so neither does `http.healthPath` or a host's own readiness
probe, and a module never puts it in its own `health()` hook. A consumer wires one route to it — the step and its shape are identical across
both delivery modules, so the route works whichever one is configured.

## Replaying a Stored Payload

A flow that has to save something the system stored earlier — restoring a revision, replaying an
import — does not get a second write path. One step puts the stored fields into `body` and
`payload` (declaring both in its `writes`), and behind it stands the ordinary write chain:

```ts
steps: ["authn.requireUser", "authz.require:pages.write", "revisions.restore:pages",
        "validate.check:pages.body?origin=revision", "validate.sanitize:pages.body?origin=revision", "validate.check:pages.body?origin=revision",
        "references.check:pages", "content.update:pages", "revisions.record:pages",
        "references.index:pages", "links.extract:pages", "delivery.publish:pages",
        "delivery.requestIndexes", "revisions.reportRestore", "events.emit:page.restored"]
```

Everything between the third step and `revisions.reportRestore` is `updatePage`, with one difference: `origin=revision`
lets a part pass that the site no longer declares, which comes back as the version has it and which `revisions.reportRestore`
names in the answer (`_undeclared`). Old
content therefore passes the same validation, sanitizing, reference check and delivery as a
hand-typed edit, the schema check the runner performs per step applies to it (which is why `body` is
written, not only `payload`), and a change to the write flow cannot be forgotten in the replay. A
step that needs to tell a later step *how* the payload came about puts that on the context, not in
the payload: `revisions.restore` writes `revisionParent`, and `revisions.record` optionally reads it
(`revisionParent?`) to hang the new revision off the restored one instead of off the head, since a
plain save never restores anything and never sets it. The same channel carries what the replay had
to leave out — `restoreReport` — which `revisions.reportRestore` optionally reads (`restoreReport?`)
and adds to the finished result, last because only there is the response shape settled.

A restore from the trash uses the same chain with one difference: it undoes a delete, so its steps judge the entry as
something stored already. `content.complete`, `content.createWithId`, `content.update`, `workflow.guard` and
`validate.check` take `origin=trash` for that, each behind `content.loadTrash`. An empty required field, a value outside a
bound its field has since, one a choice does not offer now (an `enum` field, or a schema `enum` that is the whole field or carries
`x-kestrel-choice: true`), one that breaks a rule of `x-kestrel-rules` and a part the site no longer declares do not keep the
entry in the trash; a slug
longer than 255 characters, a dangling reference, a taken address and a missing permission do. A part that cannot come back,
such as the value of a removed field the database has no place for, a text nested too deep to be cleaned or a member of a
block whose schema takes another kind of value now, is asked about
once: `content.requireRestorable` answers `409` with the list in `details.omit`, and the same request with
`?omitFields=<names>` restores the entry without exactly these. `validate.findUnrestorable:<type>` before it finds the ones
`validate.check` and `validate.sanitize` would refuse.

### Replaying a file of many entries

`transfer-default` applies the same rule to a whole file. For each route it derives from the project's save pipeline an
import pipeline that differs only where the origin differs: it starts with `transfer.loadEntry:<pipeline>`, which puts
one staged entry into `body`, `payload`, `params` and `files` and claims it for the run; `authn.identifyActor` takes
the place of the sign-in steps and identifies the user who created the job, with that user's current roles;
`authn.requireRecentAuth` is dropped; and the write steps that take a given id (`content.createWithId`,
`media.uploadWithId`, `authn.importUser`) stand in for the ones that generate it. `media.importTexts` takes the place of
`media.update`: it writes the texts of a medium only where there are none, and the report names each text it left out
(`text-kept`); `media.expectTexts` in front of it is dropped. `images.importFraming` takes the place of
`images.setFraming` the same way, with `framing-kept`, and `images.expectFraming` is dropped. The argument
`expectedUpdatedAt=required` of `content.update`, `content.set` and `content.removeTranslation` is dropped, since
`transfer.loadEntry` itself puts the version the entry was checked against into `query.expectedUpdatedAt` where a document is
stored. `transfer.recordWrite` follows every `content.createWithId`, `content.update` and `content.set` and notes the version
the write left, so that the import does not take its own writes for somebody else's. In a route that changes a stored
account, `authn.updateImportedUser`, `authn.activateImportedUser` and `authn.deactivateImportedUser` take the place of
`authn.updateUser`, `authn.activateUser` and `authn.deactivateUser`, each with `transfer.recordAccount` behind it in the same
atomic group (one of its own where the save has none): they write only while the account is in the state the check compared
or the import itself left. `workflow.guard`, `revisions.keepLive`, `content.complete`, `content.createWithId`, `content.update` and `content.set` run with
`origin=import`, the last so that a single keeps what its entry leaves out, and the last two so that they delete undeclared
parts only when the creator of the job agreed. Every other step stays, in order. A check pipeline
runs the steps in front of the first atomic group that write nothing, `redirects.correct` in the place of
`redirects.validate`, which leaves the refusal of a redirect to the import, then the owning modules' `planImport` steps,
`content.planComplete` where the save runs `content.complete`, and `transfer.recordCheck` with the names of what these
steps write. At boot, `attach` derives the pipelines again from the manifest and stops the boot when a booted one differs, when a mirrored step reads the request (`token`, `headers`, `ip`) or when a derived pipeline has
an HTTP or cron trigger. A change to the project's save pipeline therefore reaches the import in the same boot, and an
import cannot write what an editor's save would refuse. What a step has to tell a later step about the import (the
job's mode, a line for the report) travels on the context as `transferJob`, not in the payload.

### Running one action on many entries

`bulk-default` derives, for each bulk action, the pipeline every entry of a job runs from the one that serves a single
entry, and changes three points only. `bulk.loadEntry:<pipeline>` puts the entry into `params`, `query`, `body` and
`payload` as a request for it would carry it; `authn.identifyActor` identifies the user who started the job with the
roles of that moment; and `bulk.recordCorrectedWrite` notes behind the write of the document, in its atomic group, that the entry is
written; for a delete `bulk.recordWrite` notes it at the start of the group, followed by `content.expect:<collection>`, which takes the place of every form of that step in the source. Every other
step stays as it is, arguments included, so an entry is refused, audited and delivered as if it had been saved alone. At boot, `attach` derives the pipelines again from the manifest and
stops the boot when a booted one differs or a source cannot be mirrored. Media have no atomic group: `bulk.recordWrite` stands
behind the first `events.emit`, and whether an entry was done before the process ended is read from `media@1` before it runs
again. In a restore from the trash `bulk.recordRestore` stands behind `content.dropTrash:<collection>`, in the one of a
translation `bulk.expectUntranslated` behind `content.loadTrash:<collection>`, and the translations of
the document follow in runs of their own. An entry whose run ended between the write and the steps behind it is reported, not repeated; a source that raises its
event inside the atomic group with `events-queue` has no such gap.

## Rules

- No branching in the step list. If a flow needs an "if", that's two pipelines or a step
  that uses `fail`.
- A step does one thing. There is no `validateAndSave`.
- Pipelines import nothing from `modules/`. Only step names as strings.
- Zero trust: every input is validated on the backend (type, shape, allowlist, otherwise
  400). HTML-capable fields additionally get allowlist sanitizing (`validate.sanitize`,
  `validate.sanitizeHtml`, `sanitize.svg`); plain-text fields are only validated by their length
  and escaped on output, since sanitizing would corrupt legitimate
  text like `5 < 6`. The frontend also escapes; the backend never relies on that alone.
- A control character in a text is stored as typed, other than U+0000 and a surrogate without its partner. In HTML, JSON,
  `sitemap.xml` and `llms.txt` the escape of the output takes care of it, and a response header with a line break is refused.
  The log, `kestrel transfer` and the reports of `kestrel upgrade` print it as `\u001b`, because a terminal acts on it and a
  line break would start a line of its own. A step of your own that writes a stored text to such a place uses
  `printable()` of `@michaelthielemann/kestrel/logger`.
- A name or an address is refused, or stored as sent, or corrected and named in the answer. See
  [Correcting a Value and Saying So](#correcting-a-value-and-saying-so).
- What cleaning takes out of HTML and SVG is named in the answer by element and attribute, never with what it held. The names
  are input like any other: the answer bounds their length and their characters, and a client escapes them.
