# content/default
`content@1` on top of `persistence@2`. The content model comes from config: types with
`kind: single | multi` and fields of type `text richtext number boolean date slug json enum ref`
(`required`, `unique`, `localized`, `options`, `to` per field). A `ref` holds the id of a
document in `to`; existence and delete protection are checked by `references-default`. Pages, settings, posts are config
entries, not modules. With `locales`/`defaultLocale`, localized fields are stored per locale
(`title__de`) and resolved on read with fallback to the default locale; `required` and `unique`
apply per locale. A locale code may contain letters, digits, `_` and `-`, so a region code such as `de-CH`
works: its column is `title__de_CH` (the `-` becomes `_`), while the URL prefix, `_locale` and `?locale=` keep
`de-CH`. Boot fails naming the code when `locales` or `defaultLocale` holds a code outside that set, whether or not a field is
localized, and when a model with a localized field has two codes that give the same column (`de-CH` and `de_CH`, or
`de-CH` and `de-ch`, since a column name ignores case). The locale comes from `params.locale` or `payload.locale`. Reads are strict:
a missing translation is `null`; `fallback: true` (step argument `?fallback=true`) fills it from
the default locale and reports the origin per field in `_locales`; `_translations` says per locale
whether the document exists in it: its required localized fields hold a value, and a required text may be empty once the
locale was saved (see **Languages of a document**). When `defaultLocale` changes, a text that was emptied in the former
default language shows the text of the new one there in a read with a fallback, which the boot finding `empty-text-default-language-changed` names.
`completeWhen: { field: "status", equals: "published" }` on a type refuses to set that value for
a locale whose required localized fields hold `null` (`VALIDATION` naming them), so also one whose title was emptied in the
default language. In a locale that stands in the state already, only a save that empties a required field is refused, so a
page that is live with an empty title since 6.x takes every other change, also from a content migration. Without it, a locale can take that value with required localized fields still empty, since an update
checks only the fields it writes; a fallback read then fills the ones that were never entered from the default locale.
`required` means two things. On every write a value must be present: not missing and not `null` when a document is created
or set, while an update that leaves a field out keeps its value. Two writes take less: the way back from the
trash (`origin=trash`, see **Trash**) brings back what was stored, also without a required value, and the import of a
draft (`origin=import`, below) takes a `null` that an update may leave behind. And where a document stands live, the value
must hold something: `""` and `[]` are stored in a draft, and `content.complete` refuses them in live content (see
**Required fields of live content**). With the
config key `rejectNullRequired` (default `true`) an update that sets a required field to an explicit `null` is
`VALIDATION`, for fields that are neither `localized` nor a text (`content.update` answers 400 from the input schema, with
`details.problems`; calling `update()` directly gives `details.fields`), and the update input schema of the step does
not list `null` for them. A localized required field stays clearable in a draft; `completeWhen` checks that it is there
when the locale takes the published state. With `rejectNullRequired: false` an explicit `null` clears any field, whatever
`required` says. A draft with such a `null` can be moved to another site: `content.createWithId:<type>?origin=import`, which
`transfer-default` derives for a create pipeline, takes `null` where an update takes it. `content.planImport:<type>?origin=new`
refuses in the check of an import what that write would refuse for an entry that is not stored yet, and `completeWhen=true`
beside it, or alone, what the type's `completeWhen` keeps from being written.
**Empty texts.** An empty text is stored as `null`, required or not, and the answer shows it: in a `text` or `richtext`
field, and, with a `completeness@1` provider such as `validate-jsonschema`, inside a JSON field wherever its schema lets
a text be `null`. Without a provider the texts inside JSON fields stay as they were sent, and so do white space, `<p></p>`, `[]`
and `""` as the whole value of a JSON field. A `null` in a text is therefore no missing value: every write takes it
where it takes `""`, also for a required text, on create and with `rejectNullRequired: true`. A required text that is
left out of a create or a `set` is still refused, and `content.complete` still refuses an empty one in live content.
Two kinds of texts keep `""`, because `null` says something else there (`keptEmptyTexts` of `helpers/content-schema`).
In a further language, one other than the default language, an emptied localized text stays `""`,
whatever type it belongs to. Without a fallback, as on a page of `site@1`, `""` and `null` show nothing; a read with a fallback
fills only `null`, so a caller who wants the default language's text there sends `null`. And in every language those of a field that a declared condition reads and answers differently for `""`
than for `null`, such as `{ ne: "intern" }`: a `liveWhen` in any module config, a `statusField` with
its `publishedValue`, or a fixed value in a step argument (`helpers/empty-text-conditions`). A filter in code is not seen.
What the manifest cuts off of an option that can hold a condition counts as one, for all text fields of the types it no
longer shows. The boot finding `empty-text-condition` names each such condition with its fields and how to state it so
that both get the same answer.
The first start on a database of an earlier release stores the texts that are `""` there as `null`, by the same rules,
beside the running server and once per database (the storage migration `content-default:empty-texts`, recorded as
`content/default` in `kestrel_storage_versions`). It begins after every check of the boot, so neither a refused boot nor
`checkBoot()` converts anything. Until it is done, reads answer `null` for what is still stored as `""`, and a save, also
one of another process, wins over what the conversion read. A failed attempt is logged with its cause and repeated after 5
s, then after longer pauses up to 5 min. Where a text becomes `null` that 6.x found the language by, the same write records
that the language was saved, with the time 0 (see **Languages of a document**), so every entry keeps its languages. It
changes no `updatedAt`, raises no event and logs one line; versions, the trash
and working copies stay as they are until they are written back. A conversion that is cut off goes on at the next start.
The migration needs the content model and the schemas of the project, so the module runs it itself and the package has no
`./storage` export for `kestrel upgrade migrate`. `kestrel upgrade data` counts the texts beforehand (`data/empty-texts`).
How each column holds its empty texts stands in `emptyTexts` of the collection `content_model`: `"null"`; `"decides"`, as
`null` in a text of the default language that decides whether an entry exists there as long as nothing was saved in it;
`"condition"`, as `""` for a declared condition alone; `"content"`, as `""` because `null` says something else in a further
language; `"left"`, as `null` from now on, while the `""` kept for `"content"` before stays. A
later start converts a column in two cases only: no condition keeps its empty texts any more and nothing else ever did, or
nothing is recorded about it yet, as for a JSON field that got its first schema. A text kept for its language stays `""`
when the language becomes the default one, until a write sends the field again. So once such a change of the model is taken back, these texts show what they showed before. The
other way round nothing is written, since a `null` does not tell an emptied text from one that was never entered; when at
least one entry holds it, the start says so with the field, the cause, the fix and the number of entries:
`empty-text-default-language-changed` and `empty-text-decides-existence` are boot findings, both marked `stopsDeploy`, and
`empty-text-condition-added` is a line in the log. The record of a language or a text field that the model leaves out
stays, so one that comes back is compared as well. The record is instance state that an update does not take over from its
copy, so the first start after the update from 6.x reads the content once more and finds nothing to write.
The config key `indexes` declares secondary indexes per type: `{ pages: [["slug"], ["title", "updatedAt"]] }`, lists of
field names of the model or `createdAt` and `updatedAt`. An index naming a localized field is built once per locale,
each time with that locale's column for every localized field in it. A type or field the model does not have fails
the config. The module always hands the complete list to the persistence module, so removing an entry drops its
index. Every type also has an index on `updatedAt`, so that the latest change of a type is read without sorting its
documents; beside it no index exists unless declared. An index on a `json` field helps no filter on its value.
Validates every write (unknown fields, types, required, unique, reserved names — persistence backs
`unique` with an index, so a race that slips past the pre-check still answers the same field-shaped
error). A field name may not start with `_`: that namespace is reserved for members the system adds
to a document, such as `_locale`, `_links`, `_translations`, `_incomplete`, `_corrected`, `_delivery` and `_events`. Boot
fails naming the type and the field. What a step before `content.create`, `content.createWithId`, `content.set` or
`content.update` corrected in the payload, such as `redirects.validate`, stands in `_corrected` of the answer (see
[pipelines.md](../../docs/pipelines.md#correcting-a-value-and-saying-so)). Sets
`createdAt`/`updatedAt`, stores dates as milliseconds. One persistence collection per type.
Every `content@1` method returns a `Result`: a failure is an `Err(KestrelError)`, never an
exception. Only wiring bugs throw (unknown type, `get` of a multi type without id, `create` on a
single type, `set` on a multi type, a filter on an unknown field).

| Step | reads | writes | codes |
|---|---|---|---|
| `content.validate:<t>` | – | – | VALIDATION (`details.fields`) |
| `content.create:<t>` | – | `result` | VALIDATION (`details.fields`), CONFLICT, TRANSIENT |
| `content.update:<t>?origin=import` | `params.id`, `removeUndeclared` | `result` | as `content.update:<t>`; undeclared parts go when the creator of the job agreed to that |
| `content.set:<t>?origin=import` | `removeUndeclared` | `result` | as `content.set:<t>`, with undeclared parts as `content.update:<t>?origin=import`; over a stored document it writes the fields the payload names and keeps the others, `null` and `""` emptying one |
| `content.set:<t>` | – | `result` | VALIDATION (`details.fields`), CONFLICT (stale, undeclared), TRANSIENT |
| `content.get:<t>` | `params.id` (multi types only) | `result` | VALIDATION, NOT_FOUND, TRANSIENT |
| `content.list:<t>` | – | `result` | VALIDATION, TRANSIENT |
| `content.update:<t>` | `params.id` | `result` | VALIDATION, NOT_FOUND, CONFLICT (stale, undeclared), TRANSIENT |
| `content.remove:<t>` | `params.id` | `result` | VALIDATION (missing id), TRANSIENT |
| `content.removeTranslation:<t>` | `params.id` | `result` | VALIDATION, NOT_FOUND, CONFLICT, TRANSIENT |
| `content.expect:<t>[?optional]` | `params.id` | – | VALIDATION, NOT_FOUND, CONFLICT (stale), TRANSIENT |
| `content.dropUndeclared:<t>` | `result` | `result` | NOT_FOUND (`details.reason` `value-too-large`) |
| `content.complete:<t>` | `params.id` (when there is one) | `payload`, for an entry from the trash only | VALIDATION (`details.reason` `incomplete`), TRANSIENT |

`set`, `update` and `removeTranslation` take `?expectedUpdatedAt=` in the query: the `updatedAt` of the
document as the client last read it. When the stored `updatedAt` differs, the step writes nothing and
answers `CONFLICT` (409) with `details: { reason: "stale", updatedAt }`, the stored value; `set` on a
single type that was never stored answers `updatedAt: null`. The comparison and the write are one
persistence statement, so a write that lands between the read and the save is never overwritten, inside
an atomic group or not. `updatedAt` belongs to the whole document, so a save in another locale or of
another field makes the value stale too. The details carry no field values; a client reloads the
document through its read pipeline to show what changed. A value that is not a non-negative integer is
`VALIDATION`; without the parameter the last write wins. `remove` takes no
precondition.

`set` and `update` delete nothing unasked that the schema of a `json` field no longer declares. With a `completeness@1`
provider they compare the stored value of each such field they replace, in the language they write, with the new one. When parts
are missing from it, they write nothing and answer `CONFLICT` with
`details: { reason: "undeclared", places: [{ path, kind, name }], total, unhidden }`, without a stored value: the first 20
places, how many there are, and how many hidden blocks visitors see afterwards because the mark `hidden` is among them.
`kind` is `type` for a block of a type that is gone, `member`, or `value` for a whole field that is too large to be looked
into, with the `cause`. A field the caller may not see is counted, not named. The same request with
`?dropUndeclared=<total>` deletes the parts and answers their number in `_droppedUndeclared`; another number is refused again.
Without a provider, and in a call of `content@1` itself, nothing is asked. `content.planImport` writes the same finding to
`importLoss`. What each way to replace an entry does is in
[`docs/pipelines.md`](../../docs/pipelines.md#content-the-site-no-longer-declares).

`content.expect:<t>` writes nothing: it compares the stored `updatedAt` of the document of `params.id` with
`?expectedUpdatedAt=`, which it declares required, and answers the stale `CONFLICT` (409) when they differ and
`NOT_FOUND` when the document is gone. `content.expect:<t>?optional` compares a value that is sent and lets a run
without one pass, for a route that scripts call without a version too. It is for a pipeline whose write is not one of the three steps above, such as a
workflow transition, and for a multi type only; a single type is refused at boot. The check precedes the write by one
read, so the write itself must still compare (as `workflow.apply` does with the same parameter) to close the gap.

The argument `expectedUpdatedAt=required` after the type (`content.update:pages?expectedUpdatedAt=required`, likewise
for `set` and `removeTranslation`) makes the parameter required: the step declares it in `requiredQuery`, so a run
without it answers `VALIDATION` (400) with `details.problems: [{ path: "$.expectedUpdatedAt", message: "is required" }]`
before the step writes anything, and the OpenAPI output marks it required. Boot refuses any other argument after the
type of these three steps. The derived import pipelines of `transfer-default` drop the argument.

`set` takes `expectedUpdatedAt=0` for a single type that was never stored: it creates the document, and once one is
stored it answers the stale `CONFLICT` with the stored `updatedAt`. So the first save of a single carries a
precondition like every later one. A single that `set` stores first gets an id derived from the type's name, the same
for every write, so of two first saves at the same moment one creates the document and the other finds it: with `0` it
answers the stale `CONFLICT`, without a precondition it writes over it, and the type never holds two documents. A single
can be removed with `content.remove`; the next `set` stores it again under the derived id, so audit entries, delivery
status and references kept under that id point at the recreated document. A single stored before this version keeps
its random id until it is removed. The `content@1` methods themselves never compare: the steps call the module's own
`guarded` writes (`@michaelthielemann/kestrel-content-default/impl`, `GuardedWrites`), which take
`expectedUpdatedAt` in their options. Every save sets `updatedAt` to at least one millisecond after the
stored value, so two saves within one millisecond still carry different values.

`get:<t>` reads `params.id` (none for a single type) and takes `?fallback=true`; a single type
answers with an empty document rather than a 404, unless the step argument pins a fixed filter the
stored document can miss; `list:<t>` or
`list:<t>?status=published` pins a fixed filter the client cannot override and reads `limit`,
`offset` and `sort=-field` from the payload. `limit` and `offset` must be integers (`limit` ≥ 1,
`offset` ≥ 0), `limit` at most `maxLimit` (config, default 200), `sort` a known field; anything
else is `VALIDATION` (400). `list:<t>?sortable=title,date` restricts `sort` to those fields (fields of the type or the system fields
`id`, `createdAt`, `updatedAt`, each only when listed): another `sort` is `VALIDATION`, the `sort` query parameter of the described step lists the allowed values
(`title`, `-title`, …), and a name the type does not have fails the boot with `step-argument`. `sortable` is not a
filter, and the field names `sortable` and `filter` are reserved: a model that declares one fails to boot. Without it, any
field of the type sorts. Without `limit`, a page holds at most `defaultLimit` items (config, default
`maxLimit`, never above it, or setup fails); `total` still counts every match, so a client pages with
`offset`. The limit applies to the step only: `content@1`'s own `list()` stays unbounded for callers in
the process. An unknown `?locale=` is `VALIDATION` too, on every step.
`list:<t>?filter=status,qty,due` lets the request filter the list by those fields (fields of the type except
`richtext` and `json`, or the system fields `id`, `createdAt` and `updatedAt`, each only when listed):
`?status=published` and `?status[eq]=published` keep the items that equal the value, `?status[in]=draft,published`
the items that equal one of them, and `?qty[gte]=5` and `?qty[lte]=5` bound a `number`, `date` or system timestamp
field (a `date` takes milliseconds or an ISO-8601 date or date-time). A `boolean` takes `eq` only, a text, `slug`,
`ref` or `enum` field and `id` take `eq` and `in`. One field takes one operator per request, because the store holds
one condition per field. The step describes each parameter with the schema of its field, so a value of the wrong
type or an unknown enum option is refused by the schema (`details.problems`), and any other refusal carries
`details.reason`: `invalid-filter-value` (a value that does not parse, an empty value, an empty `in` list),
`unsupported-filter-operator` (an operator the field does not take) or `conflicting-filter-operators`
(two operators for one field), with `details.field`. A parameter for a field the argument does not list is ignored,
as before. A fixed filter of the same argument (`list:<t>?status=published&filter=qty`) cannot be overridden, and
naming a field both fixed and filterable, a field that is a request parameter (`limit`, `offset`, `sort`, `locale`,
`fallback`), a field the type does not have or a `richtext` or `json` field fails the boot with `step-argument`.
A localized field is filtered on the column of the requested locale (`?title=Apple&locale=en`), without a
`locale` on the default locale's, and `_translations` of the items narrows like it does for a fixed filter: a locale
counts only once its own values match. A filter together with `?fallback=true` fails to boot, as a fixed filter does.

The filter is checked against the caller's field grant on the server. A step that applied a filter leaves the names of the
fields it filtered on, system fields excepted, in `searchedFields` on the context, and `authz.fields` with
`?shape=list` answers 400 `VALIDATION` with `details.reason` `unreadable-field` and the field to a caller whose grant does not name
every one of them whole, because a hit or the count would show what the grant withholds. Put `authz.fields:<resource>?shape=list`
after `content.list` in every pipeline that serves a filterable list to a restricted caller; the allowlist of the
argument alone does not stop a caller from filtering on a field the grant withholds. A parameter the step did not
apply as a filter does not reach `searchedFields` and is not refused.

A fixed filter also narrows `_translations`: a locale counts only once its own values satisfy the
same filter too (`get` through `@michaelthielemann/kestrel-contracts/helpers/content-locale`'s
`publishedLocale`, `list` through its `narrowListTranslations`, one query per other locale for the
whole page, not per item). A fixed filter together with `?fallback=true` fails to boot, naming the
step: `fallback` fills a field from the default locale whatever its own status, so a filtered read
must never use it — read the requested locale strictly instead, or resolve the page through
`site.resolve`.
The field type set is closed. An unknown `type` fails the config schema at boot, naming the field
(`types.pages.fields.accent: Invalid input`), so a consumer-defined field type is declared here as
the `content/default` type it is *stored* as – a colour as `text`, a link object as `json`. Its
value shape is enforced by a `validate@1` provider beside this module, not by the model:
`validate.check:<type>.<field>` with an inline JSON Schema, run before `content.create`,
`content.update` or `content.set`, answers `VALIDATION` (400) with `details.fields` naming the
field. That holds for localized fields too – the payload carries the plain field name and the
locale comes from `params.locale` or `payload.locale`. An absent or `null` value passes the schema
check; `required` stays this module's job. `content.describeModel` reports the storage type, so a
UI that wants the consumer's own type name keeps that mapping on its side.

Building a step checks its argument against the model: the type of every step, and for `get` and
`list` each fixed filter field (other than `fallback` and the system fields `id`, `createdAt`,
`updatedAt`) and, for an `enum` field, the value as written against its `options`.
`content.list:pages?status=publishd` would answer every call with an empty list, `content.get:pagse`
fails at its first call. Each such step fails the boot with `step-argument`, naming the step, the type and the field; `kestrel check`
reports it with the pipeline and the step.

`liveWhen` (config, default `{}`) names per type the field conditions a document must meet to be live, for example
`liveWhen: { pages: { status: "published" } }`; a condition is a scalar, `{ eq }`, `{ ne }` or `{ in }`, the forms one
step argument can state. The module does not filter by itself: at boot it checks every pipeline an HTTP trigger
reaches, and a `content.get` or `content.list` step on such a type whose argument does not state each condition (for
`{ ne: "draft" }`, `?status=published` does) fails the boot, naming the pipeline and the step, unless
`authn.requireUser` runs before it. Pipelines reached only by a cron or an event are not checked, and nor are types
without an entry. `unfilteredPipelines: { pages: ["sitemap"] }` exempts pipelines that may read a type unfiltered; a
name there that is no pipeline, or that no HTTP trigger reaches, is a boot warning, and so is a type there without a
`liveWhen` entry, since nothing of it is checked. A type, field or condition in
either key that the model does not have or no argument can state fails the config check.

### Required fields of live content

`content.complete:<type>?<field>=<live>&initial=<state>` keeps a document with an empty required field from standing live.
It runs last before the write, in the same atomic group, after steps that change the payload or the state:

```ts
{ atomic: ["workflow.guard:pages", "content.complete:pages?status=published&initial=draft", "content.update:pages", "revisions.record:pages"] }
```

Before `content.create` the step takes `&origin=new` (`content.complete:pages?status=published&initial=draft&origin=new`) and
judges the request alone: a route such as `POST /categories/:id/pages` sets `params.id` to the id of another document.

The argument names the `enum` field that holds the state, its live value, and the state a document starts in. A type
without such a field takes none (`content.complete:settings`): it is live as soon as it is stored, so every save of it is
judged. Judged is the document as the write would leave it: for `content.update` the payload over what is stored, for
`content.create` and `content.set` the payload alone (with `origin=import`, a single is judged as for `content.update`). The first write of a document is judged in whatever language it
comes. A required field is empty when it is missing, `null`, `""` or `[]`.
With a `completeness@1` provider, such as `validate-jsonschema`, the required places inside a field count too, at any
depth; without one the fields alone are judged. A refused run answers `VALIDATION` (400) and writes nothing:
`details: { reason: "incomplete", locale, gaps: [{ locale, paths, total }], total }`, with JSON Pointers such as
`/body/2/props/title`, at most 50 of them, and the full number in `total`. Without `locales` in the model `locale` is
missing.

- **For a caller that sees the entry in part** (`keptFields` on the context, set by `authz.keepFields`) a field it does
  not see is judged by its stored value. When one is empty the answer is `kept-required` and names no field; the log does.
  To a caller that does not see the state no refusal says in words that the entry is or would be live.
- **What passes.** A draft, and a save that takes a document out of the live state, whatever is empty in it. An update of
  a document that does not exist, which answers 404 itself, and a save whose `expectedUpdatedAt` is no longer the stored
  one, which answers the stale 409: the client merges first, and the merged save is judged.
- **Content that is live with a gap** can be saved again only once the gap is filled, or the row that has it is removed or
  the block hidden. Taking it offline always works.
- **A state per language** (a localized status field): the saved language is judged when it is live after the save. A
  field the languages share is also judged for every other language that is live, but only when this save changes its
  value. So a draft save cannot empty the category of a page that is live in another language, and a category that was
  empty before does not stop the save of a draft.
- **One state for all languages**, or none: when the save takes the document live, the default language and every
  language the document exists in are judged, and the answer names each with gaps. When it is live already, the saved
  language and the shared fields the save changes are. So a save of a live entry can neither empty a required field of a
  translation nor begin one without it; use `content.removeTranslation` to give a translation up. A language nothing was
  saved in is not judged.
- **Back from the trash**: `&origin=trash`, after `content.loadTrash` and before the write. It refuses nothing, since an
  entry that cannot come back ends in the purge. A document, or a translation with a state of its own, that would stand
  live with a gap comes back in the state `initial`. Where there is no such state, it comes back as it was, also a
  translation of a document whose languages share the state. Either way `content.dropTrash` adds the gaps to the answer
  as `_incomplete: { locale, gaps, total }`, and the next save is judged. `content.requireRestorable` takes the same
  `initial`, so its question names the state the entry comes back in and the empty fields. For a type that `site-default`
  routes, both take `&address=<slug field>`: `site.indexPath` refuses a language that would stand live without a slug, or
  under one without its texts, and an entry it refuses expires in the trash. With the argument these places count as gaps,
  so the entry comes back offline. This concerns above all a type whose languages share slug and state: a document comes
  back in the default language first, its translations after it. Leave it out where the route sets
  `requireTranslatedFields: false`; everywhere else `site-default` warns at boot about a restore without it, in a model
  with more than one locale.
- **An import**: `transfer-default` derives `&origin=import` for its import pipelines. An entry that is not live yet and
  would go live with a gap is written in the state `initial`, with a note in the job's report. One that would put a gap
  into live content is refused, also one of a type without a state. Where the languages share the state, the others are
  judged as they are stored, so the document goes live with the entry that fills its last gap. `content.planComplete` with
  the same argument says in the check pass, in `importGaps` on the context, how it ends when every entry of the file is
  written, and writes nothing.
- **A restored revision**: with `&origin=revision` after `revisions.restore`, the message says that nothing was restored
  and the revision stays in the history.

Boot refuses a type, field or state the model does not have, a status field that is no `enum`, and a pipeline in which
the step would not judge what is stored:

- it stands behind the write, or the write behind it is one of another type;
- a step between the two writes `payload` or `params`, such as `workflow.guard` or `revisions.restore`, so the document
  that is stored is not the one that was judged; put that step before `content.complete`;
- one of the two stands in an atomic group without the other, so the stored document may change in between;
- the origin does not fit the write: `new` for `content.create`, `trash` or `import` for `content.createWithId`, none,
  `revision` or `import` for `content.update` and `content.set`, whose own argument takes `origin=import` with `import`. `trash` also goes before the `content.update` of a
  translation;
- `origin=trash` without `content.loadTrash:<type>` before it and `content.dropTrash:<type>` after it, or `origin=import`
  without a step before it that loads the entry of a transfer job;
- it leaves the state out although `liveWhen`, `completeWhen` or another pipeline names one for the type, or it names
  another live state than `liveWhen`;
- a `content.requireRestorable` before it names another `initial` or another `address`;
- the write behind it would turn the entry back: `content.createWithId` carries the same `origin=trash` or `origin=import`,
  and `content.update` of a translation from the trash carries `origin=trash`.

A transition does not need the step: `workflow-default` judges the same places with the same answer.

`completeWhen` is not replaced by it. It belongs to the `content@1` methods, so it also holds for code that calls them
past the pipelines, and it looks only whether the localized required fields are there: `""` passes. In a pipeline with
`content.complete` the step comes first, so a client gets its answer.

### Translation state

With `locales`, a type with a localized field records two stamps per locale in system columns of its own
(`_changed__<locale>`, `_basedOn__<locale>`), outside the document `content@1` reads: when the localized content of
the locale last changed, and, for a locale other than the default locale, the change time the default locale had
when the translation was last saved. A write counts as a change only when it alters a localized field or is the first to send
one in this locale, be it empty; a status change, a field that is not localized and a save of equal values leave the stamps
alone. A translation is *stale* when the document exists in it and the default locale changed after it was saved. A localized
`enum` field, such as a per-locale status, is a state and does not count as content. A document stored before the stamps
existed has none and is never stale until its default locale changes; a translation that was already out of date at
the upgrade shows as current. The stamp 0 stands for a time that is not known, which the answers give as `null`.

| Step | reads | writes | codes |
|---|---|---|---|
| `content.translationState:<t>` | `params.id` (multi types only) | `result` | VALIDATION, NOT_FOUND |
| `content.translationStates:<t>` | `ids` (comma-separated, at most 200) | `result` | VALIDATION |
| `content.markTranslationCurrent:<t>` | `params.id` (multi types only), `locale` | `result` | VALIDATION, NOT_FOUND, CONFLICT (stale) |

`translationState` answers `{ id, source, sourceChangedAt, locales: { <locale>: { translated, stored, changedAt, basedOn,
stale } } }`; `translationStates` answers that list for the ids that exist, in the order given. `translated` is the same
answer as `_translations`. `stored` is `true` as well for a locale that was begun and still lacks a required field that is
no text, such as its address, also in 6.x with its required texts: `content.removeTranslation` removes every locale that is `stored`, and answers `NOT_FOUND`
for the others. `sourceChangedAt`, `changedAt` and `basedOn` are `null` where the time is not known.
`markTranslationCurrent` states that one translation matches the default locale as it is now: it moves the stamp only,
leaves the content and the document's `updatedAt` alone, answers the new state, and checks `?expectedUpdatedAt=` when it
is given; with the `=required` argument a run without it is refused. It stores no document and declares
`storesDocument: false`, so a pipeline needs no revision or workflow companion for it. A change of a localized `enum`
field, such as a per-locale status, does not count as content: workflow transitions write it through `content.update`,
and it is a heuristic, so a type whose enum carries translated wording is not marked stale by a change of it. Boot refuses these steps for a type without a localized field. The same operations are on the instance as
`translations` (`TranslationStates` in `@michaelthielemann/kestrel-content-default/impl`).

**Languages of a document.** `_translations` is `true` for a locale when one of these holds, and it says nothing about what
is missing:

- Every required localized field, or every localized field where none is required, holds something other than `null`.
- Something was saved in the locale, so that it has a change stamp, and each required localized field that is no text or
  rich text holds something other than `null`. A required text may then be empty, and in a type that requires no localized
  field every one of them.

So a language stays when its last text is emptied, one first saved with nothing but empty texts is there from then on, and
only `content.removeTranslation` takes one away. A save of nothing but a localized `enum` saves no language, and in a type
whose localized fields are all choices the first rule alone counts. A language that 6.x only began, without a required text,
stays `false` until it is saved again. `translatedLocales(type, row, locales)` in the same entry is this rule for code that
reads rows from persistence itself. A module that has a document's id asks `content-locales@1` instead, see
below. Code that reads rows declares the number column `stampColumn(CHANGED, locale)` of each locale
beside the fields; without it a language whose required text was emptied counts as missing.

**Which languages were saved, for other modules.** The instance is also a `content-locales@1` provider (`@michaelthielemann/kestrel-contracts/content-locales`), for a module
that has to know what was saved and not only what exists. `storedLocales(type, id)` names the locales that are `stored` in
the translation state. `amend(type, id, patch, { locale })` is `update` for a change nobody makes in an editor: a locale
nothing was saved in gets no change stamp, so one that 6.x only began stays `false` in `_translations`, and one becomes
`true` only when its values say so. In a locale that was `stored` already a changed text sets the change stamp as `update`
does, so a migration that changes a text of the default locale makes the translations stale. With `expectedUpdatedAt` it
writes only the version the caller read, else it answers `CONFLICT` with `details: { reason: "stale", updatedAt }` like the guarded writes. `migrations-default` changes documents with it, and `transfer-default` asks which
languages an entry was saved in.

**What removing a translation would refuse.** `content.removeTranslation` answers `CONFLICT` with
`details.reason: "lastTranslation"` for the last translation of a document, also beside locales that were only begun, since
the document would be left without a language. Where every locale was only begun, it refuses the last of them. `content.translationRefusals:<t>?deletedBy=<pipeline>`
says so beforehand. It runs in the pipeline that answers referrers, after that step: with `?locale=`, for a
translation the document has, and when `<pipeline>` runs `content.removeTranslation:<t>`, it starts
`result.translation` as `{ locale, refusals }`, with `{ reason: "lastTranslation", step, type, id, locale }` or an
empty list. Otherwise there is no `translation`, which means unknown, not allowed. `workflow.translationRefusals` and
`site.translationRefusals` add to it and leave a result without it as it is, so they follow this step; boot warns
(`translation-refusals-without-content`) when one of them would be dropped. Boot fails without `deletedBy` and for a
pipeline that does not exist. The shapes are in `@michaelthielemann/kestrel-contracts/helpers/deleteRefusals`. The
answer ignores permissions, recent password checks, rate limits and `expectedUpdatedAt`: the delete itself decides.

```ts
["references.referrers:pages?deletedBy=deletePage", "site.refusals:pages?deletedBy=deletePage",
 "content.translationRefusals:pages?deletedBy=deletePageTranslation",
 "workflow.translationRefusals:pages?deletedBy=deletePageTranslation",
 "site.translationRefusals:pages?deletedBy=deletePageTranslation"]
```

**Trash.** `trashRetentionDays` (config, a whole number of days, at least 1, no default) gives the module a trash
and enables its steps; without it each of them fails the boot. `content.trash:<type>` runs in front of
`content.remove:<type>` and keeps the stored document, every locale of it: one `document` entry holding the fields
that belong to no locale and the fields of the default locale (else the first locale that holds data), and one
`translation` entry per further locale, which belongs to it. `content.trashTranslation:<type>` runs in front of
`content.removeTranslation:<type>` and keeps the localized fields of that locale as one entry of its own. Both
share one atomic group with the removal, so a refused removal keeps nothing. The entries live in the persistence
collection `content_trash`, a name no type may take, and record when it was deleted and `expiresAt`,
`trashRetentionDays` later. Who deleted (the identity's id and username) is recorded only with
`trashRecordsActor: true`, default `false`, because the trash would otherwise keep a person's name for as long as
the entry stays; without it every `deletedBy` is empty, and a start without it clears the deleters stored earlier. `content.anonymizeTrashActor` clears the recorded deleter of
every entry that names the user in `params.id` or the event payload's `id`, for a pipeline on `user.deleted`.
`content.listTrash:<type>` answers a page, newest first, of the deleted documents and of the translations removed
from a stored one, with the plain fields (text, slug, enum, number, boolean, date, ref) as they were, the
translation entries of each deleted document and `recordsActor`, whether the entries record their deleter. Behind
`authz.keepFields:<type>` it leaves out the fields the caller does not see and says so in `notice` (`withheld-fields`).

An entry is written back with the steps that import a document, so nothing new decides what may be written:
`content.loadTrash:<type>?kind=document` (or `kind=translation`) puts the entry of `params.entry` in the body and sets
`params.id` to its document. `params.entry` is the id of the entry or, for a deleted document, `<document id>@<updatedAt>`
with the version it was deleted in, so that whoever deleted it can take exactly this deletion back without reading the trash;
the step puts the id of the entry in its place. `content.planImport:<type>` and, for a routed type,
`site.planImport:<type>` compare the entry with what is stored, `content.requireRestorable:<type>` refuses a conflict
(`409`, `details.reason` `path`, `unique` or `exists`; for `path` with the `path`, its `pathReason` and, when another document holds it, its
`holderId`). With `?liveField=<field>&live=<value>` it also refuses a deleted document, or a translation that comes back
onto a document, whose field holds that value, because it would come back live; `?always=true` does so for every entry
of a type whose documents are served without a status field: `409` with `details.reason` `confirm`, unless the request
carries `?confirmed=true`. With `&initial=<state>`, the one `content.complete` names, the question tells an entry with an
empty required field apart: `details.written` is the state it comes back in, `details.gaps` the empty places; the same
`&address=<slug field>` as in `content.complete` counts the places the public address needs.
A field the model no longer has does not keep its values out: the trash keeps them beside the others, `content.dropTrash` puts
them back where the database still stores the field, and they are there again when the field is declared again. A field that
was made localized, or shared again, since the delete takes the value of the document while the entry holds none for it in its
new form; with a translation, whose text would then stand in every language, the value goes back to where it was stored. So
do the texts of a document in a language the site no longer has: the document comes back without them in its answer, and its
other languages follow as translations. A translation into such a language is refused (`409`, `language-removed`) and comes back once the site has the
language again. A value of a field the site has replaced under `renames` goes back to the old field, beside the schema: the
migration that copied such values does not run for an entry in the trash, so its new field comes back empty. No answer shows
them, and only the following question names such a field. A part of the entry that cannot come back is asked about by `content.requireRestorable`: `409` with
`details.omit`, a list of `{ field, path?, reason }`, and the first reason in `details.reason`. `no-field` is a value of a field
the database has no place for any more, `value-taken` one of a removed field that had to be unique and that another entry holds
by now, `value-mismatch` one that is no value of its field, `markup-too-deep`,
`frames-too-complex` and `formatting-too-complex` a text in HTML that no step can clean. Those about HTML and `value-mismatch` in
a `json` field are only found when `validate.findUnrestorable:<type>` of `validate-jsonschema` stands before it. The same request with
`?omitFields=<names>`, the `path` of each part or its `field` where it has none, brings the entry back without exactly these:
a text in HTML inside a field becomes empty, another part and a field are left out. Other names than those of `details.omit` are asked about again, so
nothing is lost that the question did not name. When such a part stands in a field the caller may not see, the answer is `400`
with `kept-undeclared` or `kept-invalid`, and an account that sees every field has to restore the entry.
Then the write of the pipeline (`content.createWithId:<type>?origin=trash` for a document, `content.update:<type>?origin=trash`
for a translation, with its reference check, index steps and revision record) and `content.dropTrash:<type>`, which
removes the entry and leaves the translation entries of a restored document as entries of their own to restore; it names them
to the steps behind it in `detachedTranslations`, in the order of the configured locales.
With `origin=trash` the write takes the document and the language from the entry, not from the request, and brings back what
was stored: neither a required field without a value, for example one the model requires only since the delete, nor
`completeWhen` refuses it, nor does an option that an `enum` field does not offer now. A slug longer than 255
characters, a `json` value with more than 512 lists and objects inside each other, a unique value another document holds and a taken id are refused as in every write, and the entry then stays in
the trash. Boot refuses `origin=trash` in a pipeline
without `content.loadTrash:<type>` before it. A step that checks the fields against a schema decides for itself:
`validate.check:<type>.<field>?origin=trash` of `validate-jsonschema` passes a value outside a bound or against a rule the
field has since, one a choice does not offer (`x-kestrel-choice`, see its README) and one that holds parts the schema does
not declare any more.
Restoring a deleted document brings back one language. `content.dropTrash` names the others that are still in the trash, in
`_translationsInTrash: [{ id, locale, expiresAt }]` with the entry a restore of the translation takes.

`content.dropTrash` names the values that are not offered in `_unoffered: { locale, gaps: [{ locale, paths, total }], total }`,
the form of `_incomplete`, with the JSON Pointer of each value, such as `/tone` or `/body/0/props/tags/1`; `content.planImport`
takes them for an entry `content.loadTrash` loaded. The next save that carries such a field refuses it and names the field.
It names in `_undeclared: { locale, places: [{ path, kind, name }], total }` what the entry holds although the site no longer
declares it, such as `{ "path": "/body/2", "kind": "type", "name": "teaser" }`; `places` has the first 50, `total` counts all. These parts are stored
again as they were. Visitors do not get them, and a save that leaves them out asks first. A file that only such a part uses is
not protected from deletion, since nothing tells that a text there is the id of a file, unless a declared block type for the
same place keeps a file under a member of the same name; an internal link in it still counts.
With `content.complete:<type>?<field>=<live>&initial=<state>&origin=trash` before the write, an entry with an empty
required field comes back in the state `initial` and the answer names the gaps (see **Required fields of live content**).
A choice that comes back as another one, such as a workflow state the site no longer has, for which `workflow.guard?origin=trash`
writes the initial one, stands in `_replaced: [{ locale, path, value, written }]` of the answer.
A restored locale is not confirmed as up to date: `content.dropTrash` puts back the change stamps the locale held when it
was trashed, so a translation that was out of date is out of date again, and the default locale's change time is the one
it had before. A locale whose every text was emptied goes into the trash and comes back like any other. One that 6.x stored
and 7.0 never saved comes back with the time 0, so that it exists again although its empty texts are `null`.
`content.selectTrash:<type>` (body `ids`, up to 200; the translation entries of each deleted document come along),
`content.selectAllTrash:<type>` and `content.selectExpiredTrash:<type>` put the entries in `result.entries`, and
`content.purgeTrash:<type>` deletes them for good. `revisions.removeTrashed:<type>` between selection and purge drops
their revisions, so the version history, with the author names it holds, stays exactly as long as the entry.

**Stored content model.** The module records the declared content model of every type in the persistence collection
`content_model`, one row per type (`type`, `format`, `fields` with the content type and `localized` flag of each field,
`locales`, `recordedAt`), and compares it with the declared model at every start; a type may not take that name. The
first start of a database without rows records them and reports nothing. A later start reports what no
acknowledgement covers as a boot warning with `stopsDeploy`, once per start until it is resolved, and writes a row
only when it differs. The start never refuses for these; `kestrel check --db <file>` and `kestrel update` turn them
into errors before a deploy.

| Check | Reported when |
|---|---|
| `model-field-removed` | a stored field is no longer declared and is not in `dropped` or `renames` |
| `model-field-renamed` | one field is removed and one added in the same start, with the same type and `localized` flag |
| `model-localized-changed` | a declared field's `localized` flag differs from the stored one and `dropped` does not name the field |
| `model-locale-removed` | a locale of a stored row is no longer in `locales` and not in `droppedLocales` |
| `model-type-removed` | a stored type is no longer declared and `dropped` does not list it as `true` |
| `model-rename-uncopied` | a `renames` entry whose type has documents while the new field is empty in all of them |
| `model-rename-mismatch` | a `renames` entry whose new field differs from the stored old one in type or `localized` flag |
| `model-format-unknown` | a stored row has a newer `format` than this release knows; that type is not compared |

Retire a field in two releases: the first declares the field that replaces it and a migration copies the values; the
second removes the old field and lists it. The config keys acknowledge the change, by type and field name only:
`renames: { article: { summary: "teaser" } }` says `summary` replaces `teaser` and checks the types match and that the
values were copied, `dropped: { article: ["teaser"] }` gives up the values of a field, or of its previous stored form
when the field is still declared with another `localized` flag, `dropped: { note: true }` gives up a type that is no
longer declared, and `droppedLocales: ["fr"]` a locale. The keys may stay in the config. The module hands the columns
of what was given up to the persistence provider as `retiredFields`, which keeps the values and ends its warning about
them. A field that changes its type between `text` and `json`, or between `number` and `boolean`, while values are
stored fails the start; without stored values the change goes through.

Not included: referential integrity (see references-default), URL paths and internal link
rewriting (see site-default), versioning.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-content-default` – module `content/default`: provides `content@1`, `content-locales@1`; requires `persistence@2`; optional `completeness@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `types` | record | yes | – |
| `locales` | array | no | – |
| `defaultLocale` | string | no | – |
| `maxLimit` | integer | no | `200` |
| `defaultLimit` | integer | no | – |
| `rejectNullRequired` | boolean | no | `true` |
| `indexes` | record | no | `{}` |
| `liveWhen` | record | no | `{}` |
| `trashRetentionDays` | integer | no | – |
| `trashRecordsActor` | boolean | no | `false` |
| `unfilteredPipelines` | record | no | `{}` |
| `renames` | record | no | `{}` |
| `dropped` | record | no | `{}` |
| `droppedLocales` | array | no | `[]` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `content.validate:<arg>` | Validate a <arg> payload | – | – | { locale?: "de" \| "en" } ?locale: "de" \| "en" | – | 400 validation failed; or, by `details.reason`, the request sends a field its caller must not change (`kept-field`, named in `details.fields`), a required one of these is empty (`kept-required`) or refused (`kept-invalid`) | – | yes |
| `content.create:<arg>` | Create a <arg> | – | `result`, `payload?`, `corrections?` | { locale?: "de" \| "en" } ?locale: "de" \| "en" | { id: string, createdAt: number, updatedAt: number, _locales?: object, _translations?: object, _corrected?: object, … } | 400 validation failed; or, by `details.reason`, the request sends a field its caller must not change (`kept-field`, named in `details.fields`), a required one of these is empty (`kept-required`) or refused (`kept-invalid`); 409 a document with that id already exists | – | yes |
| `content.createWithId:<arg>` | Create a <arg> under params.id, which must be a lower-case UUID; otherwise exactly content.create | `params.id` | `result`, `payload?`, `corrections?` | { locale?: "de" \| "en" } ?locale: "de" \| "en" | { id: string, createdAt: number, updatedAt: number, _locales?: object, _translations?: object, _corrected?: object, … } | 400 validation failed, or params.id is not a lower-case UUID; or, by `details.reason`, the request sends a field its caller must not change (`kept-field`, named in `details.fields`), a required one of these is empty (`kept-required`) or refused (`kept-invalid`); 409 the id is taken (`details.reason` `exists`) | – | yes |
| `content.planImport:<arg>` | Compare a <arg> to import with the stored document of params.id, else with the one holding the same value in a unique field, and write the verdict to importCheck, and to importLoss what the write would delete of the stored one that the site no longer declares; writes nothing else | `params.id`, `unofferedRestore?` | `importCheck`, `importLoss?` | { locale?: "de" \| "en" } ?locale: "de" \| "en" | – | 400 validation failed, an unknown locale, or params.id is not a lower-case UUID; or, by `details.reason`, the request sends a field its caller must not change (`kept-field`, named in `details.fields`), a required one of these is empty (`kept-required`) or refused (`kept-invalid`) | – | yes |
| `content.set:<arg>` | Replace the <arg> document | – | `result`, `payload?`, `corrections?` | { locale?: "de" \| "en" } ?locale: "de" \| "en", expectedUpdatedAt: integer, dropUndeclared: integer | { id: string, createdAt: number, updatedAt: number, _locales?: object, _translations?: object, _corrected?: object, _droppedUndeclared?: integer, … } | 400 validation failed; or, by `details.reason`, the request sends a field its caller must not change (`kept-field`, named in `details.fields`), a required one of these is empty (`kept-required`) or refused (`kept-invalid`), or the write would delete content in one that the site no longer declares (`kept-undeclared`); 409 expectedUpdatedAt is stale (details.reason "stale", details.updatedAt); or the write would delete parts of the stored document that the site no longer declares, which `dropUndeclared` with that number allows (`details.reason` `undeclared`, with `places`, `total` and, for the blocks that visitors then see, `unhidden`) | – | yes |
| `content.get:<arg>` | One <arg> document | `params.id` | `result` | ?locale: "de" \| "en" | { id: string, createdAt: number, updatedAt: number, _locales?: object, _translations?: object, … } | 400 unknown locale; 404 not found | – | yes |
| `content.list:<arg>` | List <arg> | – | `result` | ?locale: "de" \| "en", limit: integer, offset: integer, sort: string | { items: object[], total: number, … } | 400 invalid limit, offset, sort or locale | – | yes |
| `content.update:<arg>` | Update a <arg> | `params.id` | `result`, `payload?`, `corrections?` | { locale?: "de" \| "en" } ?locale: "de" \| "en", expectedUpdatedAt: integer, dropUndeclared: integer | { id: string, createdAt: number, updatedAt: number, _locales?: object, _translations?: object, _corrected?: object, _droppedUndeclared?: integer, … } | 400 validation failed; or, by `details.reason`, the request sends a field its caller must not change (`kept-field`, named in `details.fields`), a required one of these is empty (`kept-required`) or refused (`kept-invalid`), or the write would delete content in one that the site no longer declares (`kept-undeclared`); 404 not found; 409 expectedUpdatedAt is stale (details.reason "stale", details.updatedAt); or the write would delete parts of the stored document that the site no longer declares, which `dropUndeclared` with that number allows (`details.reason` `undeclared`, with `places`, `total` and, for the blocks that visitors then see, `unhidden`) | – | yes |
| `content.remove:<arg>` | Delete a <arg> | `params.id` | `result` | – | { ok: boolean, … } | 400 missing id | – | yes |
| `content.describeModel` | The content model: locales, default locale and every type with its fields | – | `result` | – | { locales?: string[], defaultLocale?: string, types: object, … } | – | – | yes |
| `content.translationState:<arg>` | Where each locale of a <arg> stands against the default locale: whether the document has it, whether anything was stored in it, when its content last changed, the default-locale state it was saved on, and whether it is stale | `params.id` | `result` | – | { id: string, source: string, sourceChangedAt: number \| null, locales: object, … } | 404 not found | – | yes |
| `content.translationStates:<arg>` | The translation state of each of up to 200 <arg> ids; an id that does not exist is left out | – | `result` | ?ids: string | object[] | 400 missing ids or more than 200 ids | – | yes |
| `content.markTranslationCurrent:<arg>` | State that one translation of a <arg> (locale from the route or ?locale=) is up to date with the default locale; the content and the document's updatedAt stay as they are. Answers the new state. A stored updatedAt other than expectedUpdatedAt answers 409 | `params.id` | `result` | ?locale: "de" \| "en", expectedUpdatedAt: integer | { id: string, source: string, sourceChangedAt: number \| null, locales: object, … } | 400 unknown locale, the default locale, or missing id; 404 document or translation not found; 409 the stored updatedAt differs from expectedUpdatedAt | – | yes |
| `content.trash:<arg>` | Keep the stored <arg> document of params.id, every locale of it, in the trash; the document stays until a step removes it | `params.id`, `identity?` | – | – | – | 400 missing id; 404 not found | – | yes |
| `content.trashTranslation:<arg>` | Keep one locale of the stored <arg> document of params.id in the trash; a locale that holds nothing keeps nothing | `params.id`, `params.locale?`, `identity?` | – | ?locale: "de" \| "en" | – | 400 missing id or locale, or an unknown locale; 404 not found | – | yes |
| `content.listTrash:<arg>` | One page of the <arg> trash, newest first: a deleted document, with the entries of its other locales, or a translation removed from a document | – | `result` | ?limit: integer, offset: integer | { items: object[], total: number, recordsActor: boolean, notice?: object, … } | 400 invalid limit or offset | – | yes |
| `content.loadTrash:<arg>` | Put the trash entry of params.entry into the body and set params.id to its document, so the steps behind it write it back like a save; the entry stays until content.dropTrash. params.entry names it by its id, or a deleted document as <document id>@<updatedAt>, the version it was deleted in, and holds the id of the entry from here on. A value that cannot come back, because the site has no place for it, another entry holds it where only one may or its field takes another kind, stays out and goes to restoreOmissions | `params.entry` | `params.entry`, `params.id`, `body`, `payload`, `keptFields?`, `unofferedRestore?`, `undeclaredRestore?`, `restoreOmissions?` | – | – | 400 missing entry; 404 no such entry of this type and kind; 409 the entry is a translation into a language the site no longer has (`details.reason` `language-removed`) | – | yes |
| `content.requireRestorable:<arg>` | Refuse to write back the entry of params.entry when importCheck names a conflict (a taken or reserved public path, a value that must be unique), for a deleted document when it exists again, or when restoreOmissions names a value that cannot come back, unless the request names exactly these in omitFields, which takes them out of the body; with the argument liveField and live, also a document, or a translation of a document, whose liveField holds live, and with always every document and translation, unless the request carries confirmed; with initial it says which entry comes back in that state, because a required field is empty, and with address, the slug field, also because a language would stand live under it without its texts | `params.entry`, `importCheck?`, `restoreOmissions?` | `body?`, `payload?` | ?confirmed: boolean, omitFields: string | – | 400 missing entry, or a part that cannot come back in a field the caller may not see (`details.reason` `kept-undeclared`, `kept-invalid`); 404 no such <arg> entry; 409 details.reason names why: path, unique, exists, confirm, or the first `reason` of `details.omit` (no-field, value-mismatch, value-taken, markup-too-deep, frames-too-complex, formatting-too-complex), which lists the parts that cannot come back; with confirm, `details.gaps` lists the empty required fields and `details.written` the state the entry comes back in instead of the live one | – | yes |
| `content.dropTrash:<arg>` | Remove the <arg> entry of params.entry once it is written back, and put back the translation state the locale had when it was trashed and what the entry held in fields the site does not declare; the entries of a restored document's other locales stay as translations to restore, and detachedTranslations names them, result._translationsInTrash with when they expire | `params.entry`, `incompleteRestore?`, `unofferedRestore?`, `undeclaredRestore?`, `restoreOmissions?`, `result?` | `detachedTranslations`, `result._incomplete?`, `result._unoffered?`, `result._replaced?`, `result._undeclared?`, `result._translationsInTrash?` | ?omitFields: string | { _translationsInTrash?: object[], _incomplete?: object, _unoffered?: object, _replaced?: object[], _undeclared?: object, … } | 400 missing entry, or a part that cannot come back in a field the caller may not see (`details.reason` `kept-undeclared`, `kept-invalid`); 404 no such entry; 409 the entry holds a value that cannot come back: the first `reason` of `details.omit` (no-field, value-mismatch, value-taken, markup-too-deep, frames-too-complex, formatting-too-complex), which lists the parts that cannot come back | – | yes |
| `content.anonymizeTrashActor` | Clear the recorded deleter of every trash entry that names the user in `params.id` or the event payload's `id`; the entries stay | `params.id`, `payload` | `result` | – | { entries: number, … } | 400 no user id, or the module has no trash | – | yes |
| `content.selectTrash:<arg>` | Select the <arg> trash entries of body.ids, and those of the other locales of each deleted document among them, into result.entries for content.purgeTrash, reporting the unknown ids in result.skipped | – | `result` | { ids: string[], breakReferences?: object } | { entries: object[], skipped: object[], … } | 400 body.ids must list 1 to 200 entry ids | – | yes |
| `content.selectAllTrash:<arg>` | Select every <arg> trash entry into result.entries for content.purgeTrash | – | `result` | – | { entries: object[], skipped: object[], … } | – | – | yes |
| `content.selectExpiredTrash:<arg>` | Select the <arg> trash entries whose trashRetentionDays have run out into result.entries for content.purgeTrash | – | `result` | – | { entries: object[], skipped: object[], … } | – | – | yes |
| `content.purgeTrash:<arg>` | Delete the <arg> entries a select step put in result.entries for good, and answer their ids in result.ids | `result` | `result` | – | { ids: string[], skipped: object[], … } | 400 no selection before it | – | yes |
| `content.dropUndeclared:<arg>` | Leave out of the <arg> result, one document or each item of a list, what the schemas of its json fields no longer declare: blocks of a type that is gone, and members taken out of a block, a row or a slot. For what visitors read, never for a read somebody edits from: a save would delete what it left out | `result` | `result` | – | { … } | 404 a value of the document is too large to look for such parts (`details.reason` `value-too-large`, with `type`, `id` and `field`); a list goes without the document | – | yes |
| `content.expect:<arg>` | Refuse the run unless the stored <arg> still has the updatedAt the caller read; writes nothing | `params.id` | – | ?expectedUpdatedAt (required): integer | – | 400 missing id, or missing expectedUpdatedAt; 404 not found; 409 expectedUpdatedAt is stale (details.reason "stale", details.updatedAt) | – | yes |
| `content.complete:<arg>` | Refuse a write of <arg> after which a document stands live with an empty required field, its own or one inside a field; a draft and a document taken offline pass | `params.id?`, `params.locale?`, `payload` | `payload?`, `incompleteRestore?` | ?locale: "de" \| "en" | – | 400 a required field of a live document is empty (`details.reason` `incomplete`, the places in `details.gaps`), a text in HTML that a rule of its field cannot read (`details.reason` `markup-too-deep`, `frames-too-complex`, `formatting-too-complex`), a `json` field with more than 512 lists and objects inside each other (`value-too-deep`), or an unknown locale | – | yes |
| `content.planComplete:<arg>` | Judge a <arg> to import as content.complete with origin=import will, over the document importCheck names, and write the empty required fields of what would stand live to importGaps, with what becomes of the entry: it is written in the initial state, or not at all | `params.locale?`, `payload`, `importCheck`, `importedDocument?` | `importGaps?` | ?locale: "de" \| "en" | – | 400 unknown locale | – | yes |
| `content.translationRefusals:<arg>` | With ?locale=, start result.translation: what the pipeline ?deletedBy names refuses the removal of that <arg> translation for | `params.id?`, `payload.locale?`, `result?` | `result.translation?` | ?locale: string | { translation?: object, … } | 400 unknown locale | – | yes |
| `content.removeTranslation:<arg>` | Remove one translation of a <arg> (locale from the route or ?locale=); the document stays in its other locales | `params.id` | `result` | ?locale: "de" \| "en", expectedUpdatedAt: integer | { id: string, createdAt: number, updatedAt: number, _locales?: object, _translations?: object, … } | 400 unknown or missing locale; 404 document or translation not found; 409 last translation – remove the document; or expectedUpdatedAt is stale (details.reason "stale", details.updatedAt) | – | yes |

Used by 22 of 151 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Reasons

`CONTENT_REASONS` lists the values that stand in `details.reason` and as the `reason` of a refused delete. A value is never renamed, a minor release may add some,
and a client treats one it does not know as `unknown`. A `TRANSIENT` failure of the storage behind the module carries the
storage reason in `details.reason`, which is none of these.

| Reason | Situation |
|---|---|
| `exists` | a document with this id is stored |
| `stale` | the document was changed since it was read |
| `unique` | another entry holds a value that must be unique |
| `path` | the public path of an entry to restore is taken or reserved |
| `conflict` | an entry to restore is refused without a more precise reason |
| `confirm` | an entry to restore comes back live, which the request has to confirm |
| `incomplete` | a required field would hold nothing in a document that stands live |
| `undeclared` | the write would delete parts of the stored document that the site no longer declares, and its request does not agree to that number |
| `lastTranslation` | the translation to remove is the only one of its document |
| `language-removed` | an entry to restore is a translation into a language the site no longer has |
| `value-too-deep` | more than 512 lists and objects stand inside each other in a field |
| `value-too-large` | a field is too large to look for parts the site no longer declares, so the entry is not given out |
| `invalid-filter-value` | a filter value does not parse for its field |
| `unsupported-filter-operator` | a field does not take the filter operator |
| `conflicting-filter-operators` | one field is filtered by two operators |
| `kept-field` | the request sends a field it must not change |
| `kept-required` | a required field the request must not change is empty |
| `kept-invalid` | a stored value of a field the request must not change is refused |
| `kept-undeclared` | the write would delete content the site no longer declares in a field the request must not change |
| `no-field` | the entry holds a value of a field the site no longer has a place for |
| `value-mismatch` | the entry holds a value its field does not take, such as one of another kind |
| `value-taken` | the entry holds a value of a field the site no longer declares that had to be unique, and another entry holds the same by now |
| `markup-too-deep` | a text or a file has more elements inside each other than are read |
| `frames-too-complex` | the texts of a field have more iframe elements, and pieces of text in them, than are read |
| `formatting-too-complex` | the texts of a field have formatting, such as bold or a link, around more paragraphs and other blocks than are read |
| `unknown` | the failure names no reason of this list |

## Instance state
The module keeps nothing but instance state in `content_model`: every row comes from other stored data, the
configuration or the build, and is written again after a start on an earlier state. `CONTENT_INSTANCE_STATE` names the
table with what is in it. The definition of the module declares the same list, so the rollback of an update discards
such rows without a question.
