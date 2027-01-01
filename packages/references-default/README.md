# references/default
Referential integrity for internal references of `content@1`, backed by its own index collection
`references_index` (`fromType`, `fromId`, `field`, `locale`, `toTarget`, `toId`, `via`, `broken`,
`checkedAt`). Two origins are indexed, told apart by `via`: `"field"` for `ref` fields and `"body"`
for `kestrel:<type>:<id>` strings and `{ type: "internal", collection, id }` objects anywhere inside
a `json` field (every locale; a type that is not a configured target is ignored). Rows written
before `via` existed read as `"field"`.
`kestrel:<type>:<id>` links in a `richtext` field are indexed only with `richtextLinks: true` (default
`false`), as `"body"` references of that field; `references.report`, `references.guard`, `references.scan`
and `references.remap` then see them too. The switch is part of the extraction config, so the first boot
after turning it on or off rebuilds the index. The default becomes `true` in the next major.
Only `ref` fields are checked for existence when a document is saved: `references.check` answers `DANGLING_REF` (400) for a
`ref` field whose target does not exist, unless the stored document holds the same id in the same field and language: a
target deleted later never keeps the document that refers to it from being saved. A pipeline that saves a type with a `ref` field, a single such as the settings
included, and does not run it before the save stores any text there; the boot and `kestrel check` name it
(`write-without-reference-check`). References inside a `json` field are soft: a media id in a block, a
`kestrel:<type>:<id>` link in rich text and an internal link object are indexed, but an unknown id is stored
without an error. The rich-text link is later served as `href="#" data-kestrel-broken="<type>:<id>"`, a link
object as `broken: true`, and a missing media id shows as a missing file. Deleting is guarded either way: the
index holds every body reference, so `references.guard` refuses (CONFLICT) to delete a target that a body still
references without the consent of the request, and `references.report` lists a body reference whose target has gone.
A bare id inside a `json` field is indexed (as `"body"`) when `schemas` gives that field a JSON
Schema: `schemas: { "pages.body": "schemas/pages.body.json" }` (a path relative to the project root,
or an inline schema). Every non-empty string at a position marked `"x-kestrel-ref": "<target>"` is an
id of that target. The walk follows a `$ref` by JSON Pointer or `$anchor` (a marker next to a `$ref` wins over the one at
its target), every `allOf` member, every `oneOf`/`anyOf` branch the value can match, `properties`, `patternProperties`
(RE2 syntax), `additionalProperties`, `prefixItems` and `items`; it errs towards finding an id. A branch is left out only
when its `type`, or a `const` of its `type` property, contradicts the value, so a string another branch takes for plain text
can count as an id. A block that fits no branch any more, such as one saved before an `enum` was narrowed or its `type` was
renamed, is read by every branch, so the target of an id in it still cannot be deleted. `items` also counts for an entry
`prefixItems` describes, and `additionalProperties` for a member only `patternProperties` describes. A marker or an
`x-kestrel-accept` anywhere else, such as under `if`, `then`, `not` or a keyword the walk does not know, fails setup with its
place and what to change,
since an id there would be missing from the index and its target could be deleted. So do a `$ref` by address in a schema
with a marker, a pattern of `patternProperties` that does not compile, a key that does not name a `json` field of the
model, and a file that cannot be read. A file is read once at setup; with `watch: true` it is read again when its
modification time changes, and a failed re-read keeps the last good schema, as does a re-read of a schema
setup would refuse. Either is logged as a warning once for each fault; a refused file is not read again until
its modification time changes.
The index rebuilds itself at boot whenever its extraction config or the applied migrations change: setup
hashes the targets, the `ref` and `json` fields, the locales, the keywords the walk reads of each schema
and the ids of the migrations a `migrations@1` provider lists as applied, compares the
hash with the one stored in `references_meta`, and on a difference (or no stored hash) rebuilds the
index. With such a provider the module is set up after it, so the build reads what a migration of the same
start wrote. Setup waits up to one second for it, which is enough for a small site; a longer rebuild goes on
beside the running server, one entry after the other, and gives requests their turn about every 10 ms.
`references.rebuild` does the same work on request. From its call, and from the start of the build at boot,
until the index is complete, every step that reads the index (`guard`, `guardAll`, `dropReferenced`,
`referrers`, `referrersMany`, `report`, `scan`) refuses with `TRANSIENT` (503, `Retry-After: 5`) and
`details: { reason: "reference-index-building", done, total, retryAfterSeconds }`, the reason exported
as `INDEX_BUILDING` from `@michaelthielemann/kestrel-references-default/impl`, since an answer from half
an index would let a delete through that a reference forbids. `check`, `index`, `unindex`, `remap` and
`reportScope` work as always, so entries can be saved meanwhile: the rebuild reads an entry again that a
save changes at the same moment. While the index is not complete the module's `health()` stays ok and carries a `note` and
`progress` with the entries done, and `http.healthPath` and `kestrel status` show the percentage. A
rebuild marks the stored hash as unfinished before it changes the first entry of the index and stores the new hash
last: a process that ends in between rebuilds from the beginning at its next start and refuses the reads until
then. When the mark cannot be stored, the rebuild fails, says so and changes nothing. With several rebuilds asked for,
only the end of the last one ends the refusal. A rebuild that fails within the first second of the boot fails the
boot. One that fails later, a requested one included, is logged with its cause and tried again after 5 s, then after twice as long each time up to 5 min; `details.failed` is
`true` from the failure until the next attempt begins. A schema that changes while the process runs
(with `watch`) applies to later writes; the next boot rebuilds. Documents written while the module was
not loaded are not picked up while the hash stays the same; `references.rebuild` repairs that.
With a `migrations@1` provider every request that reads the index first asks it which migrations are applied, once per
request, also for a list of ids. While one is not applied (`mode: "off"` of `migrations/default`, or `migrations.apply` still
running), entries can hold references at places the current model does not know, so the same steps refuse with
`TRANSIENT` (503, not retryable, no `Retry-After`) and `details: { reason: "reference-index-migration-pending", migrations }`,
the ids of the migrations; the reason is exported as `INDEX_MIGRATION_PENDING`, and `health()` stays ok and names them in
its `note`. The first refusal of a process logs a warning that names them. Applying the migrations ends that. Taking one that is
not applied out of the config ends it as well, but then nothing protects what only the waiting entries refer to: do that only
for a migration the content does not need. A request without ids, such as the purge of an empty trash or the delete of an empty
folder, asks the index nothing and is not refused. When a request finds a migration that was applied after the
index was built, it is refused with `reference-index-building` and the module builds the index anew by itself. So nothing is
deleted as "not used" between the end of a migration and the end of the build, with or without a
`references.rebuild` on `migrations.applied`, which only starts the build earlier.
Several processes on one store, as with `allowConcurrentProcesses` in `persistence-sqlite`, may build the index and save
entries at the same time. Each one removes only rows that are older than the content it has read, and looks at the entry
again until its own rows are the only ones, so none is missing, outdated or stored twice. That takes a second read of
each entry and is left out when the persistence reports `exclusive: true`, as `persistence-sqlite` does without the
setting. A save has to run its content write and `references.index` in one atomic group;
the boot warns of a pipeline that does not (`reference-index-outside-atomic-group`), since a process that ends between the
two leaves an index that lacks the references of that entry until `references.rebuild` runs.
The index follows the rules of one configuration, the one that built it last. While several processes work on the store,
each of them asks before and after a read of the index whether it is complete and its own, and otherwise refuses with
`TRANSIENT` (503) and `reference-index-building`; `details.cause` says why:

| `details.cause` | What happened | What the process does |
|---|---|---|
| `other-process` | another process builds the index | waits for it |
| `stopped-halfway` | that process has not gone on for five seconds | builds the index anew |
| `other-configuration` | a process with another configuration or release has built the index | builds the index anew |
| `entries-outdated` | such a process has saved entries by its own rules since | reads those entries again |

A process that saves an entry while the index follows another configuration changes no reference and leaves a note in
`references_outdated`. The notes are read before the next answer, also at the next start, without a build of the whole index. Two running
configurations take the index from each other with every read, so run them side by side only for the time of an update;
each time a warning names the cause. A rebuild that the other one takes over ends with `TRANSIENT` and
`reference-index-taken-over`, exported as `INDEX_TAKEN_OVER`. A process of 6.x leaves no notes. With `exclusive: true`
none of this is asked, and a read or a save costs nothing more.
Targets are declared in config: `targets: { pages: { content: "pages" }, media: { media: true } }`;
every `ref` field must point to a configured target (checked at boot). A target is a type of
`content@1` (`{ content: "<type>" }`), the files of the `media@1` provider (`{ media: true }`), or a
collection of the consumer's own (`{ collection: "<name>" }`) — never another module's collection,
whose storage is that module's alone. A media target counts a file as existing exactly while
`media@1` reports it as ready, so an upload still in flight or a file being deleted is a dangling
reference for `references.check` and `references.scan`. `media@1` is an optional dependency, and
setup fails, naming the target, when a media target is configured and no module provides it. A file in the trash is
still ready for `media@1`; that it is missing for visitors says `media-view@1`, which `media-default` provides.
Without a module that provides it a reference to such a file counts as intact until the file is deleted for good, and
the boot and `kestrel check` name that (`references-without-media-view`).
A media reference can also be held to the types its field accepts. For a `ref` field to a media target the
`accept` config lists the patterns, keyed like `schemas`: `accept: { "pages.hero": ["video/*"] }`. For an id
inside a `json` field the schema lists them in `"x-kestrel-accept"` next to the marker (or next to a `$ref` to it):
`{ "type": "string", "x-kestrel-ref": "media", "x-kestrel-accept": ["video/mp4", "video/webm"] }`. A pattern is
read as `mediaTypeMatches` from `@michaelthielemann/kestrel-contracts/helpers/mediaType` reads it: `*` and `*/*`
match every type, `video/*` every video type, `image/*+xml` every image type with that suffix, and `video/mp4`
that one type; case is ignored, and a pattern carries no parameters (`video/mp4; codecs=avc1` fails setup, since
the parameter would be ignored on match). The pattern is also found behind any `$ref` the walk follows. In a union only the
branches count that the block can match by their `type` and by every `const` and `enum` of their `properties`, such as `kind`.
On save, `references.check` loads the files of every such
reference with one `files` call to `media@1` and answers `MEDIA_TYPE_NOT_ACCEPTED` (400) when a file's type
matches none of its field's patterns. `details.fields` holds one `{ field, message }` per refused reference,
with a message such as `accepts only video/*; the chosen file is image/png` (for an id inside a `json` field
prefixed with its path, such as `0.props.video`), and `details.refs` the same references as
`{ field, path, to, id, contentType, accept }`. A file `media@1` does not report as ready is not refused here:
for a `ref` field `DANGLING_REF` answers first, and an id inside a `json` field is stored as written, as
before. Code and status are exported as `MEDIA_TYPE_NOT_ACCEPTED` and `MEDIA_TYPE_NOT_ACCEPTED_STATUS`, the
keyword as `ACCEPT_KEYWORD` next to `REF_KEYWORD`, all from `@michaelthielemann/kestrel-references-default/impl`.
Setup fails for an `accept` key that is not a `ref` field to a media target, for a pattern that is not one
of these forms (as `isMediaTypePattern` from the same helper decides, so `*/png` or `video/*mp4` fails) or that
has parameters, and for a schema whose `x-kestrel-accept` is not a non-empty list of them, has no
`x-kestrel-ref` next to it, or sits next to a configured target that is not a media target. The patterns
need `media@1`, which every media target needs already: without a module that provides it no media target can
be configured, so setup fails for an `accept` key, and an `x-kestrel-accept` next to a target that is not
configured is ignored like the ids that target marks. The patterns are not part of the extraction config;
changing them never rebuilds the index.
Every method returns a `Result`: a failure is an `Err(KestrelError)`, never an exception. Only
wiring bugs throw (unknown type, unknown target).

| Step | reads | writes | codes |
|---|---|---|---|
| `references.check:<type>[?origin=trash\|revision\|import]` | `params.id?`, `params.locale?`, `payload`, `acceptsBroken?` (with `origin=import`) | – | DANGLING_REF (`details.fields`, `details.refs`), MEDIA_TYPE_NOT_ACCEPTED (`details.fields`, `details.refs`), TRANSIENT |
| `references.remap:<type>` | `remap?`, `body`, `payload` | `body`, `payload`, `foundRefs` | VALIDATION (`remap.defer` names a field that is not an optional `ref` field) |
| `references.index:<type>` | `result.id` | – | TRANSIENT |
| `references.unindex:<type>` | `params.id` | – | VALIDATION (missing id), TRANSIENT |
| `references.recheck:<target>` | `result.ids?`, `result.id?`, `params.id?` | – | TRANSIENT |
| `references.nameMissing:<type>` | `result.id`, `keptFields?` | `result._missingReferences?` | TRANSIENT |
| `references.guard:<target>` | `params.id`, `query.breakReferences?`, `identity?` (with `reportVerb`) | – | VALIDATION (missing id, `breakReferences` is no whole number), CONFLICT (`details`: `reason` `referenced`, `consent`, `total`, `hidden`, `referrers`), TRANSIENT (`details.reason` `reference-index-building` until the index is complete, `reference-index-migration-pending` while a migration is not applied) |
| `references.referrers:<target>` | `params.id`, `identity?` (with `reportVerb`) | `result` | VALIDATION (missing id), TRANSIENT (`details.reason` `reference-index-building` until the index is complete, `reference-index-migration-pending` while a migration is not applied) |
| `references.referrersMany:<target>` | `identity?` (with `reportVerb`) | `result` | VALIDATION, TRANSIENT (`details.reason` `reference-index-building` until the index is complete, `reference-index-migration-pending` while a migration is not applied) |
| `references.guardAll:<target>` | `result.ids`, `query.breakReferences?`, `identity?` (with `reportVerb`) | – | VALIDATION (`breakReferences` is no whole number), CONFLICT (as `references.guard`, with the ids in `details.referenced`), TRANSIENT (`details.reason` `reference-index-building` until the index is complete, `reference-index-migration-pending` while a migration is not applied) |
| `references.dropReferenced:<target>` | `result.ids` (`result.entries` for a content target), `result.skipped?`, `body.breakReferences?` | what it read of `result` | VALIDATION (`body.breakReferences` is no map of whole numbers), TRANSIENT (`details.reason` `reference-index-building` until the index is complete, `reference-index-migration-pending` while a migration is not applied) |
| `references.scan` | – | `result` | TRANSIENT (`details.reason` `reference-index-building` until the index is complete, `reference-index-migration-pending` while a migration is not applied) |
| `references.reportScope` | `identity?` (with `reportVerb`) | `result` | TRANSIENT |
| `references.report` | `identity?` (with `reportVerb`) | `result` | VALIDATION (unknown `?target=`), TRANSIENT (`details.reason` `reference-index-building` until the index is complete, `reference-index-migration-pending` while a migration is not applied) |
| `references.rebuild` | – | `result` | TRANSIENT |

`references.check:<type>` runs before `content.create/update/set` (DANGLING_REF when a referenced id
does not exist, MEDIA_TYPE_NOT_ACCEPTED when a referenced media file has a type its field does not accept); `references.index:<type>` after `content.create/update` and
`references.unindex:<type>` after `content.remove` keep the index current; `references.guard:<target>`
before a delete (CONFLICT when the index still holds referrers the request does not agree to); `references.scan` (cron)
re-checks every entry and repairs `broken`; `references.report` lists broken entries (optional `target` in the
payload); `references.rebuild` reindexes every document of all content one by one and then removes the
entries whose document no longer exists or whose type has no `ref` or `json` field any more. From its call until it
succeeds the steps that read the index refuse with 503, and a failed run leaves the entries it did not reach as they
were. Two rebuilds or scans never run at the same time: the later one waits and then reads every entry itself. A
rebuild that is still running or waiting when another one is asked for is answered together with it, so the step
behind it in the pipeline, such as `references.scan`, finds the index complete.
`references.referrers:<target>` answers "who references `params.id`" (for delete dialogs) with
`{ referrers: Referrer[], total, hidden, refusals? }`;
`references.referrersMany:<target>` answers the same question for up to 200 comma-separated
`payload.ids` at once, `{ referrers, total, hidden, refusals? }`, each a map by id. A `Referrer` is
`{ type, fields, id, via, locales }`, one per document and `via`; `fields` lists every field holding such a reference
and `locales` the locales under which the document references the target, both sorted and unique. `locales`
is `[]` when any of its references sits in a field that is not localized, since the use then holds in every language.

**What is broken.** The index knows at once what a delete leaves behind. `references.unindex` marks the references to
the deleted document as broken, `references.index` takes the mark off when the document is stored again, by a restore
for example, and marks its own references by whether their targets exist, as `references.rebuild` does.
`references.recheck:<target>` does the same for files: put it after every `media.*` step that moves files into the trash,
back out of it or deletes them, behind the `images.*` step of the pipeline, so that a failure here leaves no picture of
the file public; the boot names a pipeline without it (`media-change-without-reference-recheck`). A target in
a collection of your own (`{ collection }`) is judged by `references.scan`, or by `references.recheck` in your pipelines.
No stored content changes in any of these cases, so a target that comes back heals every reference to it.

**Deleting what is used.** Without a word from the request the guards refuse. The request agrees with the query parameter
`breakReferences=<n>`, the number of documents that may be left with a broken reference; `details.total` of the refusal and
`total` of the referrer answers name it. That many or fewer pass; with more the answer is CONFLICT again, so nobody
deletes over a reference that was added after the question. A document counts once, however many fields refer to the
target, and a document that refers to itself does not count.

`references.check:<type>?origin=trash` belongs before the write of a restored entry and `?origin=revision` before that of an
older version: there a `ref` field may name what is missing, since the entry held it before; the files' types are checked
as always. Everywhere else a new reference to something missing is refused.

**What a delete would refuse.** With `?deletedBy=<pipeline>`, as in
`references.referrers:pages?deletedBy=deletePage`, the answer also carries `refusals`: one
`{ reason: "reference", step: "references.guard:<target>", type, id, consent: "breakReferences" }` per referring document when that pipeline
runs `references.guard:<target>`, and an empty list when it does not, so referrers of an unguarded delete are listed
without refusing it. Boot fails for a pipeline name that does not exist. Without `deletedBy` there is no
`refusals`, which means unknown, not allowed. An id nothing refers to, such as an unknown or already deleted one,
answers `refusals: []`. `DeleteRefusal`, its JSON Schema and the manifest lookup are in
`@michaelthielemann/kestrel-contracts/helpers/deleteRefusals`; `reason` is an open string, and another step may add
entries with reasons of its own. `consent` names the query parameter by which the delete can agree; a refusal without it is
final. A guard step of your own is not predicted. The answer is a snapshot that ignores
permissions, recent password checks and rate limits, and `refusals` speaks for the delete of the whole entry: the delete itself decides. What
keeps a single translation is answered separately under `translation`, by `content.translationRefusals` of
`content/default` and the steps that add to it.
`references.guardAll:<target>` refuses a whole batch when one of `result.ids` is referenced, and takes the same
`breakReferences`, counted over the documents that refer to any of them;
`references.dropReferenced:<target>` lets the batch go on without them instead: it keeps the
unreferenced ids in `result.ids` and appends `{ id, reason: "referenced", total }` per referenced one to
`result.skipped` (started when the result has none), leaving every other field of the result as it
is. The body agrees per id, `{ "breakReferences": { "<id>": <n> } }`, and an id used by no more documents than that stays in.
For a content target it reads `result.entries` of the trash steps of `content/default` and judges each entry by its
`documentId`; the entry of a removed translation whose document is still stored passes. Between `media.selectTrash` (or `media.selectAllTrash`) and
`media.purge` it keeps a purge from deleting a file that a page still uses and reports that file to
the caller. A nightly run that removes what has been in the trash long enough leaves the step out, so the retention time
holds for used items too.
`references.remap:<type>` rewrites the references of an entry about to be written to new ids: every
`<target>:<old id>` that `remap.ids` lists is replaced in `body` and `payload`, at exactly the positions
`references.index` indexes (`ref` fields, `kestrel:` links and internal link objects in `json` fields, ids
at positions a schema marks), since both share one walk. An id the table does not list, and an id of a
type that is not a configured target, stays as it is. `foundRefs` receives every reference of the entry
as it was before the rewrite (target, id, field, `via`, and whether the field is a required `ref` field),
and each field `remap.defer` names, which must be an optional `ref` field, is written as `null` where the
entry holds it. Every new id in `remap.ids` must be a lower-case UUID; the step refuses any other. Without
`remap` the step rewrites nothing and still writes `foundRefs`.
Not included: cascading deletes, automatic clearing of dangling references, expanding refs on read.

`references.report` lists the rows of every collection. With `reportVerb` (for example `"manage"`) it keeps
only the rows whose collection the caller may `<fromType>.<reportVerb>`: it asks the module that provides
`authz@1` once for each collection in the report, keeps no row when the pipeline has no identity, and fails with
the error `can` answers. With `reportVerb` set and no module providing `authz@1`, setup fails. The pipeline's own
`authz.require` step still decides who may call the report at all. The guards, `references.referrers` and
`references.referrersMany` name only such documents too, in `referrers`, `refusals` and the refusal of a delete; `total` counts
all of them and `hidden` those left out, so a delete dialog can say that there are more. `references.rebuild` stays one
global operation.

`references.reportScope` answers `{ filtered }` for `ctx.identity`, by the rule `references.report` filters with:
`filtered` is `true` when there is no identity or when the caller may not `<type>.<reportVerb>` one of the
collections of the content model, whether or not that collection has a row to report at the moment. It is
`false` without `reportVerb`. An error of `can` fails the step.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-references-default` – module `references/default`: provides no contract; requires `content@1`, `persistence@2`; optional `media@1`, `media-view@1`, `authz@1`, `migrations@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `targets` | record | yes | – |
| `schemas` | record | no | – |
| `watch` | boolean | no | `false` |
| `richtextLinks` | boolean | no | `false` |
| `reportVerb` | string | no | – |
| `accept` | record | no | – |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `references.check:<arg>` | Referenced ids of <arg> must exist, except one the stored document holds in the same field and language, and a referenced media file must have a type its field accepts | – | – | object | – | 400 a referenced document does not exist (DANGLING_REF), or a referenced media file has a type its field does not accept (MEDIA_TYPE_NOT_ACCEPTED) | – | yes |
| `references.remap:<arg>` | Rewrite every reference of a <arg> entry in body and payload to the id remap.ids gives for <target>:<old id>, at the positions references.index indexes; write every reference found before the rewrite to foundRefs, and each field remap.defer names that the entry holds as null | `remap?`, `body`, `payload` | `body`, `payload`, `foundRefs` | object | – | 400 remap.defer names a field that is not an optional ref field, or a new id in remap.ids is not a lower-case UUID | – | yes |
| `references.index:<arg>` | Index the references of a <arg> document and take the broken mark off those to it | `result.id` | – | – | – | – | – | yes |
| `references.unindex:<arg>` | Drop indexed references of a <arg> document and mark those to it as broken | `params.id` | – | – | – | 400 missing id | – | yes |
| `references.recheck:<arg>` | Mark the references to the <arg> of result.ids, else of result.id or params.id, as broken or intact, by whether it exists; a file in the trash does not | `result.ids?`, `result.id?`, `params.id?` | – | – | – | 503 the store is unavailable | – | yes |
| `references.nameMissing:<arg>` | Name what the <arg> document of result.id refers to although it is not there, up to 50 references, as result._missingReferences; for a file it says whether it lies in the trash; nothing when all is there | `result.id`, `keptFields?` | `result._missingReferences?` | – | { _missingReferences?: object, … } | 503 the store is unavailable | – | yes |
| `references.guard:<arg>` | Refuse deletion while <arg> is referenced by more documents than breakReferences agrees to | `params.id` | – | ?breakReferences: integer | – | 400 missing id, or breakReferences is not a whole number; 409 more documents refer to it than breakReferences agrees to (`details.reason` `referenced`, with `total`, `hidden` and the `referrers` the caller may read); 503 the reference index is being built after an update, a change of its configuration or a call of `references.rebuild` (`details.reason` `reference-index-building`, with `done` and `total`), another process on the same store has changed it (the same reason, with `cause`), or a migration is not applied (`reference-index-migration-pending`, with the ids in `migrations`) | – | yes |
| `references.referrers:<arg>` | Documents referencing a <arg> | `params.id` | `result` | – | { referrers: object[], total: integer, hidden: integer, … } | 400 missing id; 503 the reference index is being built after an update, a change of its configuration or a call of `references.rebuild` (`details.reason` `reference-index-building`, with `done` and `total`), another process on the same store has changed it (the same reason, with `cause`), or a migration is not applied (`reference-index-migration-pending`, with the ids in `migrations`) | – | yes |
| `references.referrersMany:<arg>` | Documents referencing each of up to 200 <arg> ids | – | `result` | ?ids: string | { referrers: object, total: object, hidden: object, … } | 400 missing ids or more than 200 ids; 503 the reference index is being built after an update, a change of its configuration or a call of `references.rebuild` (`details.reason` `reference-index-building`, with `done` and `total`), another process on the same store has changed it (the same reason, with `cause`), or a migration is not applied (`reference-index-migration-pending`, with the ids in `migrations`) | – | yes |
| `references.guardAll:<arg>` | Refuse while more documents than breakReferences agrees to refer to the <arg> ids in result.ids | `result.ids` | – | ?breakReferences: integer | – | 400 breakReferences is not a whole number; 409 more documents refer to it than breakReferences agrees to (`details.reason` `referenced`, with `total`, `hidden` and the `referrers` the caller may read); 503 the reference index is being built after an update, a change of its configuration or a call of `references.rebuild` (`details.reason` `reference-index-building`, with `done` and `total`), another process on the same store has changed it (the same reason, with `cause`), or a migration is not applied (`reference-index-migration-pending`, with the ids in `migrations`) | – | no |
| `references.dropReferenced:<arg>` | Keep only the <arg> in result.ids that no more documents refer to than body.breakReferences names for its id, none without it, and add each other one to result.skipped as { id, reason: "referenced", total }, so a following delete leaves it alone | `result.ids`, `result.skipped?` | `result.ids`, `result.skipped` | { breakReferences?: object, … } | { ids: string[], skipped: object[], … } | 400 body.breakReferences does not name a whole number for each id; 503 the reference index is being built after an update, a change of its configuration or a call of `references.rebuild` (`details.reason` `reference-index-building`, with `done` and `total`), another process on the same store has changed it (the same reason, with `cause`), or a migration is not applied (`reference-index-migration-pending`, with the ids in `migrations`) | – | no |
| `references.scan` | Re-check every reference | – | `result` | – | { checked: number, broken: number, … } | 503 the reference index is being built after an update, a change of its configuration or a call of `references.rebuild` (`details.reason` `reference-index-building`, with `done` and `total`), another process on the same store has changed it (the same reason, with `cause`), or a migration is not applied (`reference-index-migration-pending`, with the ids in `migrations`) | – | no |
| `references.report` | Broken references; with reportVerb only those of collections the caller may <fromType>.<reportVerb> | – | `result` | ?target: string | object[] | 400 unknown target; 503 the reference index is being built after an update, a change of its configuration or a call of `references.rebuild` (`details.reason` `reference-index-building`, with `done` and `total`), another process on the same store has changed it (the same reason, with `cause`), or a migration is not applied (`reference-index-migration-pending`, with the ids in `migrations`) | – | yes |
| `references.reportScope` | Whether references.report leaves rows out for the caller, as result.filtered | – | `result` | – | { filtered: boolean, … } | – | – | yes |
| `references.rebuild` | Rebuild the reference index | – | `result` | – | { documents: number, entries: number, … } | 503 another process has taken the index over meanwhile (`details.reason` `reference-index-taken-over`) | – | no |

Used by 21 of 151 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Instance state
The module keeps nothing but instance state in its tables: every row comes from other stored data, the configuration
or the build, and is written again after a start on an earlier state. `REFERENCES_INSTANCE_STATE` names the tables
with what is in them. The definition of the module declares the same list, so the rollback of an update discards such
rows without a question.
