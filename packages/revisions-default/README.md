# revisions/default

**What.** `revisions@1` on `persistence@2`: an append-only history per collection, document and
locale. Every save records a full snapshot of the fields as they were stored, together with the
author, the status at that moment and a pointer to its parent revision.

**Why.** Editors want the state of last Tuesday back, and they want to see how a page got where it
is. A snapshot per save is the cheapest model that answers both; deltas only pay off once the space
hurts. The module records what the content steps already saved and never writes content itself, so
it works with any `content@1` implementation and with no content module at all.

**Branching.** `parentId` is the whole mechanism. A normal save's parent is the head of that
(collection, document, locale); a save whose run restored revision R gets R as its parent, which
forks the line at R. Switching branches is therefore the same gesture as going back: restoring the
tip of a branch and saving again continues that branch. The head is kept per group in
`revisions_heads`; the document row itself stays the only live state. Recorded timestamps are
strictly increasing, so several saves within one millisecond still list in order.

**No merges.** Restoring is a new save, so the model is append-only and two branches never have to
be reconciled. Merging block trees (repeaters recursively, word diffs on text) would cost more than
the whole history view. A stale save is refused instead: a write step of `content-default` given
`?expectedUpdatedAt=` answers `CONFLICT` (409, `details.reason: "stale"`) when the document changed
since the client read it, and writes nothing, so no revision is recorded either. Without the
parameter the last write wins.

**Config.** `keep` (50) newest revisions per document and locale, `maxSnapshotBytes` (1 MiB),
`pruneOnWrite` (true), `statusField` (`status`) and `liveStatuses` (`["published"]`) name the field
that decides whether a recorded state was live, `maxLimit` (100) caps a list page.
`statusField`/`liveStatuses` must match whatever actually publishes — `delivery-static` names the
same thing `statusField`/`publishedValue`, a workflow in the consumer may add further live values.
A value missing here is recorded as not live, and retention then drops a state that was online.

**Retention.** `prune` keeps, per document and locale: the newest `keep`, every revision that was
ever live, every labelled one, the head, every branch tip and every branch point. Everything else
goes, and the survivors are re-parented onto their nearest surviving ancestor, so a `parentId` chain
never breaks and the shape of the tree is preserved. `revisions.prune` is the cron step for the
whole store; with `pruneOnWrite` every save prunes its own group as well.

`prune` may run while the same or another process of 7.0 or newer on the database saves, names or restores: a revision that is named, or
that a new one descends from, before it is deleted stays, with its parent and its children. A run that is interrupted leaves
no gap in a chain, and the next run removes what it had begun to. When a save or a restore ends before it stored its revision, the
revision it would have descended from is kept for ten minutes longer. A process of 5.7.0 to 6.1.0 on the same database prunes
without this check, see [upgrading.md](../../docs/upgrading.md#revisions-default-no-6x-process-prunes-beside-70).

`keep` is therefore not an upper bound: ever-live, labelled and branch revisions accumulate without
one, and a page that is published on every save keeps a snapshot of every save. Pruning a group
loads that group's rows including their snapshots, so a history that grows into the thousands makes
every save of that document more expensive — cap it with a stricter `liveStatuses`, labels used
sparingly, or `pruneOnWrite: false` plus the cron.

**Names of versions.** `revisions.label` stores the name as it was sent, white space included; an empty one clears it. In a
name and in a working copy U+0000 and a surrogate without its partner are removed, and the answer names each in `_corrected` (see
[api.md](../../docs/api.md#corrected-values)). A recorded snapshot holds what the content module stored.

**No-op saves.** A `save` whose parent is the current head and whose snapshot and status both
match that head (deep, key-order-independent comparison) is not recorded; an empty text and `null` are the same there,
but for the texts `content-default` keeps empty (also because of a declared condition), so a version from before it stored `null` adds none. `record` still
succeeds and returns the head's summary. This is what keeps an editor's repeated saves of an
unchanged document from flooding the history and defeating retention. A `restore` is always
recorded, and so is the first save after one, since its parent is the restored revision, not the
head. A skipped (oversized) snapshot never counts as identical, on either side of the comparison.

**Size guard.** A snapshot beyond `maxSnapshotBytes` is recorded as `skipped: true` with no content
and a `warn` log line. The save itself never fails for it; only restoring such a revision does, with
409.

**What a restore restores.** The snapshot goes through the ordinary update as a patch, so it moves
exactly the fields the model had when it was recorded. A snapshot holds the document as one locale
reads it, so the fields that are not localized are in every locale's snapshot — restoring one locale
moves them for the others too, which record no revision of their own for it.

**When the model changed since.** A history that becomes unusable the moment a field is renamed is
worth nothing, so `revisions.restore` compares the snapshot with the model instead of failing on it:
fields the model no longer has are left out of the body (`dropped`), fields the model gained after
the snapshot are simply not in the patch and keep their current value (`missing`). Both lists go on
the context as `restoreReport`, and `revisions.reportRestore` puts them into the result as
`restore: { revisionId, dropped, missing }` — put that step at the end of the restore pipeline, after
the step that shapes the response. `revisions.read` runs the same comparison and returns it next to
the snapshot, so a UI can warn before anyone restores anything.

**A caller that sees the document in part** (`keptFields` on the context, set by `authz.keepFields` in front of the
step) restores only the fields it sees; the others keep the value of today. The result then has
`restore.notice: { code: "kept-fields", message }`, the same words in every restore by such a caller, so the answer does
not tell whether a hidden field differs. It comes also without a content model. A working copy such a caller saves takes
the fields it does not see from the copy, or from the document where there is none yet, and with `rebaseOnto` from the
document unless the copy had changed them. Where the revision the copy began from cannot be read, pruned or too large to
keep its content, every value in which the copy differs from the document counts as changed. A change in both stays as
the copy has it, and the log names the fields as a warning, so that an account that sees them can compare before the copy
is applied. Applying writes the copy whole, and no answer of `saveCopy`, `applyCopy`, `dropCopy` and `keepLive` contains
such a field. `revisions.reportCopy`, at the end of the pipeline that applies the copy, says so to such a caller:
`_appliedCopy.notice: { code: "applied-fields", message }`, again the same words every time.
Behind `authz.keepFields`, `revisions.read` and `revisions.readCopy` leave the fields such a caller does not see out of
the snapshot, the base and the names in `restore`, and `revisions.list` and `revisions.label` answer `status: null` and
`live: false` when the state is one of them. None of their answers, nor the one of `saveCopy`, has `bytes` then: the size of
the whole snapshot would tell how much the other fields hold, and a state of another length changes it already. `notice: { code: "withheld-fields", message }` in the answers of `read`,
`readCopy` and `list` says so, with the same words whatever the fields hold.

The model comes from the optional `content@1` dependency's `model()` and is read for two things
only: the default locale, and which fields a restore may still write; without it, or for a
collection the model does not describe, the snapshot goes over unchanged and no report is
written — an unknown field then fails the update chain with a 400.
With a `content@1` provider, building a `revisions.*:<collection>` step for a collection the model
has no type for logs one warning naming the step and the collection: it is right for a collection
kept outside the model and a typo otherwise. The step is built either way; without a provider
nothing is logged.

**What restore does not decide.** Everything inside a field stays the validator's business:
`validate.check:<c>.body?origin=revision` judges the restored body as it judges a hand-typed one, and its 400 carries
its own problem list unchanged. Only what the site no longer declares, such as a block of a type that is gone, refuses
nothing there: it comes back as the version has it, and `revisions.reportRestore` names it in the result as
`_undeclared: { locale, places: [{ path, kind, name }], total }`. Without `?origin=revision` such a version is refused. A
restore repairs nothing: to turn old blocks into new ones takes a content migration, which rewrites the stored documents
(and, if it matters, the snapshots).

**The author reference.** A revision keeps `author: { id, name }` as a snapshot of who saved it, so a
later rename does not rewrite history. A run without an identity records `{ id: null, name: null }`; a
pipeline that saves without a person, such as a scheduled transition, names what saved it with
`revisions.record:<collection>?author=<name>`, which records `{ id: null, name: "<name>" }` instead (`schedule` for the
runs of `workflow-default`). With an identity the identity wins. The name is letters, digits, `.`, `_` and `-`. That reference is the only personal datum in the store, and
`reassignAuthor(fromId, to)` is what a user deletion needs: it rewrites every revision of one author,
either to another user or, with `null`, to the anonymous author `{ id: null, name: null }` — a
display name for that is the frontend's business. Content, snapshots, order and count stay exactly as
they were. The method is not part of `revisions@1`: the contract is published and therefore frozen
([`docs/contracts.md`](https://github.com/MichaelThielemann/kestrel/blob/main/docs/contracts.md)), so the capability lives on this module's instance and is reachable through its
step, the same way `authn/multi` offers user administration beside `authn@1`.

The step `revisions.reassignAuthor` takes the former author from `params.id` or, in a pipeline
started by an event, from the payload's `id`, and the target from `verifiedUser`, which a preceding
`authn.verifyUser` step writes after verifying the `reassignTo` the payload names — either directly
(`{ "reassignTo": { "id", "name" } }` or `null`) or, for a `user.deleted` emitted with `?with=result`,
from `payload.result.reassignTo`. A pipeline that runs `revisions.reassignAuthor` without such a
preceding step fails to boot. It answers `{ from, to, revisions }`, is idempotent (a second run
finds nothing left to move and reports `revisions: 0`) and can therefore be re-run by hand after a
failure, through an admin route of its own. That route must run `authn.requireAbsentUser` before
`authn.verifyUser`: the step rewrites the author of whatever id it is given, so on an existing user
it would take their revisions away.

**Working copies.** A project that lists a collection under `workingCopies` keeps the edits to a live locale apart
from the page. The copy lives in `revisions_working_copies`, at most one per collection, document and locale, with
the snapshot, the `updatedAt` it was last saved at, and the `updatedAt` and revision head of the page it began from,
which a three-way merge needs as its base. `revisions.saveCopy:<c>` stores the request's fields, a `date` the content
check takes as milliseconds, and refuses a value with more than 512 lists and objects inside each other
(`details.reason` `value-too-deep`); `readCopy` answers
the copy or `null`; `applyCopy` puts the copy into the body as `restore` does and sets the `expectedUpdatedAt` of
the update behind it to the page's `updatedAt` at the time the copy began, so an update of the page in between
answers `409`; `dropCopy` deletes it, in the apply pipeline inside the atomic group after the update. The update
that applies a copy records its revision under the person who applied it, and the copy's editors are not kept
beyond the copy.

A copy whose page changed after it began (another locale, an import) cannot be applied: the apply answers 409 stale
with `details.pageChanged: true` and `details.base`, the snapshot of the revision the copy began from, so a caller
without the right to read revisions can still merge in three ways. Whoever may read the copy may see the state it started from: `readCopy` with `base=true` answers it too, as described below. A revision that was pruned meanwhile, or one too large to keep its content, gives
`base: null`, and the caller can only offer the two sides. The caller merges the copy against the page as it is now and saves the result with
`saveCopy?rebaseOnto=<updatedAt of the page it merged against>`, which keeps the `expectedUpdatedAt` check of the copy
and moves `baseUpdatedAt` and `baseRevisionId` to that page state; a page that changed again meanwhile answers 409
stale. An ordinary save never moves the base.

Both `saveCopy` and `applyCopy` take `expectedUpdatedAt`, the copy's `updatedAt` as the caller read it (for a first
copy, the page's), so a person who approves cannot publish something saved after they looked. A copy names nobody:
`readCopy` returns `mine`, whether the caller saved into it, and nothing else about who did. The table stores the id
of the last person who saved, for `mine` and so that `reassignAuthor` can move it when an account is deleted. Only
where the apply step runs with `distinctEditor` does `saveCopy?distinctEditor=true` also keep the ids of everyone
who saved, which is what the four-eyes rule reads.
`reassignAuthor` replaces exactly the one id in that list, also while others save into the copy.

`revisions.keepLive:<c>` goes before every `content.update` and `content.set` of a listed collection and refuses a
write to a locale whose stored status is live (`409`, `details.reason: "workingCopy"`) unless it sets the status
field alone to a value that is not live. The boot stops when a pipeline writes a listed collection without it,
except one that applies a copy; creating a document writes no stored locale and needs none. Each other way to write
is decided once:

- an import (`origin=import`, which `transfer-default` puts on the derived pipeline) passes: it overwrites the
  locale and never deletes a working copy, on a live or an offline page, because the derived pipeline leaves
  `revisions.dropCopy` out; the copy meets the stale check when it is applied;
- restoring from the trash writes only a locale that is not stored, so there is nothing live to protect, and
  `keepLive` lets it through; it refuses it when the locale is stored live, like any write;
- a transition, scheduled or not, changes the status through `workflow-default` and writes no content, so it needs
  no `keepLive`: taking a page offline leaves its copy, and publishing an offline page publishes what is stored;
- restoring a revision, with the migration step before it or without, refuses a live locale, so it loads the
  revision into a copy instead.

`revisions.dropCopy:<c>?absorb=true` goes behind the update of an offline page. It deletes the copy only when the write
carries a field other than the status and the query parameter `copyUpdatedAt` names the `updatedAt` of the stored copy,
which a client sends after loading exactly that state. It is separate from the entry's `expectedUpdatedAt`. Without it,
or when the copy was saved again meanwhile, the entry is saved, the copy stays and nothing answers `409`; a write of the
status alone never deletes it. A malformed value answers `400` before the write. While a copy of the locale exists, the
answer carries `_workingCopy: true`.

Without `absorb` the step discards the copy, and it too deletes only a named version: the one `applyCopy` put on the
context, else `expectedUpdatedAt`. Without either it answers `400` and deletes nothing; `copyUpdatedAt` does not count
there.

| `revisions.dropCopy:<c>?absorb=true` | |
|---|---|
| Query | `?locale: string`, `copyUpdatedAt: integer` |
| Answer | the result of the write, with `_workingCopy: true` while a copy of the locale exists |
| Errors | `400` missing id or a malformed version |

Whoever may read a copy may also ask for the content it started from, with `readCopy` and `base=true`: the answer adds
`base`, the content alone, without a name or a time, or `null` when that revision is pruned or was recorded without
content because it exceeded `maxSnapshotBytes`. The revision history keeps
its own permission.

`revisions.markCopies:<c>` after a list adds `_workingCopy: true` to the items that have one in the
locale of the request, and `revisions.listCopies:<c>` pages the copies themselves, so a filter for pages with a
pending copy keeps its paging. Without `workingCopies` the table exists but stays empty; with copies stored and the option off, the
boot logs their number, and `remove` still deletes them with the document.

**Steps.** `revisions.record:<collection>` after `content.create`/`content.update`,
`revisions.restore:<collection>` before the ordinary update chain (it only fills the body, the
existing steps validate, sanitize, save, index and publish; `validate.check` and `validate.sanitize` take
`?origin=revision` there, and so do `references.check` and `site.indexPath`), `revisions.reportRestore` at its end,
`revisions.reportCopy` at the end of a pipeline that runs `applyCopy`, for callers that see the document in part,
plus `list`, `read`, `label`, `prune`, `reassignAuthor`, `remove`, `removeTranslation` and `removeTrashed`.
`revisions.removeTrashed:<collection>` takes the entries a select step of the `content-default` trash put in
`result.entries` and drops the revisions of each one's locale, unless that document is stored again in it. A pipeline
that trashes instead of removing runs it, between the selection and the purge, in place of `remove` and
`removeTranslation`; the boot warning for a delete without them accepts `content.trash` and
`content.trashTranslation` in their place. A pipeline that runs `content.purgeTrash:<collection>` for a recorded
collection without `revisions.removeTrashed:<collection>` boots with the warning `write-without-revision`, because
the history of what it deletes for good would stay.

**Not included.** No diff — a block-aware diff belongs in the admin UI. No merge, no conflict
detection, no undo stack (that is the editor's, per session). No pipelines and no routes: the
consumer wires those;
[`docs/api.md`](https://github.com/MichaelThielemann/kestrel/blob/main/docs/api.md) shows the example instance's.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-revisions-default` – module `revisions/default`: provides `revisions@1`; requires `persistence@2`; optional `content@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `keep` | integer | no | `50` |
| `maxSnapshotBytes` | integer | no | `1048576` |
| `pruneOnWrite` | boolean | no | `true` |
| `statusField` | string | no | `"status"` |
| `liveStatuses` | array | no | `["published"]` |
| `maxLimit` | integer | no | `100` |
| `workingCopies` | array | no | `[]` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `revisions.saveCopy:<arg>` | Store the payload as the working copy of the <arg> document in the locale of the run; the document stays as it is. A stale expectedUpdatedAt, the copy's own or the document's when none exists, answers 409 with the current copy. With rebaseOnto, the copy's base moves to the document as it is, once the caller merged against that state | `params.id`, `payload`, `identity?` | `result`, `payload?`, `corrections?` | object ?locale: string, expectedUpdatedAt: integer, rebaseOnto: integer | { collection: string, documentId: string, locale: string, snapshot: object, bytes?: number, updatedAt: number, baseUpdatedAt: number, baseRevisionId: string \| null, mine: boolean, _corrected?: object, … } | 400 missing id or expectedUpdatedAt, a copy over maxSnapshotBytes (details.reason "tooLarge"), a field with more than 512 lists and objects inside each other (details.reason "value-too-deep"), or a field the caller must not change (details.reason "kept-field", named in details.fields); 404 no such document; 409 stale (details.reason "stale") | – | yes |
| `revisions.readCopy:<arg>` | The working copy of one <arg> document and locale, or null; says whether the caller saved into it and names no one else. With base=true it adds base, the content the copy started from, or null when that revision is pruned or was too large to keep its content | `params.id`, `identity?` | `result` | ?locale: string, base: boolean | object \| null | 400 missing id | – | yes |
| `revisions.applyCopy:<arg>` | Put the working copy into the body and payload, as restore does, and require the update behind it to find the document as the copy began from it. expectedUpdatedAt must be the copy's updatedAt as the caller read it; with distinctEditor, a person who saved into the copy is refused | `params.id`, `identity?` | `body`, `payload`, `query`, `appliedCopy`, `keptFields?` | ?locale: string, expectedUpdatedAt: integer | – | 400 missing id or expectedUpdatedAt; 404 no working copy of this <arg>; 409 stale (details.reason "stale", with the current copy, or with pageChanged and the snapshot the copy began from) or sameActor | – | yes |
| `revisions.dropCopy:<arg>` | Delete the working copy of one <arg> document and locale: the state applyCopy put on the context, else the state expectedUpdatedAt names; without either nothing is deleted | `params.id`, `payload`, `identity?`, `appliedCopy?` | – | ?locale: string, expectedUpdatedAt: integer | – | 400 missing id, or neither an applied copy nor expectedUpdatedAt; 409 the copy was saved again since it was read | – | yes |
| `revisions.keepLive:<arg>` | Refuse a write of <arg> to a locale whose stored status is live, unless it sets the status alone to a value that is not live; with origin=import it lets the write pass, and a copy left behind then meets the conflict check when it is applied | `params.id`, `payload` | – | ?locale: string, copyUpdatedAt: integer | – | 409 details.reason "workingCopy": the locale is live | – | yes |
| `revisions.markCopies:<arg>` | Add _workingCopy: true to the items of a <arg> list that have a working copy in the locale of the run | `result` | `result` | ?locale: string | { items?: object[], … } | – | – | yes |
| `revisions.listCopies:<arg>` | One page of the <arg> documents that have a working copy in the locale of the run, most recently saved first, each with _workingCopy: true; the page and total count the copies | `identity?` | `result` | ?locale: string, limit: integer, offset: integer | { items: object[], total: number, … } | – | – | yes |
| `revisions.record:<arg>` | Record the saved <arg> document from the result as a revision; its parent is the head, or the revision a restore put on the context | `result`, `identity?`, `revisionParent?` | – | ?locale: string | – | 503 the revision could not be written | – | yes |
| `revisions.list:<arg>` | Revisions of one <arg> document and locale, newest first and without snapshots | `params.id` | `result` | ?locale: string, limit: integer, offset: integer | { items: object[], total: number, head: string \| null, notice?: object, … } | 400 missing id | – | yes |
| `revisions.read:<arg>` | One revision of a <arg> document including its snapshot and, where the content model is known, the dry run of its restore under `restore` | `params.id`, `params.revisionId` | `result` | – | { id: string, collection: string, documentId: string, locale: string, parentId: string \| null, createdAt: number, author: object, kind: "save" \| "restore", label: string \| null, status: string \| null, live: boolean, bytes?: number, skipped: boolean, snapshot: object \| null, restore?: object, notice?: object, … } | 400 missing id or revisionId; 404 no such revision | – | yes |
| `revisions.restore:<arg>` | Put a <arg> revision's snapshot into the body, so the steps behind it save it like any other write and branch the history at that revision; fields the model has dropped since are left out, and so are those the caller must not change, which keep the value they have | `params.id`, `params.revisionId` | `body`, `payload`, `revisionParent`, `restoreReport?`, `undeclaredRestore?` | – | – | 400 missing id or revisionId; the restored fields fail validation; 404 no such revision; 409 the revision carries no snapshot | – | yes |
| `revisions.reportCopy` | Say in _appliedCopy.notice of the result, to a caller that sees the document in part, that the working copy revisions.applyCopy put on the context went into the document with every field; the words are the same whether or not it differed in those the caller does not see | `appliedCopy?` | `result._appliedCopy?` | – | { _appliedCopy?: object, … } | – | – | yes |
| `revisions.reportRestore` | Add to the result what the restore of this run left out, as `restore`, where the content model is known, and what it brought back although the site no longer declares it, as `_undeclared`, where the steps that judge the fields ran with origin=revision | `restoreReport?`, `revisionParent?`, `undeclaredRestore?` | `result.restore?`, `result._undeclared?` | – | { restore?: object, _undeclared?: object, … } | – | – | yes |
| `revisions.label:<arg>` | Name a <arg> revision, or clear its name with null; a labelled revision is never pruned | `params.id`, `params.revisionId` | `result`, `payload?`, `corrections?` | { label: string \| null } | { id: string, collection: string, documentId: string, locale: string, parentId: string \| null, createdAt: number, author: object, kind: "save" \| "restore", label: string \| null, status: string \| null, live: boolean, bytes?: number, skipped: boolean, _corrected?: object, … } | 400 missing id or revisionId; 404 no such revision | – | yes |
| `revisions.reassignAuthor` | Replace the author of every revision written by the user in `params.id` or the event payload's `id`, with the canonical `{ id, name }` a preceding step's `verifiedUser` (e.g. `authn.verifyUser`) verified. Without a target, the anonymous author `{ id: null, name: null }` | `params.id`, `payload`, `verifiedUser` | `result` | object | { from: string, to: object \| null, revisions: number, … } | 400 no user id, or the former author again | – | yes |
| `revisions.prune` | Apply the retention rules to every recorded document and locale | – | `result` | – | { inspected: number, removed: number, … } | – | – | yes |
| `revisions.remove:<arg>` | Drop every revision of a <arg> document, in every locale | `params.id` | – | – | – | 400 missing id | – | yes |
| `revisions.removeTrashed:<arg>` | Drop the revisions of the <arg> documents and locales a select step of the content trash put in result.entries, each unless the document, in that locale, is stored again | `result` | – | – | – | 400 no selection before it | – | yes |
| `revisions.removeTranslation:<arg>` | Drop the revisions of one locale of a <arg> document | `params.id` | – | ?locale: string | – | 400 missing id | – | yes |

Used by 18 of 151 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Reasons

`REVISIONS_REASONS` lists the values that stand in `details.reason`. A value is never renamed, a minor release may add some,
and a client treats one it does not know as `unknown`. A `TRANSIENT` failure of the storage behind the module carries the
storage reason in `details.reason`, which is none of these.

| Reason | Situation |
|---|---|
| `stale` | the working copy or the document was changed since it was read |
| `tooLarge` | the working copy is larger than maxSnapshotBytes |
| `sameActor` | the person who saved into the working copy tries to apply it |
| `workingCopy` | the version is live, so its content changes only by applying a working copy |
| `kept-field` | the request sends a field it must not change |
| `unknown` | the failure names no reason of this list |
