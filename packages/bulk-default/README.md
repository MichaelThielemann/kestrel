# bulk/default

**What.** One action on many entries (publish, unpublish, a workflow step, delete, restore from the trash, move media) as a stored job on
`persistence@2` and `events@1`. The request that starts it answers at once; the entries run one by one in the background,
after the browser tab is closed and after a restart. The module provides no contract.

**Why.** Every entry has to be judged and written exactly as if somebody had acted on it alone: the same permission, the
same checks, the same events and audit entries. So the module has no writing code of its own. It runs each entry through a
pipeline derived from the one that serves the single entry, and keeps only the list of what is left to do.

## The derived pipelines

`deriveBulkPipelines(pipelines, routes)` builds one pipeline per route from its `source`. It differs in three points:

1. `bulk.loadEntry:<pipeline>` comes first. It puts the entry into `params`, `query`, `body` and `payload` as a request for
   this one entry would carry it, and names the user who started the job.
2. `authn.identifyActor` takes the place of `authn.requireUser`. It loads the account and its roles as they are at that
   moment, so every entry is checked against the rights the user has when it runs. The job stores the account id and nothing
   else: no token, no session.
3. `bulk.recordCorrectedWrite` stands behind `content.update` in the atomic group and notes in the same transaction that
   the entry is written, with what the steps in front of it corrected. In a delete `bulk.recordWrite` starts the group, and
   the version is compared there: one `content.expect:<collection>` takes the place of every form of that step in the source,
   inside the group or before it, so no change can come between the check and the delete. For a medium, whose files are in no
   transaction, the step stands behind the first `events.emit` and notes that the event was raised. In a restore from the trash
   `bulk.recordRestore` stands behind `content.dropTrash` instead and also notes the document and the translations left, and
   in the one of a translation `bulk.expectUntranslated` stands behind `content.loadTrash`.

The module derives the pipelines again at boot and refuses to start when a booted one differs. It also refuses a source that
is not booted, that identifies no user, that writes documents outside one atomic group or in several, or that has a step
which needs the request, such as `authn.requireRecentAuth`, or a route parameter that no earlier step writes, such as
`params.path` of `media.removeFolder`. The run of an entry has the parameter `id`, that of a restore `entry` instead. Each
refusal names the pipeline, the step, the cause and what to do.

```ts
const routes = [
  { pipeline: "bulkPublishPage", source: "publishPage", kind: "change", collection: "pages", madeUpFor: ["events.relay"] },
  { pipeline: "bulkDeletePage", source: "deletePage", kind: "delete", collection: "pages", madeUpFor: ["events.relay"] },
  { pipeline: "bulkRestorePage", source: "restorePage", kind: "restore", collection: "pages", translations: "bulkRestorePageTranslation" },
  { pipeline: "bulkRestorePageTranslation", source: "restorePageTranslation", kind: "restoreTranslation", collection: "pages" },
  { pipeline: "bulkMoveMedia", source: "updateMedia", kind: "moveMedia" },
];
const bulk = deriveBulkPipelines(pipelines, routes);

// modules
{ use: "@michaelthielemann/kestrel-events-queue", config: { lanes: { bulk: routes.map((route) => route.pipeline) } } },
{ use: "@michaelthielemann/kestrel-bulk-default", config: { routes } },

// triggers: ...bulk.triggers, and
// POST /admin/pages/bulk/publish   authn.requireUser > authz.requireRole > authz.require:pages.publish > bulk.start:bulkPublishPage?action=publish
// GET  /admin/bulk-jobs            authn.requireUser > authz.requireRole > bulk.list
// GET  /admin/bulk-jobs/:id        authn.requireUser > authz.requireRole > bulk.job
// POST /admin/bulk-jobs/:id/cancel, /retry, /remove     > bulk.cancel, bulk.retry, bulk.remove
// cron, every minute               bulk.advance
// event user.deleted               bulk.removeUser
```

The routes need no permission of their own beyond a signed-in user, except `bulk.start`, which belongs behind the
permission of the action. A lane of its own keeps a long job from holding up other events. `bulk.advance` picks up what a
restart or a passing failure left, and removes old jobs. The boot warns when no trigger starts it (`retention`): a job that lost
a run would stand still, and no job would ever expire. It also warns when no event starts `bulk.removeUser` (`erasure`): the
jobs of a deleted account would stay until they expire.

## Starting a job

```ts
{ requestKey: "…", selection: { kind: "entries", entries: [{ id, updatedAt }] }, body: { … }, query: { … } }
```

`requestKey` is a value the client makes up for each start. A second request with the same key, after a double click or
a lost answer, gets the same job; the same key with another content is refused. `updatedAt` is the version the entry was
read in: an entry that changed since is left alone and reported. A delete and every action with a step that can compare
`expectedUpdatedAt` refuse a selection without it, a workflow step included, where a single request may leave it out.
`body` and `query` reach every entry, such as a comment, a locale or the target folder. A comment for a workflow
transition that takes none is refused before any entry runs, with 400 and the reason `comment-not-taken`, when a
provider of `workflow@1` tells which transitions do; an empty comment is fine. A bulk action never deletes what an entry
holds and the site no longer declares: the entry is refused as in a single request, and the job lists it as failed with
the places, their number and the fix. `dropUndeclared` in `query` refuses the start with the reason
`undeclared-consent`, since the number stands for one entry. In the same way `omitFields`, which agrees to restore an entry of
the trash without the parts that cannot come back, refuses it with `omit-consent`.

A delete of something used needs the consent of the single request for each entry: `selection.entries[]` takes `breakReferences`, the
number of documents that may be left with a broken reference, and `breakAddresses`, the number that may lose their address. In `query` they
refuse the start with `reference-consent`. An entry that more documents refer to when its turn comes stays, and the job lists it
as failed with the new number.

The folder of a move is stored in the corrected form, as `media.update` does it for one medium. `bulk.start` corrects
`body.folder` once, every entry runs with the corrected name, and the answer of the start names the change in `_corrected`
with the path `/body/folder` (see [api.md](../../docs/api.md#corrected-values)). U+0000 and a surrogate without its partner
in any text of the body, such as a comment or the title of moved media, are removed and named the same way. The run of an
entry answers nobody, so what a step in front of `bulk.recordCorrectedWrite` corrects, such as `validate.check` a link address or
`validate.sanitize` HTML, is kept with the job: `bulk.job` answers `corrected`, per entry its id and `_corrected` with the `path` in the body of the
entry, the `changes`, the `removed` characters, the `markup` that was taken out and the `locale`. A step that corrects the
payload behind `bulk.recordCorrectedWrite`, such as a `validate.check` behind the atomic group of the write, gets the boot warning
`corrections-not-reported`, and so does a correcting step of a route that no `bulk.start:<pipeline>` starts. See [pipelines.md](../../docs/pipelines.md#correcting-a-value-and-saying-so).

Two actions can share one derived pipeline and differ in what they write. The start step then sets the fields itself, one
`set.<field>=<value>` each, URL-encoded and always a string:

```ts
"bulk.start:bulkUpdatePage?action=publish&set.status=published"
"bulk.start:bulkUpdatePage?action=unpublish&set.status=draft"
```

Every entry gets these fields in its body, also when it is tried again, and a client need not send them. A request that names
another value for one is refused with the reason `body-fixed`. The boot refuses a field without a name, any other key in the
argument, `set.` for a route that deletes or restores, and a `set.folder` that is not in the corrected form or has more than 1024 characters. It also refuses a field or a value that the declared `input` of a step of the pipeline
does not take, and a `set.comment` for a transition that takes none, since every entry would fail. Where a step takes any field, or behind one that replaces the body, nothing is checked.

A start is refused with a `details.reason` of its own per cause (`BULK_REQUEST_REASONS`), among them more than
`maxEntries` entries and more than `maxOpenJobs` jobs under way for the account. A move is refused with `too-long` when the
corrected folder has more than 1024 characters, also when the folder exists; only `media.update` moves a medium into one
that is stored with a longer name (see [Length limits](../../docs/api.md#length-limits)).

## Restoring from the trash, and taking a delete back

A `restore` route runs the pipeline that brings a deleted document back (`content.loadTrash`, the write, `content.dropTrash`),
and behind it, one run each and in the order of the site's languages, the pipeline of its `translations` route for every
translation the document left in the trash. Both together are one entry of the job. A `translations` route has no start of its
own; without one the translations stay in the trash as entries of their own.

Every translation is written onto the document as it is by then, whose version `content@1` tells, so a change in another
language does not hold it up. What somebody saved in its own language meanwhile, be it with empty texts, is never overwritten: `bulk.expectUntranslated`
refuses it with `409` and the reason `translation-exists`, also with `confirmed: "true"`, and the translation stays in the
trash. A client that sends `updatedAt` beside `translationOf` has that version of the document compared instead, and a change
since then is refused with the reason `stale`, as for the single action. Several translations of one document may name the same
version: what the job wrote with another of them does not count as a change. A translation selected together with its deleted
document goes without `updatedAt`, since the job itself changes that version when it brings the document back.

A release before 7.0 stored U+0000 and a surrogate without its partner inside a JSON field, and a restore removes them. A restore
of one entry with `content.createWithId`, or with `content.update` for a translation, names each such text in its `_corrected`.
The run of an entry answers nobody, so `bulk.job` names them in a page of its own, `corrected`: per entry its id, the
`documentId` to lead to, and `_corrected` with the `path`, the `changes`, the `removed` characters, the `markup` and the
`locale` of each, the document and its translations together, the first 50 and the `total`. The text itself, `written` in the
answer of a single write, is left out, since the job keeps no content; the document holds it. For any other action the id is
the one of the document or the medium already, and `documentId` is missing.

```ts
{ kind: "entries", entries: [{ id: "<trash entry>" }] }                                       // a deleted document, with its translations
{ kind: "entries", entries: [{ id: "<trash entry>", translationOf: "<document>" }] }          // a translation taken out of a stored document
{ kind: "entries", entries: [{ id: "<trash entry>", translationOf: "<document>", updatedAt: 1767225600000 }] } // the same, onto this version of the document
{ kind: "entries", entries: [{ id: "<document>", updatedAt: 1767225600000 }] }                // the document as it was deleted in this version
{ kind: "job", job: "<delete job>" }                                                          // everything this job deleted
```

`bulk.job` of a restore also answers `restored`, a page of the entries it brought back, each as `{ id, documentId }`, so that
a client can see what of those documents is still in the trash, such as a language removed on its own.

`kind: "job"` takes a bulk delete back. It names an ended delete job of the same user and collection and restores exactly the
documents that job deleted, the last one first; what was in the trash before stays there, also an earlier deletion of the same
document. A selection that names a job and entries is refused with the reason `selection-mixed`. Taking back works as long as
the delete job is kept, `retentionDays` after its end, and the entries are in the trash; later the reason is `job-gone`. An entry somebody restored or removed
meanwhile fails with `404`, as the single action does. The failures name each document by its own id.

Whatever refuses the single action refuses the entry with the same code and details: a taken public address, a value that must be
unique, a live document without `confirmed: "true"` in `query`, a part that cannot come back, which only restoring that entry on
its own can agree to leave out (`omitFields`). The document and its translations then stay in the trash.
An entry that came back but not whole, or not as offered, is done and listed in `bulk.job`: `incomplete` names the empty
required places (`_incomplete`, as `content.dropTrash` answers it), `unoffered` the places holding a value the choice does
not offer any more (`_unoffered`), `undeclared` the parts the site no longer declares (`_undeclared`, each part with its
`locale`) and `replaced` the choices that came back as another one, such as a workflow state the site no longer has
(`_replaced`), each entry with its `documentId`; each list is missing while there is none, and taking back
the deletes of a job is such a restore. When
the document came back and a translation did not, the entry is listed as failed with `written: true`, the reason
`translations-failed` and, in `translations`, the id, the language and the cause of each; one without `written` is still in the
trash. `bulk.retry` runs those again that may be tried again, not the document. Entries that refer to each other come back in
whatever order works: one that lacks only documents of its own collection goes to the end while others are open.

A cancel takes effect between two runs of an entry too. The entry then counts as open although its document is back, and
`bulk.retry` brings the translations.

## A job while it runs

`bulk.job` answers the counts (`total`, `done`, `failed`, `open`), the `state`, one page of the failed entries, one of the
entries without an outcome and one of those with a corrected value, such as after a
[restore](#restoring-from-the-trash-and-taking-a-delete-back). A
failed entry carries the `code`, the `message`, the `step` and the `details` the single action would
have answered; `step` is absent when no step refused it, such as for a lost run. It names the step of the derived pipeline: a stale
delete reads `content.expect:<collection>` also where the single action answers `content.expect:<collection>?optional`.
`written: true` says that the change is stored although the entry is listed as failed: a step behind the write failed, or the
run was lost there. `writtenUnknown: true` says of a medium that nobody knows whether the change is stored: the step that makes
it failed halfway, such as a delete the file store broke off, or every run was lost. An entry with neither is as it was; no
entry has both. `state`, `action`, `selection.kind` and the codes are open lists: a client treats a value it does not know as
neutral.

Every answer about a job, those of `bulk.start`, `bulk.list`, `bulk.cancel` and `bulk.retry` included, carries the `body` and
the `query` its entries run with: those the start was sent, and in the body also the fields the action sets. A client can so
tell after a reload which language or status the job is about.

- **There is no transaction over the job.** What was done stays when a later entry fails or the job is cancelled.
- **Cancel** takes effect before the next entry. The one under way ends.
- **A passing failure**, such as a busy store, is tried up to `maxAttempts` times and then listed with `retryable: true`.
  `bulk.retry` runs those entries again, and those a cancel or a stop left over.
- **A right withdrawn or an account deactivated** while the job runs stops it. `stop` names the code, the cause and the fix,
  the remaining entries stay as they were, and `bulk.retry` goes on once the cause is gone.
- **Documents that refer to each other** are deleted in whatever order works: one that only other entries of the job still
  refer to goes to the end. Documents that refer to each other in a circle fail as they would alone.
- **On a copy of the data** (`localStart`) a job is stored and shown with `rests`, and nothing is run.

With `events-queue` the event of an entry survives a restart. With `events-direct` the entries run in the process after the
answer, and `bulk.advance` repeats and resumes them.

## After a restart

A document is never written twice: the note of `bulk.recordWrite` or `bulk.recordRestore` is stored in the same transaction as the document. A run can
still end between that transaction and the steps behind it, above all `events.emit`. The document is then stored, and nobody
knows whether the event was raised, on which the public page and the audit entry depend. Such an entry is listed as failed with
the reason `written-before-lost-outcome` and, in `details.steps`, the steps it is not known of whether they ran. The change is not
made again and the event is not raised again, so the entry is not offered for a retry; its `fix` says how to catch up. A changed entry is saved once more. The public
page of a deleted one goes with a run that renders every stored output anew, as `delivery.markAll:<type>` does;
`delivery.publishAll:<type>` visits the documents that exist and does not reach it.

Some steps behind the write lose nothing when they do not run, because something else does their work later. With `events-queue`
the worker delivers what `events.relay` did not, and `site.resumePaths` on its cron finishes what `site.announcePaths` left.
The module cannot know that of a step, so a route names them in `madeUpFor`, written as in the pipeline of the single entry. They
do not count as steps that may be missing. The boot refuses a name the pipeline does not have, one that does not stand behind the
change, and every `events.emit`: nothing raises an event later that was never raised.

Whether an entry is reported is up to the wiring:

| Source pipeline | Event module | A run lost behind the write |
|---|---|---|
| `events.emit` in the atomic group, and behind the group no step that writes except those in `madeUpFor` | `events-queue` | nothing is missing: the event is stored in the transaction of the document, and the entry is done |
| `events.emit` in the atomic group, and behind the group a step that writes and is not in `madeUpFor` | `events-queue` | reported as `written-before-lost-outcome` with that step |
| `events.emit` behind the atomic group | `events-queue` or `events-direct` | reported as `written-before-lost-outcome` |
| `events.emit` in the atomic group | `events-direct` | not possible, the boot refuses it |

A step counts as one that writes unless it declares `effect: "read"` or `"none"`.

Media have no transaction, since files are not in the database. They run **at least once, with the same result**: before an
entry runs again whose first run was lost, `media@1` is asked whether the medium is gone (delete) or lies in the target
folder (move). If so, the action is not carried out again, and no second event and no second audit entry is written. The entry is
`written-before-lost-outcome` with the steps that write behind the action, `events.emit` included and those in `madeUpFor` left
out. When the run had noted that it raised the event, only such steps behind that note count, and without any the entry is done.
When the note itself fails, the event is
raised already, so the entry does not run again: it is done, or, with steps behind the note, listed as failed with the error of the
store and the steps to make up for. A medium whose removal has begun counts as gone; `media-default` finishes such a removal at its start. A run that answered a failure is repeated in full,
so files the store refused to remove are removed on the next try.

A failed run says what became of the medium. When the step that failed stands in front of the `media.*` step that changes it, or
when that step refused the entry, the medium is as it was. When a step behind it failed, the entry carries `written: true`, also
after later runs that failed earlier. It may still be tried again after a passing failure, since its event was not raised.
Everything else is `writtenUnknown: true`, and so is every failure in a pipeline without a `media.*` step that writes, from its
first step that writes on.

To delete media from the trash for good, take a source with `media.removeTrashed` as a `deleteMedia` route. It refuses a medium
somebody restored after it was selected, with the reason `not-trashed`; `media.remove` would delete it. A move into a folder that
holds a file of the same name fails with the reason `name-taken`, and the other entries go on.

A repeated move compares the version of the medium as the first one did, so a change somebody made in between is refused as
`stale`. Only when the medium lies in the target folder by then, and `body` names nothing but `folder`, does the entry run without
`expectedUpdatedAt`: the earlier run moved it and gave it a new version, and the steps behind the move are still to run. With
more in `body`, such as a text, such an entry fails as `stale`, since repeating it could replace what somebody wrote in between.

A step that fails behind the write, or for a medium behind the event, is reported as the single action reports it. The change
stays and is not made again, so the entry is not offered for a retry; its `fix` says so and `runId` names the run in the log.

An entry whose every run was lost before a write ends as failed with the reason `run-lost`, and can be tried again.

## Who sees a job, and what is stored

Only the user who started a job reaches it. For everyone else, administrators included, it does not exist (`404`), and no
list names other people's jobs. `bulk.finished` is raised for a job that ends with failures or stops, with the id of the user
who started it and no other name, so that `inbox.deliver:bulk.finished?to=userId` can tell that person. It counts as raised once
`emit` of the event module returned without throwing. When the process ended before that, or `emit` threw, since the event could not
be stored or a listener threw, each run of `bulk.advance` raises it again, for up to a hundred jobs, until it succeeds, the job is
started again with `bulk.retry`, or the job is removed. A listener may so get it twice, also from two processes at the same moment; every attempt for the same
end carries the same `eventId`, and `inbox.deliver` stores one message for it. The log names a job once per cause and process.

| Collection | Content |
|---|---|
| `bulk_jobs` | The account id, the action, the collection, the state, the body and the query of the action (which may hold a comment), when the job started, last moved on and ended, and whether `bulk.finished` is still to be raised |
| `bulk_entries` | Per entry its id, the version it was selected in, its result and how often it was tried, for one from the trash also its document, the translations left, the places of the texts a restore corrected and the choices it replaced, for another one the places of the values the job corrected; no title and **no time** |

The start and the end of a job are stored to order the list and to remove the job after `retentionDays`. No answer
and no log line of the module carries them or a duration; an ended job only says when it will be removed (`expiresAt`). A job
disappears `retentionDays` (7) after its end, at once with `bulk.remove`, and with the account through `bulk.removeUser`.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-bulk-default` – module `bulk/default`: provides no contract; requires `persistence@2`, `events@1`; optional `content@1`, `media@1`, `workflow@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `routes` | array | no | `[]` |
| `maxEntries` | integer | no | `1000` |
| `maxOpenJobs` | integer | no | `5` |
| `raiseAhead` | integer | no | `200` |
| `maxAttempts` | integer | no | `3` |
| `stuckAfterSeconds` | integer | no | `300` |
| `retentionDays` | integer | no | `7` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `bulk.start:<arg>` | Store the action <action> on the entries the body selects as a job of the caller and answer it at once; its entries run one by one through the pipeline <arg> in the background, with the rights the caller has at that time. A second request with the same requestKey gets the same job. The folder of a move is corrected once, for every entry, and the answer says so | `identity`, `body` | `result`, `corrections?` | { requestKey: string, selection: object, body?: object, query?: object } | { id: string, action: string, collection: string, body: object, query: object, total: integer, done: integer, failed: integer, open: integer, retryable: integer, state: string, stop?: object, rests?: object, expiresAt?: integer, _corrected?: object, … } | 400 a malformed body, or a selection of a kind the action does not know (`details.reason` `selection-kind`), one that names a job and entries (`selection-mixed`), of a job the caller does not have (`job-gone`) or that deleted no documents of the collection (`job-not-reversible`), without an entry (`no-entries`), with more than maxEntries (`too-many-entries`), with an entry twice (`duplicate-entry`) or without the version the action compares (`version-missing`), with a translation for an action that restores none (`translation-not-taken`), a move without a folder (`folder-missing`) or to one whose name is too long (`too-long`), a comment the transition does not take (`comment-not-taken`), a body that names a field the action sets with another value (`body-fixed`), or `dropUndeclared` (`undeclared-consent`), `omitFields` (`omit-consent`), `breakReferences` or `breakAddresses` (`reference-consent`) in the query of the entries; 409 the caller has maxOpenJobs jobs under way (`details.reason` `too-many-jobs`), named a job to take back that is still under way (`under-way`), used the requestKey for another job (`request-key-used`), or the job was removed while it was being stored, as when the account is deleted (`removed-meanwhile`) | – | no |
| `bulk.list` | The jobs the caller started, the newest first, with their counts and, for a stopped one, the reason. Only the user who started the job reaches it; for everyone else it does not exist | `identity`, `query` | `result` | ?limit: integer, offset: integer | { items: object[], total: integer, … } | 400 an invalid limit or offset | – | no |
| `bulk.job` | The caller's job params.id with its counts, one page of its failed entries with the reason of each, one page of the entries without an outcome, one page of the entries of which a value was stored in another form than the action gave it or the trash held it, and, for a restore, one page each of the entries with an empty required text, of those with a value that is no longer offered, of those with parts the site no longer declares and of those whose choice came back as another one; limit and offset hold for each. Only the user who started the job reaches it; for everyone else it does not exist | `params.id`, `identity`, `query` | `result` | ?limit: integer, offset: integer | { id: string, action: string, collection: string, body: object, query: object, total: integer, done: integer, failed: integer, open: integer, retryable: integer, state: string, stop?: object, rests?: object, expiresAt?: integer, failures: object, restored?: object, left: object, corrected: object, incomplete?: object, unoffered?: object, undeclared?: object, replaced?: object, … } | 400 missing id, or an invalid limit or offset; 404 the caller has no such job | – | no |
| `bulk.cancel` | Start no further entry of the caller's job params.id; the one under way ends, and what was done stays. Only the user who started the job reaches it; for everyone else it does not exist | `params.id`, `identity` | `result` | – | { id: string, action: string, collection: string, body: object, query: object, total: integer, done: integer, failed: integer, open: integer, retryable: integer, state: string, stop?: object, rests?: object, expiresAt?: integer, … } | 400 missing id; 404 the caller has no such job; 409 the job has ended (`details.reason` `ended`) | – | no |
| `bulk.retry` | Let the caller's ended job params.id go on in the background: with its failed entries that may be tried again and with those left over by a cancel or a stop. Only the user who started the job reaches it; for everyone else it does not exist | `params.id`, `identity` | `result` | – | { id: string, action: string, collection: string, body: object, query: object, total: integer, done: integer, failed: integer, open: integer, retryable: integer, state: string, stop?: object, rests?: object, expiresAt?: integer, … } | 400 missing id; 404 the caller has no such job; 409 the job is under way (`details.reason` `under-way`), has nothing to try again (`nothing-to-retry`), or the caller has maxOpenJobs jobs under way (`too-many-jobs`) | – | no |
| `bulk.remove` | Delete the caller's ended job params.id with its results; the entries themselves stay as they are. Only the user who started the job reaches it; for everyone else it does not exist | `params.id`, `identity` | `result` | – | { id: string, … } | 400 missing id; 404 the caller has no such job; 409 the job is under way (`details.reason` `under-way`) | – | no |
| `bulk.advance` | Move every job under way on: start entries again whose run was lost or that failed for a passing reason, raise the next ones through events@1 and end the jobs that are through; raise bulk.finished again for the ended jobs it was not raised for; remove the jobs that ended more than retentionDays ago | – | `result` | – | { jobs: integer, removed: integer, … } | 503 the server runs on a copy of the data, where jobs rest (`details.reason` `local-start`) | – | no |
| `bulk.removeUser` | End and delete every job of the user whose id the event data holds in `id`, e.g. on user.deleted; refuses a run no event started | `payload` | `result` | object | { removed: integer, … } | 400 a run no event started, or event data without a user id | – | no |
| `bulk.loadEntry:<arg>` | Load the entry of a job the event of the pipeline <arg> names (data jobId, entry, generation) into params, query, body and payload as a request for the single entry would carry it, claim it for this run and write the user who started the job to actor. Ends the run at once with an empty answer for a job that is gone or not running, an entry that has an outcome or is done already, an event of an earlier run of the entry and a claim another run holds | `payload` | `actor`, `params`, `query`, `body`, `payload`, `result?` | { jobId?: string, entry?: string, generation?: integer, … } | – (ends: {  }) | 400 the job was stored without the version of the entry, which the action compares (`details.reason` `version-missing`); 403 not an event of this pipeline with an entry of a job | – | no |
| `bulk.recordWrite` | Note in the transaction of the write that the entry this run holds is written, so that it is not written twice after a restart; refuses a run that lost its entry, which undoes the transaction. deriveBulkPipelines puts it at the start of the atomic group of a delete, and behind the first events.emit of a medium it deletes, where it notes that the event was raised | – | – | – | – | 409 the run no longer holds its entry | – | yes |
| `bulk.recordCorrectedWrite` | bulk.recordWrite behind a step that may correct a value: it keeps those corrections with the job as well, which bulk.job answers without the values. deriveBulkPipelines puts it behind the content.update or content.set of the atomic group, and behind the first events.emit of a medium that media.update changed | `body`, `query`, `corrections?` | – | – | – | 409 the run no longer holds its entry | – | yes |
| `bulk.expectUntranslated` | Refuse to bring a translation back from the trash when its document params.id holds content in the language body.locale, which somebody wrote meanwhile and the write behind it would replace. deriveBulkPipelines puts it behind content.loadTrash, which sets both | `params.id`, `body` | – | – | – | 400 no document in params.id, or an unknown language; 409 the document holds content in the language (`details.reason` `translation-exists`), or the run no longer holds its entry | – | yes |
| `bulk.recordRestore` | Note in the transaction of the write that the entry this run holds is back from the trash, with its document params.id and the translations content.dropTrash left, which the next runs of the entry bring back, the texts the write corrected and the places result._incomplete, result._unoffered, result._undeclared and result._replaced name, which bulk.job answers; refuses a run that lost its entry, which undoes the transaction. deriveBulkPipelines puts it behind content.dropTrash | `params.id`, `detachedTranslations`, `query`, `body`, `result?`, `corrections?` | – | – | – | 400 no document in params.id; 409 the run no longer holds its entry | – | yes |

<!-- kestrel-docs:end -->
