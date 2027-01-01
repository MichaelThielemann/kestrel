# media/default
Uploads: one `POST /media` takes as many files as the HTTP trigger's `http.multipart.maxFiles`
allows (default 20; the h3 adapter's `multipart` option), a bulk upload sends several requests. Bytes go to `blobstore@1` under `<prefix><id>/<name>` — one blob key per item, fixed at
upload and never touched again by a rename or a move. Metadata (`filename`, `folder`, `location`,
`contentType`, `size`, `key`, `checksum`, `sourceChecksum`, `status`, `createdAt`, `provenance`) goes into the
persistence collection `media_items`; only a public projection of it ever leaves the API (see
below). `folder` is a path-like label (`2026/press`), tracked in `media_folders`, with folder-tree
operations (create/rename/remove) that touch metadata only — a folder rename never moves a blob.
A new folder has at most 1024 characters, slashes included, the name of a file at a rename 255, and `tool` and `model` 200 each; a longer
one is refused with `VALIDATION` and `details.reason` `too-long` (see [Length limits](../../docs/api.md#length-limits)).
A folder that exists is taken at any length, and a rename is refused as a whole when a folder inside the renamed one would
get too long. `filename` is the name in the form a URL takes: letters, marks and digits of every script, `.`, `_` and `-`,
at most 200 bytes. The name of an upload is never refused for its length: what is over is cut off in front of the
extension. An upload and a rename say in `_corrected` when the stored name is not the sent one, with `edge-white-space`,
`control-characters` for the ones it held, `address-form` for the form and `shortened` when it was cut off (see
[Corrected values](../../docs/api.md#corrected-values)); an upload of several files names the shortened ones first.
What `sanitize.svg` took out of an SVG in front of the step is in the same `_corrected`, for the files that are stored.
`alt`, `title`, `description` are per-locale texts (plain text: max 2000 characters, `VALIDATION`
otherwise – they are not HTML and are never sanitized, which would rewrite legitimate text such as
`5 < 6`). They are stored as sent, control characters included; only U+0000 and a surrogate without its partner are
removed and named in `_corrected`, and the same holds for `tool` and `model`; `width`/`height` are read from the
file header of PNG/JPEG/GIF/WebP uploads (no image library). `provenance` records who made the file
(`origin: human | ai | mixed | unknown`, plus the texts `tool` and `model` and the number `at`, each refused by name when
it has another type) and is exposed via
`X-Content-Provenance` on download and on the public URL for every origin but `human` — the anchor
for labelling obligations such as EU AI Act Art. 50 (not legal advice; labelling itself is the
frontend's job). An upload without `provenance` is recorded as `{ origin: "unknown" }`: a missing
declaration is not evidence that a human made the file, and the caller (the admin UI, an import
script) is the one that knows.

## One public URL per file

Every item has exactly one public URL, `path`: `<publicPath>/<id>/<name>` (default `publicPath`:
`/media`). `<name>` is decided once, at upload, and never changes again — with one exception: it is
demoted to `.bin` when its file may no longer be published as the type its extension names (see
below).

A declared image type or `application/pdf` is checked against the file's leading bytes
(`verifiedMediaType`): when they identify another type — PNG bytes sent as `image/jpeg`, SVG or HTML
markup sent as `image/png` — the upload is treated as that type from here on, for `allowedTypes`,
`deniedTypes`, the stored type and the name's extension. A type the bytes are refused as names both
(`type "image/svg+xml" (declared as "image/png") is not allowed`). Bytes that match no known signature
keep the declared type, and every other declared type is taken as declared. An ISO image file (AVIF, HEIC, HEIF) keeps
a declared type that any of its brands names, and counts as AVIF when one brand is AVIF. Markup counts as
SVG only when `<svg` starts within its first 4 KiB; an SVG with a longer prologue (comments, a large
doctype) sent as an image type is treated as HTML or XML and meets `deniedTypes` accordingly.

The declared content type has to be exactly one media type: `type/subtype` of RFC 9110 token
characters, optionally followed by `;` parameters, with no comma. Anything else — a list such as
`image/png; x=1, text/html` (a browser uses the last type of a list), or an empty type — is refused
as `UNSUPPORTED` (415). What is stored and written to the blob store is the lower-cased
`type/subtype`, plus the `charset` of a `text/*` type when its value is a token, lower-cased; no other
parameter survives: `IMAGE/PNG; x=1` is stored as `image/png`, `Text/Plain; Charset=UTF-8;
format=flowed` as `text/plain; charset=utf-8`. `allowedTypes`/`deniedTypes` entries are patterns,
matched by `mediaTypeMatches` from `@michaelthielemann/kestrel-contracts/helpers/mediaType` against the
`type/subtype` alone, ignoring parameters and case on both sides: `*` and `*/*` match every type,
`image/*` every image type, `image/*+xml` every image type whose subtype ends in `+xml` (`*/*+xml` the
same for every top-level type), `image/png` that one type, and any other entry — a list, a bare
`image`, an empty string — nothing. A type is accepted when it matches an `allowedTypes` entry and no
`deniedTypes` entry (`mediaTypeAllowed`); `deniedTypes: ["*/*"]` refuses every upload and counts as
denying SVG for the boot check below. A static host that
types a file by its extension decides the charset itself; the stored one reaches only a host that
sends the stored header (a bucket), `media.serve` and `media.download`.

`<name>`'s extension comes from that stored type, never from the uploaded name, so the checks on the
type (`allowedTypes`, `deniedTypes`, `sanitize.svg`) and the type a static host serves by the
extension are always the same one:

- a listed type (images, PDF, audio, video, `text/plain`, `text/csv`, JSON, office documents such as
  DOCX, XLSX, PPTX, ODT, ODS and ODP, and archives such as ZIP; see `EXTENSION_BY_TYPE` in
  `@michaelthielemann/kestrel-contracts/helpers/mediaType`) gets its own extension, replacing the uploaded
  one: `Photo 1.JPG` sent as `image/jpeg` becomes `Photo-1.jpg`, `x.html.png` sent as `image/png`
  becomes `x-html.png`. None of them is a type a browser runs as a document;
- every other type gets `.bin` and keeps the uploaded extension in the stem: `x.html` sent as
  `image/x-foo` or `text/html` becomes `x-html.bin`, `app.js` sent as `text/javascript` becomes
  `app-js.bin`. Its public copy is stored as `application/octet-stream`, and `media.serve` and
  `media.download` answer with that type too, so every host offers it as a download and no browser
  runs it;
- an SVG is listed, but only an SVG whose bytes passed `sanitize.svg` is stored as `<name>.svg` and
  served as `image/svg+xml`. `media.upload` and `media.uploadWithId` record that per row, from what `attach()` found out
  about the pipeline it runs in: `sanitize.svg` runs before it, and no step in between declares a
  write to `files`. Nothing in the request can set it, and a run the booted instance did not start —
  one through the `testing/runPipeline` helper, say — never counts as sanitising. Every other SVG is
  stored and served like an unlisted type (`logo.svg` becomes `logo-svg.bin`,
  `application/octet-stream`).

Every writer of a public copy — this module's upload and `media.syncPublic`, and `images-default`'s
variants and placeholders — and every step that answers a file (`media.serve`, `media.download`,
`images.serve`) takes the `Content-Type` from `publicFormOf` in the same helper, never from the
stored value as it is, and the published name is the stored one. A name stored as `.bin` stays `.bin`
and is published as `application/octet-stream`, also once the list holds its type (`archive-7z.bin`
stored while 7Z was not listed keeps that name and type), so the name and the type always agree for a
static host that types by extension. A name that ends in the extension its type is listed with is
published with that type. Any other name is demoted: every `.` turned into `-`, plus `.bin`, published
as `application/octet-stream` — an SVG stored without the `sanitize.svg` record (`logo.svg` as
`logo-svg.bin`), a row that holds a type this version refuses (a list, an empty type). `path`,
`media.serve` and the public copy follow the demoted name. The list therefore only ever grows: a
type's extension never changes and a type never leaves it.

The stem is the uploaded name, white space at its edges gone, reduced to letters, marks and digits of any script, `_` and `-`, after transliteration of the Latin ones: `ä`, `ö`, `ü`, `ß` become `ae`, `oe`, `ue`, `ss` (`Ä`, `Ö`, `Ü` become `Ae`, `Oe`, `Ue`), `æ`, `œ`, `ø`, `ł` become `ae`, `oe`, `o`, `l`, and other accents of Latin letters are dropped (`Café` becomes `Cafe`), whether the name arrives composed or decomposed. Other scripts stay as they are (`фото.jpg`), so `path` holds them percent-encoded; a name of which only the extension is left is `file` with it. `Geschäftsbericht 2026.pdf` is published as `Geschaeftsbericht-2026.pdf`, and `Müller.png` and `Mueller.png` are the same name in a folder. What stands behind the last dot is replaced by the extension of the stored type only when it is a known file extension; `Protokoll 12.03.2026` sent as a PDF is published as `Protokoll-12-03-2026.pdf`. Any other dot becomes `-`, so a name
carries exactly one extension and a host that maps several extensions (`x.html.png`) sees only the
last. Case does not matter anywhere (`X.HTML`, `IMAGE/PNG`). A name is therefore never `variants` or
`file`, the variants directory and the download route next to it. `media.update`'s `filename` only changes the *display* name from then on —
neither the blob key nor `path` ever move, so renaming or moving an item needs no republish anywhere
it is linked. A name still has to be unique per folder: the check runs against an internal
`location` column (`folder + display filename`), never against the id-based blob key; a clash
answers 409 with `details.reason: "name-taken"`, `details.field: "location"` and the stored name in `details.filename`, and
with `details.shortened: true` when that lacks a part of the name that was sent, as for two names that differ only behind
the place where they are cut.

New step `media.serve` answers a file at its public URL (`params.id`, `params.name`): the name must
be exactly the one the item carries, or the request is `NOT_FOUND` — this is what makes `path`
resolve on a plain origin, with no `/api` prefix. It is cacheable for a year as `immutable`, since
the bytes behind a given `path` never change; with `replaceOriginals` they may, and it answers `no-cache` with an
`ETag` instead (see [Replacing a file](#replacing-a-file)).

With `publicCopy: { prefix }` configured, this module also keeps a copy of every `ready` item's
original at `<publicCopy.prefix><publicPath without its leading "/">/<id>/<name>` (e.g.
`site/media/<id>/photo.jpg`) — written by the same step that makes the original visible (upload) and
removed when the item is deleted, so a static export or a bucket whose `site/*` is served directly needs no separate
build step for media. New step `media.syncPublic` reconciles that copy tree with the stored items
(`{ written, removed, missing }`): it fails an `uploading` row stuck longer than
`uploadStaleAfterMs` (default 15 minutes, an abandoned upload) the same way a normal failure is
handled, writes a missing or mismatched copy, and removes a copy whose item is gone or whose file no
longer matches — never touching anything deeper than one path segment under `<id>/`, since that is
where `images-default`'s own variant copies live. An SVG, the one listed type a browser can run
script in, reaches the copy as `image/svg+xml` only after `sanitize.svg`: with `publicCopy` set and
SVG uploads allowed by `allowedTypes`/`deniedTypes`, boot fails unless every pipeline that runs
`media.upload` or `media.uploadWithId` runs `sanitize.svg` before it, with no step in between that declares a write to
`files`. An SVG stored without it — uploaded while `publicCopy` was off, through a pipeline without
`sanitize.svg` — keeps its `.bin` name and `application/octet-stream` type after `publicCopy` is
turned on, and every write of its copy logs a warning naming the row's id. Serve the copy tree with `X-Content-Type-Options: nosniff` and
`Content-Security-Policy: default-src 'none'; sandbox`, as the Node origin does, so a host never
guesses a type or runs a document from it, and no SVG in the tree can load a resource from anywhere. It pages through the items by id, so an item
deleted or added during the run never makes it skip another, and re-reads an item after writing its
copy and removes the copy again when the item was deleted meanwhile; an upload or a delete running at
the same time therefore never leaves a deleted item's copy behind or costs a ready item its copy.
A delete holds a claim on the row while it removes the files, and the row goes last: a second delete of the item, and an
import under its id, a `media.update` of it, and a `media.renameFolder` or `media.removeFolder` around it answer `TRANSIENT` with `details.reason: "delete-in-progress"` until it is done. A file whose id has
no row is removed under such a row too, so an import under the id at the same time keeps its file. An item whose
copy the store refuses for good is logged and counted under `missing`, and the run goes on; when the store refuses the next
item too, or can answer later, the run stops with that failure and the next one starts again. It
marks an upload `failed` only while the row is still `uploading`, and an upload turns its row `ready`
only under the same condition: when the sync abandoned it first, the upload removes what it wrote and
answers `TRANSIENT`. This holds as long as only an upload and the sync itself write depth-1 files in
the copy tree, and the persistence module orders ids the same way for `sort: { id: "asc" }` and
`{ id: { gt } }`, as every bundled one does. Boot fails if the copy tree and this module's own
storage `prefix` overlap, if `publicCopy` is set but no pipeline runs `media.serve`, or if a pipeline
runs `media.syncPublic` without `publicCopy` set.

These key families share the blobstore when every module uses its default prefix:

| Key | Owner | What it is | Public |
|---|---|---|---|
| `media/<id>/<name>` | this module (`prefix` configurable) | the original bytes, one blob per `media_items` row, including items that are still uploading or were never made public | no |
| `media-variants/<id>/<size>.<ext>` | `images/default` (its own `prefix`) | the generated variants of a medium; `media.reconcile` never considers them, see below | no |
| `site/media/<id>/<name>` and `site/media/<id>/variants/<size>.<ext>` | this module and `images/default`, each writing only its own depth-1 files | the public copies, served directly by a static host or a bucket in front of the origin | yes |
| `site/…` (pages, `redirects.json`, `llms.txt`) | `delivery/static`, `redirects/default` | the static export | yes |
| `replica/gen/<generation>/…` | `replication/sqlite` (`prefix`) | snapshots and WAL segments of the whole database: sessions, password hashes, drafts | no |
| the `key` of `backup/blobstore` | `backup/blobstore` | a copy of the database file | no |

Only the public copy tree may be readable without credentials. A bucket that is served directly
grants anonymous read on `site/*` alone, never on the whole bucket; with an S3 bucket policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": "*",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::example-bucket/site/*"
    }
  ]
}
```

With a bucket-wide `prefix` on `blobstore-s3` (say `kestrel/`), every key above gains it, and the
resource becomes `arn:aws:s3:::example-bucket/kestrel/site/*`. No `s3:ListBucket` for anonymous
callers either.

The original's URL and its variants' URLs share one directory per item, so `publicPath` and
`publicCopy` must be configured identically on this module and on `images-default`. Their private
`prefix`es should differ: `images-default` removes everything under `<its prefix><id>/` when it
removes an item's variants, which with an equal `prefix` includes the original.

The row is the truth, the blobstore only the storage. `media_items.key` is `unique`, and is always
id-based, so it never collides on its own; the folder+filename clash check runs against `location`
instead (see above). An upload writes the row first (`status: "uploading"`, `checksum` = sha256 of
the bytes as hex), then the private blob, then (if `publicCopy` is set) the public copy, then
`status: "ready"`. A failing blob or copy write leaves `status: "failed"` and returns the
blobstore's failure, so the pipeline still fails; a failing `ready` update returns the store's
error and leaves the row `uploading`. Such a row, and one left by a blob store that threw, counts
as abandoned once it is older than `uploadStaleAfterMs`: the next upload of the same name, and with
`publicCopy` the next `media.syncPublic`, mark it `failed` and remove its copy and blob, which frees
the name. Only `ready` items are returned by `media.get`,
`media.list`, `media.download`, `media.serve` and `media.export:<dir>` (`NOT_FOUND` / filtered out
otherwise), `media@1` returns `ready` and `trashed` ones (see [Trash](#trash)), and a `failed` row is replaced when the same name is uploaded again, so a
broken attempt never blocks a filename. `media.remove` and `media.removeFolder` first end the item's
readiness (`status: "removing"`), then remove the public copy, then the private blob, then the row,
then sweep the item's own files once more. Once the row is gone the item counts as deleted: a sweep
the store refuses is logged, and `media.reconcileDelete` and `media.syncPublic` remove what stayed.
From the first of these writes on the item is answered by
nothing: `media.serve` and `media.download` answer 404 while a delete is under way, and no reader
meets a ready item without its bytes. A failing blob delete fails the step and leaves an item a user
can no longer see or trip over: its name is free and it counts in no folder. Whatever meets it next
finishes it — repeating the delete, an upload, rename or move to its name, a folder rename or
delete, `media.update` of its id (which then answers 404), `media.syncPublic` — and every start of
the module finishes each such item before it answers anything, with or without `publicCopy`. Each
item is finished on its own: one the start cannot finish — the blob store answers an error or throws —
is logged with its id and left for the next start, and the start goes on with the others and never
fails because of it. A local start (`boot({ localStart: true })`, a start of the release on a copy of the data)
finishes none, so the files of the deployed app stay as they are.

Uploading is idempotent: same folder, same filename and the same bytes return the item that is
already there — no second row, no second blob write, no second variant folder — and `media.upload`
then ends the pipeline itself (`ctx.done`, 200), so a following `events.emit:media.uploaded` does not
announce an upload that stored nothing. That answer never reaches `authz.fields`: put `authz.keepFields:media` in front of
the step for a role with a field grant, and the step answers such a caller only what the grant names. The same name with *different* bytes stays a `CONFLICT`
(409); for a JPEG, PNG, WebP or GIF, bytes that differ only in the metadata `stripImageMetadata`
removes count as the same file while that option is on and the stored file has no metadata (see
[Image metadata](#image-metadata)). For several files in one request, `ids` lists only what was newly stored; when nothing was,
the step ends the pipeline the same way.

Why: a plain blobstore has no metadata, folders, locale texts or provenance tracking; this module
adds that bookkeeping, and other modules read the ready files through `media@1`, without depending
on an image library.

## Text origins

Each text (`alt`, `title`, `description`) can carry an origin per locale, stored apart from
`provenance`, which describes the file and stays as it is:
`{ kind: "ai" | "mixed", tool, model }`. `ai` stands for a generated text taken over unchanged,
`mixed` for a generated text an editor changed afterwards; `tool` names what suggested it and
`model` the model behind it, each 1 to 200 characters and not blank. The caller decides the kind;
this module stores what it is sent and does not look at the text.

- `media.update` takes `textOrigin: { alt?, title?, description? }` next to the texts, for the
  request's locale. Each member is an origin or `null`, and names a text sent in the same request
  that is not empty; anything else is refused with `VALIDATION` and nothing of the request is stored.
- A text changed without an origin loses the origin stored for it in that locale; a cleared text
  loses it as well. A rename, a move, a provenance change and a change of another locale leave it.
- Each stored origin keeps the SHA-256 of the exact text it was recorded for; an origin whose
  fingerprint does not match the text stored now reads as `null`. The fingerprint never leaves the
  module: answers and transfer files carry only `kind`, `tool` and `model`.
- A release before this one keeps the column but does not touch it, so a text edited after a
  downgrade keeps a stale origin in the row; after the upgrade back that origin reads as `null`.
- Every item answer carries `textOrigin: { alt, title, description }` for the answer's locale,
  `null` for a text without a recorded origin: `media.get`, `media.list`, `media.update`,
  `media.upload` and `media.listTrash`. Rows stored before the field read as no origin anywhere.
- `textOrigin` is a member of the answer like the texts, so `authz.fields:media` cuts it the same
  way: a grant must name `textOrigin` or `textOrigin.<field>` for a caller to receive it. A grant of
  `alt` alone does not include the origin of `alt`.
- `transfer-default` exports the origins with the texts of each locale and imports them through
  `media.importTexts`.

Recording the origin is a fact the frontend can show next to a text. Whether and how a text has to
be labelled is up to the operator; see Article 50 of the
[EU AI Act (Regulation (EU) 2024/1689)](https://eur-lex.europa.eu/eli/reg/2024/1689/oj).

## Two people change the same text

Every stored change of an item gives it a later `updatedAt`, also two within one millisecond: texts, name, folder,
provenance, a replaced file and the way into the trash and back.

- Behind `authz.keepFields:media`, `media.update` refuses a text, `filename`, `folder`, `provenance` or `textOrigin` the
  caller does not see with 400 and `details.reason` `kept-field`, and changes nothing. `media.importTexts` does the same for
  texts, `media.upload` for `folder` and `provenance`, `media.uploadWithId` and `media.planImport` for `filename` as well, and
  `media.replace` for `provenance`. An empty `folder` counts as sent, so such a caller leaves it out.
- `media.update` takes `?expectedUpdatedAt=`, the `updatedAt` of the item as the client read it. An item changed since
  answers 409 with `details: { reason: "stale", updatedAt }`, and nothing of the request is stored. The comparison and the
  write are one statement of the database. The value covers the whole item, every language and field, so a client that is
  refused reads the item again, lays its change over it and asks only where both sides changed the same text.
- Without the parameter the change is laid over what is stored at that moment, so two changes at the same time, such as
  the texts of two languages, are both kept; of two changes of one text the last one wins.
- `media.expectTexts` refuses a request that names `alt`, `title` or `description` without `expectedUpdatedAt` (400). Put
  it in front of `media.update` in a pipeline that serves editors. A rename, a move and a change of the provenance pass.
- `media.importTexts` is the write of a `transfer-default` import. It fills a text the item does not have in that language,
  with its origin. A text the item holds otherwise stays, and the report of the job names the one of the file that was left
  out next to the one that stays (`text-kept`). A text the file leaves empty empties nothing.

## Provides `media@1`

The instance is also a `media@1` provider (`@michaelthielemann/kestrel-contracts/media`): `file`,
`files`, `load` (the description and the stored bytes, from one read of the item), `scan` (ready
files by type pattern and creation time, paged by id, so a cursor resumes in another process) and
`count`. A `ready` or `trashed` item is visible; `uploading`, `failed` and `removing` rows never are. A
`MediaFile` carries `contentType` as stored, `publishedType` — the type `media.serve`,
`media.download` and the public copy send (`application/octet-stream` for a name stored as `.bin`) —
`size`, the `width`/`height` read at upload, `folder`, the display `filename` and `createdAt`; never
the storage key. `load` answers `null` for a ready item whose bytes are missing from the blob store
and logs it, and answers `null` without a log when the item's delete began meanwhile. `scan` and
`count` page through the rows by id alone (plus `createdAt` for `createdSince`) and decide readiness
and type in code, so a store that counts the rows left on every page counts them on its key; `scan`
reads a page the size of its `limit` first and doubles it only while rows are left out; `count` of one `*`, `type/*` or exact pattern (not a `text/*`
type) without `excludeTypes` is a single store count, any other filter counts through a scan. Every
method notes its reads like `media.get` and `media.list` do: a `document` read per id asked of
`file`, `files` and `load`, a `type` read per `scan` and `count`.

## Provides `media-view@1`

The instance is also a `media-view@1` provider (`@michaelthielemann/kestrel-contracts/media-view`), the
read access for a module that shows files to visitors. `viewsOf(ids, { locale })` answers the public
`path`, `alt`, `title`, `description` and their `textOrigin` in `locale` (the default language when it
is missing) and `provenance`, each as `media.get` answers it, but of an origin only what a site needs
for its labelling: the `kind` of a text's and the `origin` of the file's, never `tool`, `model` or `at`.
Only `ready` items are answered, so unlike with `media@1` a trashed one is left out. With `locales`
configured, another language is `VALIDATION`, also for an empty list of ids; without `locales` every
language is accepted. It reads 200 items per store call and notes a `document` read per id asked.
`checksumsOf(ids)` answers the `checksum` of each ready item, and behind it the one from before the metadata was removed,
so a module that keeps something made from an original sees whether that is still the one. `replaced` says whether
`media.replace` ever stored another file under the item, for what was made before its checksum was noted. An item that
holds a claim is left out.

## Trash

`media.trash` moves items to the trash instead of deleting them. The row gets `status: "trashed"`,
`trashedAt` and no `location`, so the item leaves the library at once: `media.get`, `media.list`
(search and `ids` included), `media.download`, `media.serve`, `media.export:<dir>`, the folder
counts and `media.listFolderItems` no longer see it, `media.update` answers 404, and another upload
may take its name in its folder. With `publicCopy`, its public copy is removed. Its key, blob,
`folder`, `filename`, texts and provenance stay.

For `media@1` a trashed item stays ready until it is purged: `file`, `files`, `load`, `scan` and
`count` still answer it, with its bytes. The contract's readiness ends before any of the stored
bytes go, and that happens at the purge; removing the public copy only changes what is published.
Modules that read media through `media@1` keep what they derived from it: `images-default` keeps the
variants of a trashed item across restarts and `images.syncPublic`, `references-default` counts a
reference to it as neither dangling nor broken, and `references.check` accepts a new reference to
it. Run `images.hideMany` after `media.trash` and `images.showMany` after `media.restore` to
withdraw the variants as well. A `media-default` that does not know `trashed` reads such rows as not
ready, and `images-default` then removes their variants at its next start; restore or purge the
trash before going back to one.

`media.restore` brings items back with the same id, key, `path`, folder, texts and provenance,
recreates their folder and writes their public copy again. When another item took the name
meanwhile, the restored one becomes `<stem>-<n>.<ext>` (the first free `n` from 2 on, cut to 200
bytes) and is listed in `renamed`; only the display name changes, never the `path`. A name held only
by a failed or abandoned upload is freed first, as an upload does, so it does not count as taken. A
restore that meets a folder rename of its item's folder restores the item into the renamed folder and
does not recreate the old one.
`media.trashFolder` trashes every ready item in a folder's subtree, deletes its failed uploads and
those abandoned for `uploadStaleAfterMs`, and removes the folder rows of that subtree. An upload still
under way keeps its row, so the folder stays listed until that upload ends. Items of the subtree that
are already in the trash are handed on in `ids` as well and named in `unchanged`, and a path whose
folder is gone but whose trashed items still carry it answers with those ids instead of 404, so
repeating the request after a later step failed reaches `images.hideMany` and the event for every
item again. `media.listTrash` lists the trashed items, most recently trashed first, with `trashedAt`,
`expiresAt` (`trashedAt` plus `trashRetentionDays`, default 30) and `path: null`; it takes `q`,
`texts`, `limit`, `offset` and `locale` like `media.list`. It also lists an item whose delete has
begun and is not finished, because the store refused it for example; only such an item has
`deleteStarted: true`.

A purge is a selection followed by `media.purge`, so a step in between can narrow it: `media.selectTrash`
(the trashed ones among `body.ids`), `media.selectAllTrash` or `media.selectExpiredTrash` (trashed at
least `trashRetentionDays` ago) put ids into `result.ids`, `references.dropReferenced:media` leaves
the referenced ones the request does not agree to in the trash, and `media.purge` deletes the rest for good, each as `media.remove`.
Without a selection before it, `media.purge` takes `body.ids`. An item restored between the
selection and the purge is never deleted. When a purge stops halfway (the blob store fails after the
item's readiness ended and before its row is gone), repeating it finishes the delete: every selection and `media.purge` take
such an item like a trashed one, so it reaches `images.removeMany` and `media.deleted` as well.
`media.selectExpiredTrash` takes it before its `expiresAt` too. `media.restore` skips it as
`delete_started`, since its file may be gone.
`media.removeTrashed` deletes the one item of `params.id` and answers like `media.remove`, except that it refuses an item
that is not in the trash. It is the step for a route that deletes a single trashed item, and for a job that deletes many
of them one by one (`bulk-default`).

`media.trash`, `media.restore`, `media.selectTrash` and `media.purge` with `body.ids` take 1 to 200
ids (`VALIDATION` otherwise) and answer per id with `{ ids, skipped: [{ id, reason }] }`, where
`reason` is `not_found`, `not_trashed` (`media.selectTrash`, `media.purge`), `delete_started`
(`media.restore`) or `referenced` (added by `references.dropReferenced`, kept by `media.purge`). For
`media.selectTrash` and `media.purge`, `ids`
are the ids the step selected or deleted. For `media.trash` and `media.restore`, `ids` are every id
that is in the target state afterwards, trashed or ready, whether the step moved it or found it
there, and `unchanged` names those it found there; `media.restore` adds `renamed: [{ id, from, to
}]`. Both also answer `trashVersions`: per id in `ids`, the item's trash version (`trashVersion`), which
rises by one with every move into or out of the trash (`0` for an item never moved), so
`images.hideMany` and `images.showMany` can tell which of two overlapping moves came last.
`media.trashFolder` answers it as well. Repeating a step is safe, and it reaches every later step
again: when a trash or restore stops halfway, or a step after it fails, running the same pipeline
with the same ids hands every id on to
`images.hideMany` or `images.showMany` and the event, including the ones the first run already moved.
`media.trash` of a trashed item removes its copy again, and `media.restore` of a ready one writes its
copy again.

`TRASH_SKIP_REASONS` lists the values of `reason` that media-default gives a skipped id; `referenced`
comes from `references.dropReferenced` and is not in the list.

| Reason | Situation |
|---|---|
| `not_found` | there is no item with this id that the call can act on |
| `not_trashed` | the item is not in the trash, so it is neither selected nor deleted |
| `delete_started` | the delete of the item has begun, and its file may be gone |

A store failure for one id does not stop the others. `media.trash` and `media.restore` go on with the
next id, and an id that reached the target state stays in `ids` and `trashVersions` whatever happened to
its public copy afterwards, so `images.hideMany`, `images.showMany` and the event cover it. Two optional
lists name what went wrong, each present only when it is not empty, and every failure is logged:

- `copyFailed: [{ id, message }]`: the item is trashed (or back) but its public copy could not be removed
  (or written). It stays in `ids`; repeating the step takes the `unchanged` path and finishes the copy.
- `failed: [{ id, message }]`: the item could not be moved and stays as it was. It is not in `ids`;
  repeating the step tries it again.

When no id reached the target state and at least one failed, the step answers with the first error as
before. `media.trashFolder` reports the same two lists, and while an item is named in `failed` it keeps
the folder rows of its subtree.

`media.purge` deletes the other items as well when the store refuses one, and names that one under
`failed: [{ id, message, reason }]`. It stops when the store refuses two items in a row or can answer later;
the items it did not come to are under `failed` too and stay in the trash. It goes on past an item another call is
deleting, as when two requests empty the trash at the same time, and past one other calls keep changing; the first is
logged as info, not as an error. `ids` holds only what is
deleted, so `images.removeMany` and `media.deleted` cover exactly that, and repeating the purge with the
ids of `failed` finishes them. When it deleted nothing and at least one failed, the step answers with
the first error, and its `details` carry `failed` and `skipped` beside what the error already had.

`reason` of an entry in `failed` of `media.purge` does not depend on the wording of `message`.
`PURGE_FAILURE_REASONS` lists the values; a minor release may add some, and a client treats one it does not
know as `delete-failed`.

| Reason | Situation |
|---|---|
| `delete-failed` | the delete of the item was tried and did not finish |
| `delete-in-progress` | another call is deleting the item, so this one left it alone |
| `not-tried` | the delete of the item was not tried, because the store refused another item |

`media.remove` and `media.removeFolder` stay final deletes. `media.removeFolder` leaves the trashed
items of the folder in the trash, `media.renameFolder` moves them along (their `folder` only, without
taking a name), and `media.syncPublic` removes the copy of a trashed item, reading the item again
before and after it does, so an item restored during the sync keeps its copy. `media.trash` likewise
reads an item again after it removed its copy and writes the copy back when a restore came in
between. `media.update` and `media.renameFolder` write only to a row that is still live, so an item
trashed while they run keeps no name; `media.update` then answers 404. Nothing withdraws a copy a CDN or
browser cached under `public, max-age=31536000, immutable`, and a trashed file keeps its storage until
it is purged.

`examples/minimal` wires it like this, next to `DELETE /media/:id`:

```ts
triggers: [
  { http: "GET /media/trash", pipeline: "listMediaTrash" },
  { http: "POST /media/trash", pipeline: "trashMedia" },
  { http: "POST /media/trash/folders/*path", pipeline: "trashMediaFolder" },
  { http: "POST /media/trash/restore", pipeline: "restoreMedia" },
  { http: "POST /media/trash/purge", pipeline: "purgeMedia" },
  { http: "POST /media/trash/empty", pipeline: "emptyMediaTrash" },
  { cron: "0 4 * * *", pipeline: "purgeExpiredMedia" },
  { event: "media.trashed", pipeline: "mediaDependents" },
  { event: "media.restored", pipeline: "mediaDependents" },
],
```

```ts
const signedIn = ["authn.requireUser", "authz.requireRole"];
const purge = ["media.purge", "images.removeMany", "references.recheck:media", "events.emit:media.deleted"];
const purgeUnused = ["references.dropReferenced:media", ...purge];
definePipeline({ name: "trashMedia", steps: [...signedIn, "authz.require:media.delete", "media.trash", "images.hideMany", "references.recheck:media", "events.emit:media.trashed", "events.relay"] });
definePipeline({ name: "trashMediaFolder", steps: [...signedIn, "authz.require:media.delete", "media.trashFolder", "images.hideMany", "references.recheck:media", "events.emit:media.trashed", "events.relay"] });
definePipeline({ name: "restoreMedia", steps: [...signedIn, "authz.require:media.write", "media.restore", "images.showMany", "references.recheck:media", "events.emit:media.restored", "events.relay"] });
definePipeline({ name: "listMediaTrash", steps: [...signedIn, "authz.require:media.write", "media.listTrash"] });
definePipeline({ name: "purgeMedia", steps: [...signedIn, "authz.require:media.delete", "media.selectTrash", ...purgeUnused, "events.relay"] });
definePipeline({ name: "emptyMediaTrash", steps: [...signedIn, "authz.require:media.delete", "media.selectAllTrash", ...purgeUnused, "events.relay"] });
definePipeline({ name: "purgeExpiredMedia", steps: ["media.selectExpiredTrash", ...purge] });
```

Moving an item that is still referenced to the trash is allowed (a page then renders without it
until it is restored, and `references.recheck:media` lists the place as broken meanwhile). Purging one by hand asks for the
consent of the request, see `references.dropReferenced` in the `references-default` README; without it the item stays. After
`trashRetentionDays` the nightly run deletes every item, used or not. A deployment without a trash simply does not compose these
pipelines.

Files are held in memory whole: an upload keeps the file (and a metadata-free copy of an image) in the
process, and `media.serve` reads the whole blob before answering, without `Range` support and with an `ETag` only under `replaceOriginals`.
Each concurrent upload holds roughly two to three times the file size (request body, parsed file, metadata-free copy) and each `/media/` request served by the process holds one copy, so size the process memory accordingly. That suits the default `maxBytes` of 5 MiB. Above 32 MiB the module logs a warning at setup; large files
and video belong on an external service or in the build as an asset. With `publicCopy`, visitors get the
files from the static host or object storage, which handle `Range` themselves.

Config: `allowedTypes` (`image/*`, `application/pdf`, `*` or `*/*`), `deniedTypes` (default
`image/svg+xml`, `text/html`, `application/xhtml+xml` — they can carry scripts; both lists are
patterns matched against the media type without parameters, ignoring case, see above), `maxBytes`,
`maxPixels` (optional, see [Image dimensions](#image-dimensions)),
`replaceOriginals` (default `false`, see [Replacing a file](#replacing-a-file)),
`stripImageMetadata` (default `true`), `unstrippableImages` (`"reject"` default, or `"store"`; see
[Image metadata](#image-metadata)),
`prefix` (default `media/`, must end with `/`), `publicPath` (default `/media`), `publicCopy`
(optional `{ prefix }`), `uploadStaleAfterMs` (default 15 minutes), `anonymousList` (`"ids"` default,
or `"all"` for a public catalogue), `listPermission` (default `media.list`), `maxLimit` (default 200) and `defaultLimit` (default `maxLimit`, never
above it, or setup fails), `locales`/`defaultLocale`. `media.list` without `limit` answers at most
`defaultLimit` items with the full `total`, refuses a `limit` above `maxLimit` (400), and reads at most
`maxLimit` of the `ids` it is given. `trashRetentionDays` (default 30, a whole number of at least
1) is how long an item stays in the trash before `media.selectExpiredTrash` selects it.

## Replacing a file

An upload never changes the bytes behind an existing URL: the same name with other bytes is a `CONFLICT`, and
`media.serve` answers originals with `max-age=31536000, immutable`. A file that is linked from outside, such as a
PDF in a newsletter, therefore needs a new name and a new URL for every version. With `replaceOriginals: true`
`media.replace` puts new bytes under the id of a ready item instead, and the URL stays.

```ts
{ use: "@michaelthielemann/kestrel-media-default", config: { replaceOriginals: true } }
```

`media.replace` takes the item in `params.id` and one uploaded file (multipart field `file`, optional
`provenance` of the new file; `unknown` when omitted):

- The item keeps its id, blob key, public URL, name, folder, alt text, title and description. `size`,
  `checksum`, `width`, `height`, `provenance`, the metadata state and `updatedAt` follow the new file, and the public
  copy is written again. The earlier bytes are overwritten and cannot be brought back.
- The new file must be published as the same type as the stored one: a PDF is replaced by a PDF, a PNG by a PNG.
  Anything else answers `UNSUPPORTED` (415) with `details: { reason: "type-mismatch", expected: <type> }` and
  changes nothing; the file is uploaded as a new item instead. Type, size, metadata and `maxPixels` are checked as
  for `media.upload`, and an SVG must pass `sanitize.svg` before the step like an upload.
- The bytes the item already holds change nothing in the library, and the run goes on: a following
  `events.emit:media.replaced` announces the file again, and `images.refresh` behind it renders only the sizes that do not show it yet. So a replacement whose event was not sent, or whose process
  stopped halfway, is completed by sending the same file again, its image sizes included. The step reads the stored
  original first, and stores the file when the original is not what the row records.
- Without `replaceOriginals` the step answers `CONFLICT` (409) with `details.reason: "replace-disabled"`. An id that
  is not a ready item, a trashed one included, is `NOT_FOUND`.
- The write order is a claim on the row, the blob, the public copy, then the row again, which records the new
  checksum last and lifts the claim. The claim is a marker in the row, an owner and an expiry, set by a conditional
  update; a second replacement, in this process or in another one over the same database
  (`allowConcurrentProcesses`), is refused with `CONFLICT` (`details.reason: "replace-in-progress"`) before it writes
  any byte, whether it reads the row before or after the claim. `media.stripStored` takes the same claim before it
  rewrites an original and leaves an item alone that a replacement holds, which `media.syncPublic` does too for the
  public copy. A claim that outlives its expiry (`uploadStaleAfterMs`) can be taken over, so a process that stopped
  halfway does not hold the item for good; the same file sent again then repairs the new bytes left behind the old
  row. The holder checks that the claim is still its own before each write, and prolongs it when half its time is over, so
  it can run out half of `uploadStaleAfterMs` after such a check at the earliest.
- A replacement that does not get through puts the earlier bytes back and answers the cause: the failure of the store or
  the database, or `CONFLICT` with `details.reason` `trashed` or `deleted` when the item left the library meanwhile,
  `replace-in-progress` when its claim lapsed and another replacement took over, and `stale` for any other change. A
  failed read of the claim does not count as a lost claim. When the earlier bytes cannot be put back, the error log names
  the key, and the row keeps `replaceClaim` without a valid `replaceUntil`: the stored bytes may then not be those of
  `checksum`, and sending the file again settles it.
- After a replacement, a trash, a restore or `media.stripStored` the public copy is compared with what the item is by
  then, and written or removed until the two agree. A file that is in the trash or deleted therefore has no public copy,
  and one in the library has that of its own original, whatever ran at the same time.
- What the claim cannot close is the span between its check and the write itself: a holder that stalls in one call of the
  store for longer than half of `uploadStaleAfterMs` can still write once after another process took over, and so can one whose
  item was deleted and stored again under the same id meanwhile. The error log says which of the two it was,
  and replacing the file again repairs it.
- `media.syncPublic` reads every public copy and compares its checksum, since a copy of the earlier file can have the size
  of the new one; without the option it compares the sizes only and reads nothing. Run it once before you switch the
  option off again.

The module does not touch what is derived from the original. A pipeline composes the follow-up steps after it:

```
authn.requireUser, authz.require:media.write, media.replace, events.emit:media.replaced
```

`images.refresh` on `media.replaced` plans the variants of an image again and renders those that do not show the new bytes yet,
and `delivery.markDependents:media` marks the pages that show the item.

### Caching

With `replaceOriginals`, `media.serve` answers an original with `cache-control: private, no-cache` (`public, no-cache`
with `publicCopy`) and `ETag: "<sha256 of the stored bytes>"`, so a client revalidates on every request and the HTTP
transports answer a matching `If-None-Match` with an empty 304. Nothing else changes in how it is served.

The option is for a deployment that controls how `/media/` is served, because Kestrel cannot see the host in front of it:

- A static host or object storage that serves the public copy must send no `max-age`/`immutable` for the originals
  either; for nginx that is `Cache-Control: no-cache` on the `/media/` location, with the host's own `ETag` answering
  revalidations with 304.
- A browser or CDN that loaded a file as `immutable` before the option was turned on keeps that copy for up to a year.
  Turn the option on before files are linked, or purge the CDN for the media paths.
- A public copy that a CDN caches under its own rules is not purged by the module.

## Image dimensions

With `maxPixels` set, `media.upload` refuses an image with more pixels (width times height) than that with
`VALIDATION` before anything is stored. The dimensions come from the image's header; `details` carries
`reason: "too-many-pixels"`, `width`, `height` and `maxPixels`, and in a multi-file upload the file's entry in
`errors` carries the same `details` while the other files are stored. Set it to the limit up to which the
variants can be rendered, so an image that could never get variants is not stored. Without `maxPixels` nothing is
checked.

- A file already stored under the same folder, name and bytes is answered as the item already there, even above the
  limit.
- `media.uploadWithId`, which an import or a restore uses to bring back existing items, does not check it.
- AVIF, HEIC and TIFF are not checked: the header check does not read their dimensions.

## Image metadata

A photo carries more than pixels: EXIF holds the GPS position, the camera, timestamps and often a
thumbnail of the original, and XMP, IPTC and comments can hold names and captions. The original is
what `publicCopy` and `media.serve` publish, so `media.upload` removes that metadata before it stores
the file (`stripImageMetadata`, default `true`; set it to `false` to store the bytes as sent):

- JPEG: EXIF, XMP, IPTC and other application segments, comments, the thumbnail inside the JFIF header,
  multi-picture data and everything after the end-of-image marker. The ICC profile and the Adobe colour
  transform stay.
- PNG: text chunks (`tEXt`, `zTXt`, `iTXt`), `eXIf`, `tIME`, unknown chunks and everything after `IEND`.
  Chunks that decide how the pixels look (palette, transparency, gamma, `sRGB`, `iCCP`, `pHYs`, animation)
  stay.
- WebP: the `EXIF` and `XMP ` chunks and unknown chunks; the colour profile, alpha and animation stay.
- GIF: comment extensions, XMP and data after the trailer.

The pixel data is copied byte for byte, nothing is decoded or re-encoded, so the main image looks the
same and an upload costs no quality. A second picture goes with the metadata: the gain map of an
Ultra HDR photo and the video of a motion photo are lost, and such a photo is stored as a plain SDR
image. A consumer that needs them sets `stripImageMetadata` to `false`. Stray bytes between two JPEG
segments, which decoders skip, are dropped as well. The pixels are not rotated either, so the EXIF orientation (2 to 8)
stays as the only tag, in a minimal EXIF block, and the image variants and browsers keep applying it.
The item's `size` and `checksum` are those of the stored bytes, and a stripped item also keeps the
checksum of the file as sent in `sourceChecksum` (`null` when the stored bytes are the bytes sent). The same file sent again is still answered as the item that is already
there, whether that item was stored with its metadata (an earlier version, or
`stripImageMetadata: false`) or without it, and whichever way the option is set now. While the option
is on, a file that differs from the stored one only in its metadata is answered as that item too,
because it would be stored as the same bytes. That holds for an item stored without its metadata;
an item that keeps its metadata (stored with the option off, or by an earlier version) answers only
the file that was sent, and a file with other metadata at the same place is a `CONFLICT`. With the
option off, only the file that was sent is recognised either way. A JPEG, PNG, WebP or GIF is recognised by its bytes, so it is cleaned also
when `allowedTypes` lets it through under another declared type.

### Images whose metadata cannot be removed

AVIF, HEIC, HEIF, TIFF and JPEG XL files carry metadata too, including a GPS position, but the module
does not rewrite them, and a JPEG, PNG, WebP or GIF that cannot be read to its end cannot be cleaned
either. While `stripImageMetadata` is on, `unstrippableImages` decides what `media.upload` does with
such a file:

- `"reject"` (default): the upload is refused with `UNSUPPORTED` (415) and nothing is stored. The message
  names the file and says why it was not stored; the ways out, another format or
  `unstrippableImages: "store"`, are in the `hint` of the log line. The refusal
  carries `details: { reason: "metadata-format", format: <type> }`, the type the bytes sniff as (`image/avif`,
  `image/heic`, `image/heif`, `image/tiff` or `image/jxl`), or `details: { reason: "metadata-unreadable" }`, so a
  client words it without reading the message. In a request
  with several files, the refused file is an entry of `errors`, has a log line of its own, and the others are stored. The format
  counts as what the bytes are, whatever type was declared, so an AVIF declared as `image/jpeg` or as
  `application/octet-stream` is refused as well. Images of a format without a metadata container (ICO,
  BMP), SVG and every other type (PDF, ...) are stored as sent, and so is a file that merely declares an
  image type without being one of the formats above.
- `"store"` (opt-in): the file is stored as sent and keeps its metadata. A JPEG, PNG, WebP or GIF that cannot be
  read to its end is logged as a warning naming the item and the file.

An upload of the same bytes to a place where such a file is already stored is answered with that item
(`created: false`) under `"reject"` too: the check comes after the lookup of the existing item, so a stored file
is never refused afterwards.

### What keeps its metadata

Stripping applies to what `media.upload` stores from now on. These kinds of file are published with all of
their metadata, EXIF and GPS included:

- **Files stored before stripping existed** (every upload of a 5.x release) and files stored with
  `stripImageMetadata: false`. The storage migration copies originals as they are, `media.syncPublic`
  copies them as they are, and uploading the same file again answers the item that is already there
  (`created: false`) without storing anything. A cleaned copy of the file at the same place is a
  `CONFLICT`, because the stored item keeps its metadata. `media.stripStored` cleans them in place
  (below).
- **AVIF, HEIC, HEIF, TIFF, JPEG XL and a JPEG, PNG, WebP or GIF that cannot be read to its end, with
  `unstrippableImages: "store"`.** With `"reject"` (the default) they are refused at upload. With `"store"`
  they are stored as sent and written to the public copy at once, and the upload answers like any other;
  a file that cannot be read to its end is logged, with `media/default: <name> could not be read to its end, so it is
  stored as sent`. A HEIC from a phone is the usual case: iOS converts HEIC to
  JPEG when a browser asks for `image/*`, but a file copied to a computer first and uploaded from there
  stays HEIC. When sharp cannot decode a file that cannot be read to its end, `images-default` puts the
  original's bytes at every variant path of it, so the variants carry the metadata as well.
- **Every other type** (PDF, ICO, BMP, ...), which are stored as sent whatever the setting.

To check a library, look at the stored originals. With `blobstore-filesystem`, under the blob store root:

```sh
exiftool -r -if '$GPSLatitude or $Make or $Model' -p '$Directory/$FileName $GPSPosition $Make $Model' <blob store root>/<media prefix>
```

lists every original that still carries a position or a camera; for S3, download the media prefix
first, or run the same `exiftool` on `/media/<id>/<name>` for one item. `media.list` names the items of
the other types by `contentType`, and the log names the files that could not be read to their end.

### Cleaning the stored originals

`media.stripStored` removes the metadata of the originals that were stored with it, as an upload does
with `stripImageMetadata` on. It looks at the `ready` JPEG, PNG, WebP and GIF items, in id order, reads
each original, and for one that carries metadata:

- rewrites the blob under the same key and, with `publicCopy`, the public copy, so the URL does not
  change;
- sets `size` and `checksum` to those of the cleaned bytes, keeps the checksum it had before in
  `sourceChecksum` (as an upload does, so the original file sent again is still answered as the item that
  is already there), and sets `updatedAt`; width, height, texts and provenance stay.

An item that has no such metadata is left alone, so running the step again changes nothing; a cleaned
item answers `unchanged` from then on. A file of another type, an item in the trash and an upload still
under way are not looked at: a trashed item is cleaned by running the step again after it was restored.
A file that cannot be read to its end, whose bytes are missing or are not the ones the row records, or whose rewrite a store refused is named in
`failed` with the reason and stays as it was; a failure for one item never stops the others. The answer is
`{ ids, unchanged, failed, counts: { scanned, changed, unchanged, failed }, pending, next }`, `pending` being how many ready originals still wait for a run (see below), `ids` being the
items it changed, which is what `events.emit` hands on, so a pipeline ends with `events.emit:media.updated`
and `events.relay`. `copyFailed` appears when a public copy could not be written for an item in `ids`;
`media.syncPublic` writes it.

Each original records where it stands in `media_items.metadataState`: `pending` (not looked at), `cleaned`
(its metadata was removed, by an upload or by this step), `clean` (it had none), or `uncleanable` (its format
cannot be cleaned, or it cannot be read to its end). An upload sets the state itself, so a library that never held
older files has nothing `pending`. A row without a state, such as one stored by a 6.x release, counts as `pending`
when it is a JPEG, PNG, WebP or GIF and as `uncleanable` when it is an AVIF, HEIC, HEIF, TIFF or JPEG XL; no
migration runs and no blob is read. An item stored while `stripImageMetadata` was off is `pending` too. While
`stripImageMetadata` is on and ready originals are `pending`, boot reports the boot warning `metadata-pending`
with their number and this step, and it ends with the first boot after a pass that left none. `kestrel check`
boots a scratch copy and does not read stored rows, so it does not show it. An original whose bytes are missing
stays in the count, and `media.stripStored` names it under `failed` with `reason: "missing"` (`media.reconcile` lists its key under
`rowsWithoutBlob`); put its bytes back from a backup or trash the item to end the count. The same holds for an original that is
not the one the row records (`reason: "not-as-recorded"`): put the recorded one back or send the right file with `media.replace`. Originals that cannot be cleaned do not count as pending; while
`unstrippableImages` is `"reject"` the boot reports them apart as `metadata-uncleanable` with their ids and what to
do: save or convert each file as JPEG or PNG and upload it, point the pages at the new item, then trash and purge
the old one. With `"store"` no warning is raised for them. The report ends once no such original is stored.
`Media.metadataStatus()` returns the same numbers (`pending`, and `uncleanable` with id, file name and type).

The step needs `stripImageMetadata` on and answers `CONFLICT` (409) otherwise: it would write files in a
state that a later upload no longer produces. It rewrites stored files, so guard it as the other
maintenance steps: `examples/minimal` runs it as
`authz.require:media.manage`, `media.stripStored`, `events.emit:media.updated`, `events.relay` behind
`POST /admin/media/strip-stored`. Bytes are read and written one item at a time and the rows come in
pages of 500, so memory does not grow with the library; the time does. For a large library send
`{ "limit": 200 }` (1 to 500, the number of items looked at) and repeat with `{ "limit": 200, "after":
<next> }` until `next` is `null`; without `limit` one request looks at 100 items, so a caller pages through the library in every case. A run that stopped
halfway is picked up by running it again: an item whose blob was rewritten before its row, or the other
way round, is repaired by the next run.

The public copy keeps its URL and is served as `immutable` for a year (see `media.serve`), so a CDN or a browser
that fetched the file earlier keeps the version with its metadata until the cache is purged. After a run, purge
the CDN for the media paths, or upload the cleaned file under another name, which makes it a new item with a new URL.

To publish such a file without its metadata, clean it locally (`exiftool -all= -tagsFromFile @
-Orientation -ICC_Profile <file>`, or export it from an image editor as JPEG or WebP without
metadata) and upload the result under another name or into another folder, which makes it a new item.
Point every page, setting and document that uses the old item at the new one and publish them again,
then move the old item to the trash and purge it: that removes its original, its public copy and its
variants. A purge behind `references.dropReferenced:media` leaves the old item alone while a page still
uses it. With `unstrippableImages: "store"`, add the types that are never cleaned to `deniedTypes`
to keep them out of the library, for example `"image/heic"`, `"image/heif"`, `"image/tiff"` and, when
no one needs it, `"image/avif"`; an upload of such a file is then refused as a type that is not allowed.

## Anonymous reads

`media.get`, `media.serve` and `images.serve` answer an anonymous caller the same as a signed-in one
(a file's URL is meant to be public once a page links it). `media.list` and `media.listFolders` are
different: without a signed-in caller, `media.list` answers only when the request names `ids`
explicitly (401 `UNAUTHENTICATED` otherwise), and `media.listFolders` always needs a signed-in
caller. With an `authz@1` module loaded, a signed-in caller also needs `listPermission` (default
`media.list`) for either listing, or gets 403 `FORBIDDEN` — being signed in is not enough, so an account
whose roles grant nothing cannot see the whole library, unpublished uploads included; `media.*` grants
it. Set `anonymousList: "all"` to restore anonymous listing for a deployment that wants a public
media catalogue; it is never the default. Which fields of an item an anonymous caller receives is up
to the pipeline's last step, `authz-roles`' `authz.fields:media`: `examples/minimal` grants `id`,
`path`, `filename`, `contentType`, `size`, `width`, `height`, `alt`, `title`, `description`,
`provenance` and the variants' `size`, `width`, `height`, `format` and `path`, so `folder`,
`createdAt`, `updatedAt` and the render state stay with signed-in callers.

Steps: `media.upload` processes every file in `ctx.files`, in the order given, with the same checks
applied to each. A single file returns the item unchanged. Two or more files return
`{ items, errors, ids }`: `errors` holds one `{ filename, status, code, message }` entry per rejected
or conflicting file, and `ids` lists only the newly stored items — one bad file does not block the
rest, so the response is still 200. A `TRANSIENT` blobstore or database failure is the exception: it
is not per file, and fails the whole request. Other steps: `media.get`, `media.list` (folder, recursive, search, sort, canonical type, ids, paging),
`media.listFolders`, `media.createFolder`, `media.renameFolder`, `media.listFolderItems` (for
`references.guardAll:media`), `media.removeFolder`, `media.update`, `media.expectTexts`, `media.importTexts`,
`media.download`, `media.serve`,
`media.remove`, `media.reconcile`, `media.reconcileDelete`, `media.stripStored`, `media.syncPublic`,
`media.export:<dir>`, and the trash steps `media.trash`, `media.trashFolder`, `media.restore`, `media.listTrash`,
`media.selectTrash`, `media.selectAllTrash`, `media.selectExpiredTrash`, `media.purge` and `media.removeTrashed`.

`media.list`'s `image`/`video` kind filters at the store, one content-type prefix, with a store-counted
total. Its text query (`q`) and its `other` kind cannot be expressed as a store filter, so each scans
every ready item in scope instead, in batches of 500 (the same pattern `folders()` and the
recursive-folder branch already use), before paging and counting in memory: bounded memory, O(N) time,
a correct total.

Error codes per step (every step can also answer `TRANSIENT` when the blobstore or the database is
unavailable):

| Step | codes |
|---|---|
| `media.upload` | `VALIDATION` (no file, invalid folder or provenance, more pixels than `maxPixels` with `details.reason: "too-many-pixels"`), `UNSUPPORTED` (type not allowed), `PAYLOAD_TOO_LARGE` (over `maxBytes`), `CONFLICT` (name taken in that folder: `details.reason: "name-taken"`, `details.field: "location"`) |
| `media.get` | `VALIDATION` (unknown locale), `NOT_FOUND` |
| `media.list` | `VALIDATION` (invalid folder, unknown locale), `UNAUTHENTICATED` (no identity and no `ids`, unless `anonymousList: "all"`), `FORBIDDEN` (no `ids` and no `listPermission`) |
| `media.listFolders` | `UNAUTHENTICATED` (no identity, unless `anonymousList: "all"`), `FORBIDDEN` (no `listPermission`) |
| `media.update` | `VALIDATION` (name, folder, provenance, text or `expectedUpdatedAt`), `NOT_FOUND`, `CONFLICT` (name taken in that folder: `details.reason: "name-taken"`, `details.field: "location"`; or changed since it was read, `details.reason: "stale"`) |
| `media.expectTexts` | `VALIDATION` (a text without `expectedUpdatedAt`) |
| `media.importTexts` | `VALIDATION` (unknown locale or invalid text), `NOT_FOUND` |
| `media.download`, `media.serve` | `NOT_FOUND` |
| `media.remove` | `VALIDATION` (missing id) |
| `media.removeTrashed` | `VALIDATION` (missing id), `CONFLICT` (not in the trash, `details.reason: "not-trashed"`) |
| `media.createFolder` | `VALIDATION` |
| `media.renameFolder` | `VALIDATION`, `NOT_FOUND`, `CONFLICT` (target exists or is inside the source) |
| `media.listFolderItems` | `VALIDATION`, `NOT_FOUND`, `CONFLICT` (folder not empty and no `recursive`) |
| `media.removeFolder` | `VALIDATION`, `NOT_FOUND` |
| `media.trash`, `media.restore`, `media.selectTrash`, `media.purge` | `VALIDATION` (no ids, or more than 200) |
| `media.trashFolder` | `VALIDATION`, `NOT_FOUND` |
| `media.listTrash` | `VALIDATION` (unknown locale, limit above `maxLimit`) |
| `media.selectAllTrash`, `media.selectExpiredTrash` | – |
| `media.replace` | `VALIDATION` (not exactly one file, invalid provenance, more pixels than `maxPixels`), `NOT_FOUND`, `UNSUPPORTED` (type not allowed, or not the type of the stored file: `details.reason: "type-mismatch"`), `PAYLOAD_TOO_LARGE`, `CONFLICT` (`replaceOriginals` is off: `details.reason: "replace-disabled"`; or the item was moved to the trash, deleted or changed meanwhile: `"trashed"`, `"deleted"`, `"stale"`; or another replacement has it: `"replace-in-progress"`) |
| `media.stripStored` | `CONFLICT` (`stripImageMetadata` is off), `VALIDATION` (`limit` not a whole number from 1 to 500, `after` not a string) |
| `media.reconcile`, `media.reconcileDelete`, `media.syncPublic`, `media.export:<dir>` | – |

`media.reconcile` lists the blobs under `prefix` and compares them with the `media_items` keys:
`{ blobsWithoutRow, rowsWithoutBlob, legacyKeys }`. With `delete: true` it deletes the blobs nothing points at;
`media.reconcileDelete` is the same step with the deletion fixed in the pipeline instead of the
request, so a route can offer the report and the cleanup as two different endpoints. A blob the store
refuses to delete does not keep the others: the step deletes them, logs each refused one, and then fails with
the number of them in the message and their keys in `details.keys`. It stops when the store refuses two in a row or can
answer later; `details.untried` is the number of files it did not try (`0` when it tried all), and the message says it too. A repeated run deletes what is left;
rows are never deleted, because a row is the only record that a file was ever meant to exist. A key
is reported only when it has this module's own shape, `<prefix><id>/<name>` with exactly one segment
for each, and no item has that id at all. Anything else under `prefix` is never reported or deleted:
`images-default`'s variants whether its `prefix` lies under this one (`media/variants/` under
`media/`) or equals it (`media/<id>/thumb.webp` next to the original), a file directly under
`prefix`, a deeper key, or any file under the id of an item that exists. A row of an upload that is in flight right now shows up under `rowsWithoutBlob`, so run it
from a cron trigger rather than after every write; no trigger is wired here, that is the
consumer's job. `legacyKeys` lists the blobs of the 5.x layout that the conversion below recorded
in `media_legacy_keys`: they are reported apart from `blobsWithoutRow` and never deleted, also not
by `media.reconcileDelete`, so a backup taken before the conversion still finds every original it
names.

## File names in a browser

`@michaelthielemann/kestrel-media-default/names` loads in a browser: it needs no module and no global of Node.
`correctFileName(name)` answers `{ value, changes, removed? }`, the name `media.update` stores for `name` and what that
changes, as `_corrected` names it after the rename, so a form can show the stored name before it is saved.
`judgeFileName(name, held)` is the rule by which the step refuses a long name: `{ counted, tooLong }`, with the part of
`name` that counts towards the limit; `held`, the name the file has, is never too long. `correctUploadName(name,
contentType, svgSanitized)` answers what an upload stores, whose name follows the media type as well, and `safeName` and
`nameFor` give the names alone.

## Storage migrations

`@michaelthielemann/kestrel-media-default/storage` exports `storage(config, deps)`, the module's storage
for `helpers/shape-migrations` of `kestrel-contracts`, and `migrations`. `deps.sanitizeSvg` (type
`SvgSanitizer`) cleans the bytes of a stored SVG the way `sanitize.svg` cleans an upload;
`kestrel upgrade migrate` passes the project's own step. Its one migration,
`media-default:id-key-layout` (introduced in 6.0.0), converts the items a 5.x release stored under
`<prefix><folder>/<filename>`:

- the item's name is `nameFor(filename, contentType)`, the name an upload of the same file gets;
  a name only that item has in its folder stays, and of items whose names collide one keeps the name
  and the others get the first free `<stem>-<n>.<ext>`. A 5.x SVG has no
  record of passing `sanitize.svg`: with `deps.sanitizeSvg`, its original is cleaned, and the cleaned
  bytes are stored as `<stem>.svg` with `contentType` `image/svg+xml`, `svgSanitized` set and
  `updatedAt` set to the time of the run, so it is served as an image and `exportTo` writes the
  cleaned file again (`svgSanitized` counts them). When the original of a 5.x SVG is missing, a
  cleaned copy that an earlier run wrote into the item's `<prefix><id>/` folder is taken instead, but
  only when it is the one `.svg` file there that no item names as its key and the sanitizer answers it
  unchanged. One the sanitizer refuses, one whose original is missing without such a copy, and every
  5.x SVG without `deps.sanitizeSvg` becomes `<stem>-svg.bin` and is served as
  `application/octet-stream`; the run lists each one with the reason (`svgDemoted`), and uploading the
  file again through `sanitize.svg` serves it as an image;
- an item stored with a type that `EXTENSION_BY_TYPE` does not list, other than
  `application/octet-stream`, becomes `<stem>-<ext>.bin` and is served as `application/octet-stream`;
  the run lists each one with its stored type (`typeDemoted`);
- the original (for a cleaned SVG, its cleaned bytes) is written to `<prefix><id>/<name>`, and the
  copy's size and sha256 are checked before the item switches to it; the item records the copy's size and sha256,
  and when they differ from what the 5.x row recorded the run reports the item; an item whose
  original is gone but whose copy already lies at its new key records the size and sha256 of that copy;
- `location` is filled in, so each name is unique within its folder;
- the old blob stays, and its key is recorded in `media_legacy_keys` (also when the original is
  missing, so a file put back under that key later is never taken for an orphan), together with every other
  blob under `prefix` that no row names and that lies in no folder named after an item's id (a
  file of an earlier upload that lost its row; `images-default`'s variants are left out);
- an item whose original is missing, at its 5.x key and at its new key alike, keeps its row and is
  reported; with the answer `trash` to the question `media-default:id-key-layout:missing-original`
  it is moved to the trash instead, and its name is free for the other items of its folder.

The migration writes blobs, so it never runs when the module starts. It runs offline on a copy of
the data (`kestrel upgrade migrate --db <file> --blobs-dir <dir>`) or as part of `kestrel update`.
It works through the items in chunks and each item on its own, so a run that stops halfway is
finished by running it again, and a second run changes nothing. Afterwards the module's row in
`kestrel_storage_versions` says `6.0.0`.

`storageMigrations` (default `check`) decides what setup does with data in an older storage shape:
`check` refuses to start and names the migration and the command that runs it; to read the items it
first adds this release's columns of `media_items` and the `kestrel_storage_versions` table to the
database, so a refused start has written to it. `apply` runs the
migrations that write no blobs and still refuses one that does, which for this module is every
migration. Data whose version row names a newer release, or one older than the module converts, is
refused either way.

## Behaviour

Filenames are capped at 200 bytes of UTF-8, between two characters, and only after truncation checked for a trailing `.meta.json`,
which is rewritten to `-meta.json`; this order means truncating a filename can never accidentally
produce the internal metadata-sidecar suffix.

`media.list`'s `q` is a substring match on the filename that ignores case, and so is
`media.listTrash`'s; `_` and `%` in it match themselves. With `texts=true` (`ListOptions.texts`, a query
parameter of both steps) `q` also matches the alt text, title and description of every stored language,
so the search no longer narrows to the name in the store and scans every ready item in scope like
the `other` kind. A search with `texts` leaves `searchedFields` (`alt`, `title`, `description`) on the
context, and so do `folder=` (`folder`) and `type=` (`contentType`) of `media.list`; a pipeline that withholds fields from a caller must run `authz-roles` of the same release,
whose `authz.fields:<resource>?shape=list` then answers 400 to a caller whose grant does not name all
of them whole. `q` alone needs no grant, because the file name stands in the public address. With an older `authz-roles` the texts of fields a caller may not read can be searched.

A folder name that `media.upload`, `media.uploadWithId`, `media.update`, `media.createFolder` or `media.renameFolder`
gets in the body is stored without control characters, without white space at the edges of each part and without empty
parts: ` 2026 / press/` is stored as `2026/press`. The answer names the correction in `_corrected` (see
[api.md](../../docs/api.md#corrected-values)), for several files once beside `items`, and not when all of them were refused. A name that is not allowed after the
correction, such as `../x`, is `VALIDATION`. A folder in the address or in the query is taken as sent. `media.planImport`
compares with the corrected name.

`media.update` validates the whole patch, text fields included, before touching the row; it never
calls the blobstore, since neither a rename nor a move ever changes a key.

Setup also fails on start if a stored item's key is not `<prefix><id>/<name>`, naming the first such
item, the count of items affected and the migration that converts them.

Not included: image resizing, tags, linking media to content documents.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-media-default` – module `media/default`: provides `media@1`, `media-view@1`; requires `blobstore@1`, `persistence@2`; optional `authz@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `allowedTypes` | array | no | `["image/*","application/pdf"]` |
| `deniedTypes` | array | no | `["image/svg+xml","text/html","application/xhtml+xml"]` |
| `maxBytes` | integer | no | `5242880` |
| `maxPixels` | integer | no | – |
| `locales` | array | no | `[]` |
| `defaultLocale` | string | no | – |
| `prefix` | string | no | `"media/"` |
| `publicPath` | string | no | `"/media"` |
| `publicCopy` | object | no | – |
| `publicCopy.prefix` | string | no | – |
| `uploadStaleAfterMs` | integer | no | `900000` |
| `anonymousList` | enum | no | `"ids"` |
| `maxLimit` | integer | no | `200` |
| `defaultLimit` | integer | no | – |
| `listPermission` | string | no | `"media.list"` |
| `stripImageMetadata` | boolean | no | `true` |
| `unstrippableImages` | enum | no | `"reject"` |
| `trashRetentionDays` | integer | no | `30` |
| `replaceOriginals` | boolean | no | `false` |
| `storageMigrations` | enum | no | `"check"` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `media.upload` | Upload one or more files (multipart field `file`, repeatable). A single file returns the item; multiple files return per-file results. A file name is put in the form its address takes and is never refused for its length: what that form has over 200 characters is cut off in front of the extension, and `_corrected` says so. Idempotent: same folder, same filename and same bytes return the item that is already there, and the step then ends the pipeline itself (200), so no following step – notably events.emit:media.uploaded – runs for an upload that stored nothing | `files` | `result`, `payload?`, `corrections?` | { folder?: string, provenance?: string } | object (ends: object) | 400 no file, invalid folder/provenance, a new folder of more than 1024 characters or an AI tool or model of more than 200 (`details.reason` `too-long`, with `field` and `limit`), a field its caller must not change (`details.reason` `kept-field`, named in `details.fields`), or an image with more pixels than maxPixels (`details.reason` `too-many-pixels` with `width`, `height` and `maxPixels`) (per-file for a multi-file request); 409 the folder already has a file with that name (`details.reason` `name-taken`, `details.field: "location"`) (per-file for a multi-file request); the same bytes again are idempotent, not a conflict; 413 file exceeds maxBytes (per-file for a multi-file request); 415 type not allowed, or an image whose metadata cannot be removed while stripImageMetadata is on and unstrippableImages is "reject" (per-file for a multi-file request) | – | no |
| `media.uploadWithId` | Upload one file as the item params.id, which must be a lower-case UUID; otherwise media.upload with one file, except that maxPixels is not checked and that the item takes body.filename, where it is sent, as media.update stores it, while the URL keeps the form media.upload gives the file. The same id with the same folder, name and bytes is the item already there, and the step then ends the pipeline itself (200) | `params.id`, `files` | `result`, `payload?`, `corrections?` | { folder?: string, filename?: string, provenance?: string } | { id: string, path: string, filename: string, folder: string, contentType: string, size: number, createdAt: number, updatedAt: number, provenance: object, width: number \| null, height: number \| null, alt: string \| null, title: string \| null, description: string \| null, textOrigin: object, _corrected?: object } (ends: { id: string, path: string, filename: string, folder: string, contentType: string, size: number, createdAt: number, updatedAt: number, provenance: object, width: number \| null, height: number \| null, alt: string \| null, title: string \| null, description: string \| null, textOrigin: object, _corrected?: object }) | 400 not exactly one file, params.id not a lower-case UUID, an invalid folder or provenance, a field its caller must not change (`details.reason` `kept-field`, named in `details.fields`), or a new folder of more than 1024 characters or an AI tool or model of more than 200 (`details.reason` `too-long`, with `field` and `limit`); 409 the id holds another file (`details.reason` `exists`), or the folder already has a file with that name under another id (`details.field` `location`); 413 file exceeds maxBytes; 415 type not allowed, or an image whose metadata cannot be removed while stripImageMetadata is on and unstrippableImages is "reject"; 503 an upload under params.id is still under way, or the files of an earlier item with this id are being deleted (`details.reason` `delete-in-progress`) | – | no |
| `media.replace` | Replace the bytes of the item params.id with the one uploaded file (multipart field `file`): the id, public URL, name, folder and texts stay, size, checksum, dimensions and updatedAt follow the new file, the public copy is written again and the earlier bytes are gone for good. The new file must be published as the same type as the stored one. The same bytes again change nothing, and the following steps run as for a new file, so an event a failed run did not send is sent then, and one that was sent is sent again. Refused with 409 unless replaceOriginals is set; with it media.serve answers originals with no-cache and an ETag. The variants of an image are not touched: a following events.emit:media.replaced reaches images.refresh | `params.id`, `files` | `result`, `payload?`, `corrections?` | { provenance?: string } | { id: string, path: string, filename: string, folder: string, contentType: string, size: number, createdAt: number, updatedAt: number, provenance: object, width: number \| null, height: number \| null, alt: string \| null, title: string \| null, description: string \| null, textOrigin: object, _corrected?: object } | 400 not exactly one file, an invalid provenance, an AI tool or model of more than 200 characters (`details.reason` `too-long`, with `field` and `limit`), a field its caller must not change (`details.reason` `kept-field`, named in `details.fields`), or an image with more pixels than maxPixels (`details.reason` `too-many-pixels`); 404 not found or not ready; 409 replaceOriginals is off (`details.reason` `replace-disabled`), the item is being replaced by another request (`details.reason` `replace-in-progress`), or the item was moved to the trash (`trashed`), deleted (`deleted`) or otherwise changed (`stale`) while it was replaced; 413 file exceeds maxBytes; 415 type not allowed, an image whose metadata cannot be removed while stripImageMetadata is on and unstrippableImages is "reject", or a file that is not published as the type of the stored one (`details.reason` `type-mismatch`, `details.expected` the type) | – | no |
| `media.planImport` | What media.uploadWithId would meet for params.id and the one file, written to importCheck: new; unchanged (same id and bytes, or the same folder, name and bytes under another item, reason same-file); conflict (reason exists or location). Writes nothing else | `params.id`, `files` | `importCheck` | { folder?: string, filename?: string, provenance?: string } | – | 400 not exactly one file, params.id not a lower-case UUID, an invalid folder or provenance, a field its caller must not change (`details.reason` `kept-field`, named in `details.fields`), or a new folder of more than 1024 characters or an AI tool or model of more than 200 (`details.reason` `too-long`, with `field` and `limit`); 413 file exceeds maxBytes; 415 type not allowed; 503 an upload under params.id is still under way | – | no |
| `media.update` | Rename, move, set provenance or texts (alt/title/description per locale) with their origin; a text changed without an origin loses the stored one; the file's key and path never change. With expectedUpdatedAt, an item changed since it was read answers 409 and stays as it is; without it the change is laid over what is stored by then | `params.id` | `result`, `payload?`, `corrections?` | { filename?: string, folder?: string, provenance?: object, locale?: string, alt?: string \| null, title?: string \| null, description?: string \| null, textOrigin?: object } ?locale: string, expectedUpdatedAt: integer | { id: string, path: string, filename: string, folder: string, contentType: string, size: number, createdAt: number, updatedAt: number, provenance: object, width: number \| null, height: number \| null, alt: string \| null, title: string \| null, description: string \| null, textOrigin: object, _corrected?: object } | 400 invalid name, folder, expectedUpdatedAt, text (texts are plain text, max 2000 chars) or text origin (kind ai or mixed, tool and model of 1 to 200 characters, only for a text sent in the same change), a new folder of more than 1024 characters, a file name of more than 255 or an AI tool or model of more than 200 (`details.reason` `too-long`, with `field` and `limit`), or a field its caller must not change (`details.reason` `kept-field`, named in `details.fields`); 404 not found; 409 the folder already has a file with that name (`details.reason` `name-taken`, `details.field: "location"`); or expectedUpdatedAt is stale (`details.reason` `stale`, `details.updatedAt`); 503 another request is deleting an item this one touches (`details.reason` `delete-in-progress`) | – | no |
| `media.expectTexts` | Refuse a request that changes alt, title or description without expectedUpdatedAt, the updatedAt of the item as read, which a following media.update compares; a request that changes no text needs none. Place it before media.update in a pipeline served over HTTP | `payload` | – | ?expectedUpdatedAt: integer | – | 400 a text without expectedUpdatedAt | – | no |
| `media.importTexts` | Write the texts a transfer file holds for the item params.id in one locale, with their origins, only where the item has none; a text the item holds otherwise stays and is named in the job's report (text-kept). When it writes none, the step ends the pipeline itself (200) with an empty answer, so no following step – notably events.emit:media.updated – runs | `params.id`, `transferJob?` | `result`, `payload?`, `corrections?` | { locale?: string, alt?: string \| null, title?: string \| null, description?: string \| null, textOrigin?: object } ?locale: string | { id: string, path: string, filename: string, folder: string, contentType: string, size: number, createdAt: number, updatedAt: number, provenance: object, width: number \| null, height: number \| null, alt: string \| null, title: string \| null, description: string \| null, textOrigin: object, _corrected?: object } (ends: {  }) | 400 unknown locale, text (texts are plain text, max 2000 chars) or text origin (kind ai or mixed, tool and model of 1 to 200 characters, only for a text sent in the same change), or a field its caller must not change (`details.reason` `kept-field`, named in `details.fields`); 404 not found | – | no |
| `media.get` | Media metadata | `params.id` | `result` | ?locale: string | { id: string, path: string, filename: string, folder: string, contentType: string, size: number, createdAt: number, updatedAt: number, provenance: object, width: number \| null, height: number \| null, alt: string \| null, title: string \| null, description: string \| null, textOrigin: object } | 400 unknown locale; 404 not found | – | no |
| `media.list` | List media, newest first; anonymous callers may only fetch by ids; with texts, q also matches the alt text, title and description | `identity?` | `result`, `searchedFields?` | ?folder: string, recursive: boolean, q: string, texts: boolean, sort: string, type: "image" \| "video" \| "other", limit: integer, offset: integer, ids: string, locale: string | { items: object[], total: number, … } | 400 invalid folder, unknown locale, invalid type, or limit above maxLimit; 401 no identity and no ids (unless anonymousList is "all"); 403 no ids and, with an authz module, no listPermission | – | no |
| `media.listFolders` | Folders (persistent and implied) with item counts; anonymous callers are refused | `identity?` | `result` | – | object[] | 401 no identity (unless anonymousList is "all"); 403 with an authz module, no listPermission | – | no |
| `media.createFolder` | Create a folder (idempotent: an existing folder is returned unchanged) | – | `result`, `corrections?` | { path: string } | { folder: string, count: number, _corrected?: object, … } | 400 missing or invalid path, or a new folder of more than 1024 characters (`details.reason` `too-long`, with `field` and `limit`) | – | no |
| `media.renameFolder` | Rename or move a folder (metadata only: keys and paths do not change) | `params.path` | `result`, `corrections?` | { path: string } | { folder: string, moved: number, _corrected?: object, … } | 400 missing or invalid path, or a new folder of more than 1024 characters (`details.reason` `too-long`, with `field` and `limit`), also for a folder inside it; 404 folder not found; 409 target folder already exists (`details.reason` `exists`), or the target lies inside the folder (`into-itself`); `details.field` is `path`; 503 another request is deleting an item this one touches (`details.reason` `delete-in-progress`) | – | no |
| `media.listFolderItems` | Item ids in a folder, for use with references.guardAll:media before removeFolder | `params.path` | `result` | ?recursive: boolean | { path: string, ids: string[], … } | 400 missing or invalid path; 404 folder not found; 409 folder not empty (without `recursive`; `details.field` `path`, `details.reason` `not-empty`) | – | no |
| `media.removeFolder` | Delete a folder and everything in it (each item as media.remove) | `params.path` | `result` | – | { ok: boolean, removed: number, ids: string[], … } | 400 invalid path; 404 folder not found; 409 folder not empty or still referenced; 503 another request is deleting an item this one touches (`details.reason` `delete-in-progress`) | – | no |
| `media.download` | The file itself | `params.id` | `result` | – | – | 404 not found | – | no |
| `media.serve` | The file at its public URL (params.id, params.name); the name must be the one it was uploaded under | `params.id`, `params.name` | `result` | – | – | 404 not found, not ready, or not the name the file was uploaded under | – | no |
| `media.remove` | Delete file and metadata: end the item's readiness, then remove copy, blob and row, then a final sweep | `params.id` | `result` | – | { ok: boolean, … } | 400 missing id; 503 another request is deleting an item this one touches (`details.reason` `delete-in-progress`) | – | no |
| `media.removeTrashed` | Delete one trashed item for good, as media.remove does, and finish a delete that stopped halfway; an item that is not in the trash, such as one restored meanwhile, is refused and stays as it is, and one that is gone counts as deleted | `params.id` | `result` | – | { ok: boolean, … } | 400 missing id; 409 the item is not in the trash (`details.reason` `not-trashed`); 503 another request is deleting an item this one touches (`details.reason` `delete-in-progress`) | – | no |
| `media.trash` | Move the items in body.ids to the trash: the library no longer shows them, their names are free and their public copies are removed, while media@1 still reads them as ready until media.purge; per-id answer: result.ids holds every id that is trashed afterwards, an already trashed one also in result.unchanged (its public copy is removed again), an unknown one is skipped; a store failure for one id does not stop the others: an id that is trashed but whose public copy stayed is in result.copyFailed, and a repeated request removes the copy, an id that could not be moved stays as it was and is in result.failed, and only when no id was trashed and one failed does the step answer with the error | – | `result` | { ids: string[] } | { ids: string[], unchanged: string[], skipped: object[], trashVersions: object, copyFailed?: object[], failed?: object[], … } | 400 no ids or more than 200 | – | no |
| `media.trashFolder` | Move every ready item in a folder's subtree to the trash, delete its failed and abandoned uploads, and drop the folder rows of that subtree; an upload still under way keeps its folder listed; media.restore recreates the folders of the items it restores; result.ids also holds the items of the subtree already in the trash, named in result.unchanged, so a repeated request reaches them again after the folder is gone; an item that could not be moved stays in the library, keeps the folder listed and is in result.failed, an item whose public copy stayed is in result.copyFailed, as for media.trash | `params.path` | `result` | – | { path: string, ids: string[], unchanged: string[], trashVersions: object, copyFailed?: object[], failed?: object[], … } | 400 missing or invalid path; 404 neither a folder nor a trashed item at this path | – | no |
| `media.restore` | Bring the trashed items in body.ids back with the same id, key, path, folder and texts; a display name taken meanwhile becomes <stem>-<n>.<ext> (listed in renamed); per-id answer: result.ids holds every id that is ready afterwards, an already ready one also in result.unchanged (its public copy is ensured), an unknown one is skipped; a store failure for one id does not stop the others: an id that is back but whose public copy was not written is in result.copyFailed, and a repeated request writes the copy, an id that could not be brought back stays in the trash and is in result.failed, and only when no id came back and one failed does the step answer with the error | – | `result` | { ids: string[] } | { ids: string[], unchanged: string[], skipped: object[], trashVersions: object, copyFailed?: object[], failed?: object[], renamed: object[], … } | 400 no ids or more than 200 | – | no |
| `media.listTrash` | The trashed items and those whose delete is not finished, most recently trashed first, with trashedAt and expiresAt and no public path; with texts, q also matches the alt text, title and description | – | `result`, `searchedFields?` | ?q: string, texts: boolean, limit: integer, offset: integer, locale: string | { items: object[], total: number, … } | 400 unknown locale or limit above maxLimit | – | no |
| `media.selectTrash` | Select the trashed items among body.ids, and those whose purge stopped halfway, into result.ids for media.purge, reporting the others in result.skipped | – | `result` | { ids: string[], breakReferences?: object } | { ids: string[], skipped: object[], … } | 400 no ids or more than 200 | – | no |
| `media.selectAllTrash` | Select every trashed item, and every one whose delete is not finished, into result.ids for media.purge | – | `result` | – | { ids: string[], skipped: object[], … } | – | – | no |
| `media.selectExpiredTrash` | Select the trashed items whose trashRetentionDays have run out, and every item whose delete is not finished, into result.ids for media.purge | – | `result` | – | { ids: string[], skipped: object[], … } | – | – | no |
| `media.purge` | Delete trashed items for good, each as media.remove: the ids in result.ids when an earlier step selected them (its result.skipped is kept), otherwise body.ids (at most 200); an item whose purge stopped halfway is finished, any other id that is not trashed is skipped; an item the store refuses to delete is in result.failed and the others are deleted, and the step stops when the store refuses two in a row or can answer later; when it deleted nothing and one failed, the error has result.failed and result.skipped as details.failed and details.skipped | `result.ids?`, `result.skipped?` | `result` | { ids?: string[], breakReferences?: object } | { ids: string[], skipped: object[], failed?: object[], … } | 400 no ids selected and no body.ids, or more than 200 body.ids | – | no |
| `media.reconcile` | Compare the blobs under the media prefix with the media_items rows; with `delete` also removes blobs that no row points at (rows are never deleted, nor the 5.x-layout blobs listed in legacyKeys); when the blobstore refuses to remove one, it goes on with the others and then fails with the keys it could not remove in `details.keys` and the number of files it did not try in `details.untried` | – | `result` | { delete?: boolean } | { blobsWithoutRow: string[], rowsWithoutBlob: string[], legacyKeys: string[], … } | – | – | no |
| `media.reconcileDelete` | Like media.reconcile, but always deletes the orphan blobs – the deletion is in the pipeline, not in the request | – | `result` | – | { blobsWithoutRow: string[], rowsWithoutBlob: string[], legacyKeys: string[], … } | – | – | no |
| `media.stripStored` | Remove the metadata (EXIF with GPS, XMP, IPTC, comments, embedded thumbnails) from the stored JPEG, PNG, WebP and GIF originals that were stored with it, as an upload does with stripImageMetadata on: the blob and the public copy are rewritten, size and checksum are recorded and the earlier checksum goes to sourceChecksum. Only ready items are looked at; an item that has no such metadata is left alone, so running it again changes nothing; one that cannot be cleaned is named in failed, and a failure for one item does not stop the others. Looks at one page of the library in id order, 100 items or limit (next is the after of the following request, null at the end). Refuses with 409 while stripImageMetadata is off | – | `result` | { limit?: integer, after?: string } | { ids: string[], unchanged: string[], failed: object[], copyFailed?: object[], counts: object, pending: integer, next: string \| null, … } | 400 limit is not a whole number from 1 to 500, or after is not a string; 409 stripImageMetadata is off | – | no |
| `media.syncPublic` | Reconcile the public copies of every ready item's original with the stored items: fail abandoned uploads, finish interrupted deletes, write missing or mismatched copies, and remove copies of failed, trashed or deleted items and foreign files, re-reading an item before its copy goes (adds _publicMedia: { written, removed, missing } to the result) | – | `result._publicMedia` | – | { _publicMedia: object, … } | – | – | no |
| `media.export:<arg>` | Copy every ready media item to <arg>/<folder>/<filename> | – | `result` | – | { written: number, skipped: number, missing: number, conflicts: number, … } | – | – | no |

Used by 23 of 150 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Reasons

`MEDIA_REASONS` lists the values that stand in `details.reason`, and as the `reason` of an item in `failed` and `copyFailed` of
`media.stripStored`. A value is never renamed, a minor release may add some, and a client treats one it does not know as
`unknown`. A `TRANSIENT` failure of the storage behind the module carries the storage reason in `details.reason`, which is
none of these.

| Reason | Situation |
|---|---|
| `metadata-format` | the file is of a type whose metadata cannot be removed |
| `metadata-unreadable` | the file to store cannot be read to its end, so its metadata cannot be removed |
| `too-many-pixels` | the picture has more pixels than the server takes |
| `type-mismatch` | the new file would be published as another type than the file it replaces |
| `replace-disabled` | replacing the file of an item is switched off |
| `replace-in-progress` | another call replaces the file of the item or has just changed the item |
| `strip-disabled` | removing the metadata of images is switched off |
| `stale` | the item changed since it was read |
| `missing` | the blob store has no original for the item |
| `unreadable` | the stored original cannot be read to its end or is of a type whose metadata cannot be removed |
| `copy-write` | the metadata of the original is removed, but its public copy could not be written |
| `exists` | the id or the folder is taken |
| `into-itself` | a folder cannot be moved into itself |
| `not-empty` | the folder still holds files or folders |
| `unknown` | the failure names no reason of this list |

## Blob areas

`blobAreas(config)` names the parts of the blob store the module writes, each with what its files are to a backup. A
host collects them in `blobAreas` of its `ops` hook, so `kestrel backup`, `restore` and `update` know them without an
entry in `kestrel.environments.json`. It reads only the settings that place files,
so it also answers for a configuration that lacks a value only the server has.

| Prefix | Role | Files |
|---|---|---|
| `prefix` | `originals` | the uploaded files, which nothing can write again |
| `publicCopy.prefix` + `publicPath`, with `publicCopy` | `delivery` | the public copies of the originals |
