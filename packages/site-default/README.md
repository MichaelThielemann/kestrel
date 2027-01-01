# site/default
`site@1` on top of `content@1`: the website vocabulary that `content@1` deliberately does not carry.
`resolve` maps a site path from a `*path` route – `/`, `/<slug>`, `/<lang>`, `/<lang>/<slug>`; the
default locale has no prefix unless `?prefixPrimary=true` – onto one document by its slug field,
`pathOf` is the inverse, `resolveLinks` rewrites internal references (`kestrel:<type>:<id>` in
strings and richtext, `{ type: "internal", collection, id }` objects) to public paths in the
document's locale; targets not served there become `href="#" data-kestrel-broken="…"` / `broken: true`,
and `_links` maps every referenced id to its path. A locale is found only by its own slug there: a
locale without a slug of its own is never served, and never under another locale's slug (404), and a
linked page without a slug of its own in the link's locale is broken there. A locale that is not
published itself stays unserved and is never replaced by another locale's content (404). A served locale holds its own
values, an empty field stays `null`. With `?fallback=true` an empty field of a served locale other than the slug is filled from the default
locale only when the default locale's own values pass the filter too; with no such default the field
stays empty. `_translations` lists only the locales that pass the filter themselves, and among them only
those the document exists in, where a required text may be empty: a locale published with its own slug in which no
title was ever entered is served without one, or with `?fallback=true` with the title of the default locale (`_locales.title`
names it), and reports `_translations[locale]: true`. Whether a path is served is the answer of `site.resolve`, never
`_translations`, and neither says that a text is missing; a model that must not publish such a locale sets `completeWhen` in `content-default`,
which refuses the save, or keeps `requireTranslatedFields` on the route of a routed site (the default, see below). Every `site@1`
implementation must follow this rule; the shared contract suite
(`@michaelthielemann/kestrel-contracts/site.contract.test`) tests it.
Cost: with `?fallback=true` and N locales configured, resolving a non-default locale reads up to two
`content.get` calls (the requested locale's own values, the merged fallback read) and up to N+2
`content.list` calls (the slug lookup, a filter check each for the requested and the default locale,
one per remaining locale to narrow `_translations`). Every locale's filter membership is decided fresh at read time, on the store itself,
never cached or reused across these calls; that correctness is preferred over the read count.
Steps: `site.resolve:<t>?home=home&status=published` (`NOT_FOUND` otherwise) and
`site.resolveLinks:<t>?…` with the same arguments. With config `{}` every type resolves as described
above and the module stores nothing.
`site.omitHiddenBlocks:<t>?field=body[,<field>…]` leaves every block marked `hidden: true` out of the named `json`
fields of the result, with its subtree, using `omitHiddenBlocks` from `@michaelthielemann/kestrel-contracts/helpers/blocks`;
it reads one document or each item of a `{ items }` list and changes nothing else. `field` is its only argument, given once; an
unknown key, type or field, a repeated `field` and a field that is not `json` fail the boot, and so does the step when it runs after
`site.resolveLinks` in a pipeline. `content.dropUndeclared` of `content-default` has to stand between the two, since it can
take the mark `hidden` off a block, and the boot refuses every other order. It needs no `routes`. Put it in public reads only, never in a read an editor saves
from; hidden means not delivered, not confidential (see `docs/contracts.md`).
Not included: rendering, redirects (see delivery-static, redirects-default).

## Routed mode

`routes` makes `site/default` the owner of every public path of the listed types:

```ts
{
  routes: { pages: { home: "home", liveWhen: { status: "published" } } },
  prefixPrimary: false,              // the form of stored paths, _paths and moves
  reservedPaths: ["/api", "/admin"], // no routed document may take these paths or anything below them
}
```

A route has `slugField` (default `slug`), `home` (the top-level slug served at the locale's root;
default none, so a route without it, such as a mounted collection, has no home and a document slugged
`home` keeps its own path; a call naming a `home` the route does not have throws), `liveWhen` (the filter a document must pass with its own values in a locale to be
reachable there; default `{}`), `labelField` (default `title`, names documents in `details.conflicts` and the preview),
`parentField` (see below) and `requireTranslatedFields` (default `true`, see below). Routed mode needs a `persistence@2` and an `events@1` provider; setup fails
without them. `maxDepth` (default 16) bounds a parent chain, `maxCascade` (default 1000) the rows one
save may change. The in-memory table answers requests. Several processes can serve one database
(`allowConcurrentProcesses: true` in `persistence-sqlite`): each of them then reads what the others
stored before `resolve`, `resolveLinks` or a save answers, and `delivery-static` removes no file of a
page by a path that another process has changed meanwhile. `pathOf` and the preview answer from the
table as it was last brought up to date. While the stored paths are being replaced, `resolve` and
`resolveLinks` answer from the paths they have, and `delivery-static` renders nothing: a publish
answers `TRANSIENT`, and the page stays marked and is rendered once the paths are stored. A process
that stopped while it replaced them keeps that state until a start or a rebuild of another one takes
over, see above. This holds since 7.0.0: in
6.0.0 to 6.1.0 such a process answered with old paths, and a publish by it could remove the files of
a renamed page.

**Subpages.** With `parentField` (a non-localized `ref` to the same type, only on the type named by
`mountTarget`, default `pages`) a document's path is its parent's path plus its own slug:
`/ueber-uns/team`, `/en/about-us/team`. The slug is unique only where the whole path collides, so
`/ueber-uns/team` and `/projekte/team` both save; a routed type with parents must not have a `unique`
slug field, and setup fails if it does. Every segment of a path comes from a slug of the path's own
locale: in a locale where a page has no slug of its own, neither it nor anything below it has a path
there. Publishing a document in a locale where a page above it (its parent chain or its mount page) has
no slug is a field error on the parent field (the slug field for a mounted document) naming the type of
that page; clearing a page's slug or removing its translation while documents below it are published in that
locale is a field error naming their type and locale, and so is moving a mounted collection to a page without a slug in
a locale where its documents are published. A parent that is the page itself or one of its subpages, a chain deeper
than `maxDepth`, a missing parent and the home page as a parent or with a parent are field errors on
the parent field, and a page with subpages or a mounted collection cannot take the home slug (field errors
on the slug field). Deleting a page that still has subpages is refused until the request agrees, see
**Deleting a page others hang on**. Renaming or
re-parenting a page moves every subpage in every locale; a subpage whose new path is taken rejects the
whole save and names both documents (`details.conflicts[].moving`).

**Trees that already break a rule.** Lowering `maxDepth`, or writing documents past `site.indexPath`, can leave
stored pages that break these rules. They are served as stored and can be saved: a save is refused only when it
newly gives a page the home slug, newly puts a page below the home page or gives the home page a parent, newly
assigns a collection to the home page, or leaves a page deeper than it was with itself or a subpage beyond
`maxDepth`. So such a tree is repaired one save at a time, in any order. A new page, one restored from the trash
included, has no earlier place and must keep every rule. A page as its own parent and a cycle
are refused on every save. A home page
that has a parent and is moved to the top level can go from one invalid state into another, such as a home page
with subpages, and stays repairable.

**Mounted collections.** A routed type with `mount: true` lives under a page of the `mountTarget` type:
`mounts: { type: "settings", field: "mounts" }` names the single type and field holding the assignment
(`{ posts: "<page id>" }`; `null` or absent means the top level, where the collection shares the path
space with the pages). A post then reaches `/blog/hallo` and `/en/news/hallo`. Every pipeline that
writes that single type ends its atomic group with `site.indexMounts`, followed by
`site.announcePaths`, or boot fails:

```ts
{ atomic: ["content.set:settings", "site.indexMounts"] }, "site.announcePaths"
```

`site.indexMounts` rejects an unknown collection (`notMountable`), a value that is no page id
(`mountNotAPageId`), a missing page (`mountTargetMissing`), the home page (`homeHoldsMount`) and one page for two
collections (`mountTaken`), each as `VALIDATION` on the mounts field with the `reason` code and no document id or
title in the message, and a change whose documents would collide
(`CONFLICT` naming both); otherwise it moves every document of each collection whose page changed.
Renaming the mount page moves every mounted document; removing it is refused until the request agrees, see
**Deleting a page others hang on**. The mount page follows the same independent reachability as a parent. On a routed
collection's own resolve pipeline, `site.route:<t>` before `site.resolve:<t>` ends the run with
`{ route: { type } }` when the path belongs to a reachable document of another routed type, so the
caller can fetch it from that collection's pipeline.

**Independent reachability.** Every page is reachable on its own: live in the locale and its path
valid. A page that is not published in a locale answers 404 there, but its subpages keep their paths,
also under a page that was never published, and unpublishing or republishing it moves only that page.
One deliberate consequence: the slug of an unpublished parent appears as a segment of its published
subpages' paths. No other field of the parent is served: links to it are broken, it has no output, and
a caller only learns its id through fields the caller is granted. `site.previewPath` reports such a
parent as `exposesParentSlug`. A subpage is placed structurally: its path is valid when it holds a slug
of its own in the locale and every page above it holds its path there, whatever those pages'
publication. Publishing or unpublishing a page moves only that page, never its subpages.

**Deleting a page others hang on.** Every document below a page, and every entry of a collection mounted on it or on
a page below it, gets its address from it. `site.indexPath` refuses such a delete with `CONFLICT` and
`details: { reason: "addressesLost", consent: "breakAddresses", total, children, mounted }`, until the request carries
`?breakAddresses=<n>` with `n` at least `total`, the number of documents that have an address and lose it. It also refuses a page
with subpages or a mounted collection where `total` is 0. With the consent the delete withdraws all of these addresses in
its own transaction and announces each with `to: null`. A delete that would move more than `maxCascade` paths is refused
whatever it agrees to; `site.refusals` names it ahead as `cascadeTooLarge`, without `consent`. Give some of the
documents another parent or mount page first, or raise `maxCascade`.

The documents keep the parent, and the collection its mount page, although it is not stored. They have no address in any
locale, and they can be saved, published, translated and deleted as before; a save that chooses the missing page, or a page below
it, as a new parent is refused with `parentMissing`, and a mount assignment is refused with `mountTargetMissing` only when it is
new. `site.readTree` names the page that is not stored as `missingAbove: { type, id }` on every page below it, `site.attachPaths` without `?reachable` as
`_missingAbove`, and `site.previewPath` answers the reason `parentMissing`. Another parent or mount page gives the documents an
address again, and so does the return of the page: brought back from the trash it takes its address, and theirs with it,
unless another document holds one by now, which refuses the restore and names the address. A rebuild gives the same paths as the delete.

**One path, one document.** The public path is unique per locale across every routed type; the slug
alone need not be. A document's path in a locale comes from its own slug there; a document without one
claims nothing in that locale. Two claims on one path conflict whatever either document's status, so
drafts block each other. A path equal to or below a `reservedPaths` entry, or starting
with a locale code, is a slug field error. A `unique` slug field is not needed and logs a warning at
setup, because it rejects the same slug without naming the occupant.

**Resolving.** `resolve` looks the path up in an in-memory table: the strong holder when it passes the
call's filter (an empty filter always does), otherwise nothing. The answer is then read as described above and gains `_paths`: every locale's
reachable path, `null` where the document is not reachable. `pathOf` answers `null` for a document whose
claim is not serving, and `resolveLinks` marks such a target as broken. A call naming a `slugField` or
`home` other than the route's throws.

**Writing.** Every write to a routed type goes through the index, inside the write's atomic group:

```ts
{ atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths", "events.emit:page.updated"
```

`site.indexPath:<t>` is the last step of the group. It recomputes the saved document and every document
whose path depends on it, rejects a taken or reserved path (`CONFLICT` with `details.conflicts` naming
path, locale, occupant type, id and title, or `VALIDATION` with `details.fields`; the message and the field errors
never print a document title, so a caller that may not read the occupant can pass them on). Each field error of a
path that cannot be claimed carries, next to `field` and `message`, the code `reason` (`taken`, `reserved` or
`locale`), the `path` and `locale` it concerns, and the value its message names: `segment`, the locale code that
starts the path, for `locale`, and `reservedPath`, the reserved path it lies under, for `reserved`. A caller whose field
grant leaves out the slug or a field the refusal names gets `VALIDATION` with `details.reason` `kept-invalid` and no path
instead; the log names both. Where the grant leaves out only the parent, a path that cannot be claimed keeps its `reason`
and loses every address: `path`, `segment`, `reservedPath` and `paths` name none, and the check of an import
answers `path: null` beside the reason. Where the grant leaves out a field of `liveWhen`, the words of a refusal do not say
that the page is or would be live; field and reason stay. Every other `VALIDATION`
field error of a save carries a `reason` too, with the values its message names (document ids or collection names, never titles):

| `reason` | Field | Extra members |
|---|---|---|
| `ownParent` | parent | – |
| `parentMissing` | parent | `parent: { type, id }` |
| `homeHasNoChildren` | parent | `parent: { type, id }`, the home page |
| `homeHasNoParent` | parent | – |
| `homeHasSubpages` | slug | `count`, the pages directly below the one that would become the home page |
| `cycle` | parent | `parent: { type, id }`, the page that lies below this one |
| `tooDeep` | parent | `maxDepth`, and `count`, the pages below the saved one that would be too deep (`0` when only the saved page would be) |
| `parentWithoutSlug` | parent, else slug | `locale`, `ancestor: { type, id }` of the nearest page above without a slug in that locale (absent when none is found) |
| `publishedBelowLosePath` | parent or slug, or the mounts field | `affected: [{ type, locale }]` |
| `cascadeTooLarge` | slug, parent or the status field | `cost`, `maxCascade` |
| `ownSlugMissing` | slug | `locale` |
| `translationIncomplete` | slug | `locale` |
| `notMountable` | mounts field | `collection` |
| `mountNotAPageId` | mounts field | `collection` |
| `mountTargetMissing` | mounts field | `collection` |
| `homeHoldsMount` | mounts field, or slug for the page that would become the home page | `collection` |
| `mountTaken` | mounts field | `collections: [first, second]`, the two collections assigned to one page |

It writes the changed rows and records
the run's moves. It also rejects, with `VALIDATION` on the slug field, a save that leaves the written
locale (`params.locale`, else `payload.locale`, else the default locale) passing `liveWhen` with a
translation there but no slug of its own: a translation cannot be published without its own slug. A
locale the save did not write is not checked, so a translation stored that way before keeps no path
and does not block edits of the other locales. With the route option `requireTranslatedFields` (default `true`) it likewise rejects, with `VALIDATION` on the slug
field, a save that leaves a locale other than the default locale passing `liveWhen` with a slug of its own while a required
localized field, such as the title, is empty there, or while nothing was ever saved in it: the page would be public with the
texts of another language or without a title. `details.fields` holds one field error on the slug field
for every locale concerned, with its `locale` and a message of its own. Beside it, the refusal carries
`details.reason` `incomplete` with `locale`, `gaps` and `total` in the shape of the `content.complete` refusal (`Incomplete` of
`kestrel-contracts/helpers/completeness`): for every locale concerned, the required localized fields that are empty, and a `hint`. In a
type that requires no localized field, a locale that was saved is asked for none; for one that never was, `details.reason` is `translationFieldsEmpty`, without `gaps`, and the message names its empty fields.
A locale that was live and has no localized field left counts as a removed translation, whether `content.removeTranslation` or a
save emptied it: `details.reason` and the field error are `translationIncomplete`, there are no `gaps`, and the `hint` is to keep or
fill in the texts, since with address and state shared the document cannot be live without them unless the route sets
`requireTranslatedFields: false`. The message and the hint offer removing the slug only where the slug field is localized. The remedy is to add the missing
fields or to remove the slug in that locale. The check covers the written locale and every locale
that the save turns live (a status field that is not localized turns every locale live at once). The
default locale is never checked, and a row stored in that state before keeps working: saving another locale
of the document is not blocked by it. With `requireTranslatedFields: false` the save is accepted and the locale
is served with the default locale's title as described above; the check adds one `content.get` per
checked locale to a save and changes nothing else, and it does not change the stored paths. A rejection rolls the whole group back. `site.announcePaths` runs right after the
group: it brings the in-memory table up to the committed rows, those of other processes included, and raises `site.pathsMoved` with
`{ moves: [{ type, id, locale, from, to, seq }] }`, one entry per document and locale whose reachable
path changed (`null` for none). `seq` increases with every run. The announce never fails the run; what
it could not finish, `site.resumePaths` (on a cron, every minute) finishes, so the table lags by at most
one interval after a failure. Boot fails when a pipeline writes a routed type without this wiring, or
reads it with a `home` or `slugField` the route does not have.

A pipeline that restores entries of the trash of a routed type runs `content.complete:<t>?…&origin=trash&address=<slugField>`
before the write, unless the route sets `requireTranslatedFields: false`. Without it `site.indexPath` refuses a published
document whose locales share slug and state at every attempt, until it is deleted for good; boot warns
(`restore-without-address`). A model with one locale needs no such step.

**Resolve steps carry the route's filter.** `site.resolve:<t>` on a routed type with a `liveWhen` must name every
field of it as an argument, with the value the route publishes: `liveWhen: { status: "published" }` needs
`site.resolve:pages?home=home&status=published`. A `liveWhen` of `{ eq: v }`, `{ ne: v }` or `{ in: [...] }` is
checked against the value the argument names; an argument holds one value, so a step on `{ in: [...] }` serves
the one value it names. Any other condition, and `null`, cannot be written as an argument: only the field must be named, and
the route's own `liveWhen` decides which documents the step serves for it. Without the filter the step would
resolve a path to documents the route does not publish, and boot fails naming the pipeline and the argument. A resolve step that follows `authn.requireUser` in its pipeline
is a signed-in preview and may stay unfiltered; `authn.identifyUser` does not exempt it.

A filtered step also serves a routed document only while the route's own `liveWhen` holds for it, whatever
value the filter names.

`site.resolveLinks:<t>` links a routed target by the route of the target's own type, so the filter names no
field of `<t>`. A step with no filter argument links every valid path, drafts included; boot fails for such a step
when any route has a `liveWhen`, unless it follows `authn.requireUser`. With a filter (`status=published`) a
target is linked only while it passes the filter's fields that its own type declares, and a routed target also
only while its own route publishes it. A type that declares none of the filter's fields is not restricted by it.

**What a delete would refuse.** `site.indexPath` refuses to remove a document that has child pages or a
mounted collection until the request agrees. `site.refusals:<t>?deletedBy=<pipeline>` answers the same without removing: placed after
`references.referrers:<t>?deletedBy=<pipeline>` or `referrersMany`, it adds to `result.refusals` one
`{ reason: "child", step: "site.indexPath:<t>", type: <t>, id, consent: "breakAddresses" }` per child and one
`{ reason: "mount", step: "site.indexPath:<t>", type, collection, consent: "breakAddresses" }` per mounted collection, where `type` is the single
type that stores the mount assignment. `result.losingAddress` is the number the delete needs in `breakAddresses`, one number, or one per id after `referrersMany`. It adds nothing when that pipeline does not run `site.indexPath:<t>`, and
leaves a result without `refusals` as it is. Boot fails without `deletedBy` and for a pipeline name that does not
exist. A step that writes the whole `result` and names, as `?deletedBy=`, a pipeline that runs `site.indexPath:<t>` for a
type with child pages or mounts needs `site.refusals:<t>` with the
same `deletedBy` after it; without it the `refusals` of that answer leave out children and mounts, and boot warns
(`referrers-without-path-refusals`).

```ts
["references.referrersMany:pages?deletedBy=deletePage", "site.refusals:pages?deletedBy=deletePage"]
```

**What removing a translation would refuse.** `site.translationRefusals:<t>?deletedBy=<pipeline>` follows
`content.translationRefusals` and adds to `result.translation.refusals` what `site.indexPath` of `<pipeline>` would
refuse once the translation is gone, computed without removing it:

- `publishedBelowLosePath`: published pages or mounted entries would lose their address. One refusal per type and
  locale, `{ reason, step, type, locale, count, ids }`; `count` is the total and `ids` a sample, the first
  `DELETE_REFUSAL_IDS` (5) in the order of their current paths.
- `ownSlugMissing`: the default-locale translation would stay published without a slug, `{ reason, step, type, id, locale }`.
- `translationIncomplete`: the translation of another locale would stay published under its slug without its required
  translated fields, `{ reason, step, type, id, locale }`; only with `requireTranslatedFields`.

- `ownParent`, `parentMissing`, `cycle`: the parent the document
  is stored with is one `site.indexPath` no longer accepts, `{ reason, step, type, id, locale }`.
- `taken`, `reserved`, `locale`: a path of the document or of one below it cannot be used. One refusal per reason,
  type and locale with `count` and `ids`, as for `publishedBelowLosePath`.

`maxCascade` is left to the delete of a translation. Boot warns (`translation-refusals-without-paths`)
for a started answer that lacks this step while the delete pipeline runs `site.indexPath:<t>` for a routed type.

`site.readTree:<t>` lists every document of the mount target type with its parent, label, valid
paths and per-locale `live` state. `site.attachPaths:<t>?reachable` adds `_paths` to a list or read answer (reachable paths only; without
`?reachable` every valid path, drafts included). `site.previewPath:<t>` answers, for a payload
`{ id?, locale?, slug }`, the path a save would give, whether it would be reachable and the occupant of a
taken path; `shadows` stays empty, since no page serves a path it does not hold with its own slug. `reason`
names only a problem of the path itself (invalid, taken, or a page above without a slug in the locale) and is
`null` for a free, valid path. `reasonDetail` gives the same problem as a code, `{ code, segment?, reservedPath? }`
with `code` one of `taken`, `reserved`, `locale`, `parentWithoutSlug` and `parentMissing` (a page above is not
stored at all) and the values its text names, or `null`
next to a `null` reason; neither names the document that holds the path. `reachable` is `true` only when, in addition, the stored document passes its
route's `liveWhen` in the locale, so it is `false` for a document not saved yet and does not follow a status
the caller has not saved; a form that knows its own status decides from `reason`.
For a caller that sees the entries in part (`authz.keepFields:<t>` in front of either step), an entry has its id in place of a
label the caller does not see. Where it does not see the slug or the parent, the tree holds no path, the preview answers
`path: ""` and says in `reason` and `reasonDetail.code` only what is wrong with the address. Where it does not see a field
of `liveWhen`, `live` is empty and `reachable` is `false`. The preview then carries `notice` with the code `withheld-fields`.
`site.planImport:<t>` computes the same for an entry to import, from the route's slug field, its parent field,
`locale` and the id of the entry it stands for (`importCheck.existingId` when an earlier check found one, else
`params.id`), so the stored document's own path never counts as taken, and writes `{ path, conflict }` to `importCheck.path` (starting a `{ status: "new" }`
verdict when no earlier step wrote one). `conflict` is `{ reason: "taken", id }` for a path another document
holds, `{ reason: "reserved" }` or `{ reason: "locale" }` for an invalid one, and `null` otherwise; a conflict
also sets `importCheck.status` to `conflict` with `reason: "path"` unless it already is one. `path` is `null`
when it cannot be computed yet: no slug, a page above without a slug, or a page above the store does not hold
yet (`parentMissing`). The step writes nothing else.

**Rebuilding.** The table is stored in `site_docs`, `site_paths`, `site_runs` and `site_meta`. Every start
compares it with the content, and computes it again when the routes, the locales, `prefixPrimary`, `reservedPaths`
or a routed slug field changed, and when any routed document's `updatedAt` differs from the stored one (a write that
bypassed the index, such as a migration, a deleted or a new document, a restored backup). A write that bypasses the
index within the same millisecond as that document's last indexed save goes unnoticed until the next rebuild.

The start waits up to one second for this work, which then goes on beside the server and gives requests their turn
about every 10 ms:

- **Nothing changed.** Pages are served and entries are saved from the first request on; the comparison refuses nothing.
- **The configuration changed**, with the same routed types, slug, parent and home fields and locales. The paths from
  before the change stay in use, complete as they were, until every new one is stored, and then the new ones are used all at
  once. Pages, the sitemap, `llms.txt`, the data files and the redirects follow the earlier paths until then, and a publish
  renders at the earlier path and removes nothing. Only then are the moves announced, by the next `site.resumePaths` or
  `site.announcePaths`, so the pages are rendered at their new paths and the redirects recorded. Meanwhile a save or a delete of a routed entry and a change of the
  mounts are refused.
- **No complete paths for this configuration are stored**: the first start, a new locale, a new routed type or another slug,
  parent or home field, the first start after an update from 6.x with changed routes, or a process that ended while it was
  storing paths. The start waits until all are stored, so nothing is served or rendered from half of them.

The refusal is `TRANSIENT` (503, `Retry-After: 5`) with `details: { reason: "site-paths-building", done, total,
retryAfterSeconds }`, in entries, plus `failed: true` between a failed attempt and the next one. The refused run stores
nothing. The step holds the write lock of the store at that moment, so it refuses at once and does not wait. While the
work runs `health()` stays ok and carries a `note` and `progress` with the entries done, and `http.healthPath` and `kestrel
status` show the percentage as `path index`. A failure within the first second of the start fails the start; a later one is
logged with its cause and tried again after 5 s, then after twice as long each time up to 5 min.

A process that stops before the new paths are complete keeps the earlier ones and logs a warning; the next start computes
them from the beginning. A script that starts the site, does its work and stops therefore waits for them. `delivery.publishAll`
of `delivery/static` waits by itself; before other work the script waits until `kestrel.health()` lists no `progress` for
`site/default`. While the start only compares, that `progress` has `checking: true` and no counts, and `http.healthPath` leaves it out.

Several processes on one database take turns: one that stores new paths holds the row `build` of `site_meta`, and
the others go on with the earlier paths, announce nothing and refuse saves with the same reason, without `done` and `total`.
A process whose re-renders have waited over a minute for this says so in the `note` of `health()`, with what to do. A start waits
until the paths are complete. When the process that stores them stops halfway, the next start of any process takes over after 5 s and
completes them, with every move of the first attempt. No running process does that by itself: until then the running ones serve
the earlier paths and refuse saves. So start the stopped one again, restart one of the others, or run a pipeline with `site.planRebuild` and
`site.applyRebuild` in one that runs: `site.planRebuild` takes over as well and stores the paths by the routes of its own process.

A process that stood still meanwhile, such as a suspended one, notices that it lost the row and stops there, but the part it was
about to write, up to 500 rows, is written all the same. It then computes the paths again and stores what differs. It does not when
it had been running before and the other one has different routes, or when it ends right after that part: then single stored addresses can be
those of the stopped attempt. With `allowConcurrentProcesses: true` a takeover is therefore noted in `site_runs`, and all paths are compared with the entries again
beside the requests:

- once, 100 s after the takeover or later, by the next `site.resumePaths` of a process with the stored routes. This needs the cron
  of that step; run every minute, it corrects such an address within about three minutes of the takeover;
- at every start in the 7 days after it. `site.resumePaths` removes the note after them, so without its cron every start compares all
  paths for good.

Such a comparison refuses no requests for pages, but at its end it holds the row `build` for a moment, while it computes the paths of the entries
saved since it began. Saves of routed entries can be refused with 503 and `site-paths-building` in any process then, longer the more
entries there are and the more are saved meanwhile; the same save succeeds shortly after.

The log says why all paths are compared, and names the paths that were corrected. One case remains: a process that stands still for longer than
those 100 s, writes its part after that comparison and then ends, or had been running before with other routes. Its addresses stay until the next
start; a pipeline with `site.planRebuild` and `site.applyRebuild` in a process with the stored routes corrects them at once.

Run processes with the same routes only. Their routes are the same when all of this is:

- `routes`: the types, the order they are listed in, and every option of a route but `requireTranslatedFields`;
- `prefixPrimary`, `reservedPaths`, `mountTarget` and `maxDepth`;
- `locales` and `defaultLocale` of the content model;
- the whole definition of each slug field and parent field in the content model, so `required: true` on a slug field counts.

`mounts`, `maxCascade` and every other field do not count. Every start stores the paths of its own routes, so of two processes with different
ones the last start wins. The other one, such as the earlier release during an update without a stop, still serves the stored paths
but stores none: it refuses with `TRANSIENT` (503, `Retry-After: 60`) and `details: { reason: "site-routes-differ", retryAfterSeconds: 60 }`

- a save or a delete of an entry that has an address in any language, or gets one, also when the save leaves the address alone;
- a settings save that assigns a collection to another page;
- `site.planRebuild` and `site.applyRebuild`.

It still saves and deletes an entry without an address and every entry of a type without a route; the next start of any release computes
the rows of such an entry again. The `note` of `health()` names the state, with cause and fix. Finish the update and save in the
release that stays. After a rollback start the earlier release again: its start stores its own paths, and it saves. A process that
only goes on running keeps refusing until it is restarted. Processes of 6.0.0 to 6.1.0 do not refuse, see
[upgrading.md](../../docs/upgrading.md#site-default-new-paths-are-computed-while-the-server-answers).

At run time a rebuild is a pipeline, whose steps refuse with the same reason while the start is at it:

```ts
["site.planRebuild", { atomic: ["site.applyRebuild"] }, "site.announcePaths"]
```

The plan reads everything outside the group. Up to 1,000 changed paths are stored by the group, in one go. A larger
difference, or any one after a rebuild that stopped halfway, is stored by `site.planRebuild` itself, in small groups like after a change of the configuration, so other requests
get their turn: saves of routed entries are refused with `site-paths-building` until it is stored, the earlier paths stay in
use until then, and a later failure of the pipeline does not take it back. The group recomputes the documents saved since the
plan; after more than 500 of them it stores nothing and refuses with `rebuild-outdated`. A tail already held keeps its holder, an
unheld one goes to its oldest claimant; the answer `{ indexed, conflicts }` lists every document that
lost a path, and such a document cannot be saved with that slug until the holder gives it up. Run it
after migrations, for example on `migrations.applied`.

**Cost.** A save takes the stored paths from the in-memory table, reads inside its group only the rows that
changed since that table was last brought up to date, and recomputes the document and those below it. It
writes only the rows that changed, in bulk calls of up to 500 rows. The group holds the store's write lock, so
public requests wait for it. A save that would change more than `maxCascade` rows is rejected with a
field error before anything is written; raising the limit lets larger sections move in one save, at
the price of every request waiting for that long. A document that comes back from the trash is not held to the limit,
because nothing else gives it and the documents below it their addresses back. The cost of a save grows with the size of the change and
not with the number of stored rows (documents × locales). Only a save that frees a path also recomputes the
documents that have a slug and no path. A process that brought its table up to date more than 3.5 days ago
reads every row again. Measured on SQLite in memory with the default persistence settings:
- a whole save run (content write, index, announce) takes about 1 ms, with 1000 rows (200 pages in 5
  locales) and with 10 000;
- a cascade of exactly `maxCascade` rows (renaming the mount page of 199 posts, 200 documents in
  5 locales): the atomic group takes about 42 ms and the announce afterwards about 8 ms, well inside
  the 5000 ms `scopeTimeoutMs`. Public requests wait for the duration of such a group.

The work of a start grows with the number of entries. Measured on an AMD Ryzen 9 7950X with an NVMe SSD and Node 22.23,
entries with two locales of about 17 KB each, on a machine busy with other work (load average 18 to 88 on 32 threads):

| | 2,000 entries | 10,000 entries | 50,000 entries |
|---|---|---|---|
| Unchanged routes: longest pause of the server | 30–183 ms | 30–108 ms | 42–138 ms |
| Changed routes: longest pause | 32–42 ms | 31–68 ms | 41–107 ms |
| Changed routes: new paths in use after | 0.4–0.6 s | 1.5–8.2 s | 13–37 s |
| First build: the start waits | 0.6 s | 1.8–7.1 s | 11–19 s |
| `site.planRebuild` with every path changed | 0.6 s | 2.6 s | 49–60 s |
| `site.planRebuild` with no path changed | 0.4 s | 1.5–1.7 s | 18–21 s |
| Both: longest pause | 24 ms | 44–61 ms | 0.3–0.4 s, `site.announcePaths` with 100,000 moves |

`site.applyRebuild` then holds the store for about 5 ms. When a save commits between the two steps, the group computes the paths
again without a pause: 0.1 s with 10,000 entries and 0.7 s with 50,000.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-site-default` – module `site/default`: provides `site@1`; requires `content@1`; optional `persistence@2`, `events@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `routes` | record | no | `{}` |
| `prefixPrimary` | boolean | no | `false` |
| `reservedPaths` | array | no | `[]` |
| `mounts` | object | no | – |
| `mounts.type` | string | no | – |
| `mounts.field` | string | no | – |
| `mountTarget` | string | no | `"pages"` |
| `maxDepth` | integer | no | `16` |
| `maxCascade` | integer | no | `1000` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `site.resolve:<arg>` | Resolve a site path to a <arg> document (default locale unprefixed) | `params.path` | `result` | – | { id: string, createdAt: number, updatedAt: number, _locales?: object, _translations?: object, _locale?: string, _links?: object, … } | 404 no page at this path | – | no |
| `site.resolveLinks:<arg>` | Replace internal kestrel:<type>:<id> references in the <arg> document with public paths (_links map added) | `result` | `result` | ?locale: string | { _links?: object, … } | – | – | no |
| `site.indexPath:<arg>` | Recompute the public paths of the saved <arg> (result.id, else params.id) and of every document whose path depends on it; last step of the write's atomic group. A delete needs breakAddresses for the documents that lose their address with it; a document from the trash gives them back | `result.id?`, `params.id?`, `params.locale?`, `payload.locale?`, `unofferedRestore?` | – | ?locale: string, breakAddresses: integer | – | 400 the path is reserved or starts with a locale code, or the written locale is published without a slug of its own; 409 another document holds the path, or more documents lose their address with a delete than breakAddresses agrees to (`details.reason` `addressesLost`); 503 the store is unavailable, the stored paths are being replaced after a change of the configuration (`details.reason` `site-paths-building`), or a process with other routes stored them (`site-routes-differ`) | – | yes |
| `site.refusals:<arg>` | Add what site.indexPath of the pipeline ?deletedBy names refuses over, a child page, a mounted collection or more paths than maxCascade, to result.refusals of the <arg> referrers, and how many documents lose their address with the delete as result.losingAddress; a result without refusals stays without | `params.id?`, `result.referrers`, `result.refusals?` | `result.refusals?`, `result.losingAddress?` | – | { losingAddress?: integer \| object, … } | 503 the store is unavailable | – | yes |
| `site.translationRefusals:<arg>` | Add to result.translation what site.indexPath of the pipeline ?deletedBy names refuses once that <arg> translation is gone: published pages below without a path, a published default locale without a slug, a published locale without its required translated fields, a refused parent, or a path that cannot be used | `params.id?`, `result.translation?` | `result.translation.refusals?` | – | { … } | 503 the store is unavailable | – | yes |
| `site.announcePaths` | After the write's atomic group: patches the in-memory path table from the committed rows and raises site.pathsMoved; never fails the run | – | – | – | – | – | – | no |
| `site.resumePaths` | Announce path changes a run left unannounced (patches the in-memory path table from the committed rows and raises site.pathsMoved) and prune announced ones older than 7 days; some minutes after one process took over the storing of the paths from another, also compare all paths once more beside the requests | – | `result` | – | { announced: integer, pruned: integer, … } | 503 the store is unavailable | – | no |
| `site.planRebuild` | Recompute every routed document's paths from content@1 outside any group (adds `rebuild` to the result); more than 1,000 changed paths are stored at once, in small groups, while saves of routed entries are refused | – | `result.rebuild` | – | { rebuild: object, … } | 503 the store is unavailable, the stored paths are being replaced after a change of the configuration (`details.reason` `site-paths-building`), or a process with other routes stored them (`site-routes-differ`) | – | no |
| `site.applyRebuild` | Write the planned paths that are not stored yet inside one atomic group; saves committed since the plan are recomputed there | `result.rebuild` | `result` | – | { indexed: integer, conflicts: object[], … } | 503 the store is unavailable, the stored paths are being replaced after a change of the configuration (`details.reason` `site-paths-building`), or a process with other routes stored them (`site-routes-differ`), or more than 500 entries were saved since the plan (`rebuild-outdated`) | – | yes |
| `site.indexMounts` | Validate the stored mount assignment and move every document of each collection whose mount page changed; last step of the settings write's atomic group | – | – | – | – | 400 an invalid assignment, or a change moving more than maxCascade paths; 409 a moved document's path is taken; 503 the store is unavailable, the stored paths are being replaced after a change of the configuration (`details.reason` `site-paths-building`), or a process with other routes stored them (`site-routes-differ`) | – | yes |
| `site.readTree:<arg>` | Every <arg> with its parent, label, valid paths and live state per locale | – | `result` | – | object[] | 503 the store is unavailable | – | no |
| `site.route:<arg>` | End the run with { route: { type } } when params.path is reachable and belongs to a routed collection other than <arg>; pass through otherwise | `params.path` | `result?` | – | – (ends: { route: object }) | – | – | no |
| `site.previewPath:<arg>` | The public path a <arg> would get for payload { id?, locale?, slug, parent? }, whether it is reachable and what keeps the path from being served; writes nothing | – | `result` | { id?: string, locale?: string, slug: string, parent?: string \| null, … } | { path: string, reachable: boolean, reason: string \| null, reasonDetail?: object \| null, conflict: object \| null, shadows: object[], exposesParentSlug: object \| null, notice?: object, … } | 400 slug is missing; 503 the store is unavailable | – | no |
| `site.planImport:<arg>` | The public path a <arg> entry to import would get, from its slug, parent and locale as site.previewPath computes it, and what blocks it, written to importCheck.path; a taken, reserved or locale path also sets importCheck.status to conflict (reason path). Writes nothing else | `params.id?`, `importCheck?` | `importCheck` | object | – | 503 the store is unavailable | – | yes |
| `site.omitHiddenBlocks:<arg>` | Leave every hidden block (hidden: true) and its subtree out of the named fields of the <arg> result, one document or each item of a list; everything else passes through | `result` | `result` | – | { … } | – | – | no |
| `site.attachPaths:<arg>` | Add _paths (locale → path) to the <arg> result, every valid path including drafts, and _missingAbove, the page above that is not stored | `result` | `result` | – | { _paths: object, _missingAbove?: object \| null, … } | – | – | no |

Used by 17 of 151 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Reasons

`SITE_REASONS` lists the values that stand in `details.reason`, in `details.fields[].reason` and as the `reason` of a refused delete. A value is never renamed, a minor release may add some,
and a client treats one it does not know as `unknown`. A `TRANSIENT` failure of the storage behind the module carries the
storage reason in `details.reason`, which is none of these.

| Reason | Situation |
|---|---|
| `taken` | another document holds the path |
| `reserved` | the path lies under a reserved path |
| `locale` | the path starts with a locale code |
| `claimed-concurrently` | another save claimed a path of the change at the same time; once that save is committed, the same call answers `taken` |
| `ownParent` | a page is named as its own parent |
| `parentMissing` | the parent does not exist or has no path |
| `homeHasNoChildren` | the named parent is the home page |
| `homeHasNoParent` | the home page is given a parent |
| `homeHasSubpages` | a page with subpages would become the home page |
| `cycle` | the named parent lies below the page |
| `tooDeep` | the parent chain would be deeper than maxDepth |
| `parentWithoutSlug` | a page above has no slug in the locale |
| `publishedBelowLosePath` | published documents below would lose their path |
| `cascadeTooLarge` | the save would move more paths than maxCascade |
| `ownSlugMissing` | the document has no slug in the locale to publish |
| `translationIncomplete` | a translated field the locale needs is empty |
| `incomplete` | a locale would go live with empty required translated fields; `gaps` names them |
| `translationFieldsEmpty` | a locale nothing was saved in would go live with empty translated fields, none of them required; the message names them |
| `notMountable` | the collection cannot be mounted |
| `mountNotAPageId` | the mount assignment is no page id |
| `mountTargetMissing` | the page a collection is assigned to does not exist |
| `homeHoldsMount` | a collection is assigned to the home page |
| `mountTaken` | two collections are assigned to one page |
| `child` | a page to delete has subpages |
| `mount` | a collection is mounted on the page to delete |
| `site-paths-building` | the stored paths are being replaced, by this process or another one; `done` and `total` say how far this one is |
| `site-routes-differ` | the stored paths are those of a process with other routes, so this one stores none; the save is accepted once the update is finished, or once this process was restarted |
| `rebuild-outdated` | more than 500 entries were saved between `site.planRebuild` and `site.applyRebuild`, so nothing was stored |
| `unknown` | the failure names no reason of this list |

## Instance state
The module keeps nothing but instance state in its tables: every row comes from other stored data, the configuration
or the build, and is written again after a start on an earlier state. `SITE_INSTANCE_STATE` names the tables with what
is in them. The definition of the module declares the same list, so the rollback of an update discards such rows
without a question.
