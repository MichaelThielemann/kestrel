# revisions/default

**What.** `revisions@1` on `persistence@1`: an append-only history per collection, document and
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

`keep` is therefore not an upper bound: ever-live, labelled and branch revisions accumulate without
one, and a page that is published on every save keeps a snapshot of every save. Pruning a group
loads that group's rows including their snapshots, so a history that grows into the thousands makes
every save of that document more expensive — cap it with a stricter `liveStatuses`, labels used
sparingly, or `pruneOnWrite: false` plus the cron.

**No-op saves.** A `save` whose parent is the current head and whose snapshot and status both
match that head exactly (deep, key-order-independent comparison) is not recorded; `record` still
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

The model comes from the optional `content@1` dependency's `model()` and is read for two things
only: the default locale, and which fields a restore may still write; without it, or for a
collection the model does not describe, the snapshot goes over unchanged and no report is
written — an unknown field then fails the update chain with a 400.
With a `content@1` provider, building a `revisions.*:<collection>` step for a collection the model
has no type for logs one warning naming the step and the collection: it is right for a collection
kept outside the model and a typo otherwise. The step is built either way; without a provider
nothing is logged.

**What restore does not decide.** Everything inside a field stays the validator's business:
`validate.check:<c>.body` sees the restored body as it sees a hand-typed one, and its 400 carries
its own problem list unchanged. A block type that no longer exists is therefore not something a
restore repairs — that is a content migration, which rewrites the stored documents (and, if it
matters, the snapshots) before anyone restores them.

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

**Steps.** `revisions.record:<collection>` after `content.create`/`content.update`,
`revisions.restore:<collection>` before the ordinary update chain (it only fills the body, the
existing steps validate, sanitize, save, index and publish), `revisions.reportRestore` at its end,
plus `list`, `read`, `label`, `prune`, `reassignAuthor`, `remove` and `removeTranslation`.

**Not included.** No diff — a block-aware diff belongs in the admin UI. No merge, no conflict
detection, no undo stack (that is the editor's, per session). No pipelines and no routes: the
consumer wires those;
[`docs/api.md`](https://github.com/MichaelThielemann/kestrel/blob/main/docs/api.md) shows the example instance's.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-revisions-default` – module `revisions/default`: provides `revisions@1`; requires `persistence@1`; optional `content@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `keep` | integer | no | `50` |
| `maxSnapshotBytes` | integer | no | `1048576` |
| `pruneOnWrite` | boolean | no | `true` |
| `statusField` | string | no | `"status"` |
| `liveStatuses` | array | no | `["published"]` |
| `maxLimit` | integer | no | `100` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `revisions.record:<arg>` | Record the saved <arg> document from the result as a revision; its parent is the head, or the revision a restore put on the context | `result`, `revisionParent?` | – | ?locale: string | – | 503 the revision could not be written | – | yes |
| `revisions.list:<arg>` | Revisions of one <arg> document and locale, newest first and without snapshots | `params.id` | `result` | ?locale: string, limit: integer, offset: integer | { items: object[], total: number, head: string \| null, … } | 400 missing id | – | yes |
| `revisions.read:<arg>` | One revision of a <arg> document including its snapshot and, where the content model is known, the dry run of its restore under `restore` | `params.id`, `params.revisionId` | `result` | – | { id: string, collection: string, documentId: string, locale: string, parentId: string \| null, createdAt: number, author: object, kind: "save" \| "restore", label: string \| null, status: string \| null, live: boolean, bytes: number, skipped: boolean, snapshot: object \| null, restore?: object, … } | 400 missing id or revisionId; 404 no such revision | – | yes |
| `revisions.restore:<arg>` | Put a <arg> revision's snapshot into the body, so the steps behind it save it like any other write and branch the history at that revision; fields the model has dropped since are left out | `params.id`, `params.revisionId` | `body`, `payload`, `revisionParent`, `restoreReport?` | – | – | 400 missing id or revisionId; the restored fields fail validation; 404 no such revision; 409 the revision carries no snapshot | – | yes |
| `revisions.reportRestore` | Add what the restore of this run left out to the result as `restore`; without a known content model the result stays as it is | `restoreReport?` | `result.restore?` | – | { restore?: object, … } | – | – | yes |
| `revisions.label:<arg>` | Name a <arg> revision, or clear its name with null; a labelled revision is never pruned | `params.id`, `params.revisionId` | `result` | { label: string \| null } | { id: string, collection: string, documentId: string, locale: string, parentId: string \| null, createdAt: number, author: object, kind: "save" \| "restore", label: string \| null, status: string \| null, live: boolean, bytes: number, skipped: boolean, … } | 400 missing id or revisionId; 404 no such revision | – | yes |
| `revisions.reassignAuthor` | Replace the author of every revision written by the user in `params.id` or the event payload's `id`, with the canonical `{ id, name }` a preceding step's `verifiedUser` (e.g. `authn.verifyUser`) verified. Without a target, the anonymous author `{ id: null, name: null }` | `params.id`, `payload`, `verifiedUser` | `result` | object | { from: string, to: object \| null, revisions: number, … } | 400 no user id, or the former author again | – | yes |
| `revisions.prune` | Apply the retention rules to every recorded document and locale | – | `result` | – | { inspected: number, removed: number, … } | – | – | yes |
| `revisions.remove:<arg>` | Drop every revision of a <arg> document, in every locale | `params.id` | – | – | – | 400 missing id | – | yes |
| `revisions.removeTranslation:<arg>` | Drop the revisions of one locale of a <arg> document | `params.id` | – | ?locale: string | – | 400 missing id | – | yes |

Pipelines in `examples/minimal` using these steps:

- **createPage** (POST /pages): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → `validate.check:pages.body` → `validate.sanitize:pages.body` → `validate.check:pages.body` → [ `references.check:pages` → `content.create:pages` → **`revisions.record:pages`** → `references.index:pages` → `links.extract:pages` → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.created` → `events.relay`
- **deletePage** (DELETE /pages/:id): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.delete` → [ `references.guard:pages` → `content.remove:pages` → **`revisions.remove:pages`** → `references.unindex:pages` → `links.unextract:pages` → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.deleted` → `events.relay`
- **deletePageTranslation** (DELETE /pages/:id/translations/:locale): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → [ `content.removeTranslation:pages` → **`revisions.removeTranslation:pages`** → `references.index:pages` → `links.extract:pages` → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.translationRemoved` → `events.relay`
- **labelPageRevision** (PATCH /admin/pages/:id/revisions/:revisionId): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → **`revisions.label:pages`**
- **pageRevision** (GET /admin/pages/:id/revisions/:revisionId): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.manage` → **`revisions.read:pages`**
- **pageRevisions** (GET /admin/pages/:id/revisions): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.manage` → **`revisions.list:pages`**
- **pruneRevisions** (cron 15 3 * * *): **`revisions.prune`**
- **reassignRevisionAuthor** (event user.deleted): `authn.verifyUser:result.reassignTo` → **`revisions.reassignAuthor`**
- **restorePageRevision** (POST /admin/pages/:id/revisions/:revisionId/restore): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → **`revisions.restore:pages`** → `migrations.upgrade:pages` → `validate.check:pages.body` → `validate.sanitize:pages.body` → `validate.check:pages.body` → [ `references.check:pages` → `content.update:pages` → **`revisions.record:pages`** → `references.index:pages` → `links.extract:pages` → `site.indexPath:pages` ] → `site.announcePaths` → **`revisions.reportRestore`** → `events.emit:page.restored` → `events.relay`
- **retryReassignRevisionAuthor** (POST /admin/users/:id/revisions/reassign): `authn.requireUser` → `authz.requireRole` → `authz.require:users.manage` → `authn.requireAbsentUser` → `authn.verifyUser:reassignTo` → **`revisions.reassignAuthor`** → `events.emit:user.revisionsReassignRetried` → `events.relay`
- **updatePage** (PATCH /pages/:id): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → `validate.check:pages.body` → `validate.sanitize:pages.body` → `validate.check:pages.body` → [ `references.check:pages` → `content.update:pages` → **`revisions.record:pages`** → `references.index:pages` → `links.extract:pages` → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.updated` → `events.relay`

<!-- kestrel-docs:end -->
