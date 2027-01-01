# migrations/default
`migrations@1` on top of `content@1`: every pending migration (`{ id, collection, up }` in config)
runs exactly once, in config order, against every document of its collection and every locale of
that document that holds a value or was saved, also one whose texts are all empty, validated against the current model and — when a `validate@1` provider is
registered — against the consumer's JSON schemas. With a
`content-locales@1` provider such as `content-default` a migration is no save of a locale: one that 6.x only began, without
its title, is as absent afterwards as before. With a provider of `content@1` alone a migration writes with
`content.update`, so it counts as a save of each locale it changes. A migration is recorded in the ledger
(`content_migrations`) only after it succeeds; a failing migration leaves the documents it already
rewrote as they are (no transactions across documents) and names the migration, the document and
the locale in its error. The next run in the same process leaves the documents alone that it rewrote and nobody saved since.
After a restart it applies that migration again to every document, and a field the locales share goes through `up` once per
locale, so `up` must be idempotent: on a document it already rewrote it returns `null` or the same document
(`renameBlock` and `renameProp` are). `up` is not asynchronous: one that returns a promise fails with `MIGRATION_FAILED`. No per-document events; a successful non-dry `apply()` that ran at least
one migration emits exactly one `migrations.applied` with the applied ids and total changed
document count, together with those still owed (see "The event").
Config: `migrations` (`{ id, collection, up }[]`, `id` matching `^[A-Za-z0-9][A-Za-z0-9._-]*$`,
unique, `collection` naming a type in `content.model().types` — otherwise boot fails), `mode`
(`"apply"` default, `"check"` fails boot with the boot error code `pending-migrations`, listing what's pending; on a database that holds no document it enters them as applied and starts; the trash does not count, and like `"apply"` it leaves what lies there as it is, `"off"` applies nothing at boot and warns with `migration-not-applied`
when one is pending on a database that holds documents; on a new installation that is the second start, and
until then `references-default` logs a warning at its first refusal),
`chunk` (paging size, default 50), `liveWhen` (default `{}`).

`liveWhen: { pages: { field: "status", equals: "published" }, settings: true, notes: false }` names per collection
when a document is live: while the field holds the value, with `true` always, for a single or a collection without a
state, and with `false` never, for content no page shows. A migration that would put an empty required place into live
content then fails, in the dry run and the real one, and `details.problems` name the places (`null`, `""` or `[]` in a
required field, and with a `completeness@1` provider the places inside a field). What is live is what the document
holds after the migration, so one that takes it offline passes and a draft may have gaps. A document that was live
already may keep the gaps it had and gets no new ones. One the migration takes live is judged in all its required
places: with a localized state field each language it takes live, with a state the languages share the default
language and every translation it had. A field the languages share counts as long as one of them is live. A collection
with `false` is not judged, and neither is one without an entry: `false` says that it was left out on purpose. What
`content-default` refuses by itself (`rejectNullRequired`) is refused either way. A `null` in a required text is an empty
text, which it does not refuse, so without `liveWhen` a migration that empties one goes through.
Boot fails for a collection, field or option the model does not have.

**Saves during a run.** A document may be saved while a run is at it, by a request of the same process or by a second
process with `allowConcurrentProcesses: true`. With a `content-locales@1` provider the run writes a document only in the version it
read. When it was saved in between, the save stays, the run reads the document again and applies `up` to what is stored now, in
every locale, also one it has already written. The fifth time this happens to one document the migration fails with `MIGRATION_FAILED` and `details.reason: "document-changing"`, and the last
save stays: apply the migrations again while nothing else saves that document. A document that is deleted meanwhile is left
out; a translation that is added or restored before the run is done with its document is migrated too, and so is a document
that is created or brought back from the trash until the run has been through the collection once. The run then takes only
these, so it ends also where documents are created faster than it migrates them.

What a save or a restore stores in the old shape in a document the run is done with, or in a new one after that point, is not
migrated, although the ledger names the migration as applied. So stop a process that runs an earlier release before the migration starts,
and restore nothing from the trash and no earlier version meanwhile. Where it has happened, add the same `up` under a new `id`: it runs over every
document again and changes those in the old shape.

Within one process `up` also runs a second time on what it has already changed when such a document is saved before the run is
done with it, or is deleted and restored during the run. A document created during the run in the new shape goes through `up` as well.
With a provider of `content@1` alone a save between the read and the
write is lost, since `content.update` takes no version: let nobody save during a run.

Steps: `migrations.list` (`{ applied, pending }`), `migrations.apply` (`payload.dry === true` reports
changes without writing), `migrations.upgrade:<collection>`. The first two write `result` and read nothing. `apply` answers `CONFLICT` (409)
while another `apply()` is already running, `MIGRATION_FAILED` (500) with the failing migration's
own message and `details: { migration, document, locale?, reason?, problems? }`, and `TRANSIENT` (503,
retryable) when the ledger or `content@1` fails transiently; `list` answers `TRANSIENT` only.
A dry run checks every write with `content.validate(collection, patch, "update")` in the locale of its pass and
fails as the real run would, but each migration sees the stored documents, not the result of an earlier pending one,
so it skips that check for a document an earlier pending migration of the same run changes. Unique conflicts,
`completeWhen` and such chains of migrations are found only by a real `apply`.
A write does not check that the id in a `ref` field leads to a document, as `references.check` does in a save: write only
the id of a stored one, or `null`.
Schema evolution: changing a stored field or block shape is a migration, not a one-off script — see
`helpers` (`@michaelthielemann/kestrel-migrations-default/helpers`, pure, no core import):
`defineMigration`, `mapBlocks(document, type, fn, blocksField = "body")` (depth-first, slots before
the node itself, `fn` returning `null` removes the node), `renameBlock`, `renameProp`, `omit`. An
example: moving a `serviced-apartments` block's `props.images` into its first
`props.categories` entry —
```ts
defineMigration({
  id: "serviced-apartments-images-to-categories",
  collection: "pages",
  up: ({ document }) =>
    mapBlocks(document, "serviced-apartments", (block) => {
      const props = block.props ?? {};
      const images = props.images;
      const categories = (props.categories as Array<Record<string, unknown>> | undefined) ?? [];
      if (!Array.isArray(images) || categories.length === 0) return block;
      const [first, ...rest] = categories;
      return { ...block, props: omit({ ...props, categories: [{ ...first, images }, ...rest] }, "images") };
    }),
});
```
and a rename: `renameBlock(document, "serviced-apartments", "apartments")`.
HTML a migration writes is stored as `up` returns it: no pipeline runs, so no step cleans it. A plain text that moves into a
field with HTML is escaped on the way, or a `<` in it starts an element:
```ts
const escaped = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

defineMigration({
  id: "notes-teaser-to-intro",
  collection: "notes",
  up: ({ document }) => (typeof document.teaser === "string" ? { ...document, teaser: null, intro: `<p>${escaped(document.teaser)}</p>` } : null),
});
```
A migration that writes a text to a `richtext` field is named with the field: as the warning `migrated-html-not-cleaned` of
the start that applies it, in the result of `migrations.apply`, dry or not, as `uncleaned` (`{ migration, collection, field,
message, hint }` each), and in the log when the run fails later on. HTML inside a `json` field, such as a block, is not
named, since the content model does not say where it stands. After a migration that writes HTML, wherever it stands, list
what cleaning would change with `kestrel upgrade data --db <copy of the database>`, and save the entries it names.

**The event.** The ledger notes for each migration whether `migrations.applied` was raised for it: when `emit` of the event module returns
without throwing. After a process that ended in between, and after an `emit` that threw, since the event could not be stored or a
listener threw, the event is raised again: at the next start, in every mode, and by every `migrations.apply`
that is not a dry run, also with nothing pending. In mode `"off"` the start raises it and applies nothing. What is owed and what the run applies go
into one event. Nothing else repeats it, so a listener that fails every time gets it once per start and per `migrations.apply`, each time with an error in
the log. What `migrations.apply` answers does not depend on the event. A listener may therefore get
the same migrations twice, also when two processes start at the same moment or one starts while another is still applying,
so what it does must bear that, as a rebuild does. A pipeline that answers a failure status has got its event; `events-queue`
tries it again, `events-direct` does not. A migration a release before 7.0 applied is not announced afterwards. A local start
(`KESTREL_LOCAL_START`) raises nothing, neither at boot nor by a `migrations.apply`, and leaves its migrations to the next start
of the app on that data: after an update that applied them to a copy, the new release raises the event at its first start.
The boot-time `migrations.applied` fires inside `setup()`, before event triggers
run in `start()`. With `events-direct` it is held in memory and runs its pipelines once `start()`
does. An event held at boot that is lost with the process before `start()`, as when the boot fails behind the migrations,
counts as raised and is not raised again; the rebuilds an event trigger would run (paths, `links.rebuild`) are then started
through their own routes. `references-default` builds its index anew at each
start that finds a newly applied migration, without the event, and refuses to answer from the index while a migration is
pending. With `events-queue` it is stored and delivered to every pipeline subscribed to it
on the worker's first tick. An `apply()` triggered through a pipeline reaches event triggers with
either module. After a partial failure the event still fires, covering only the migrations that
were applied before the failing one.
Restoring a revision: a snapshot recorded before a migration still has the old shape, and a restore
that puts it back fails validation or stores a shape no renderer knows. `migrations.upgrade:<collection>`
goes right after `revisions.restore:<collection>` and needs a `revisions@1` provider (optional
dependency; without one, or for a collection outside the model, boot fails). It reads the revision
`revisionParent` names, takes the migrations of the collection the ledger lists as applied at or
after that revision's `createdAt`, and runs `body` through them in config order. Each `up` gets the
body without `locale`, with `id` set to `params.id`, `createdAt` of the stored document (the revision's
when there is none) and the revision's `createdAt` as `updatedAt`, and the body's `locale` when the
collection has localized fields; `null` keeps the state. The result goes to `body` and `payload`, with `locale` as it
was and without `id`, timestamps or `_`-prefixed keys. Pending migrations are not applied, and a
revision recorded after a migration is not touched by it, so a non-idempotent `up` does not change it.
Where the caller may not change every field (`keptFields`), `up` still gets the value the revision holds in the other
fields, and what it returns for them is not written: the restore leaves these fields as they are.
A throwing `up` answers `MIGRATION_FAILED` (500) with `details: { migration, document, locale? }`, a
missing `params.id` `VALIDATION` (400), a revision `revisions@1` does not know `NOT_FOUND` (404).
Limits: the step carries changes inside fields that still exist (blocks, props); a field the model
renamed or dropped is left out by `revisions.restore` before the step runs and stays in its restore
report. A revision saved while an apply was running may already have the new shape and still
counts as older, so this, too, needs an idempotent `up`. The ledger's `appliedAt` and the revision's
`createdAt` must come from the same clock: with skew between two writers, a revision recorded before
the migration but stamped after its `appliedAt` skips it, and its restore fails at validation.
Not included: `down` migrations (a restore is the way back: `kestrel restore --backup <id>`, or on a
persistent disk a point-in-time restore from the replica), transactions, file
discovery of migration modules, a CLI — all a consumer concern.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-migrations-default` – module `migrations/default`: provides `migrations@1`; requires `content@1`, `persistence@2`, `events@1`; optional `content-locales@1`, `completeness@1`, `validate@1`, `revisions@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `migrations` | array | yes | – |
| `mode` | enum | no | `"apply"` |
| `chunk` | integer | no | `50` |
| `liveWhen` | record | no | `{}` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `migrations.list` | Applied migrations (ledger, oldest first) and still-pending migrations (config order) | – | `result` | – | { applied: object[], pending: object[], … } | – | – | no |
| `migrations.apply` | Apply every pending migration; body.dry === true reports the changes without writing | – | `result` | { dry?: boolean } | object | 409 another apply() is already running; 500 a migration failed (message names the migration, document and locale) | – | no |
| `migrations.upgrade:<arg>` | Run the <arg> revision a restore put into the body through every migration of <arg> applied since that revision was recorded, in config order, and write the result to body and payload | `params.id`, `body`, `revisionParent` | `body`, `payload` | – | – | 400 missing id; 404 no such revision; 500 a migration failed (message names the migration, document and locale) | – | no |

Pipelines in `examples/minimal` using these steps:

- **applyMigrations** (POST /admin/migrations/apply): `authn.requireUser` → `authz.requireRole` → `authz.require:migrations.manage` → **`migrations.apply`**
- **listMigrations** (GET /admin/migrations): `authn.requireUser` → `authz.requireRole` → `authz.require:migrations.manage` → **`migrations.list`**
- **restorePageRevision** (POST /admin/pages/:id/revisions/:revisionId/restore): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → `revisions.restore:pages` → **`migrations.upgrade:pages`** → `validate.check:pages.body?origin=revision` → `validate.sanitize:pages.body?origin=revision` → `validate.check:pages.body?origin=revision` → [ `references.check:pages?origin=revision` → `content.complete:pages?status=published&initial=draft&origin=revision` → `content.update:pages` → `revisions.record:pages` → `references.index:pages` → `links.extract:pages` → `site.indexPath:pages?origin=revision` ] → `site.announcePaths` → `revisions.reportRestore` → `events.emit:page.restored` → `events.relay`

<!-- kestrel-docs:end -->
