# delivery/static
Static delivery with a publish status per document and locale. Requires `content@1`, `site@1`,
`renderer@2` (the site's own renderer), `blobstore@1` (filesystem or S3) and
`persistence@2`. `delivery.publish:<type>` after `content.create/update`: for every locale whose
own `statusField` equals `publishedValue` the document (with the values of that locale and those all locales share, an empty
field left empty; with `fallback: true` filled from the default locale while that one's own values equal `publishedValue` too;
`_translations` narrowed to locales that satisfy it themselves, internal links resolved to public paths via
`site.resolveLinks`, `_links` attached) is rendered in each configured format and stored under the
path `site.pathOf` returns (default locale unprefixed unless `prefixPrimary`; a type's `home`, when
set, is passed to `site@1` and its slug maps to `/`; without it the `site@1` provider's own rule applies,
which for a routed type in `site-default` is the route's `home`, possibly none);
other locales are removed. Outcome per
locale in `delivery_publish_status` (`live` | `error` | `draft` | `withheld`, `path`, `error`, `withheld`, `publishedAt`); a render that fails before
it writes keeps the previous live output (a failed blob write can leave pages of earlier formats already replaced, see the render failure handling below), but a locale that is published yet has no public path
(`state: "error"`, error `no public path`: it has no slug of its own in that locale, since a locale
never takes another locale's slug, or `site.pathOf` answers `null` because another document holds the
path) removes its previous output instead — that content is no longer
publishable, so it does not stay public.
`delivery.unpublish:<type>` after remove, `delivery.readStatus:<type>`
for the editor's second lamp, `delivery.readTypeStatus:<type>` for what of a type failed or is withheld, `delivery.publishAll:<type>` to re-render everything.
A type's `omitHiddenBlocks` (`types: { pages: { omitHiddenBlocks: ["body"] } }`) names `json` fields that hold a block tree: the
renderer gets the document without the blocks marked `hidden: true` there, filtered before the links are resolved, so
neither the page nor `_links` names what only a hidden block holds. Without it every block is passed on. Setup fails for
a named field that is not a `json` field of the type.
With a `completeness@1` provider, such as `validate-jsonschema`, everything this module writes, the pages, `_links`, the data
files, the search index and `llms-full.txt`, goes without what the schemas of the `json` fields no longer declare: blocks of
a type that is gone and members taken out of a block, a row or a slot. A block that is hidden without its schema declaring
`hidden` is left out as a whole, and a page whose `seo.noindex` is not declared stays out of the index files. A document with a value above `maxDepth` or `maxNodes` of
the provider cannot be looked through. It stands in none of these files, neither does an entry of a data file that would
inherit such a value from the default language. Its page goes offline with `state: "error"` and `reason` `value-too-large`, and
the `error` and the log name the field, the cause and the fix. A raised limit alone brings no page back: publish it again.
`delivery.publish` takes the document id from `result.id` when present, else from the event
payload's `id`, so it also runs as the first step of a pipeline an event triggers; it merges
`_delivery` into the result instead of replacing it. `delivery.unpublish` does the same with
`params.id` and the payload's `id`. Both answer `VALIDATION` (400) when neither source names a
document, instead of throwing.
Formats come from the renderer (`html`, `pdf`, …) – `formats: ["html", "pdf"]` writes both.
Assets the renderer returns (`assets: [{ path: "/_assets/app.js", … }]` – hydration bundles, CSS)
are stored under `<prefix><path>` once per process, before any page of the render is written, so a failed upload leaves the previous page as it was; they are never removed on unpublish. Rendered
output is stored exactly as the renderer returned it: this module never scans or rewrites it, so
any media reference it contains (a URL a media module already returned as data) reaches the export
unchanged, in whatever spelling the renderer produced.
`precompress: true` (default `false`) writes a gzip copy `<key>.gz` next to every text file this module writes: the
pages, the assets the renderer returns, `robots.txt`, `sitemap.xml`, `llms.txt`, `llms-full.txt`, the search index
files and the data files. Images, PDF and
other binary content get none. A server that serves the export from the file system can hand the copy out as it is
(nginx `gzip_static on;`) instead of compressing the file on every request; with a store behind another service, such
as S3, the copies are written but nothing serves them, so leave the option off there. Set `gzip_static` only together
with this option. With the option on, every write of a text file first removes the file's existing copy and then, after the
source, writes the new one, so a copy is never older than the file it belongs to. When the store refuses to delete the
existing copy, the copy is overwritten with the new content before the source is written, and one warning with the key
goes to the log; when it refuses that too, the source is not written either, the page stays as it was and its status is
`error`. The module records in `delivery_state` (row `precompress`, refreshed with the time on every recovery pass of an
instance that has the option on and before its first copy is written; a copy is not written while the record cannot
be written). An instance with the option off removes, in each recovery pass while that record exists, every `.gz`
file under `prefix` that sits next to a source it compresses (`.html`, `.css`, `.js`, `.json`, `.xml`, `.svg`, `.txt`,
`.md`), apart from files under `reservedPaths` and under another site; it deletes the record once it has not been
refreshed for `dependencies.claimTtlSeconds`, so a rolling deploy to the option off keeps sweeping until the last
instance with it on has stopped. Without such a record, no copy is looked for or removed, except those a page's
`writtenKeys` names. The
copies of a page are recorded in `writtenKeys` as `<format>.gz`, so unpublishing the page, moving it to another path or
rendering it with the option off removes them with it. While the store refuses to delete a copy after the option was
turned off, every render of the page overwrites it with the new content, the page stays `live`, and `error` says that the
compressed copy is still online. A copy that cannot be written fails the render: the status
becomes `error` and the copy is removed, but the source written just before stays live, so the page is served without
its copy, not as it was before the render. The one-time orphan removal treats `index.<ext>.gz` like `index.<ext>`.

`reservedPaths` (e.g. `["/api", "/admin", "/media"]`) names paths the origin – not this export –
owns. A page whose path equals or lies under one of them is not written; its status becomes
`error` with `path <path> is reserved (<reserved>)`, and the previous live output (if any) stays. A
renderer asset under a reserved path fails the same way, naming the asset's own path.
Every `Delivery` method returns a `Result`; a failure is an `Err(KestrelError)`, never an exception.
A render failure (`RENDER_FAILED` or `TRANSIENT` from `renderer@2`) is not a step failure: it is
recorded on the status row as `state: "error"` with the message and its [reason](#reasons), and the remaining locales are
still published. The same holds for an asset path that is missing, empty or contains a `..` segment. Only wiring bugs throw
(unknown type, unconfigured type).

| Step | reads | writes | codes |
|---|---|---|---|
| `delivery.publish:<type>` | `result.id` | `result._delivery` | TRANSIENT |
| `delivery.unpublish:<type>` | `params.id` | – | VALIDATION (missing id), TRANSIENT |
| `delivery.readStatus:<type>` | `params.id` | `result` | VALIDATION (missing id), TRANSIENT |
| `delivery.publishAll:<type>` | – | `result` | TRANSIENT |
| `delivery.exportIndexes` | – | `result._indexes` | TRANSIENT |
| `delivery.exportLlmsFull` | – | `result._llmsFull` | TRANSIENT |
| `delivery.exportSearchIndex` | – | `result._searchIndex` | TRANSIENT |
| `delivery.exportData` | `payload.type` | `result._data` | VALIDATION, TRANSIENT |
| `delivery.markDependents:<type>` | `payload.id`, `payload.ids` | `result._dependents` | TRANSIENT |
| `delivery.markMoved` | `payload.moves` | `result._moved` | VALIDATION, TRANSIENT |
| `delivery.markAll:<type>` | – | `result.marked` | TRANSIENT |
| `delivery.checkBuild` | `payload.build`, `result._databaseRestoredAt` | `result` | VALIDATION, TRANSIENT |
| `delivery.republishOutput` | `payload.type`, `payload.docId`, `payload.locale` | `result` | VALIDATION, TRANSIENT |
| `delivery.requestIndexes` | – | – | TRANSIENT |
| `delivery.resumeStale` | – | `result` | TRANSIENT |
| `delivery.retryStale` | – | `result.retried` | TRANSIENT |
| `delivery.markPaths` | `result.paths` | `result._markedPaths` | VALIDATION, TRANSIENT |
| `delivery.markWithheld:<reason>` | – | – | TRANSIENT |
| `delivery.servedPaths` | – | `result` (`{ paths }`) | TRANSIENT |
| `delivery.deliveredPaths` | – | `deliveredPaths` | – |
| `delivery.readStaleStatus` | – | `result` | TRANSIENT |
| `delivery.readTypeStatus:<type>` | – | `result` | TRANSIENT |
| `delivery.readIndexFile:<file>` | – | `result` (the file) | NOT_FOUND (not exported), TRANSIENT |
| `delivery.readSearchIndex` | `params.file` | `result` (the file) | NOT_FOUND (not exported, or not the file of a delivered locale), TRANSIENT |
| `delivery.readData` | `params.collection`, `params.file` | `result` (the file) | NOT_FOUND (not listed, or no part of this name), TRANSIENT |

Status rows (`readStatus`, `_delivery`) also carry `stale` (marked for a re-render, or a file that has to go is still
stored), `staleSince`, `staleFailed` (the re-render or the deletion failed `dependencies.maxAttempts` times),
`staleError` and `dependencies` (how many dependencies the last render recorded, `null` when they are unknown). `reason`
says why `error` came about and `staleReason` why `staleError` did, each as one of the [reasons](#reasons); a field is left
out when its error is `null` or its cause is not known. The two can differ: `staleError` is that of the last attempt.
`failedPath` is the address the failed render was for. It differs from `path`, which names what is served, when the address
of the page changed or nothing of it was delivered yet, and is left out without a failed render and for one that had no
address. When another page is rendered at the address a failed page is still served at, `path` of the failed one becomes `null`,
because its files are gone. `failedAsset` is there when the file that could not be stored is an asset of the renderer, with the path the
renderer gave it; `failedPath` is the address of the page all the same. So `storage-name-too-long` is about the asset
when `failedAsset` is there, and about the address of the page when it is not. A render that failed with
it is repeated up to `maxAttempts` times like any other, and the files of an earlier address stay.

A page is offline only when its files are gone. While the blob store has not deleted them, the status says so:

| What happened | `state` | `path` | `error` |
|---|---|---|---|
| withdrawn, expired, trashed, deleted, or its translation removed, and the deletion was refused | `error` | the address still online | the refused deletion |
| the same, and the store has not answered yet | `live` | the address still online | `null` |
| moved, and a file at the earlier address stays | `live` | the new address | the refused deletion |
| rendered with `precompress` turned off, and the compressed copy stays | `live` | the address | the refused deletion, naming the compressed copy |
| withheld with `redirectedFiles: "remove"` or as `gone`, and a file stays | `withheld`, with `filesKept: true` | the address | the refused deletion |

`stale` is `true` in all five. The `error` names what failed and the [storage reason](../../docs/contracts.md#storage-reasons),
such as `access denied`; the key, the message of the store and the fix are in the log. The same holds for a render whose files the store does
not accept. A failed render of the same output is shown first; that of a deleted entry is not shown any more.

`sourceUpdatedAt` names the version of the document behind a status: the `updatedAt` `content@1` answered when the
render of the stored files, or of the `withheld` answer, read the document, before it called the renderer. It is not
read again after the render, so a save that lands during a render does not show in it, and a renderer that reads the
content itself may already have rendered that later save. It says nothing about the versions of other documents a
page shows: a re-render because one of those changed reports the same value. A failed render after a `live` or
`error` status keeps the value of the files still served; after a `withheld` one it is `null`, also when that kept its
files. `null` means unknown: a `draft`, such a failed render, one with no earlier files, or a status that a release
without this field stored or rendered since.

A client that waits for the render of its save keeps two values: the `updatedAt` of the saved document, and the
`updatedAt` of the locale's status entry as read just before saving. A client that saved the locale as not published
does not wait. Otherwise it reads the status until the first matching row:

| Entry of the saved locale | Result |
|---|---|
| `sourceUpdatedAt` is at least the saved document's `updatedAt`, and `stale` is `false` | rendered |
| `staleFailed` is `true`, and the entry's `updatedAt` has changed | failed |
| `state` is `error`, `stale` is `false`, and the entry's `updatedAt` has changed | failed |
| `state` is `draft`, and the entry's `updatedAt` has changed | not published |
| anything else, including no entry and `sourceUpdatedAt: null` | keep waiting |
| the time limit is reached | unknown |

An entry that did not exist before the save counts as changed. The value is compared with "at least", not for
equality, because a later save replaces it. With several instances, a slow render of an older version can overwrite
the file for a moment after a newer one was stored, before the output is marked `stale` again.

## Withheld addresses

`renderer@2` can answer that an address is not shown as a page: `{ kind: "withheld", reason: "redirected", target }`
or `{ kind: "withheld", reason: "gone" }`. That is no failure. The row gets `state: "withheld"` and keeps `path`; it
is not retried, and `sitemap.xml`, `llms.txt`, `llms-full.txt` and the search index leave it out. `withheld` on the row holds
`{ reason, target }` or `{ reason }`, the status reads add `filesKept`. When one format is rendered and another
withheld, or two formats give different reasons, the render fails.

What happens to the files of the last render depends on the reason:

- `gone`: they are removed.
- `redirected`: with `redirectedFiles: "keep"` (default) they stay, so the address serves the last rendered state
  until something in front of the files answers the redirect. They still belong to the row: unpublishing, moving or
  rendering the page again removes or replaces them, and a page that is published at the address replaces them for good
  (see "Whose file it is" below). With `redirectedFiles: "remove"` they are removed; use it when
  the redirect is answered at once. A changed setting reaches a page with its next render.

A withheld page is rendered again by `delivery.publish`, `delivery.markAll`, `delivery.checkBuild`, a move and
`delivery.markWithheld:<reason>`, with `redirected` or `gone` as the reason. That step marks every output withheld for
the reason, also one that a render still under way stores afterwards, and logs how many it marked.
`delivery.markPaths` marks the `live`, `error` and gone outputs at the paths in `result.paths`, so a page withheld as
`gone` renders again once its path is among them; redirected ones are the job of `delivery.markWithheld:redirected`.
`delivery.servedPaths` answers the paths of every `live`, `error` and `withheld` output. To re-render the pages a
routing change concerns, run `delivery.markWithheld:<reason>`, `delivery.servedPaths`, a step that filters
`result.paths` and `delivery.markPaths`, in this order. The order matters: a render that stores before `markWithheld`
has noted the change is already in the list `servedPaths` reads afterwards, and one that stores later marks its own
page.

`delivery.readStaleStatus` answers `withheld: { redirected, gone, redirectedFiles }` as counts over every type.
`delivery.readTypeStatus:<type>` answers `withheld: { redirected, gone, outputs }` of one type, with `outputs` as the
first 20 of each reason in id order, as `{ type, docId, locale, path, reason, target, filesKept }` (`target` for
`redirected` only).

## Publishing on save

`delivery.publish` renders in whichever process runs the pipeline that contains it. Behind
`events-direct`, or behind `events-queue` with `publishPage` left in the relay, that is the request
that saved the document: the response comes back after the render. To answer the save first, give
the publishing pipeline its own lane in `events-queue`; the relay never claims a lane row, so the
response then carries `_events.status: "pending"` and the lane writes the output afterwards. Visitor
latency is unchanged, the render still runs in the same process. A render failure is recorded on the
status row and the queue does not retry it. Instead the failed render marks its output, counted as its
first attempt, and the output is rendered again like any marked output (see "Re-rendering dependents,
never inside the request"): after `dependencies.backoffSeconds`, up to `dependencies.maxAttempts` times,
or at once when something it read changes or on the next save. An output that was already marked keeps
its mark and its attempts. The wiring, the read-back through `delivery.readStatus` and the delivery
guarantees are described in the pipelines guide under `events.relay`.

## Index files

`delivery.exportIndexes` writes `<prefix>sitemap.xml`, `<prefix>robots.txt` and `<prefix>llms.txt`;
`delivery.exportLlmsFull` writes `<prefix>llms-full.txt`. Neither runs inside an editor's request:
`delivery.requestIndexes` asks for both (see "Index exports" below), and a failed export never fails a
save or a render.

**Entries.** Both read the status rows of every delivered type page by page in id order and take every
row that serves a file: it has a path and is `live` or `error` (a failed render keeps serving its previous
output, so it stays listed). Each row's document is read again in that locale with the same published
check `delivery.publish` applies, so a row that has not caught up with a later draft save is skipped, and a
page whose merged `seo.noindex` is `true` is left out. URLs are `siteUrl` plus the path; two rows with the
same URL give one entry, the `live` one first, then the lower row id. Entries are sorted by URL.

**Pages behind a password.** `sitemap.xml` and `llms.txt` name every delivered page, and `llms-full.txt` and the search
index contain its text. The module has no access rules per page, so a folder that only the web server protects is in
all of them, readable without the password. List every such folder in `unlistedPaths`:

```ts
{ unlistedPaths: ["/intern", "/en/staff"] }
```

The pages at a listed path and everything below it are left out of `sitemap.xml` (also as an `hreflang` alternate),
`llms.txt`, `llms-full.txt`, the search index and the data files, and are delivered as before. An entry is compared by whole segments
with the path as it is delivered, without a base path of `siteUrl`: `/intern` covers `/intern` and `/intern/gehalt`, not
`/internet`. A locale prefix is part of the path, so each language needs its own entry. Upper and lower case differ.
Boot refuses an entry that cannot match, such as `/`, one without a leading or with a trailing slash, with a query, `..`,
or percent-encoding, and says what to write instead. An entry that starts with the base path of `siteUrl` logs a warning
at the start, because that path is not part of a delivered path; it is right only when pages are delivered below it, as
with `siteUrl: "https://example.org/de"` and `prefixPrimary: true`. An entry that is well-formed but matches no delivered
page leaves nothing out: the first index export after the start logs a warning that names it.

A changed list takes effect with the first index export after the start, before any waiting re-render and in both
directions: that run writes all four kinds of files again, and none of their `.gz` copies keeps the old content, also
when `precompress` was turned off. When that export runs:

| `dependencies.render` | Pipelines | After the start |
|---|---|---|
| any | the one that runs `delivery.checkBuild` at boot also runs `delivery.requestIndexes` | about a second |
| `"background"` | any | about a second, the module starts it itself |
| `"events"` | only a cron with `delivery.resumeStale` | with its next run, up to five minutes with `*/5 * * * *` |
| `"events"` | neither | with the next save whose pipeline runs `delivery.requestIndexes` |

With `"events"`, boot warns (`index-exports`) when no pipeline runs `delivery.requestIndexes` or `delivery.resumeStale`,
nor `delivery.exportIndexes` on any trigger but `delivery.indexesStale`.
A turned on `search`, a changed `search.maxTextChars` and changed `search.collections` take effect the same way.

**Reads.** The documents are read in batches of up to 50 per type, with one `content.list` per locale and
batch; with `fallback: true` the default locale's published values, which fill an empty field of another locale, come from
the same batch. An export therefore makes a few reads per 50 documents instead of several per row; a single type
is read one row at a time. Between two reads the export lets the event loop run other work, such as a
request or a save waiting for the database, so an export over a large site never holds the process for the
whole pass. llms-full.txt is encoded to UTF-8, hashed and assembled in pieces of a few hundred kilobytes (a page
larger than that is a piece of its own), with a turn of the event loop between two pieces, so a file of many
megabytes does not hold the process either.

**Before the first render.** When published documents exist but none has a file yet (a new site, or one whose first
renders all failed), the first exports write no llms.txt and no sitemap.xml and remove one that is there. A warning has
the code `no-page-rendered`, robots.txt is written without a `Sitemap:` line, and the outcome is recorded with
`skipped: true`. A site whose every page is `noindex`, or that has nothing published, gets
no sitemap.xml (one found there is removed, since the sitemaps.org schema needs at least one `<url>`), a robots.txt
without a `Sitemap:` line, and an llms.txt without sections.

**After the delivery state was lost**, as with a new database over the same store, the pages stay online with the files
of the lost state until each is rendered again. The start finds each published page without a status row that has a file
of one of the configured `formats` stored at its address: it creates the row, records the files on it and marks the page
for its render, and logs one warning with the number of pages (`code: "status-rows-missing"`). From then on the files go
with the page: when it is set to draft, deleted or rendered at another address, they are removed, and the publish status
shows it when the store refuses. A failed render leaves them online.

Until its render such a page also stays listed in sitemap.xml, without `<lastmod>`, in llms.txt and in the search index,
as long as it is published, a file is stored at its address and it has attempts left. A page that fails
`dependencies.maxAttempts` times leaves them, unless no page has been rendered at all. A page that was withdrawn
meanwhile leaves them with the next export, also while no page is rendered. llms-full.txt lists rendered pages only: it
is removed until the first page is rendered, and each page comes back with its render.

A database that was restored without the rows of some pages is treated the same. The start compares the number of
published pages with the number of their rows, which costs two counts per type and language, and it reads the pages and
lists the store only when rows are missing. It remembers the numbers when a search found no file, so a page that was
saved as published but never published by the delivery is searched for once and not at every start. A loss that leaves
the same numbers, as when as many rows are left over from deleted pages as are missing, does not show in them, so tell
`delivery.checkBuild` of a restore: then it always looks.

Files can be copied into the store after the start: each recovery pass looks again until an index export has run while
no page waited for its first render. The exception is a page without a row whose search is remembered: a file copied in
after that export is found only when a restore is reported, or replaced when the page is published. The search index has
the text of a page whose files were copied in again after its render, unless its own files are copied in as well.

A file at the address of a published page counts as its file, also one that was placed there by hand, since the next
render would replace it. The paths at and below a directory that holds a `robots.txt`, `sitemap.xml` or `llms.txt` belong
to another site and are left alone, as are `reservedPaths`.

Two kinds of pages have no entry that names their file, so they stay online: a page that was withdrawn, deleted or moved
between the loss and the start that finds the others, and a page of a type or language that is no longer delivered. The
scan for orphaned outputs (`orphanScanSeconds`, see below) counts them and names the first 20 addresses in a warning. It
leaves out the root page and does not run with a `prefix` that does not end in `/`, the default empty one included.
Without it, look for the `index.<ext>` keys under `prefix` at paths that no `delivery.readStatus` row reports. Delete
these files by hand.

**sitemap.xml** (`application/xml; charset=utf-8`) lists one `<url>` per entry: `<loc>`, `<lastmod>` from the
document's own `updatedAt` for `live` entries only, and, for a document with more than one listed locale, an
`<xhtml:link rel="alternate" hreflang="…">` for each of them plus `hreflang="x-default"` for the default
locale. Values are XML-escaped. With `sitemap: false` or without `siteUrl` no sitemap is written, and a
`<prefix>sitemap.xml` is removed only while it holds what an export of this module last wrote (its sha256 is
recorded in `delivery_state`, so this holds across restarts); one of the site's own is left alone, also one uploaded
in place of an exported one. A missing `siteUrl` with the sitemap on logs one warning
at setup. One file holds up to
50 000 URLs per the sitemaps.org limit; this module writes no sitemap index.

**robots.txt** (`text/plain; charset=utf-8`) is `User-agent: *` and `Allow: /` or `Disallow: /` from
`robots.policy`, then the lines of `robots.extra`, then `Sitemap: <siteUrl>/sitemap.xml` when a sitemap is
written. Without `robots.policy` the policy is `allow` when `NODE_ENV` is `production` and `disallow`
otherwise, and setup logs a warning that names the choice. The module owns `<prefix>robots.txt` and
`<prefix>sitemap.xml` and overwrites a file of that name it finds there, or removes a sitemap.xml while no page is
listed; `robots: false` leaves robots.txt to
the site, neither writing nor removing it. Crawlers read robots.txt only at the root of a host, so with a base
path in `siteUrl` (`https://example.org/de`) the file this module writes is not read, and setup warns: serve a
robots.txt at the host's root instead.

**llms.txt** follows [llmstxt.org](https://llmstxt.org): `# <settings title>` (default language; empty → the
host of `siteUrl`, otherwise `Website`), `> <settings description>`, one `## <headings[type] ?? type>`
section per delivered type with `- [<seo.title || title>](<url>): <seo.description>` per entry. Title and
description are those of the entry's own language; with `fallback: true` an empty one is filled from the default locale while
that is published too, as in the page. Titles and descriptions are escaped so that editor-authored
text cannot introduce a stray line break or start with a heading marker.

**llms-full.txt** (with `llms.full: true`, which needs `"html"` in `formats`; removed while no page is rendered) holds
the stored HTML of every rendered entry, restricted to its `<main>` elements and converted to Markdown: headings shifted three
levels, so a page's own top-level heading becomes `####` under its `###` page heading and `##` section heading, and
root-relative links and images made absolute with the origin of `siteUrl`. Scripts, styles, forms, buttons, drawings and
`<iframe>` elements leave no trace. Code keeps its text alone, without markup inside it, and a block of code keeps its line
breaks. A list item and a quote put their indent before every line inside them, so the Markdown of a page that nests them deep
can become much longer than the page. A page whose indents, with the white space that moves out of formatted texts, would have
more than 1,000,000 characters is listed without its text, and a sentence in the file says so in its place. The characters are
counted and nothing is timed, so the same HTML gives the same file on every machine. Each export logs a warning that names the page and what to do; `withoutText` in the answers of
`delivery.readStaleStatus` and `delivery.readTypeStatus:<type>` counts and names these pages. Each page's own recorded `html` key is read, falling back to the
format-name assumption only when that key does not lie under the page's own path. Without `llms.full`,
`delivery.exportIndexes` removes a `<prefix>llms-full.txt` only while it holds what an export of this module last
wrote (its sha256 is recorded in `delivery_state`), and `delivery.exportLlmsFull` writes nothing.

The module always writes `<prefix>llms.txt` and overwrites a file of that name it finds there; there is no
switch to keep one of the site's own.

**Unchanged files** are not written again: each process keeps a hash of what it last wrote per file, so
the first export after a start always writes, and so does one that finds that another process wrote the file since
(see "Two processes at once" below). The result gains `_indexes: { entries }` or
`_llmsFull: { entries }`; the outcome of each export (`at`, `entries`, `error`, `skipped`) is stored in `delivery_state`
and answered by `delivery.readStaleStatus` as `exports: { indexes, llmsFull, search, data }`, with `search` as the outcome
of the search index export and `data` as that of the data files (see below). `llmsFull` has `withoutText` as well, the number of
pages the file lists without their text, while there are any. Every export answers `TRANSIENT` once the process is stopping.
A failed export records `error` and, when the blob store or the database names a cause, its `reason` (see [Reasons](#reasons));
the step answers the same failure as `TRANSIENT` with `retryable: false` when only the operator can end it. The loop repeats a
failed export after `dependencies.backoffSeconds` for as long as it fails, so nothing has to be started again after the fix.
An export that stops on an unexpected error is recorded as failed as well, and the error goes to the log.

**Reading a file back.** `delivery.readIndexFile:<file>` answers one of the four files, named by its argument
(`sitemap.xml`, `robots.txt`, `llms.txt` or `llms-full.txt`), as a binary result: the bytes stored at
`<prefix><file>`, the content type the export writes it with (`application/xml; charset=utf-8` for sitemap.xml,
`text/plain; charset=utf-8` for the other three), the sha256 of the bytes as a strong `ETag` and
`Cache-Control: no-cache`. The hash is computed in slices of 1 MiB with a turn of the event loop between them.
Any other argument fails boot with `step-argument`, so no request can name another key.
A file that is not there (no export has run yet, `sitemap: false` or no `siteUrl`, no published entry for the
sitemap, `robots: false` without a robots.txt of the site's own, `llms.full` off) answers `NOT_FOUND` (404), and a
failed blob store read `TRANSIENT` (503). A file of the site's own at one of these keys is
answered the same way. The step reads the blob store and nothing else: it checks no permission, since the files
are public on the static host anyway, and it never starts an export. An origin that serves the site without a
static host in front answers the four paths with it, byte for byte what the static host would serve:

```ts
triggers: [
  { http: "GET /sitemap.xml", pipeline: "sitemapXml" },
  { http: "GET /robots.txt", pipeline: "robotsTxt" },
],
```

```ts
definePipeline({ name: "sitemapXml", steps: ["delivery.readIndexFile:sitemap.xml"] });
definePipeline({ name: "robotsTxt", steps: ["delivery.readIndexFile:robots.txt"] });
```

The HTTP trigger sends a binary result with `Content-Disposition: attachment` unless its media type is in
`http.inlineTypes`. To send them `inline`, as a static host does, list `application/xml` and `text/plain` there, or
in the `inlineTypes` of an h3 handler that serves only these routes.

The HTTP trigger of the core server and `kestrel-h3` answer a `GET` or `HEAD` that carries an `If-None-Match` matching the file's
`ETag` with an empty `304 Not Modified` that keeps the `ETag` and `Cache-Control: no-cache`, so a crawler or
browser that holds the file revalidates without downloading it again; a tag that differs gets the file. The answer
carries `Content-Security-Policy: default-src 'none'; sandbox`, like every binary result of the trigger. Chrome
therefore shows a served `sitemap.xml` as plain text without its XML tree; the bytes are the same as the static
host's, and `view-source:` shows them.

**siteUrl** must be an absolute `http` or `https` URL without credentials, query or fragment. It is
normalized by lower-casing the host, dropping a default port and stripping trailing slashes; a base path
stays (`https://example.org/de/` → `https://example.org/de`), so the home page's URL is `https://example.org/de/`
and every other page's has no trailing slash. `normalizeSiteUrl` and `pageUrl` from
`@michaelthielemann/kestrel-delivery-static/site-url` give that same form, for a canonical link that has to
equal the sitemap's `<loc>`; that subpath imports nothing, so page code that also runs in the browser can use it.

## Search index

With `search: { enabled: true }` (default `false`; needs `"html"` in `formats`) `delivery.exportSearchIndex` writes one
JSON file per delivered locale, `<prefix>_search/<locale>.json`, with the text of every delivered page. The browser
loads the file of its locale and searches it there: matching, ranking and highlighting belong to the site, and no
search term reaches a server. A site without locales gets `_search/und.json`. The file is `application/json;
charset=utf-8`, with a `.gz` copy under `precompress`:

```json
{ "version": 1, "locale": "de", "entries": [{ "url": "/leistungen", "title": "…", "description": "…", "headings": ["…"], "text": "…" }] }
```

- `url` is the path of the page from the root of the site, so the file needs no `siteUrl`; a base path of `siteUrl` is
  not part of it. Entries are sorted by it.
- `title` and `description` follow the rule of `llms.txt` (`seo.title`, else the title; `seo.description`), on one line.
  An empty `description` is left out.
- `headings` are the h1 to h6 of `<main>` in order, without one that equals `title`.
- `text` is the rest of `<main>` as plain text: entities resolved, whitespace collapsed, soft hyphens removed. It can
  contain `<` and `&` as characters, so insert it as text, never as HTML.
- `collections` and `collection` are there only with `search.collections`, see "Collections in the search" below.
- `version` rises only when an existing field changes its meaning or goes. A reader ignores fields it does not know and
  treats another `version` as no index. It skips a searched field (`title`, `text`) of a `kind` it does not know, so
  another kind needs no new `version`; `searchValueOf` answers `null` for such a field.
- `SearchIndex`, `SearchIndexEntry`, `SearchCollection`, `SearchSource` and `searchFileName` of
  `@michaelthielemann/kestrel-delivery-static/search-format` describe the format; that subpath imports nothing.

The file has no timestamp, so the same content gives the same bytes.

**What is in it.** The entries of the index files (see "Entries" above), with text from the stored HTML only, never from
the document. A draft, a hidden block the renderer did not get, a withheld address and the text of another locale are
therefore never in it. **`seo.noindex` also takes a page out of the site search**, not only out of search engines: a
page that visitors should find with the site's own search must not be `noindex`, and there is no separate switch. A page
whose delivered `<head>` has a robots meta with `noindex` or `none` is left out as well, and so is a page whose HTML
file is missing; both are logged with their path, never with their text. A page that only a server in front of the export protects is in the file like any other unless
`unlistedPaths` names it or it is `noindex`; see "Pages behind a password" above.

**What is left out of a page**: scripts, styles, forms, buttons and the other elements `llms-full.txt` leaves out,
`<nav>`, every element with a `hidden` attribute, and every element with `data-kestrel-search="off"`. Set that attribute
on a block that repeats the text of other pages, such as a list of teasers, so that a search finds the page itself and
not every page that shows its teaser. Both attributes also count on `<main>` and on every element around it. They keep text
and headings out, never the page: with `data-kestrel-search="off"` on `<main>` its address, title and description are
still in the file, and only `noindex` takes those out. Images contribute no text, also not their `alt`. Without a `<main>`
the whole `<body>` counts; one in a comment, a `<template>` or a script does not count as one.

**A page that is taken offline.** The export reads the stored HTML, so it runs after the re-renders. A withdrawn page does
not wait for that: `delivery.exportIndexes`, which runs about a second after a save and before a backlog of renders,
takes every page that is no longer listed out of the file and its `.gz` copy, and drops its text from memory. This
covers a page that was unpublished, deleted, set to `noindex`, redirected or moved, and one whose path another page took
over. When two pages were delivered at one path, the entry goes as soon as one of them does, and the full export that
follows reads it again. If a file cannot be written, `delivery.exportIndexes` fails after writing the other index files and is retried
like any failed index export. An export that was already reading pages reads the list again right before each write and
leaves out what went meanwhile. The changed text of a page that stays online, and a robots meta that only the rendered
page has, follow with the next `delivery.exportSearchIndex`.

**After the delivery state was lost**, a page that waits for its first render keeps its old entry, and a rendered one gets
a new entry with the next `delivery.exportSearchIndex`; see the paragraph of the same name above for which pages wait.
Even then `delivery.exportIndexes` takes out every entry whose page is no longer published at that address, is `noindex`,
withheld or unpublished, or lies below `unlistedPaths` or `reservedPaths`, and corrects `collections` with it. The lost
state also said which page an entry belongs to. Until the first such export has recorded that again, an entry counts as
that of the page at its address if it has its title and its description. So the entry of a page that was given another
title meanwhile goes until the page is rendered. And when another page has taken the address before that export, with the
same title and the same description or none, the old text stays in its entry until that page is rendered. A file that is
not in the format of the search index is left as it is while no page is rendered.

**Collections in the search.** `search.collections` (default `{}`) names collections, so that a search can say what a hit
is, narrow the results to one collection, and find entries that have no pages:

```ts
search: {
  enabled: true,
  collections: {
    pages: { label: { de: "Seiten", en: "Pages" } },
    blog: { label: { de: "Blog", en: "Blog" } },
    team: { label: { de: "Team", en: "Team" }, title: "name", text: ["role", "bio", "department.name"], page: "/team", pageField: "profile", anchor: "team-{id}" },
  },
}
```

A collection with pages takes a label only: its pages are the hits, and each names it as `collection`. A page of a type
that is not listed has no `collection`. A collection without pages has to be in `data.collections` (see "Data files"
below); the search index file then says where its data file is and what to do with it. Of the entries it holds nothing but
the ids under `anchored`:

```json
{ "version": 1, "locale": "de", "collections": [
  { "name": "pages", "label": "Seiten" },
  { "name": "team", "label": "Team", "source": {
    "data": "/_data/team/de.json", "title": { "path": "name", "kind": "text" }, "text": [{ "path": "bio", "kind": "richtext" }],
    "page": "/team", "pageField": "profile", "anchor": "team-{id}", "anchored": ["…"] } }
], "entries": [{ "url": "/team", "title": "…", "collection": "pages", "headings": [], "text": "…" }] }
```

| Option | |
|---|---|
| `label` | Required. The name visitors read, in every delivered locale; `{ und: "Team" }` on a site without locales |
| `title`, `text` | The `text` and `richtext` fields to search, each one that `data.collections` publishes, also one of a referenced entry. `kind` tells a reader which of them hold HTML: `richtext` does, `text` does not, and a reader skips a field of any other kind. An entry without a title is no hit; a single may leave `title` out and goes by its label |
| `page` | The page that shows the entries, by its path in the default locale as it is delivered. The other locales follow the same page to its path there |
| `pageField` | The field that refers to the page an entry has of its own; it comes before `page`. One of the two is required |
| `anchor` | The id of an entry's element on `page`. The export looks for these ids in the HTML it reads for the text of the page, once for all collections that name the page, and lists the entries it found as `anchored`; the others lead to the page alone. The list is never longer than that page |

**A hit leads only to a page that is in the same file.** `page` is therefore left out of the file while no published
page is delivered there, or the page is `noindex`, lies below `unlistedPaths` or has no HTML file, and with it the whole
`source` of a collection without a `pageField`. It goes with the page itself, in the `delivery.exportIndexes` about a
second after the save, and a warning names the collection, the page and the reason. The data file stays, and the hits
are back once the page is. A page that moves needs its new path in `page`. While it is not published in the default
locale, the entries are no hits in any other locale either, there from the next search index export on. For a
`pageField` a reader looks at the pages of the file: an entry whose own page is `noindex` is no hit, although the data
file names its path. An entry whose own page is not delivered has none in the data file, like one that refers to none,
and leads to `page`.

`searchTargetsOf(source, entries)` and `searchValueOf(item, field)` of the subpath `search-format` answer where the hit of
an entry leads and what text one of its fields has. The page that shows the entries is a hit of its own when its text
matches; whether to show both is up to the reader.

**What boot refuses**, naming the collection: one that the content model does not have, or that has neither pages nor an
entry in `data.collections`; a locale without a label; more than a label for a collection with pages; a missing `title`;
a `page` that is not written as a page is delivered; a field that the data file does not hold or that is neither `text` nor `richtext`; entries that lead nowhere; a
`pageField` that refers to no page; an `anchor` without `page` or without `{id}`; and collections while `search.enabled`
is `false`. One message names all of them, each with what to change. A page that is missing stops nothing, it only logs
the warning above.

A changed label, field or page takes effect like a changed `search.maxTextChars`, see "Pages behind a password" above.

`delivery_state` keeps, per file, the sha256 of what was written and which page each entry belongs to, eight characters
per entry. After a restart the first index export reads each file once and compares. Entries it cannot attribute to a
page that is still listed, for example because the file is newer than a restored database, are taken out, and a full
export is asked for; what such a file says about collections goes as well. After `precompress` was turned on, the first
index export writes the missing copies.

**Two processes at once.** This holds for the search index, for `sitemap.xml`, `robots.txt`, `llms.txt` and
`llms-full.txt`, and for the data files. During a rolling deploy the old process may still run an export with its own
configuration, or with a list it read before a page was withdrawn, and it may be closed in the middle of that.
`delivery_state` therefore notes each write and each removal of a file before it begins and again when it has ended, and
the outcome of an export says which contents it wrote. An export that finds that another process wrote the file since it
read its pages reads them again. Every recovery pass (`delivery.resumeStale`) compares the notes with the last outcome and
asks for an export when a file may hold anything else; it also removes what was written late for a file, a locale or a
search that is turned off. A write or a removal that was cut off counts for `dependencies.claimTtlSeconds`; until then
each pass writes the file once more.

A write can also land when its note no longer counts: when it takes longer than `claimTtlSeconds`, less the difference
between the clocks of the processes, or when it comes from kestrel 6.x, which notes no writes. The recovery pass therefore
also reads the stored files and their copies and compares them with the notes: in the first pass of each process, in one
at least ten minutes later, and then once a day. So such a file is wrong for a day at most, provided a cron runs the step.

- A file that holds anything else, or is missing, is written again.
- One that is no longer written is removed when it holds what a write that failed or was given up would have stored (the
  last eight contents per file are kept), or, in `_search/` and `_data/`, when its content has the format of this module.
  Any other content could be the site's own, so it stays, with a warning when the module has a record of a file there.
- The first comparison leaves out the files of listed collections, which are written after every start anyway.
- Only names this module can write are read. The exports that are due are requested first, so a slow store does not hold
  them up, and a file the store does not answer for is read again in the next pass, alone.

With 2,000 pages in one language and one collection (8 files with their 8 copies) the first pass makes 14 requests to the
store, and each later comparison 18, two of them listings; with S3 each is billed. A data file split into parts adds two
requests per part to the later ones. A pass without a comparison reads nothing.

**When the option or a locale is turned off**, `delivery.exportIndexes` removes the files the module wrote and their
copies, each only while it still holds what the module wrote; a file of the site's own is left alone, with a warning when
the module had a file at that address. While the option
is on, the module owns the file of every delivered locale and overwrites it.

**Size.** The file is loaded as a whole, so its size bounds the number of pages. Measured with German texts of about
1,750 (short) and 3,500 (long) characters per page:

| Pages | JSON, short / long | gzip, short / long | gzip, long texts cut at 500 characters | gzip, no text |
|---|---|---|---|---|
| 200 | 0.44 / 0.81 MB | 0.16 / 0.29 MB | 0.06 MB | 0.03 MB |
| 2,000 | 4.1 / 7.7 MB | 1.4 / 2.7 MB | 0.58 MB | 0.28 MB |
| 10,000 | 20 / 39 MB | 6.9 / 13.7 MB | 2.9 MB | 1.4 MB |

One file per locale works well up to about 2,000 pages. For more, `search.maxTextChars` bounds the text per page, cut at
a word end; `0` keeps only titles, descriptions and headings. An export that writes a file above `search.warnBytes`
(default 4 MiB, uncompressed) logs a warning that names the option.

**Memory.** The extracted text of each page stays in memory, keyed by the status row's version and the key of its HTML
file, so an export reads and converts only the pages rendered since the last one, under the same rules as the
llms-full.txt export. The kept text is bounded to 16 Mi characters, about 16 to 32 MiB of memory; that holds about
4,500 long pages of all locales together, and the pages beyond it are read from the blob store on every export. While an
export runs it also holds the text of every page and the file it writes. In a test the first export of 2,000 long pages
let the process grow by about 130 MB for that time, one of 10,000 long pages by about 370 MB. `maxTextChars` lowers
both, since only the cut text is held: with 500 characters the 10,000 pages kept 15 MB instead of 37 MB and needed about
210 MB during the export; the rest is the HTML that is read.

**Serving the file.** A static host serves it like the pages. The file holds the text of all of them, so protect `/_search/` as strictly as
the most protected page it lists, or leave protected folders out with `unlistedPaths`. Send `Cache-Control: no-cache` for it, so that a withdrawn page does not live on in caches, and
compress `application/json`. An origin without a static host in front answers it with `delivery.readSearchIndex`:

```ts
triggers: [{ http: "GET /_search/:file", pipeline: "serveSearchIndex" }],
```

```ts
definePipeline({ name: "serveSearchIndex", steps: ["delivery.readSearchIndex"] });
```

`params.file` must be `<locale>.json` of a delivered locale; every other name, a file no export has written yet and
every file while the option is off answer `NOT_FOUND` (404). The answer has the caching headers of
`delivery.readIndexFile`, and like that step it checks no permission and starts no export. In a composition with
`authz-roles`, end the pipeline with `authz.fields:<resource>?shape=file` and grant that resource
`headers.cache-control` and `headers.etag`, as `examples/minimal` does. Add `/_search` to `reservedPaths` when an origin
answers it, so no page is delivered below it.

## Data files

With a collection in `data.collections` (none by default) `delivery.exportData` writes its public entries as JSON,
`<prefix>_data/<collection>/<locale>.json`, so any page can list, filter or search them without a server. It needs neither
pages for the entries nor the search index. The site search finds these entries only when `search.collections` names the
collection as well, see "Collections in the search" above.

```ts
data: {
  collections: {
    team: { liveWhen: { status: "published" }, fields: ["name", "role", "bio", "openingHours[].day", "department.name", "profile"], sort: ["name"] },
    departments: { liveWhen: {}, fields: ["name"] },
  },
}
```

**Naming a field publishes it.** The files are readable by anyone, whatever the grants of the API say, and nobody has to
log in for them. Do not list a collection that only a protected area shows.

This module knows no rights and compares nothing with them. A composition that grants field rights, as with
`anonymousFields` of `authz-roles`, has to do the comparison itself, before it starts. `publishedDataFields(config, model)`
of `@michaelthielemann/kestrel-delivery-static/impl` names what the files publish, per collection and in the notation of
the field grants; the fields of a referenced entry stand under the collection it belongs to:

```ts
publishedDataFields({ types: { pages: {} }, data }, model);
// {
//   team: ["id", "name", "role", "bio", "openingHours[].day", "department", "profile"],
//   departments: ["id", "name"],
//   pages: ["id", "_path"],
// }
```

A field that is published as a whole is named by its path alone, so only a grant of that path covers it. `_path` (the
address of an entry's page) and `_lang` (see `fallback`) are named as well; the module adds both, so no grant of a content
field stands for them. A link in a rich text field is published as the path of the page it leads to, so with such a field,
here `bio`, `_path` is named for every type of `types`. A field that only `sort` names is not named, although the order of
the entries tells something about its values. A collection whose reading takes a permission anonymous callers lack is public with the first field
listed here, whatever its field grants say, so compare that too.

A field that names a file of the media library publishes the file's public object. Its paths stand under `media`: `id`,
`path`, `filename`, `contentType`, `size`, `width`, `height`, `alt`, `title`, `description`, `provenance.origin` and `kind`
of `textOrigin.alt`, `textOrigin.title` and `textOrigin.description`, and with a provider of `images@1` `focus`,
`framing.width`, `framing.height` and `size`, `width`, `height`, `format`, `path` and `crop` of `variants[]`. A composition
without such a provider passes `{ images: false }` as third argument and gets the first fourteen. **`filename` is among
them**: the name editors see and change in the media library, which the files always hold, also on a site whose
`anonymousFields.media` leaves it out.

| Option | |
|---|---|
| `liveWhen` | Required. The values an entry has while it is public, compared for equality; `{}` says that every stored entry is public. A page is read only while it is published, whatever `liveWhen` adds. A date cannot be compared, since nothing is saved when it passes: let a scheduled transition change the status |
| `fields` | Required. Every field to publish. There is no way to name all of them, so a field added to the model later stays out until someone names it |
| `sort` | `["-date", "name"]`: descending with `-`, texts by the collation of the locale, empty values last, entries that are equal by id. Without it by id. The field need not be named in `fields`; the order then tells something about it |
| `itemsPerFile` | Splits the entries in their order into files of this many |
| `fallback` | Fills an empty field from the default locale while the entry is public there too, and names it in `_lang` |

**What boot refuses**, naming collection and field: one that does not exist or is named twice, a field that `liveWhen`
compares or that otherwise says whether an entry is public, a field that holds blocks (`omitHiddenBlocks`), a reference to
users or to a collection that is not listed, a member of a file in the media library, such as `photo.alt`, and a field of a
referenced entry that its own collection does not name. With a field that names such a file it refuses to start without a
provider of `media@1` and `media-view@1`, with one that does not know a language the files are written in, and when no
trigger runs a pipeline with `delivery.markDependents:media`. It also refuses a collection with a change that reaches no `delivery.markDependents:<type>`. A change is every step
in a pipeline with a trigger that stores or removes an entry or one of its translations: the write and remove steps of the
`content@1` module, such as `content.update:<type>`, and `workflow.apply:<type>` and `workflow.applyScheduled:<type>`. After
each, the pipeline runs `delivery.markDependents:<type>` or raises an event that triggers a pipeline with it.

**What is in it.** An entry is in the file of a locale while it is public there and exists there, as `_translations` says, so a
required text that was emptied is `null` in it. With `fallback` it is in the file as well while the default language fills the
required localized fields the locale lacks. Its id is always written; status, times and anything about who edited it never are.

| Field | In the file |
|---|---|
| text, slug, enum, number, boolean | the stored value, `null` when empty |
| date | milliseconds |
| rich text | the stored HTML with its internal links resolved by `site@1`; a link to something that is not published, or to a type this module does not deliver, is replaced by its content, so the public file names no id of it |
| json | the members named as in a field grant, `openingHours[].day` or `address.city`, and `tags[]` for a list of plain values. A member that holds an object or a list where a plain value is named is left out, with one warning in the log. **`{ whole: "openingHours" }` publishes everything in the field, also members that are added to it later.** An internal reference inside json stays as it is stored |
| a reference to a listed collection | `{ id }` and the fields named as `department.name`, one level deep; `null` unless that entry is in the file of its own collection in this locale |
| a reference to a page | the same with `_path`; a page type need not be listed for `{ id, _path }` alone |
| a file of the media library (`ref` to `media`), of the entry or of a referenced one (`author.portrait`) | its public object: address, name, type, size and dimensions, `alt`, `title` and `description` in the language of the data file (`null` when it has none, also with `fallback`), `provenance.origin` and `textOrigin.<text>.kind`, which say whether a person or an AI made the file and each text, `focus`, `framing` with the displayed `width` and `height`, and `variants[]`, empty for a picture that cannot be read. `null` while it is in the trash or gone. No tool, model, folder, time, key or state |

An entry of a delivered type carries `_path`. One whose page is not delivered, or lies below `unlistedPaths`, is left out,
and a reference to it is `null`. After the delivery state was lost, an entry whose page waits for its first render keeps
the address of that page, see "After the delivery state was lost" above. **One with `seo.noindex` stays in the file**: the file is what a public list of the
collection shows, and a list should not lose an entry because search engines are asked to skip its page. To hold an entry
back, give the collection a yes/no field and compare it in `liveWhen`.

```json
{ "version": 1, "collection": "team", "locale": "de", "total": 42, "files": 1, "revision": "9f2c4b0a77d1e358", "items": [{ "id": "…", "name": "…", "department": { "id": "…", "name": "…" } }] }
```

- A split collection continues in `de.2.json`, `de.3.json`; `files` is their number and `total` counts the entries of all.
- `revision` names the content and is the same in every part of one export. A reader that meets two revisions while it
  loads the parts starts over once.
- `version` rises only when an existing member changes its meaning or goes. A reader ignores members it does not know and
  treats another `version` as no file.
- There is no time in the file, so the same content gives the same bytes. A site without locales gets `und.json`.
- `DataFile`, `DataItem`, `DataMedia`, `dataFileName` and `dataFilePath` of `@michaelthielemann/kestrel-delivery-static/data-format`
  describe the format; that subpath imports nothing.

**When it is written.** `delivery.markDependents:<type>` asks for the files of `<type>` and of every collection that shows
one of its fields. `delivery.requestIndexes`, and a page that starts or stops being delivered or moves, ask for the files
that show a path: those of page types, with a reference to a page or with rich text. With `"background"` the export runs
`dependencies.indexesDelayMs` later, before the next render, so a withdrawn, trashed or deleted entry is gone from the files
and their `.gz` copies about a second after the save, also during a backlog of renders. With `"events"` each collection
raises `delivery.dataStale` (`{ type, coalesceKey: "data:<type>" }`), and boot fails unless a trigger runs
`delivery.exportData` on it; give that pipeline a lane of its own and `delayMs: 1000`.

`delivery.markDependents:media` asks for the files of every collection with a public entry, its own or a referenced one,
that names a changed file of the media library; a file no entry shows costs one short read per field and starts no export.
Run the step on `media.updated`, `media.deleted`, `media.trashed`, `media.restored` and `images.variantsChanged` (see
"Dependent outputs"). What takes content out of the data files is told at once: a file the public may no longer see, as well
as an entry that is withdrawn, deleted or no longer covered by `liveWhen` and a page that is no longer delivered. So is
every change while the library cannot say what the public may see, and the step then fails with the cause. The other changes
in the media library come in long rows while many pictures are rendered, so they leave a collection a rest of ten times the
duration of its last export, five minutes at most: the first change after the rest is told at once, and those within it
together at its end, so the last one always arrives. That is about two seconds with 1,000 entries and 17 with 10,000. A rest
ends early when the module closes. After a crash within a rest the recovery pass puts the files and the pages that read them
right.

Every run builds the files of a collection anew from the stored documents, one run per collection at a time. When an entry
changed while it read, it reads again before it writes, and when one changed while it wrote, it runs once more, so a slow
export does not bring back what another process has taken out. A run that fails leaves the files as they were, is retried
after `dependencies.backoffSeconds` and shows in `exports.data` of `delivery.readStaleStatus`: the latest time, the
entries of all collections and the first error with its collection.

Every file is written again after a start, so a changed option takes effect without a save: about a second later with
`"background"`, and with `"events"` with the first `delivery.requestIndexes` or `delivery.resumeStale` of the process.

**What the recovery pass repairs.** `delivery.resumeStale` asks for a collection whose last export failed, ran with another
configuration, from other stored entries or with other paths of the pages it shows, or whose files may hold anything but
what that export wrote. That repairs a
lost event, and what an older process writes late during a rolling deploy, also when it is closed in the middle of the
write (see "Two processes at once" above). Without a cron for the step both stay until the next export.

A change in the media library leaves nothing to compare, so every pass exports each collection whose files show pictures or
other files. A file that comes out the same is not written, and `revision` stays. Every export of such a collection also
marks the pages whose last render read the files in another state than it wrote. So a page follows as well after a crash or
a lost event, and one that is right is not rendered again. Only while two processes run that list other fields for the
collection, as in a rolling deploy, each export asks once more for the pages the other process rendered. When the new
configuration no longer names a file of the media library in a collection, no export marks the pages the old process
rendered last: once it has ended, run `delivery.markAll:<type>` for the types that read the data files. Comparing costs the
reads: with 10,000 entries and as many pictures about 1.7 seconds per pass, with 1,000 0.15 seconds. Boot warns
(`data-media-recovery`) when no trigger runs the step.

**What is removed.** The files of a collection or a locale that is no longer listed go after the next start, and in every
recovery pass while one turns up again; each only while it still holds what the module wrote. After a restore of the
database, whose records are older than the files, the first recovery pass tells those of a type and a locale in the content
model by their format. A file of the site's own stays, with a warning when the module has a record of a file at that address. The files
of a listed collection belong to the module: it overwrites them, and an export removes every part above the number it
needs, whatever is in it.

**Size.** 10,000 entries with a reference make 1.6 MB, uncompressed, and 12 MB with 1,000 characters of text each. A picture
with five sizes adds about 930 bytes to its entry, 9.3 MB for 10,000 (0.3 MB with gzip). One file
works well up to about 2,000 entries with text; a written file above `data.warnBytes` (4 MiB, uncompressed) logs a warning
that names `itemsPerFile`.

**Serving the files.** Protect `/_data/` no less than the most protected entry in it, send `Cache-Control: no-cache`, and
compress `application/json`. With a collection listed, `/_data` counts as one of the `reservedPaths`: no page or asset is
written at it or below it, and boot warns about a page that was delivered there before. An origin answers the files with
`delivery.readData`:

```ts
triggers: [{ http: "GET /_data/:collection/:file", pipeline: "serveData" }],
```

```ts
definePipeline({ name: "serveData", steps: ["delivery.readData"] });
```

The step builds the answer from the stored documents, byte for byte as an export would write it now, so it needs no
export and a render that reads it is never behind; the page is rendered again when anything the file shows changes. Only
a change in the media library shows no sooner than it is told, or an export has found it (see "When it is written"). It
checks no permission. Requests for one file share a build, and an answer is kept and given again until a document, a
delivered path or a link it shows has changed. Measured with 10,000 entries in SQLite: 5 ms for an answer that is kept,
where a public list of 100 of them takes 9 to 25 ms; the first request after a change takes 0.2 s, 0.3 s with 1,000
characters of text, in which the process is never held for more than 20 ms, and 0.9 s when each entry shows a picture.
The kept answers take up to 16 MiB, or the size of the one answered last when that is larger. In a composition with
`authz-roles`, end the pipeline as for the search index above.

## Dependent outputs

A published output (document × locale) shows more than its own document: the settings, the documents its blocks
reference, lists, the paths of the pages it links to, media. Each render records what it read, and a change to any
of it re-renders the output without the document itself being saved.

**What is recorded.** The paths `site.resolveLinks` answered for the document's links, and every read the renderer
made through this instance, in the same process, while it rendered. Reads are observed through
`@michaelthielemann/kestrel/reads`: `content-default` notes the documents, single types and filtered lists it answers,
`media-default` the media items, `site-default` the document a path resolved to (or the slug lookup that found
nothing). A renderer that fetches its page through this instance's API in the same process (a server-side rendered
frontend calling `/api` in memory) is observed completely. Reads of the published document itself are left out,
because its own save publishes it. The dependencies of one render are kept as one set in
`delivery_dependencies` and `delivery_dependency_sets`; a render that read more than
`dependencies.maxPerRender` things keeps one row per type for its largest groups instead. With
`dependencies.rendererReadsDocument: true`, a render in which the renderer did not read its own document is stored
with unknown dependencies and logs one warning per type: the reads were lost (another process, a socket, a cache).

**Not tracked.** Reads made in another process, over a socket, or answered from a cache kept across requests, and
lists bounded by time ("upcoming events", `date >= now`), which change without a write. For those,
`dependencies.maxAgeSeconds` makes `delivery.resumeStale` re-render every output older than that.

**Marking.** `delivery.markDependents:<type>` runs on a change event and takes the changed ids from the payload's
`id` and `ids`. It first asks for the data files that show `<type>`, and with `media` for those that show a changed file (see
"Data files"). It marks every `live` or `error` output whose last render read one of those documents, any document
of `<type>` as a whole, a list the store now puts one of them in (`content.list(<type>, { ...filter, id })` decides,
so list filters are never evaluated here), or a link whose path or published state changed. An output with a link to a
page that got a new path, or its first one, waits until that page is delivered there, see "Links to a new or moved page". Outputs with unknown
dependencies are marked by every change. Drafts are never marked, and a re-render raises no content event, so a
change marks each dependent output once and a cycle of pages that show each other ends after one round.

**Moved paths.** `delivery.markMoved` runs on `site.pathsMoved` and takes `{ type, id, locale, from, to }` entries
from the payload's `moves`. It marks the `live` or `error` outputs of every moved document in every delivered locale, not only in the locales
listed, because each output embeds the paths of all locales of its document and would keep linking to a path that is gone
(a renamed English parent slug also marks the German output of its subpages). A change of the document itself would not mark
them. The status rows are looked up by type and document, so a row a 5.x release created under a random id is marked as
well, and then every output that linked to one of them at a path that is no longer current, as soon as the document is
delivered at its new path. A move therefore costs one
render per delivered locale of each moved document. The re-render stores each output at its new path; the old path's files are removed after the time
below unless another output owns them, so two pages that swapped slugs each end up at their new path.

**The old address for a while.** A host that answers from the stored files learns of the redirect only when it fetches
`redirects.json` again. So the files at the old path stay for `movedFilesSeconds`, 120 by default, after the page is
delivered at the new one; `sitemap.xml`, the llms files, the search index and the data files name the new address only.
For that time the old file stays public as it was: a text the move's save changed or took out is still readable there, and a
save that also set `noindex` leaves the old page without it. A text that must be gone at once needs a withdrawal.
Keep it above the interval at which the front server fetches the list, 60 s in `../../examples/nginx-njs`, plus a few
seconds. When the time is over, a file is deleted only while it is still the one this page had stored there and no other
page is delivered at the path; a withdrawal deletes it also when it was altered since. The time is stored with the row: a process that starts later deletes what is due, and with
`dependencies.render: "events"` the next `delivery.resumeStale` after it does. A page that is withdrawn, deleted or
trashed, or whose address is redirected or gone, loses its files at once, those of an earlier move included. With
`movedFilesSeconds: 0` the files go with the move.

```ts
triggers: [{ event: "site.pathsMoved", pipeline: "pathsMovedDelivery" }],
definePipeline({ name: "pathsMovedDelivery", steps: ["delivery.markMoved"] });
```

**Links to a new or moved page.** An output that links to a document keeps the old path while the stored files of the document lie
there, as `delivery.deliveredPaths` answers it, and is marked when they leave it: the document is delivered at its new
path, another page has replaced its files, or it is withdrawn. So while a render fails at the new path, the links of the
stored files still lead to the page, in each locale on its own, as long as nothing redirects its old address: with
`redirects.export` that needs `waitForDelivery`, without which the old address is redirected at the move to one without a
page. The mark is stored before the document's new address, and the outputs are looked for once more when it is stored, since
one may have been rendered in between. The note of the render in `delivery_state` stays until that second look is done, so
when the process ends or a look fails, `delivery.resumeStale` repeats it, and no output is left with the old link.

The same holds for a document that is published for the first time, or again after it was withdrawn: the outputs that link to
it are marked once it is delivered, and show no link until then. An address that is redirected or gone counts as delivered.
So does every address of a type or language this module does not deliver.

An output is rendered with the current paths of all its links whatever marked it, and then shows the new path of a page that
is not delivered there yet. The commonest case is a page that is moved together with its subpages and links to one of them:
it is rendered at its own new path, and its link leads to nothing while the render of that subpage fails. The same holds for
an output that is saved itself meanwhile, that shows another document which changes, or that links to a second moved page
which is delivered. An output that read a whole type, such as a menu of all pages, or whose dependencies are unknown is
marked at once. So is a filtered list when a document it did not show before belongs to it: the list shows its link
while the render of the document still waits or fails.

**Where a page is served.** `delivery.deliveredPaths` lets the steps after it ask, at the moment they need it, at which
address the last stored files of a document lie: `{ delivered: true, path }`, with `path` `null` while there are none, and
`{ delivered: false }` for a type or a language this module does not deliver. While the render at a new address fails, that
is still the old one. A step that publishes addresses, such as `redirects.export` with `waitForDelivery`, names only those.
The function answers `TRANSIENT` when the status rows cannot be read.

`delivery.pathsChanged` (`coalesceKey: "paths"`) is raised after renders that changed at which address a page is served:
delivered for the first time, moved, or withdrawn. With `dependencies.render: "background"` the loop raises it once per
window of `dependencies.indexesDelayMs`, again after `dependencies.backoffSeconds` when that failed; with `"events"` every such render raises
it, and `events-queue` makes one run of them. A process may end in between, so where a pipeline stores what a step after
`delivery.deliveredPaths` answers, the event is also raised about a second after every start. Boot fails when no trigger runs
such a pipeline on the event. Put it on a cron too, which makes up for a run that failed.

```ts
triggers: [{ event: "delivery.pathsChanged", pipeline: "refreshRedirects" }, { cron: "*/5 * * * *", pipeline: "refreshRedirects" }],
definePipeline({ name: "refreshRedirects", steps: ["delivery.deliveredPaths", "redirects.skipCurrent", "redirects.export"] });
```

**Re-rendering dependents, never inside the request.** `dependencies.render` chooses who renders an output marked because something it depends on changed (the saved document itself is published by `delivery.publish`, see "Publishing on save"):

- `"background"` (default): the process that marked it, in a background loop of its own that starts with the first
  mark and renders one output at a time. The loop is detached from the request: the request never waits for it.
  Other processes' loops never render a row claimed here. In a local start (`boot({ localStart: true })`, a start of the
  release on a copy of the data) the loop does not run and the stored files are not searched: what is due stays
  recorded for the next ordinary start.
- `"events"`: every mark raises `delivery.outputStale` (`{ type, docId, locale, coalesceKey }`) through `events@1`,
  and a pipeline with `delivery.republishOutput` subscribed to it renders the output. With `events-queue`, at
  most one job per output is pending at a time, and the pipelines belong in lanes of their own, so re-renders and
  the exports never delay other queued work and the index files never wait for a re-render backlog:

```ts
modules: [
  {
    use: "@michaelthielemann/kestrel-events-queue",
    config: { lanes: { pages: ["republishOutput", "refreshLlms", "refreshSearch"], indexes: ["refreshIndexes"] }, delayMs: { refreshIndexes: 1000, refreshLlms: 3000, refreshSearch: 3000 } },
  },
  {
    use: "@michaelthielemann/kestrel-delivery-static",
    config: { types: { pages: {} }, siteUrl: "https://example.org", robots: { policy: "allow" }, llms: { full: true }, search: { enabled: true }, dependencies: { render: "events", rendererReadsDocument: true } },
  },
],
triggers: [
  { event: "page.updated", pipeline: "pageDependents" },
  { event: "settings.updated", pipeline: "settingsDependents" },
  { event: "media.updated", pipeline: "mediaDependents" },
  { event: "media.deleted", pipeline: "mediaDependents" },
  { event: "media.trashed", pipeline: "mediaDependents" },
  { event: "media.restored", pipeline: "mediaDependents" },
  { event: "images.variantsChanged", pipeline: "mediaDependents" },
  { event: "delivery.outputStale", pipeline: "republishOutput" },
  { event: "delivery.indexesStale", pipeline: "refreshIndexes" },
  { event: "delivery.llmsStale", pipeline: "refreshLlms" },
  { event: "delivery.searchStale", pipeline: "refreshSearch" },
  { cron: "*/5 * * * *", pipeline: "resumeStalePages" },
],
```

```ts
definePipeline({ name: "pageDependents", steps: ["delivery.markDependents:pages"] });
definePipeline({ name: "settingsDependents", steps: ["delivery.markDependents:settings", "delivery.requestIndexes"] });
definePipeline({ name: "mediaDependents", steps: ["delivery.markDependents:media"] });
definePipeline({ name: "republishOutput", steps: ["delivery.republishOutput"] });
definePipeline({ name: "refreshIndexes", steps: ["delivery.exportIndexes"] });
definePipeline({ name: "refreshLlms", steps: ["delivery.exportLlmsFull"] });
definePipeline({ name: "refreshSearch", steps: ["delivery.exportSearchIndex"] });
definePipeline({ name: "resumeStalePages", steps: ["delivery.resumeStale"] });
```

Every other page event (`created`, `restored`, `translationRemoved`, `deleted`) and every collection a page can
show needs its own dependents trigger the same way, and the pipeline that writes it must emit the event
(`examples/minimal`'s `setSettings` emits `settings.updated` after its atomic group). The
`media.trashed` and `media.restored` triggers belong to a deployment that composes `media-default`'s
trash pipelines; without a pipeline that raises them, boot warns about each.

Boot fails with `"events"` unless a trigger runs `delivery.republishOutput` on `delivery.outputStale` and
`delivery.exportIndexes` on `delivery.indexesStale`, and, with `llms.full`, `delivery.exportLlmsFull` on
`delivery.llmsStale` and, with `search.enabled`, `delivery.exportSearchIndex` on `delivery.searchStale`; it also fails under `events-direct`, which would run every re-render inside the request that
marked it.

**Every page at once.** `delivery.publishAll:<type>` renders every entry of the type. When the module behind `site@1` still
computes the addresses of the pages after a start, or compares them with the entries, the step waits until they are up to
date, for ten minutes at most, and logs that it waits; otherwise a script that starts the site, publishes everything and
stops would write every page to the address from before a change of the routes. `kestrel.health()` names that work as the
`progress` of the module. When the addresses are not complete in time, could not be computed, or the process stops, the
step renders nothing and answers 503. No other step waits: the pages rendered one by one and the index files follow the
addresses in use, and are rendered again once the new ones are. A script that writes the index files runs
`delivery.publishAll` before them.

**Index exports.** `delivery.requestIndexes` belongs after every step that changes what the index files list:
`delivery.publish`, `delivery.unpublish`, a settings change, `delivery.publishAll` or `delivery.markAll`, and the
pipeline that runs `delivery.checkBuild` at boot, so a changed `siteUrl` or `robots.policy` reaches the files after a
restart. It runs nothing itself:

- With `"events"` it raises `delivery.indexesStale` (`coalesceKey: "indexes"`) and, with `llms.full`,
  `delivery.llmsStale` (`coalesceKey: "llms"`), and with `search.enabled` `delivery.searchStale`
  (`coalesceKey: "search"`). The events carry no other data: coalescing keeps the first event of a
  window, and every export reads the current state. With `events-queue`, `delayMs` holds each job back for a fixed
  window, so one export follows a burst of saves; a delayed pipeline is never relayed into the request.
- With `"background"` the loop exports the index files once `dependencies.indexesDelayMs` (default 1000) passed
  after the first request, before its next batch of at most five renders, so the files never wait for a re-render
  backlog. A later request inside that window joins it without moving it. A failed index export is logged and
  retried after `dependencies.backoffSeconds`, and the renders go on; a new request still exports once its own window
  passed, so the first save after an outage is not held back by the backoff. The search index files and llms-full.txt are exported once no render
  is due and no index window is open, with the same retry, and while such an export reads the stored pages it lets an
  index export that came due run between two of them.

After each re-render, llms-full.txt and the search index are asked for again (they read the HTML), and the index files only when the
output's path changed or the output started or stopped serving a file; a `live` output that fails and keeps its path
asks for nothing.

`delivery.resumeStale` asks for the index files, llms-full.txt, the search index and the data files, each only when it is
behind:

- its last export failed, was cut off or never ran;
- `delivery.requestIndexes` was called since that export began, or the configuration or the site name and description
  that the files show differ;
- a page was published, changed, moved or withdrawn since that export read the pages. llms-full.txt and the search index
  also count a render that left the document as it was;
- a file may hold anything but what that export wrote (see "Two processes at once" above).

This repairs an export that was lost with its process or dead-lettered, and removes a deleted page that never got its
export. A pass with nothing to do writes nothing, starts no export but those of data files that show the media library
(see "Data files") and reads no page: it looks through the status rows of
all delivered pages only when one was written since the last look, with `claimTtlSeconds` of margin. With 2,000 pages on
SQLite that look takes about 30 ms, a pass without it about 4 ms. A pass that removes the status row of a deleted page
records the request in `delivery_state`, so a restart before the export does not lose it. A changed `siteUrl` or
`robots.policy` reaches the files after a restart about a second later with `delivery.requestIndexes` in the pipeline that
runs `delivery.checkBuild`, otherwise with the next recovery pass.

An llms-full.txt export keeps the Markdown of each page in memory, keyed by the status row's version and the key of
its HTML file, and reads and converts only the pages written since the last export; the kept Markdown is bounded to
8 Mi characters (about 16 MiB), and pages beyond the bound are read on every export. Each export that could reuse a
page lists the prefix once (`list(prefix)`) and reuses a page only while its HTML file is listed with the size it had
when it was read. `blobstore@1` exposes no other version of a file, so a write from outside the module of the same
size to the same key is missed until the next render of that output or a restart.

A render that fails keeps the previous output (`state: "error"`), with two exceptions. After a failed blob write the pages of
formats written before it, and a page whose gzip copy could not be written, can already hold the new render while the
row reports `error` with the previous path. And when a late render of another page had replaced the file, that file is
removed and the row has no `path` (see "Concurrent renders, unpublish, crashes"). The failed render records `staleError` and is tried again after
`dependencies.backoffSeconds`, up to `dependencies.maxAttempts` times; with `"events"`, set both to the event
delivery's own values. A failed render of `delivery.publish` or `delivery.publishAll` marks its output the same
way, as its first attempt: the loop renders it after the first backoff, and with `"events"` `delivery.resumeStale`
raises its job once that backoff has passed. When one of them fails for an output that is marked already, it replaces
`staleError` and `staleReason` with its own and leaves the number of attempts as it is, also after the last one. A render that
throws counts as a failed attempt. Rows of a type or a
locale that is no longer delivered are never marked; the recovery pass unpublishes those of a type or locale removed
after the first pass recorded the delivered set (see `delivery.resumeStale`).
The loop claims up to five marked outputs at a time and renews the claim before each render; a row whose claim
another process took over in the meantime is left to that process. Every render is bounded by `dependencies.renderTimeoutSeconds` per format (times the
number of formats, it must stay below `claimTtlSeconds`): a
render abandoned at the timeout is never written, but keeps its memory until it settles, and
`readStaleStatus.abandoned` counts those.

**Concurrent renders, unpublish, crashes.** Every status write compares and increments the row's `version`, so an
older render never overwrites a newer write. A render that loses marks its output again whenever that output is still
`live` or `error`, so the newer write is always followed by a render of the current content.

A render that read a page before it was withdrawn never stores it as `live` afterwards, however long it takes. A render stores a status
row before it reads the document: an output without a row gets one, and a `deleted` row becomes a `draft`. So a document
is removed or set to draft either before the render reads it, and the render finds nothing to deliver, or after the row
was stored, and the withdrawal raises the `version` the render compares. A render only ever updates the row it began
with and never creates one for a finished page, so it also loses after `delivery.resumeStale` has removed the `deleted`
row. The `version` of a new row starts at a random number, so a row stored for the same output later, such as after a
restore, never has the one an old render compares. Until its first render ends, `delivery.readStatus` leaves such a row
out. A page that is restored gets a row that is no longer `deleted`, which the removal of old `deleted` rows leaves
alone, so its render is stored.

The withdrawal also removes the files such a render has already stored, which it finds in the note the render wrote before
its first upload (`lost-render:<id>`, see below). One case is left: an upload the store completes only after the withdrawal
succeeded. Its file is online until the render ends, which removes it right after the upload. When the render hangs or its
process stops in between, the first `delivery.resumeStale` after `claimTtlSeconds` since the note removes the file. An
upload that takes even longer is removed by its render alone, so its file stays if the process stops at that moment.

When the process dies during the first render of a page, no recovery pass renders that page, unless the pass finds files
of it online. The next `delivery.publish` of the page does, and so do `delivery.markAll` and a `delivery.checkBuild` that
sees a new build or a restored database.

`delivery.publish` of a page that is no longer published repeats itself when an older render stored the page in
between, and succeeds only once the page is offline. When other writes change the status of an output before each of five
attempts, it renders the remaining locales and then answers `TRANSIENT` with the
[reason](#reasons) `output-contended`; publish the page again then. `delivery.publishAll` logs such an output as an
error, counts it among `errors` and goes on with the other pages.

A render can also end after its page left the path: it was deleted, moved, or set to draft and renamed meanwhile. Right
before each upload it reads its status row again and stores nothing once the row changed and no longer serves the path.
When the page leaves during the upload itself, what happens to the files depends on who has the path by then:

- nobody: files that still hold what the late render wrote are removed, never one another page stored since;
- another page that is delivered there and whose file the late render replaced: that page is rendered again, also when it
  is rendering at that moment, and a warning names the path and both pages. Its status row records that the file is not its
  own: when the page moves, is withdrawn or fails to render before it was rendered again, the file goes at once, without
  `movedFilesSeconds`. After a failed render the page then has no `path` and answers `404` until a render succeeds;
- a redirected page that kept its files there: files that hold what the late render wrote are removed, because they are
  no longer the redirected page's, and its status then says `filesKept: false`; files of its own stay. The same warning
  is logged.

**Whose file it is.** Each status row records the sha256 of the files its own last render stored (`writtenHashes`). A
redirected page keeps only files that still have such a hash; any other file at its address holds the output of another
page and is removed, unless another page is delivered there. The address then answers `404` until the redirect in front
of the files answers it. The same check decides when a page leaves a path that a redirected page or a page whose own move
is not rendered yet still names: a delivered page there is rendered again unless its file is already its own.
`llms-full.txt` and the search index take no text from a file with another hash and log a warning that names the page,
also right after a restart.

This has three consequences:

- **Files rewritten outside this module.** A job that changes delivered HTML in place, to minify it for example, makes the
  file count as foreign. `llms-full.txt` and the search index then hold no text of that page until its next render, and
  the page loses the file when it is redirected. Do such work in the renderer.
- **A process killed during an upload.** When it stops between storing a page's new file and writing its status row, the
  file has a hash the row does not know. The page itself is served, but its text is missing from `llms-full.txt` and it
  is missing from the search index until the first `delivery.resumeStale` after the start has marked it and it is
  rendered again.
- **A redirect during a page's own upload.** When a page is redirected while an earlier render of it is still uploading,
  the files that render stores are removed, because the row no longer tracks them. In this case alone a redirected page
  loses files of its own, and its address answers `404` until the redirect in front of the files answers it.

A row without a hash says nothing about its file, so no page goes offline for it. That is a row stored before 7.0 and not
rendered since, or one that an earlier release wrote again after a rollback: the hashes count only while the row still has
the version they were written with. A redirected page keeps such a file, records the hash it has then and logs one
warning that names the address, so that you can check it. Only when another page is known to have written the file since, a
late render or a page that leaves the path, it counts as foreign. Damage from before 7.0 is therefore not found; rendering
every page once after the update repairs it, except at redirected addresses (see the upgrade guide).

Before the first upload each render notes the path, the keys and the hashes in `delivery_state` (`lost-render:<id>`) and
drops the note once its status row is written and the outputs that link to a new address are marked. A note that stays,
because the process stopped in between, the blob store could not remove a file or the outputs could not be read, is settled the same way by `delivery.resumeStale`: a note of an earlier process by the
first run after the start, any other once `claimTtlSeconds` have passed. With the usual cron of five minutes, a page such
a stop damaged is rendered again after at most five minutes and the time the render waits. A note whose files are not all
stored as noted stays until `claimTtlSeconds` have passed, so an upload that lands only after the first run is still
found; then it is dropped, without a log line or a render when it never matched a file. Files the store refuses to delete
also show on the status of the output. A render whose note cannot be written stores nothing and
counts as a failed attempt. `delivery.unpublish` leaves a `deleted` row for every locale
(also one that was never rendered), which `delivery.resumeStale` removes
after `claimTtlSeconds`; reads return it only while a file it left is still stored.

**Removes exactly what it wrote.** Each status row keeps the blob key its own `live` or `error` output wrote per
format, taken from the renderer's own `extension`, not derived from the format name – a renderer whose extension
differs from its format leaves nothing behind. Unpublish, a slug or locale change, a losing or partly failed render's
cleanup and the tombstone sweep all remove exactly those recorded keys, and a re-render that no longer writes a key
its previous render did removes that one key too, whether or not the path itself changed; only a key that still lies
under the path being cleaned up is ever touched, and a path or key that another live or error output still owns is
never removed. A row written before this was recorded derives its keys once, the same way an unpublish always did,
from its path and the currently configured formats, and remembers the result for the next removal instead of
deriving it again; recorded keys that no longer lie under the row's own path (an older process moved it without
knowing about them) are never trusted and are derived afresh the same way; that derivation is only ever recorded onto
a row still at the path it was derived for, so a render that lands back on its own recorded path right after the
move never has its own, correct write overwritten by the stale derivation. A re-render that writes fewer keys at the
same path removes the difference without recording a path change, so it never marks its own output stale over its
own cleanup; `delivery.exportLlmsFull` reads each page's own recorded `html` key the same way. A switch to draft, a
slug or locale change, a re-render that writes fewer keys and a partly failed render at a new path record the keys
they are about to remove on the status row, in the same write that changes the row, and clear that record only once
every removal succeeded. A `deleted` row stays until its recorded keys are removed.

**A file the blob store does not delete.** An answer other than success or `NOT_FOUND`, and a store that throws, is a
failed deletion, unless reading the key then shows that the file is gone, for example because someone removed it by
hand. When that read fails too, the file counts as still stored. The other files are still deleted, the save, the trash or the delete itself succeeds, and one line per
output goes to the log. The output is marked and the deletion is repeated like a failed render: after
`dependencies.backoffSeconds`, up to `dependencies.maxAttempts` times, by the background loop or with `"events"` by the
job `delivery.resumeStale` raises. Such a repetition renders nothing. For an entry that was trashed or deleted, the
repetitions are those of the recovery pass, because a 6.x process on the same database would take a deleted row that is
due again for ever. After the last attempt `staleFailed` is `true`, and every recovery pass at
least `claimTtlSeconds` after the withdrawal still tries once, so the page goes offline after the store accepts
deletions again; `delivery.retryStale` asks for it at once. A restart changes nothing about this, since the files are recorded on
the status row. Each repetition checks again: it deletes nothing at a path another output serves by then and nothing the
row has written again since, so a page published again in the meantime keeps its files. The module puts no time limit
of its own on a call to the store; that is the job of the provider (`timeoutMs` of `blobstore-s3`).

**Changes that overlap a render.** A render reads a document for the first time; the document changes and is
marked before the render has recorded its dependencies, so the mark finds nothing. To close that gap without
comparing clocks, `delivery.markDependents` first takes the next number of a sequence kept in `delivery_state`
(compare-and-swap, so every process agrees on the order) and records the change under that number in
`delivery_changes`, and only then looks for dependents. Every render reads the sequence before it reads anything
else, and after its status write it looks at the changes numbered above that: when one of them touched something the
render read (a document by id, or any document of a type it listed or read as a whole), the output is marked again
before its old mark is cleared. A change numbered at or below the render's start was made before the render read
anything, so the render saw it; a change whose record appears only after that look starts its own search for
dependents afterwards and finds the dependencies the render has just recorded. Removing a path's files is recorded
the same way, so a page that moved onto the path in the meantime is marked and writes its files again. Only the last
10 000 changes are kept, pruned by number; a render that started before the kept range counts as overlapped. A
failed render that stays marked for its retry keeps its attempt count and backoff; a change of the output's own
document is left to that document's own publish. A move is not: `delivery.markMoved` records the moved documents before it
looks for their outputs, and an output that was being stored meanwhile is marked again, because its address may have changed
with a parent.

**Dependency sets** are written as `pending` before the status row names them, become `current` after the status
write and `retired` when a later render replaces them, so a crash leaves either the previous complete set or a
pending or retired set that `delivery.resumeStale` adopts or removes; it reads no set that is in use. The one way a
removed page can remain is a process that stops between a losing render's file write and its cleanup.

**Operations.** `delivery.markAll:<type>` marks every output of a type, creating a marked row for a document that
was never delivered (drafts are checked and never rendered), and answers `{ marked }` at once.
`delivery.checkBuild` compares `payload.build` with the build stored in `delivery_state`; on a change it marks every
output of every delivered type and stores the build only afterwards, so a failed or interrupted run marks again on
the next start. Run it after every deploy: every output is then re-rendered, and its dependencies recorded by the new
code. It answers `{ changed, restored, marked }`.

No trigger runs a pipeline at boot. The host runs the one that holds `delivery.checkBuild` itself, once after
`start()`, with a build id it supplies (a commit hash or release version, for example):

```ts
await kestrel.start();
await kestrel.run("deliveryBuildCheck", { trigger: { kind: "event", name: "boot" }, payload: { build } });
```

Without that run, a new build renders nothing again, a restore is never detected, the index files are not exported at
boot and the one-time removal of orphaned page outputs (see below) never runs, since it waits for the check.

**A restored database.** A database restored from a backup holds older status rows than the files under `prefix`.
`delivery.checkBuild` learns of a restore from `result._databaseRestoredAt`, the member that
`replication.checkRestored` (replication-sqlite) and `backup.checkRestored` (backup-blobstore) set to the start of
the boot that wrote the latest reported restore of the database file, or to `null`; a missing member means no
restore. A prepared restore (`replication.prepareRestore`, `backup.restore`) is reported, and so is backup-blobstore's
restore of a missing file under `restoreOnStart`, which brings back a periodic backup: on an ephemeral disk with that
module, every start renders every output again. Put the step of the module whose `file` is the database directly
before `delivery.checkBuild` in the pipeline that runs it at boot:

```ts
definePipeline({ name: "deliveryBuildCheck", steps: ["replication.checkRestored", "delivery.checkBuild", "delivery.requestIndexes"] });
```

A step between the two that writes `result`, such as `delivery.resumeStale` or `delivery.readStaleStatus`,
replaces the result and drops the member, and the boot check accepts that pipeline; the restore
then goes unnoticed. Without one of the two steps before it, no step after `delivery.checkBuild` in that pipeline may
write `result`: the boot rejects it with `optional-read-order`, because `delivery.checkBuild` optionally reads
`result._databaseRestoredAt`. Run steps such as `delivery.resumeStale`, `delivery.markAll:<type>` or
`delivery.readStaleStatus` in a pipeline of their own there.

The check stores the last value it handled in `delivery_state`, which the restored database cannot hold for its own
restore. A value that differs from it is a restore: `delivery.checkBuild` records the one-time removal of orphaned
page outputs (see below) as done, marks every output as for a new build, stores the build, then stores the value,
logs a warning and answers `restored: true`. When one of these steps fails, or the boot stops before the check runs,
the next check told the same value handles the restore again. Nothing else counts as a restore: an unclean stop, a
crash during a re-render backlog, a restart, a second process on the same database (which persistence-sqlite,
replication-sqlite and backup-blobstore refuse at boot unless `allowConcurrentProcesses` is set) and replication-sqlite's
rebuild of a missing database file under `restoreOnStart` (on an ephemeral disk, every start) leave the stored build
as it is. The one exception is a rebuild from a generation placed with `origin.json` (see "Replica layout" in the
replication-sqlite README): replication-sqlite reports that one, and `delivery.checkBuild` renders every output again.
Any other rebuild brings back the replica as of its last shipped WAL frames; after a stop without teardown, the
pages saved since the last `replication.sync` keep files the rebuilt rows do not know. A database file copied into
place by hand is not detected either. After such a copy or rebuild, run `delivery.markAll` for every delivered type,
or restore through one of the two modules. After a restore every output the restored rows know is
rendered again, but the files of pages created or moved after the backup stay under `prefix`, no status row owns
them, and they are absent from `sitemap.xml` and `llms.txt`. Remove them by hand: they are the `index.<ext>` keys
under `prefix` at paths that no `delivery.readStatus` row reports. Every export rebuilds the index files from the
database.

`delivery.resumeStale` (a recovery net, not the render path) releases expired claims, removes the files a status row
recorded as still to be removed at least `claimTtlSeconds` ago, or before this process started, removes tombstones and orphaned sets, re-raises marks
that are older than a minute, due and unclaimed, for example after a process stopped, and asks for the index exports
(see above).

The recovery pass records the delivered `types` and the content model's `locales` in `delivery_state`. The first pass
on a database whose record carries no full sweep (a database without a record, or one recorded before the sweep
existed, such as the first pass after upgrading to 7.0) unpublishes every status row that is not `deleted` and lies
outside the delivered types or locales, whenever it was removed; a site without locales delivers the locale `""`, so
rows of a locale it had before lie outside. The pass waits as described below while delivered outputs are marked or
rendering, and records the sweep as done only once it has run, so it runs once per database. Before the
upgrade, `kestrel upgrade data` lists what it will take offline (rule `data/undelivered-outputs`); by hand,
`SELECT type, locale, COUNT(*) FROM delivery_publish_status WHERE state <> 'deleted' GROUP BY type, locale`
on a `persistence-sqlite` database shows the same rows to compare with `types` and the locales of the content model.
Add a type or locale back to keep its outputs online. When a type leaves `types` or a locale leaves `locales` after the set was recorded, the recovery
pass turns every status row of that type or locale that is not `deleted` into a `deleted` row that records its files, and
a pass at least `claimTtlSeconds` later, or the first one after a restart, removes them, 500 rows at a time, except at a path a delivered output serves by then. Each
pass counts the rows of the removed types and locales that are not `deleted` and reads them only when there are any,
so a row that a process still running an older configuration renders back during a rolling deploy is unpublished
again. The pass waits while a delivered output is marked or rendering, and while a published document of a delivered
type and locale has no status row yet, so that a page that moves to another locale at the same path (a site that adds
its first locale, for example) keeps its file; `delivery.markAll` or `delivery.checkBuild` with a new build renders
those documents. It logs a warning with the number of unpublished outputs per type and locale and records the new set
in `delivery_state`; a row that changed meanwhile is caught up on the next pass. Adding the type or locale back and
running `delivery.publishAll` delivers its pages again.

Once per database that held status rows when the process set up
(one from an older version), it also removes page outputs under `prefix` at paths no status row has, which older
versions could leave behind after a failed render followed by a slug change. A new or empty database records the
removal as done at setup, so it never runs there, whatever files the prefix holds. A page output is an `index.<ext>`
file whose extension is one of `formats` or one a status row recorded. The root page `<prefix>index.<ext>`, files under
`reservedPaths`, renderer assets this process wrote, and every other file (a media copy such as `media/<id>/index.png`
among them) are left alone. So are the paths at and below a directory under `prefix` that holds a `robots.txt`,
`sitemap.xml` or `llms.txt`, as a deployment of this module writes at its own prefix (`llms.txt` on every index
export): such a directory is taken for another site. Another site below `prefix` that writes none of them (an uploaded tree of pages, a
deployment of an older version) needs its path in `reservedPaths`, as it does anyway so that no page of this
deployment overwrites its home page; an orphaned page below another orphaned path, such as the old children of a
renamed parent, is removed like any other. With a `prefix` that does not end in `/`, the empty one included,
it never runs, because the listing would reach keys of other deployments or the whole blob store. It waits while an
output is marked or rendering, while no output is `live`, or while a published document has no `live` output, and
gives up a run during which a page started to render. It also waits until `delivery.checkBuild` has run in this process. The first run that finds such paths removes nothing and records them; a run at least
`claimTtlSeconds` later removes those it still finds unowned. It checks each path for an owner again right before
removing it and stops when a page of this process starts to render meanwhile, so that page keeps its file; a page
another process writes at that path meanwhile is marked and rendered again. When more paths look orphaned than
status rows own, it removes nothing, logs a warning and records the run. Each removed file is logged, and the
completed run is recorded in `delivery_state`, so it runs once. A restore that `delivery.checkBuild` learns of
records it as done as well, so a restored database never runs it. A restore it does not learn of (see above) of a
backup taken before the removal completed runs it again on the restored database. A failure of this
removal (a file that cannot be deleted, a listing that fails) is logged and retried on the next run; the recovery pass
still succeeds and answers `orphans: 0`. It answers `{ released, swept, dispatched, aged, orphans, undelivered }`, with
`undelivered` listing `{ type, locale, count }` for the outputs this pass unpublished (`locale` is `""` on a site
without locales). `delivery.retryStale` gives outputs whose render or whose deletion of files failed `maxAttempts` times
new attempts, all of them with one run, for example after a store that refused every write or deletion works again.
`delivery.readStaleStatus` answers `{ stale, failed, rendering, unknown, oldestStaleAt, abandoned, exports,
undelivered, orphans, withheld, failures, removals }`, with `undelivered` as `{ at, outputs }` for the outputs unpublished since the delivered types or
locales last changed, or `null` when that change unpublished none, and `orphans` as `{ at, count }` of the last
orphan scan (see below), or `null` before the first one.

`failures` is `{ total, retrying, withoutType }`: `total` counts every render that failed and every address whose file the
blob store did not delete, until it succeeds. `retrying` says how many of the outputs in `stale` failed before; the others
wait because something they show changed. `removals` counts the addresses that still have a file that has to go: those the
store refused to delete, which `total` counts too, those it has not answered for, and the pages of a type or language that
is no longer delivered, which stay online until no other page waits for its render. These are counts over every type,
and they name no entry and no address.

**The entries behind the numbers** come from `delivery.readTypeStatus:<type>`, one type at a time, so that
`authz.require:<type>.manage` before it decides who sees them. It answers `{ failures: { total, outputs }, withheld,
withoutText: { total, outputs } }`, all of that type alone. `failures.outputs` holds the 20 newest as `{ type, docId, locale, path, failedPath, failedAsset, what, error,
reason, since, attemptsLeft }`, and `total` counts all of them. `what` is `"render"` or `"removal"`; for a `"removal"`, `path` is the
address that is still online, and the entry may no longer exist, so that no editor opens it and sees its publish status.
`error` is the text the publish status shows, since a renderer can name one failed part per line: as many lines as fit
into 1000 characters, then `<n> more` for the others. `reason` is that of this `error`, one of the [reasons](#reasons), and
is left out when the cause is not known. `failedPath` and `failedAsset` are those of the publish status, and are left out for a `"removal"`. `attemptsLeft: 0` means that no attempt is planned, because they
are used up or because the failure is not repeated (`no public path` and `value-too-large`); a `"removal"` is still tried by every recovery
pass. `withoutText` names the pages that llms-full.txt, as its last export wrote it, lists without their text because their
elements nest too deep to be converted: the first 20 as `{ type, docId, locale, path }`, and `total` counts all of them.

The step takes every type of the content model, also one that is no longer delivered, since a page of it stays online
while the store refuses to delete its file; any other name fails the boot. For a type that has left the content model as
well there is no step: `failures.withoutType` says how many of `total` belong to such types, and the log lines of the
refused deletions name each with its type, id and address. Repair the storage; the next recovery pass deletes the files.

`orphanScanSeconds` (default `86400`, `null` turns it off) sets how often the recovery pass looks for page outputs no
status row owns, for example the files a lost render left or a hand copy put there. Once the one-time removal above
is recorded as done, the first pass at least that long after the last scan lists everything under `prefix`, finds the
paths exactly as the one-time removal does (same exceptions: the root page, `reservedPaths`, renderer assets, other
sites below `prefix`) and records the time and the number of paths in `delivery_state`, so a restart does not list again.
It never deletes: a scan that finds paths logs one warning (`code: "orphaned-files"`) with the first 20 of them, and
`orphans` in `delivery.readStaleStatus` has their number until the next scan replaces it. The scan waits until
`delivery.checkBuild` has run in this process and while an output is marked, claimed or rendering; unlike the
one-time removal it also runs when no output is live or a published document has none, such as one that stays in
`error`. It does not run with a `prefix` that does not end in `/`, which includes the default empty prefix: the
module then logs once at startup that the scan is off. Each scan costs one full `blobs.list(prefix)`, which on an S3 store
is one listing request per 1000 keys, so raise the interval on a large prefix.

Not included: CDN invalidation, a sitemap index for more than 50 000 URLs.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-delivery-static` – module `delivery/static`: provides no contract; requires `content@1`, `renderer@2`, `blobstore@1`, `persistence@2`, `site@1`; optional `events@1`, `media@1`, `media-view@1`, `images@1`, `completeness@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `types` | record | yes | – |
| `formats` | array | no | `["html"]` |
| `prefix` | string | no | `""` |
| `prefixPrimary` | boolean | no | `false` |
| `fallback` | boolean | no | `false` |
| `reservedPaths` | array | no | `[]` |
| `unlistedPaths` | array | no | `[]` |
| `precompress` | boolean | no | `false` |
| `redirectedFiles` | enum | no | `"keep"` |
| `movedFilesSeconds` | integer | no | `120` |
| `orphanScanSeconds` | integer | no | `86400` |
| `siteUrl` | string | no | – |
| `sitemap` | boolean | no | `true` |
| `robots` | union | no | `{}` |
| `llms` | object | no | `{}` |
| `llms.full` | boolean | no | `false` |
| `llms.settings` | object | no | `{}` |
| `llms.settings.type` | string | no | `"settings"` |
| `llms.settings.titleField` | string | no | `"title"` |
| `llms.settings.descriptionField` | string | no | `"description"` |
| `llms.titleField` | string | no | `"title"` |
| `llms.seoField` | string | no | `"seo"` |
| `llms.headings` | record | no | `{}` |
| `search` | object | no | `{}` |
| `search.enabled` | boolean | no | `false` |
| `search.maxTextChars` | integer | no | `null` |
| `search.warnBytes` | integer | no | `4194304` |
| `search.collections` | record | no | `{}` |
| `data` | object | no | `{}` |
| `data.warnBytes` | integer | no | `4194304` |
| `data.collections` | record | no | `{}` |
| `dependencies` | object | no | `{}` |
| `dependencies.render` | enum | no | `"background"` |
| `dependencies.rendererReadsDocument` | boolean | no | `false` |
| `dependencies.maxPerRender` | integer | no | `1000` |
| `dependencies.renderTimeoutSeconds` | integer | no | `60` |
| `dependencies.maxAttempts` | integer | no | `5` |
| `dependencies.backoffSeconds` | array | no | `[60,300,900,3600]` |
| `dependencies.claimTtlSeconds` | integer | no | `300` |
| `dependencies.maxAgeSeconds` | integer | no | `null` |
| `dependencies.indexesDelayMs` | integer | no | `1000` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `delivery.markPaths` | Mark the live, failed and gone outputs at the paths in result.paths for a re-render (redirected ones are the job of delivery.markWithheld:redirected), and start it outside the request (adds `_markedPaths: { marked }` to the result) | `result.paths` | `result._markedPaths` | – | { _markedPaths: object, … } | 400 result.paths is missing or not a list of strings; 503 the marks or their jobs could not be written | – | no |
| `delivery.markWithheld:<arg>` | Mark every output withheld as <arg> for a re-render, also one a render still under way stores, start it outside the request and log how many it marked | – | – | – | – | 503 the marks or their jobs could not be written | – | no |
| `delivery.servedPaths` | The paths of every live, failed and withheld output of a delivered type and locale, as result.paths | – | `result` | – | { paths: string[], … } | – | – | no |
| `delivery.deliveredPaths` | Let the steps after it ask where the files of a page are stored at that moment, so that a redirect is published only once its target is delivered; run it in front of them, and trigger their pipeline on delivery.pathsChanged | – | `deliveredPaths` | – | – | – | – | no |
| `delivery.publish:<arg>` | Render and store published locales of a <arg> (adds `_delivery` to the result) | `result.id?`, `payload` | `result._delivery` | object | { _delivery: object[], … } | 400 no document id in the result or the event payload; 503 a dependency failed, or other writes kept changing the status of an output (`details.reason` `output-contended`) | – | no |
| `delivery.unpublish:<arg>` | Remove rendered output of a <arg> | `params.id`, `payload` | – | object | – | 400 no document id in params or the event payload | – | no |
| `delivery.readStatus:<arg>` | Publish status per locale of a <arg> | `params.id` | `result` | – | object[] | 400 missing id | – | yes |
| `delivery.publishAll:<arg>` | Re-render every <arg>, once the module behind site@1 has brought the addresses of the pages up to date | – | `result` | – | { documents: number, live: number, errors: number, withheld: number, … } | 503 a dependency failed, or the addresses of the pages were not up to date in time (`details.reason` `paths-building`, `paths-failed` or `paths-stopping`) | – | no |
| `delivery.exportIndexes` | Write sitemap.xml, robots.txt and llms.txt from the outputs that serve a file (live or error) of every delivered type, skipping noindex pages, and with `search.enabled` take the pages that are no longer among them out of the search index files, without waiting for a render (adds `_indexes: { entries }` to the result) | – | `result._indexes` | – | { _indexes: object, … } | 503 a file could not be written or a dependency failed | – | no |
| `delivery.exportLlmsFull` | Write llms-full.txt from the stored HTML of the same entries when `llms.full` is set (adds `_llmsFull: { entries }` to the result) | – | `result._llmsFull` | – | { _llmsFull: object, … } | 503 the file could not be written or a dependency failed | – | no |
| `delivery.exportSearchIndex` | Write one search index file per delivered locale, `_search/<locale>.json` under the prefix, from the stored HTML of the same entries when `search.enabled` is set (adds `_searchIndex: { entries }` to the result) | – | `result._searchIndex` | – | { _searchIndex: object, … } | 503 a file could not be written or a dependency failed | – | no |
| `delivery.exportData` | Write the data files of the collection payload.type, or of every collection in `data.collections` without it, `_data/<collection>/<locale>.json` under the prefix, from the stored documents that are public now (adds `_data: { entries }` to the result) | `payload` | `result._data` | { type?: string, … } | { _data: object, … } | 400 payload.type is no string; 503 a file could not be written or a dependency failed | – | no |
| `delivery.markDependents:<arg>` | Mark every published output whose last render read the changed <arg> (payload id and ids) for a re-render, and start it outside the request; with `data.collections`, ask for the data files that show <arg> as well (adds `_dependents: { marked }` to the result) | `payload` | `result._dependents` | object | { _dependents: object, … } | 503 the marks or their jobs could not be written | – | no |
| `delivery.markMoved` | Mark the outputs of every delivered locale of every document in payload.moves (site.pathsMoved) for a re-render at its new path, and every output linking to one of them once it is delivered there, and start it outside the request (adds `_moved: { marked }` to the result) | `payload` | `result._moved` | { moves: object[], … } | { _moved: object, … } | 400 payload.moves is missing or malformed; 503 the marks or their jobs could not be written | – | no |
| `delivery.markAll:<arg>` | Mark every <arg> output for a re-render in the background, including documents that were never delivered (adds `marked` to the result) | – | `result` | – | { marked: integer, … } | 503 the marks or their jobs could not be written | – | no |
| `delivery.checkBuild` | Mark every delivered output for a re-render when payload.build differs from the stored build or result._databaseRestoredAt, set by an earlier step, names a database restore not handled yet, then store both | `payload`, `result._databaseRestoredAt?` | `result` | { build: string, … } | { changed: boolean, restored: boolean, marked: integer, … } | 400 payload.build is missing; 503 the marks could not be written; the build is not stored | – | no |
| `delivery.republishOutput` | Render one marked output (payload type, docId, locale) under a claim; a failed render is recorded on the output and answered as an error so the event delivery retries it | `payload` | `result` | { type: string, docId: string, locale: string, … } | { rendered: boolean, state: "live" \| "error" \| "draft" \| "withheld" \| null, … } | 400 payload needs type, docId and locale; 503 the render failed or another render holds the output | – | no |
| `delivery.requestIndexes` | Ask for a sitemap.xml, robots.txt and llms.txt export (and an llms-full.txt export with `llms.full` and a search index export with `search.enabled`) without running it here, and for the data files that show the path of a page | – | – | – | – | 503 with dependencies.render "events": the export request could not be queued | – | no |
| `delivery.resumeStale` | Release expired render claims, unpublish the outputs of types and locales that are no longer delivered, remove old tombstones and orphaned dependency sets, start the re-renders a stopped process or a lost job left marked, and ask for the export of the index files, llms-full.txt, the search index and the data files that miss a change or may hold anything but what their last export wrote | – | `result` | – | { released: integer, swept: integer, dispatched: integer, aged: integer, orphans: integer, undelivered: object[], … } | – | – | no |
| `delivery.retryStale` | Reset the attempts of every output whose re-render, or the deletion of whose files, failed maxAttempts times and start it again (adds `retried` to the result) | – | `result` | – | { retried: integer, … } | – | – | no |
| `delivery.readStaleStatus` | How many outputs wait for a re-render, failed it, are rendering or have unknown dependencies, the oldest mark, the renders this process abandoned at the timeout, the last index, llms-full.txt, search index and data exports, the outputs unpublished because their type or locale is no longer delivered, how many paths the last scan found that no status row owns, how many files still have to go, and how many renders and file deletions failed. Counts over every type; it names no entry and no address | – | `result` | – | { stale: integer, failed: integer, rendering: integer, unknown: integer, oldestStaleAt: number \| null, abandoned: integer, exports: object, undelivered: object \| null, orphans: object \| null, withheld: object, failures: object, removals: integer, … } | – | – | yes |
| `delivery.readTypeStatus:<arg>` | The outputs of <arg> that need a look: the newest failed renders and file deletions with their address, error and attempts left, the redirected and gone ones, and the pages llms-full.txt lists without their text, each with the number of all. It names entries, so guard it with the permission of the type | – | `result` | – | { failures: object, withheld: object, withoutText: object, … } | – | – | yes |
| `delivery.readIndexFile:<arg>` | Answer <arg> as the last export stored it under the prefix, with the content type the export writes it with, its sha256 as ETag and `cache-control: no-cache`; no permission check (the file is public) and it never starts an export | – | `result` | – | – | 404 no <arg> has been exported; 503 the blob store could not be read | – | no |
| `delivery.readSearchIndex` | Answer the search index file params.file, `<locale>.json` of a delivered locale, as the last export stored it, as application/json with its sha256 as ETag and `cache-control: no-cache`; no permission check (the file is public) and it never starts an export | `params.file` | `result` | – | – | 404 the name is not the file of a delivered locale, the search is off or no export has written the file; 503 the blob store could not be read | – | no |
| `delivery.readData` | Answer the data file params.file (`<locale>.json` or `<locale>.<part>.json`) of the collection params.collection as an export would write it now, built from the stored documents, as application/json with its sha256 as ETag and `cache-control: no-cache`; no permission check (the file is public) | `params.collection`, `params.file` | `result` | – | – | 404 the collection is not in `data.collections`, or it has no part of this name; 503 the documents could not be read | – | no |

Used by 19 of 150 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Reasons

`DELIVERY_REASONS` lists the values of `reason` and `staleReason` in the publish status of an entry (`result._delivery`,
`delivery.readStatus:<type>`), of `reason` in `failures.outputs` of `delivery.readTypeStatus:<type>` and of `reason` in
`exports` of `delivery.readStaleStatus`. A value is never renamed, a minor release may add some, and a client treats one it
does not know as no reason. The field is left out when the cause is not known, and for an error an earlier release stored.

A failed render has any of them, a file that was not deleted and a failed export only those that start with `storage-`,
which are the [storage reasons](../../docs/contracts.md#storage-reasons) of the blob store and the database.

A renderer sets the reason with a value of the list that starts with `storage-` or `render-` in `details.reason` of its
failure; the others only this module can tell, so it does not take them over. Otherwise `RENDER_FAILED` is `render-failed`,
`TRANSIENT` with `retryable: true` is `render-unavailable`, and `TRANSIENT` with `retryable: false` has no reason. A
renderer that throws gives `render-threw`.

| Reason | Situation |
|---|---|
| `storage-access-denied` | access denied |
| `storage-credentials-rejected` | credentials rejected |
| `storage-credentials-expired` | credentials expired |
| `storage-full` | no space left |
| `storage-name-too-long` | name or path longer than the storage allows |
| `storage-read-only` | storage is read-only |
| `storage-unreachable` | storage unreachable |
| `storage-missing` | bucket or folder missing |
| `storage-misconfigured` | wrong region, endpoint or TLS setup |
| `storage-unsupported` | operation not supported by the storage |
| `storage-busy` | storage busy |
| `storage-io-failed` | read or write failed; the stored data may be intact |
| `storage-damaged` | storage damaged; part of the stored data may be unreadable |
| `render-timeout` | a render did not finish within renderTimeoutSeconds |
| `render-failed` | the renderer answered that it cannot render the page |
| `render-unavailable` | the renderer answered that it cannot render now; a repeated attempt can succeed |
| `render-threw` | the renderer threw an error instead of answering |
| `formats-disagree` | the formats of the page disagree on whether its address is withheld |
| `asset-reserved` | an asset of the renderer lies under a reserved path |
| `asset-invalid` | an asset of the renderer has no path, an empty one or one that contains `..` |
| `reserved` | the path lies under a reserved path |
| `no-path` | the document has no address in the language |
| `value-too-large` | a field of the document is too large to look for parts the site no longer declares, so the document stands in no output |
| `paths-replaced` | the stored paths are being replaced, by this process or another one; the render waits, counts no attempt and goes on by itself |

`PUBLISH_ALL_REASONS` lists the values of `details.reason` when `delivery.publishAll` answers 503 and rendered nothing, because
the addresses of the pages were not up to date. A failure of the storage carries the storage reason instead.

| Reason | Situation |
|---|---|
| `paths-building` | the addresses were still being computed after ten minutes |
| `paths-failed` | the addresses could not be computed, and another attempt follows |
| `paths-stopping` | the process stopped while the addresses were being computed |

`PUBLISH_REASONS` lists the values of `details.reason` when `delivery.publish` answers 503 because of one output alone.

| Reason | Situation |
|---|---|
| `output-contended` | other writes changed the status of the output before each of five attempts |

## Instance state
The module keeps nothing but instance state in its tables: every row comes from other stored data, the configuration
or the build, and is written again after a start on an earlier state. `DELIVERY_INSTANCE_STATE` names the tables with
what is in them. The definition of the module declares the same list, so the rollback of an update discards such rows
without a question.

## Blob areas

`blobAreas(config)` names the parts of the blob store the module writes, each with what its files are to a backup. A
host collects them in `blobAreas` of its `ops` hook, so `kestrel backup`, `restore` and `update` know them without an
entry in `kestrel.environments.json`. It reads only the settings that place files,
so it also answers for a configuration that lacks a value only the server has.

| Prefix | Role | Files |
|---|---|---|
| `prefix` | `delivery` | the rendered site with its index and data files; every file that begins with the prefix, also when it does not end with `/` |
