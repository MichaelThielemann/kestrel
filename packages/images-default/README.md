# images/default
One variant per effective size for every eligible image a `media@1` provider — `media-default` —
reports as ready, at its own public URL before it is ever rendered: placed on upload, rendered in the background or inline depending on the
event delivery mode, completed/repaired by a resumable sync job, listed on media metadata, served by
path, exportable, pruned or retired only on explicit request. The original is never touched.
Effective sizes = config/default sizes merged with `images.register`ed ones (a name colliding with a
config size is `CONFLICT`). The default sizes render WebP; a size may set `format: "original"` to
keep the source format (JPEG for a type sharp cannot re-encode as itself, e.g. HEIC or TIFF).

## Reading media through `media@1`

This module requires `media@1` (`@michaelthielemann/kestrel-contracts/media`) and reads media only
through it: whether an item exists and is ready, its type, the type the provider publishes it with,
its size, stored dimensions, folder and display name, and its bytes. It never reads another module's
collection or a storage key of the original. The module's setup wraps the `persistence@2` handle
with `ownedPersistence` before `createImages` ever sees it, so the only handle the implementation
holds reaches `images_sizes`, `images_variants`, `images_jobs`, `images_retired`, `images_pruned`, `images_hidden`, `images_framing` and `images_items` (`COLLECTIONS`),
and any other collection is a wiring error that names this module. Boot fails when no active module provides `media@1`
(`missing-provider`), and a config that still sets the removed `media` option fails its schema.

Readiness is the provider's: an item is live exactly while `file(id)` answers it. When attached, this
module removes the rows, private variants and public copies of every item that has rows here but is
no longer ready (a delete whose `images.remove` never ran, for example after it failed midway), so
such leftovers disappear with the next start in every deployment. The sweep runs in the background
and stops between chunks of 200 items once the module is closed, so a shutdown never waits for it;
the next start picks up what is left. In a local start (`boot({ localStart: true })`, a start of the release on a copy of
the data) neither the sweep nor the sync job starts by itself, so the files of the deployed app stay as they are; the
next ordinary start does both. An item that is
not ready — still uploading, failed, or being deleted — is never planned, rendered, served,
exported or counted, and `images.generate` or `images.retryFailed` with its id answers `NOT_FOUND`.
An item in the trash is still `file(id)`'s: it keeps its rows and renders, without public copies. When
an event started the run, an id that `file(id)` does not answer is no failure: it names no ready file,
as after the file's removal, and never will again. `images.generate` and `images.refresh` then answer
`{ items: [] }`, as for such an id in `ids`, and `images.retryFailed` answers
`{ variants: 0, media: 0, job: null }`. The steps after them still run and find no `id` in `result`.
Which types get variants is one rule, `ELIGIBLE` in `generate.ts`: `image/*` except `image/gif` and
`image/*+xml` (SVG and every other XML image type, which a browser would open as a document that can
run script). The module evaluates it with `mediaTypeAllowed` and hands the same filter to the
provider's `scan` and `count`, so both always agree.

## Provides `images@1`

The instance is an `images@1` provider (`@michaelthielemann/kestrel-contracts/images`), the read access for
a module that shows pictures to visitors. `picturesOf(ids)` answers per picture `focus`, `framing` with the
`width` and `height` of the displayed original, and `variants[]` with `size`, `width`, `height`, `format`,
`path` and `crop`, each as `images.attach` answers it, and none of its `bytes`, `state`, `variantCounts` or
crops per ratio. The sizes come by name, in the step and in the contract. Left out are an id `media@1` does
not report as ready, a type without variants, a hidden item, and a picture none of whose sizes has bytes at
its path yet. A size without dimensions is left out as well: those of a picture sharp cannot decode come
from the media item, and when that has none either, the picture is left out, while `images.attach` goes on
listing its sizes with `0` and their state. It reads the media, the hidden marks, the rows and the framings
of 200 ids per store call and notes a `document` read of `media` per id asked. `images.variantsChanged` says
when an answer may have changed.

## Paths exist before rendering

A size's path, dimensions and format are decided from the *original* — never from the render — the
moment the item is placed: `plannedDimensions` computes the exact width/height an `inside` or
`cover` fit will produce from the oriented original (after EXIF rotation), and the format follows
the size's own `format` (`webp`, or the type's native format for `original`). This is why a variant's
`width`/`height` are already meaningful before any render ran, and why the render always produces
exactly the planned pixels — the client never guesses them.

Placing and rendering are two different pieces of work. New step `images.plan` places every
effective size of one item: it creates the variant row (state `planned`) and, with `publicCopy`
configured, writes the original's own bytes to the variant's public path — only once that write
lands does the row turn `pending` and the item count as available. `images.generate` does the
rendering: it replaces the placeholder (or, in the direct event-delivery mode, renders straight into
the path without ever writing a placeholder first) and turns the row `done`. With a queuing event
delivery module, an upload's placing runs in its own short pipeline (`images.plan`, then
`events.emit:images.planned`) so an item becomes usable without waiting for a render; rendering
subscribes to `images.planned` and can run in its own lane. With inline event delivery,
`images.generate` alone does both in the upload request, and a size it could not render there is
left `planned` and placed and rendered by this module's own background loop right after the request —
never inside it. An original is handed to sharp only when its leading bytes identify it as the media type it is
stored with (`contentMatchesMediaType`), so a file of another format, SVG among them, never reaches a
decoder through a raster type; such an original counts as one sharp cannot decode, and a row whose
original changed its content fails its attempt with `the original's content does not match its media
type <type>`. An image sharp cannot decode gets its rows too (dimensions from the media item, error
`cannot decode`): they stay `planned` until the original's bytes are at every path, and turn
`failed` only then, so such an item becomes available like any other and never lists a path without
a file.

Sizes are declared in code, so none of them are stored: config sizes come from the config on every
boot and registered sizes live in the process that took them, rebuilt by every `images.register`
call. A host that registers sizes must therefore register them at boot — until it does,
`images.listSizes` and `images.serve` only know the config/default sizes, and `images.readStatus`
reports nothing as orphaned (`registrySeen: false`) because it cannot yet tell a leftover from a
size that has not been registered again yet. Size rows written by earlier versions are deleted once
at setup, with a log line naming the count; a variant or retired row without a `slot` (written before
6.0.0) stops setup instead, since this version cannot read it. Whenever the effective size set changes — a new size, or
an existing one with a new width/height/fit/format/quality — this module compares it against the
stored rows and starts its background sync job to place and render the difference on every existing
item, raising `images.variantsChanged` (see below) per chunk it touches. The comparison counts the ready items
`media@1` reports as eligible (`count(ELIGIBLE)`) against the rows of each size, so an image that has
no rows yet — its plan is still queued, or its provider has lost its bytes — also starts that job at
every start until it is placed or deleted; the job then skips it after logging why. The job pages
through `scan(ELIGIBLE)` with the provider's cursor, so a job paused by another process resumes where
it stopped, and its `total`, `done` and `failed` count those eligible ready items only. `images_variants` is otherwise
unaffected by a size change alone: variants stay in the database, and `images.readStatus` reports
variants of sizes nobody declares any more under `orphaned`, which `images.prune` deletes (see
below).

Config: `sizes` (defaults `thumb 320, small 640, medium 1024, large 1600, xl 2400`, all
`inside`/`webp`/82), `prefix`, `publicPath` (default `/media`), `publicCopy` (optional `{ prefix }`),
`chunk`, `staleAfterMs`, `maxAttempts` (default 5), `renderTimeoutMs` (default 30000, and below
`staleAfterMs`, or the config fails its schema), `limitInputPixels` (default 52000000, see below),
`decodeOnceMaxBytes` (default 160000000, see "Decoding the original once"), `renderConcurrency` (default 1, 1 to 16,
see "How many pictures render at the same time"), `isolation` (optional `{ process, memoryLimitMb? }`, off by default,
see "Rendering in a process of its own").
Steps: `images.register` (`VALIDATION` on an empty or malformed list, `CONFLICT` on a config
collision), `images.listSizes`, `images.plan` (id from params/payload/event; places without
rendering), `images.generate` (id from params/payload/event; `VALIDATION` without an id, `NOT_FOUND`
for an id `media@1` does not report as ready, except in a run an event started), `images.refresh` (same input; see below), `images.sync` (`CONFLICT` while a fresh job runs), `images.resume` (cron: also
places and renders any item whose lease ran out, with a request left open for longer than
`staleAfterMs`, with a row that already had a render at its path and was left `pending` for longer
than `staleAfterMs`, with a row left `planned` or in `error` for longer than `staleAfterMs`, with a
row of a declared size planned with another spec than the size now has and untouched for longer than
`staleAfterMs` while no sync job runs, and any recent item with no rows at all; `CONFLICT` once `close()` has begun), `images.retryFailed`
(`NOT_FOUND` for an id `media@1` does not report as ready, except in a run an event started), `images.prune` (`VALIDATION` for a name that is still declared or
has neither variants nor retired paths; deletes the variants with their paths), `images.readStatus`, `images.remove`
(`VALIDATION` without an id), `images.removeMany` (after `media.listFolderItems` or
`media.removeFolder`, reads `result.ids`), `images.setFraming`, `images.expectFraming`, `images.importFraming` and `images.reframe` (see "Focus and crop" and "Replaced originals"),
`images.attach` (adds `available`, `variants[]`, `variantCounts`, `focus` and `framing` to `result`;
each `variants[]` entry is `{ size, width, height, format, bytes, state, path, crop }`, where `crop`
names the part of the original its bytes show, see "Focus and crop"), `images.serve` (binary; `VALIDATION` without id/file, `NOT_FOUND`
otherwise), `images.syncPublic` (reconciles the public copy tree), `images.export:<dir>` (nests its
counts under their own key in `result`, so running it after `media.export` in one pipeline keeps
that step's counts). Every step passes a persistence or blobstore failure through unchanged, so a
busy database is a retryable `TRANSIENT` (503).

## Public copies

With `publicCopy: { prefix }` configured, every variant's public path also gets a copy at
`<publicCopy.prefix><publicPath without its leading "/">/<id>/variants/<size>.<ext>` (e.g.
`site/media/<id>/variants/thumb.webp`) — the original's bytes until the render replaces them at the
same path, so a static export or a bucket whose `site/*` is served directly always has *something* at every listed
path, never a 404. `images.syncPublic` reconciles that tree: it removes copies (and rows) of items
that are gone, places a ready item missing a size, rewrites a copy that does not match its row, and
removes a foreign file — all restricted to files directly under `<id>/variants/`, never anything
this module did not put there — and starts the sync job when a row still waits for its render. It
decides that an item is gone, or that a file has no owner, by reading that item's rows right before
it removes anything, never from a list it read earlier; it pages through rows by id, so rows it
removes on the way never make it skip others; and after writing a copy it reads the owner again and
removes the copy when the item was deleted meanwhile. Serve the copy tree with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`, as
the Node origin does; a placeholder holds the original's bytes under the variant's extension until the
render replaces it. A render's copy takes its `Content-Type` from `publicFormOf` in
`@michaelthielemann/kestrel-contracts/helpers/mediaType`; a placeholder, a retired path and `images.serve`'s
fallback carry the original's `publishedType` from `media@1`, the type its provider serves the
original with itself (`media-default` sends `application/octet-stream` for a name stored as `.bin`),
so the same bytes never reach two paths with two types. The variant URL shares the item's public
directory with the original's: configure `publicPath` and `publicCopy` exactly as on
`media-default`, and give this module a `prefix` other than `media-default`'s (it may lie under it,
such as `media/variants/` under `media/`). Boot fails if the copy tree overlaps this module's own storage
`prefix`, if `publicCopy` is set but no pipeline runs `images.serve`, or if a pipeline runs
`images.syncPublic` without `publicCopy` set.

## Retired paths

A path, once listed, keeps answering until the item itself is deleted — even after the size behind
it changes its format — unless `images.prune` removes the size (see below). A format change (`webp` ↔ `original`, or one `original` type to another) retires
the *old* path: a record in `images_retired` remembers it, its copy is overwritten with the
original's bytes, and the size's own row moves to its *new* path and is placed and rendered there.
`images_variants.slot` (`<mediaId>/<size>`) is unique, so an item never has two rows for one size;
changing the format back makes the old file current again instead of keeping it retired.

`images.prune` retires nothing. For each named size it removes the variant row, the private blob and the
public copy under `publicCopy.prefix`, and also every retired path of that size, whatever its extension,
together with its copy; `{ sizes, variants }` counts what it touched. The paths then answer 404 through
`images.serve`, so a page published earlier that still links them breaks, and a copy a browser or CDN has already cached keeps answering
until its cache entry expires. It removes the copies and the blob, then the row, then the copies and the blob once more, because another
process may have written one in between; the row goes last, so a prune that fails partway can be repeated, and the size
stays in the item's `variants[]` until it is repeated. `images.prune` raises `images.variantsChanged` for
the items it reached, and a retry goes on with the items it did not reach and answers `VALIDATION` once no
row of the size is left. Each removed path leaves a record in `images_pruned` that serves nothing and only remembers that the path held bytes: a size registered again at it starts its render count at one, so its first render gets a `?v=` (see below), and the records go with the item. A size is accepted while a variant row or a retired path of it is left, and refused with `VALIDATION` once neither is, so paths retired by
a 6.x prune or by a format change of a size that has no row any more go with `images.prune` of that size name. `images.serve` and the content rule below treat a retired file exactly like a variant row
that never got its render: always the original's bytes and type. This is what lets a page published
before a format changed keep working without a republish; only `images.attach`'s own
`variants[]` stops listing the retired path for pages rendered afterwards.

## Hidden items

`images.hideMany` hides the variants of every id in `result.ids`, typically right after
`media.trash` or `media.trashFolder`: its row in `images_hidden` marks it hidden, and its public copies
under `<id>/variants/` — current sizes and retired paths alike — are removed. Until
`images.showMany` (after `media.restore`) lifts the mark, `images.serve` answers 404 for each of its
paths, `images.export:<dir>` leaves its variants out, `images.attach` lists no variants for it and
reports it as not `available`, and nothing writes a public copy for it again: not the placeholder of
a new size, not the end of a render, not a retired path, not `images.syncPublic`, which also removes
any copy of it that it finds. Both steps leave a request on the item's lease (see "Focus and crop")
before they set or lift the mark, so a hide whose copies were not all removed, or a show whose copies
were not all written, is finished by `images.resume` once `staleAfterMs` has passed. A request
another call left there is kept, and the step that takes the item places and renders it again before
it lets go. Every writer of a public copy checks the mark before and after it
writes, so a copy written while a hide in another process lands is withdrawn again, and written once
more when a show followed before the withdrawal. Its rows, its
private variants and its renders stay and go on as
usual, so `images.showMany` only writes the copies again, from the stored renders or, where none is
done yet and for a retired path, from the original. A media trash keeps the item ready for
`media@1`, so its variants survive restarts and `images.syncPublic` either way; the hidden mark is
what keeps them off the public paths. The mark goes with the item's variants when it is deleted, and
the start sweeps it away for an item `media@1` no longer has. An id `media@1` does not know is not
marked.

When a trash and a restore of the same item run at the same time, their `images.hideMany` and
`images.showMany` can arrive in the other order than the moves they follow. Both steps therefore also
read `result.trashVersions`, which `media.trash`, `media.trashFolder` and `media.restore` write: the
item's trash version, which rises with every move into or out of the trash. The row in
`images_hidden` keeps the version of the last hide or show, also after a show, and a hide or show
with a lower version leaves the item as it is. So the move that happened last decides, and the
variants end up hidden exactly when the item ended up in the trash. Without `result.trashVersions` (or
through `Images.hide` and `Images.show` without `versions`), each call applies as it comes. An entry
that is not a whole number of at least zero counts as missing.

Both steps read `result.ids`, leave the result as it is, raise no `images.variantsChanged` (the
`media.trashed` and `media.restored` events already mark the pages that show the item) and can run
again without harm. Hiding waits for a placement or render of the item that is under way in this
process; a crash between `media.trash` and `images.hideMany` leaves the variants public until the
pipeline runs again with the same ids. That works because `media.trash` and `media.restore` put an
id that is already trashed or ready into `result.ids` too. Nothing finds such an item on its own,
since `media@1` reports it as ready.

## Focus and crop

A media item can carry a *framing*: one focus rectangle and, optionally, a manual crop per aspect
ratio. Every rectangle is `{ x, y, w, h }`, normalised to 0..1 on the original as it is displayed,
after its EXIF orientation: a portrait photo taken with a phone held upright uses its upright
dimensions (in a browser, the image's `naturalWidth` and `naturalHeight`). `x`/`y` is the top-left
corner; a focus with `w` and `h` of 0 is a point.

A framing applies to `cover` sizes only. An `inside` size keeps the whole image and is never
rendered again because of a framing; the default sizes are all `inside`, so without a `cover` size the
focus is data for the page, for example for a CSS `object-position`. Each `cover` size has a ratio
key: its width and height reduced by their greatest common divisor, so `1600x900` and `800x450` are
both `"16:9"`. The key is exact: `1000x562` is `"500:281"`, a key of its own, although its ratio is
nearly 16:9. A manual crop is stored per key and applies to every `cover` size of that ratio. A crop
for a key that no `cover` size has stays stored and applies once such a size exists.

The crop a ratio renders with is, in this order:

- the manual crop for its key, brought to the exact ratio around its centre with the same area and
  shifted back inside the image;
- otherwise, with a focus, the largest rectangle of the ratio centred on the focus's centre and
  shifted back inside the image, so a focus at an edge or in a corner moves the cut, not out of it;
- otherwise the centre, exactly as without a framing.

A crop whose left, top, right and bottom edges each lie within one pixel of the centred one counts
as the centre, whether it comes from the focus or from a manual crop (`ratios[].manual` still says a
manual crop is stored): it renders as the centred cut and is listed `null`. From a 1920 × 1281
original, the 3:2 cut of a focus at the top edge, `{ left: 0, top: 0, width: 1920, height: 1280 }`,
is a pixel off the centred cut, which starts at `top: 1`, so it is the centre. A variant already cut from the centre does not render
again and its path stays as it is, while one cut elsewhere renders again from the centre and gets a
new `?v=` like any other change of its cut. A focus larger than the ratio allows cannot fit: the cut is still
centred on it, and `fits` (below) is `false`. A crop is never enlarged: a size larger than its crop
renders at the size's ratio and no larger than the crop, so its `width`/`height` in `variants[]`
shrink and several sizes of one ratio can end up with the same dimensions.

Behind `authz.keepFields:media`, `images.setFraming` and `images.importFraming` refuse a caller whose field grant does not
name `framing` whole, with 400 and `details.reason` `kept-field`.

`images.setFraming` replaces the framing of the item in `params.id` with the payload
`{ focus?, crops? }`. A field left out is empty, so `{}` or `{ focus: null }` without crops removes
the framing. It answers `VALIDATION` for an unknown field, a value outside 0..1, a rectangle that
reaches past the image, a crop without width or height, a key that is not reduced (`"32:18"`), more
than 64 crops, or a crop whose pixel ratio on the oriented original differs from its key by more
than 2%; and `NOT_FOUND` for an id `media@1` does not report as ready, an item that is not an image
with variants (see `ELIGIBLE`) and a hidden item. It answers `{ id, framing }`, `framing` with its new
`updatedAt`. The write and the
re-planning of the item run in the item's own section, after a placement or render of the item
already under way in this process. When the focus differs from the stored one, it raises
`images.variantsChanged` for the item at once, since pages read `focus` from `images.attach` even
when no variant renders again (with `inside` sizes only, or when every cut stays the same).
Re-planning turns every `cover` size whose crop changes `pending` at the same path, with its new
width and height, and leaves the old variant there; a pipeline renders them by running
`images.generate` after it, as `setMediaFraming` in `examples/minimal` does. A size added later is
placed with the item's framing. When re-planning fails after the framing was stored,
`images.setFraming` answers the error and plans and renders the item again in the background.

#### Saving against the version that was read

`framing.updatedAt` is the version of the stored framing: a number that rises with every change, also within one
millisecond and after a reset, or `null` where nothing is stored. `images.attach` gives it to a signed-in reader
only, and `images.setFraming` answers it for what is stored after the call. Send it back as
`?expectedUpdatedAt=`, `0` for `null`: the comparison and the write are one statement, and a framing changed since
answers `409` with `details: { reason: "stale", updatedAt }` (`0` where nothing is stored) and stays as it is, also
for a reset. A save whose content is stored already succeeds, so a repeated request is no conflict. Without the
parameter the framing is replaced whatever is stored; `images.expectFraming` in front of `images.setFraming`
refuses such a request with `400`. A reset keeps the row in `images_framing` with an empty framing, for its version.

An import of a transfer file runs `images.importFraming` in place of `images.setFraming`: it writes the framing of
the file only where none is stored. Another stored one stays, and the report names it as `framing-kept`.

Until the new render is at the path, the origin and the public copy serve the old variant, never the
original's bytes. Once it is there, `variants[].path` ends in a new `?v=<token>`, and
`images.variantsChanged` is raised for the item, so pages that show it render again with the new
URL. The token is a short hash of the variant's row and a count kept with it (`renders`), which a
render raises in the same conditional update that marks the row `done` or records a failed attempt
whose bytes stayed at the path, and which `images.syncPublic` raises when it rewrites a public copy
of another byte size or finds other bytes at the variant's key than its row records. So the query changes only once new bytes are at the
path, and it never comes back for that path: a crop
set back to an earlier one, or a framing reset to the centre, gets a URL of its own, and a URL
that a cache filled stays bound to the bytes it got then. The same holds for any later render at
the path, after a changed size or format or a repair by `images.resume`. The query appears from a row's second finished render
on, or once `images.syncPublic` rewrote its public copy of another byte size, and a row placed at a path that held bytes before starts its count at one. A format change
moves the row to another path and keeps its count, one more when that path held bytes before (a
change back to the row's earlier format, for example), so the first render at the new path of a
variant that rendered before already has a query, and a URL listed while it renders is not one the
path had before. Only a row's first render, at a path that never
held other bytes, keeps the plain path. The path itself, the public copy's file name, `images.serve` (whose
`:file` carries no query) and `images.export:<dir>` stay as they are; a check that compares
exported URLs with files ignores the query.

Placing, rendering and writing the public copies of one item happen under a lease on the item, a row
per media id in `images_items` that one process holds at a time for `staleAfterMs` and renews before
each write of a path; `renderTimeoutMs` is below `staleAfterMs`, so a render ends before the lease it
renews runs out. `images.plan`, `images.generate`, `images.setFraming`, `images.hideMany`,
`images.showMany`, `images.syncPublic` and `images.resume` take it; a call that finds the item held by
another process does what needs no lease (`images.setFraming` stores the framing and raises the focus
event, `images.generate` answers the rows as they are, `images.hideMany` removes the public copies),
leaves a request on the lease and returns. The holder sees the request before it lets go and places
and renders the item again with what is stored then, writing its public copies as well (or removing
them while the item is hidden); a holder that does not render (`images.plan`, `images.setFraming`,
`images.hideMany`, `images.showMany`, `images.syncPublic`) places it for the request and writes or removes its public
copies before it lets go, and leaves only the render to a run in the background, which waits for its slot. A holder that
renders does the same once it has served one request and finds another. A request that several callers rely on is only
cleared by serving it in full. A request left after the holder let go waits for `images.resume`, which
serves it once `staleAfterMs` has passed; `images.showMany` takes the item itself in that case and
writes its public copies before it returns, and leaves what still has to render to the background. An `images.setFraming` that stored
its framing but could not leave its request places and renders the item in its background loop. A
render that sees a request before it writes drops its bytes and renders again, so two framings saved
at once in two processes leave the rows on the framing that is stored. A render marks its row `done`
with the crop it rendered after its bytes are at the path, so a row's `?v=` changes only once bytes
rendered with its crop are there.

A holder that stops (the process ends) leaves its lease until `staleAfterMs` has passed;
`images.resume` then takes it over and places and renders the item, and until that render is done the
URL under the row's current `?v=` may answer the bytes the stopped holder left. A holder that stalls
longer than `staleAfterMs` stops before its next write once another process has taken the item over.
It changes a variant row only while the row is still as it read it, so it never re-plans a row,
records a failed attempt or marks a row `done` over what the new holder wrote. A single write of a
path that stalls that long can still land after the new holder's; the stalled holder notices when
it has finished its writes (after a failed public copy, once it put the earlier bytes back), marks
the item, and every size of the item that is `done`, `error` or `failed` renders again, except the
sizes of an original that cannot be decoded, which stay `failed` with `cannot decode`. Until then
that path answers the stalled bytes, and a cache that fetched it meanwhile keeps them under the
current `?v=`; the render after it gives the path a new `?v=` and raises `images.variantsChanged`.

A page published before a re-render goes on asking for its URL (the plain path or an earlier `?v=`)
until it is published again after `images.variantsChanged`, while the path already answers the new
render, so a cache that fetches that URL meanwhile stores the new bytes under it. No later render
at the path is given that URL again, so a page published afterwards never meets other bytes under
it, also when a crop is set back or the framing is reset.

`images.attach` adds `focus` (the rectangle or `null`), meant for anonymous readers, and
`framing: { focus, crops, width, height, ratios }`, meant for an editor. `width` and `height` are the
original's dimensions after its EXIF orientation, which every rectangle and pixel crop refers to, or
`null` while the item is not planned yet or cannot be decoded. `ratios` has one entry per ratio key of the
effective `cover` sizes: `{ key, sizes, manual, fits, crop }`, with the names of its sizes, whether a
manual crop is stored for it, whether the focus lies within its cut (`true` without a focus), and the
pixel crop it renders with on the oriented original, `{ left, top, width, height }` or `null` for the
centre, up to a pixel per edge. An item without variants gets `focus: null` and an empty framing with `width` and `height`
`null` and no ratios.

A framing outlives the trash: the item is hidden, not gone, so trash and restore keep it unchanged,
and a render of a hidden item writes no public copy. `images.remove`, `images.removeMany` and the
start's sweep of items `media@1` no longer has delete it with the variants. The framing is stored in
`images_framing`, one row per media id; `images_variants` keeps the crop of each row and the crop of
its last finished render as `"left,top,width,height"`, where an empty or missing value is the
centre, and in `renders` the count its `?v=` token is made from.

The crop rules live in `@michaelthielemann/kestrel-images-default/framing`, a subpath that imports
nothing, so an editor that runs in the browser can preview exactly what this module renders:
`ratioKey`, `centredCrop`, `cropForRatio`, `effectiveCrop`, `focusFits`, `parseFraming`,
`formatCrop` and `parseCrop`, with the types `Rect`, `Framing`, `PixelCrop`,
`FramingSize` and `FramingParse` and the constants `EMPTY_FRAMING`, `CROP_RATIO_TOLERANCE` and
`MAX_CROPS`. This module uses the same functions. They take the oriented dimensions of the original,
which `framing.width` and `framing.height` carry; `media@1`'s stored `width`/`height` are not
oriented and give a wrong cut for a rotated photo.

`@michaelthielemann/kestrel-images-default/refit` imports only that subpath and is safe in the browser
too. `refitFraming(framing, width, height)` fits the crops to another picture, as a replaced original
does: it answers the framing that can be saved there and a `FramingRefit` with the ratio keys of the
crops it `limited` and of those it `removed`.

### Which variants show the same picture

Each entry of `variants[]` carries `crop`, the part of the oriented original that the bytes at its
`path` show: `{ left, top, width, height }` in pixels, in the form of `framing.ratios[].crop`. It is
`null` when they show the whole image (an `inside` size) or the centred cut of the size's ratio, up
to a pixel per edge. For a `cover` size whose ratio equals the original's, the centred cut is the
whole image, so its entries are `null` like the `inside` ones unless a manual crop applies. `crop`
is taken from the last finished render at the path, not from the planned one: a size that renders
again after a framing change keeps its old `crop` and its old `?v=` until the render that marks it
`done` changes both. A path without a finished render lists `null`, and so does a row whose
rendered crop is missing or does not parse.

Two `done` entries with the same aspect ratio and an equal `crop` show the same picture at
different resolutions, and a `srcset` should combine only such entries: one that mixes crops shows
a different picture depending on the viewport and pixel density, and one that leaves out an
interchangeable entry looks blurry on high-density screens. `width` and `height` are whole pixels,
so two entries have the same aspect ratio when their ranges from `(width - 0.5) / (height + 0.5)`
to `(width + 0.5) / (height - 0.5)` overlap or touch, as for 1000 × 563 and 320 × 180, both 16:9. The
test is approximate: two entries that pass it can show cuts that differ by a few pixels at the
smaller entry's resolution, about two pixels per side for a wide one. From a 2000 × 800 original,
an `inside` 799 × 320 of the whole image and a `cover` 798 × 321 of its centred cut, 1989 pixels
wide, both pass it with `crop` `null`.

#### When the listing and the bytes differ

- A `pending` entry around its render: before it, the path still answers the previous render,
  listed with the dimensions planned for the next one; just before the row is marked `done`, the
  path already answers the new bytes under the old `crop` and `?v=`.
- A path without a finished render (after an upload, for a size added to the configuration or
  registered again after a prune, after a format change) answers the original's bytes and lists
  `crop` `null`.
- After a storage fault or an instance that stalled past `staleAfterMs`, an entry, `done` ones
  included, can list another `crop` or `?v=` than the bytes its path or its public copy answers,
  until the item renders again or `images.syncPublic` writes its public copies. `images.syncPublic`
  gives the path a new `?v=` when it rewrites a public copy of another byte size. A copy put right
  by another write before `images.syncPublic` lists the public copies, or rewritten at an unchanged
  size, keeps its `?v=`, so a cache that fetched it meanwhile keeps the earlier bytes until the item
  renders again; one put right while it lists gets one more `?v=`.
- After the database is restored from a backup older than the stored variants, an entry lists the
  `crop` and `?v=` of its restored row, while its path may answer a later render, until the item
  renders again. `images.syncPublic` sets an entry pending and renders it again when its key holds
  bytes of another size than its row records, or none; without public copies, a change of the
  item's framing or of the size does. The pending entry lists its next `?v=` at once, which can be
  one handed out after the backup, and any `?v=` handed out after the backup can come back once the
  item rendered more than once since.

`state` tells the `done` entries apart. Anonymous callers do not receive it with the grants of
`examples/minimal` or the grant `kestrel upgrade` proposes, so a page built from such a read cannot
apply the rule on its own. Published pages are rebuilt on `images.variantsChanged`, which is raised
whenever an entry's `crop` or `?v=` changes.

## Replaced originals

A stored framing belongs to the picture it was set on. `images.refresh` and `images.reframe` (`params.id`) bring it
to the new one: they take the new dimensions, raise `framing.updatedAt`, so that an editor opened before the
replacement gets a conflict, and keep the focus, which is relative to the picture. A crop whose pixel ratio no
longer matches its key is narrowed to the new picture, around its centre and with its area as far as it fits, and
one the picture has no room for is removed. The result then has `framingRefit: { limited, removed }` with the ratio
keys. An `images.refresh` that changes crops also logs a warning with them. A row keeps the SHA-256 of the original it was set on or fitted to
(`originalHash`), so the framing is fitted once per original and `framing.updatedAt` rises once per replacement; a
row without one is fitted the next time. A replacement that cannot be decoded keeps crops and dimensions, and the
next decodable one is fitted. `images.reframe` logs a failure and lets the pipeline go on, `images.refresh` fails
and is repeated by its job. Where the replacement is answered by the request itself, put `images.reframe` behind `media.replace`; a
refresh that an event runs finds the framing fitted.

`media.replace` of `media-default` (with `replaceOriginals`) puts new bytes under the id of an item, so the planned
rows and the renders no longer describe its original. `images.refresh` (id from params/payload/event, or `ids`, the
step a `media.replaced` event reaches) plans every stored row of the item again from the current bytes (dimensions,
crops, the placeholder at the path of a row that never rendered) and renders each variant again at its path that does
not show them yet. A variant stays as it is when it was rendered from the same bytes with the same specification,
dimensions and crop, and its stored file and public copy have the recorded length. So the same file sent again renders
nothing, raises no event and keeps every `?v=`. A row
that had failed gets a fresh attempt budget, and an item without rows is rendered as `images.generate` does. The
paths do not change: a variant's `?v=` follows its render count as for any later render, and `images.variantsChanged`
is raised once the new renders are at their paths. While another process holds the item's lease, the step leaves
the item to it and asks it to render again, which plans the rows again and renders all of them.

To have a picture rendered in full, remove its files under `<prefix><id>/` from the blob store and run `images.syncPublic`,
or `images.refresh` for it. A changed size in `sizes` renders that size of every picture. No step notices a rendered file that is
damaged at the same length, or that a new version of the image library would render otherwise; both need this.

Each row notes the SHA-256 of the original it was planned and rendered from (`originalHash`). Where the module that
holds the originals also provides `media-view@1`, as `media-default` does, `images.sync` and each run of `images.resume`
compare it with the checksum of the stored original and do the work of `images.refresh` for an item that lags behind, so
a replacement whose event was lost is made up for. `images.resume` takes up to 500 rows in a run and goes on from there
in the next. Bytes from which only metadata was removed count as the same picture. A row without the checksum, stored
by a release before 7.0, shows an earlier original exactly when the file was replaced since, which `media-view@1` says
too: it stays as it is for a file that never was, and is rendered once for one that was. Without `media-view@1` such a
row is left alone.

When the stored original is not the one its item records, because a file was put into the blob store by hand or a
process stopped while it replaced it, `images.refresh`, `images.sync` and `images.resume` do not render sizes again from it.
They notice it only where a size has to be rendered again: the stored file is not loaded while every size shows the recorded
original, and the job of `images.sync` counts such a picture as done. Where they notice it, the log names the item once, with
`reason: "original-not-as-recorded"` and both checksums, and the job counts it under `failed`. `images.sync` and
`images.refresh` look at the stored file again each time, `images.resume` once an hour or as soon as the item records another
original. Send the right file with `media.replace`, or put the recorded original back. A size that was never rendered still is.

## `images.variantsChanged`

`images-default` raises its own event `images.variantsChanged` (`{ id: null, ids, identity: null,
params: {} }`, at most 200 ids per event) through the optional `events@1` contract — declared in
`emits`, never required — whenever it changes what a page would need to re-render for: an item it
placed (made `available`), the items a size-set change or `images.prune` touched, an item whose
focus `images.setFraming` changed, an item `images.refresh` rendered again, and an item once a render with a changed crop, or any render that
changed a variant's `?v=`, is at its path (see "Focus and crop"). It never raises
`media.updated`, which belongs to the pipeline that edits a medium; a pipeline that marks the pages
showing a medium (`delivery.markDependents:media`) subscribes to both. A rejected emit (no
subscriber, or a subscriber that throws) is logged with the affected ids and does not undo the
change; without any `events@1` provider nothing is raised at all, since nothing could be
subscribed.

## Behaviour

A request to generate the variants of a media item while a render of it runs waits for that render
and then renders once more, since the running render may have read the rows before the request;
every request that arrives meanwhile shares that one further render. When no size waits for a render and no request
is open, `images.generate` answers the stored rows at once. Two callers that start a sync
job in the same instant share the same start, so only one job row is ever created. Placing never runs more than four public-copy writes at a time.

Within one render of a media item, sizes that would give the same picture (the same width, height, fit, format and
quality, and the same planned dimensions, format and crop) are rendered once, and the bytes are written to each of
them. Each size keeps its own row, file, public copy, path, state and attempt count: a failed render is recorded at
every size of the group, a failed write only at the size it belongs to, and removing one size leaves the others.
A renderer passed as `deps.render` is called once per group, with its first size, so it must not depend on the
size's name.

Within one process, placing, rendering, `images.remove` and the public-copy sync's writes of one item
run one at a time, so `images.remove` waits for a plan or a render of that item already in progress;
a render stops after the size it is rendering once a remove of its item is waiting. Across processes
the lease on the item (see "Focus and crop") lets one process place, render and write its public
copies at a time. `images.remove` and `images.prune` take no lease. `images.remove` leaves a request
on the item before its first delete, so one that fails partway is finished by `images.resume`; when
leaving that request fails, it still deletes everything and answers that error only when a delete
fails too. A plan or a render reads the
media item through `media@1` again after its last write and, when the item stopped being ready
meanwhile, removes everything it wrote, and a render or public copy written at a path a prune removed
meanwhile leaves no bytes at the private path and no public copy. Two
planners of one item at once end with one row per size.

`available` (on `images.attach`'s output) is `false` for an eligible image that has at least one size
still `planned` (no object at its path yet), `true` once every size has one — including for a
non-eligible item (not an image, SVG, GIF, or any other XML image type such as `image/foo+xml`,
which a browser would open as a document that can run script), which has no variants at all and is
always available.
`variants[]` never lists a `planned` size; `variantCounts` (`{ done, pending, error, failed }`)
counts a `planned` row as `pending` too, alongside a size with no row yet or a `done` row whose spec
no longer matches the effective size or whose render was cut with another crop than the item's
stored framing gives the size; a row for a size nobody declares any more is ignored.

Not included: AVIF, request-time resizing, rewriting `src`/`srcset` in delivered HTML.

## Storage migrations

`@michaelthielemann/kestrel-images-default/storage` exports `storage()`, the module's storage for
`helpers/shape-migrations` of `kestrel-contracts`, and `migrations`. It loads without `sharp`, so a
storage migration also runs on a machine that has no `sharp` build for its platform. Its one migration,
`images-default:variant-slots` (introduced in 6.0.0, after `media-default:id-key-layout`), fills in
the `slot` that 5.x rows lack: `<mediaId>/<size>` on each `images_variants` row and
`<mediaId>/<file>` on each `images_retired` row. Where several variant rows share a slot, the newest
finished row stays and the others are dropped and reported; a row without an item, a size or a file
is dropped and reported too. Variant keys did not change, so no blob is written: rows are derived
data, and the next sync renders whatever is missing.

`storageMigrations` (default `check`) decides what setup does with such rows: `check` refuses to
start, naming the migration, the count and how to run it; to read the rows it first adds this
release's columns of `images_variants`, the `images_retired` table and the `kestrel_storage_versions`
table to the database, so a refused start has written to it. `apply` runs the migration at start-up.
Offline it runs with `kestrel upgrade migrate --db <file> --blobs-dir <dir>` or as part of
`kestrel update`. A second run changes nothing; a run that stops halfway is finished by running it
again.

## What happens when generation fails or hangs

**A crash mid-render** leaves the variant row in the state it had (`planned`, `pending` or `error`)
with its attempt count unchanged, never at a stale `"done"`, and leaves the lease on the item. The
next `images.generate` or sync pass picks it up once the lease has run out, and so does
`images.resume`, which takes over a lease older than `staleAfterMs`. A `pending` row that never had a
render and whose item no process holds is left to the render queued for it: the `images.planned`
subscriber with a queuing event delivery, or with inline delivery the render this module's background
loop runs after it placed the row. Once that render has run and left a row in `error` (a failed
attempt, or a timeout that kept it from the item's later sizes), `images.resume` renders the item
again once `staleAfterMs` has passed. A row whose queued render is lost with its process waits for
`images.generate` or `images.sync`. Meanwhile `images.serve` hands out that earlier render, or the
full-size original when the path has none yet (header `x-kestrel-variant: original`). A job row whose
`updatedAt` is older than `staleAfterMs` counts as abandoned, so `images.sync` and the
`images.resume` cron take it over instead of answering `CONFLICT`. The job's counters are written
after each image rather than only at the end of a chunk, so a long-running chunk is never mistaken
for a stalled job by `images.readStatus` or the `staleAfterMs` takeover; the job also refreshes its `updatedAt` while a picture
of it renders or waits for its slot. `images.resume` also places
and renders any item whose lease ran out (a holder that stopped, see "Focus and crop"), any item with
a request left open for longer than `staleAfterMs` (one whose last placement or render failed, or
whose holder stopped before it served the request), any row that already had a render at its path and
was left `pending` for longer than `staleAfterMs` (a re-render that never finished), any row left
`planned` for longer than `staleAfterMs` (a placement that never finished), any row left in `error`
for longer than `staleAfterMs` (a failed attempt below `maxAttempts`), any row of a declared size
planned with another width, height, fit, format or quality than the size now has and untouched for
longer than `staleAfterMs` while no sync job is running (an item a sync job had passed when the size
changed again), and any media item
created in the last 24 hours with no rows at all (a generation that never started). It takes one item
from each of these in turn, at most 200 items per pass, so no group keeps it from the others. It
considers only rows of sizes that are still declared, and moves the rows and requests of the items it
tried but could not advance behind the others, so a few items it cannot place or render never keep it
from the rest; items left out of a pass keep their place. An item among these that `media@1` no
longer reports as ready (an `images.remove` that failed after `media.remove`) has its rows, private
variants and public copies removed. An item it cannot place or render — for
instance one its provider reports as ready but whose bytes it has lost, which `images.plan` and
`images.generate` report as `INTERNAL` (`media/<id> is ready, but its original has no stored bytes`) — is logged and
skipped, and the stalled job is resumed regardless. The sync job skips such an item the same way and
counts it as failed.

**A store that refuses** is a cause outside the item (code `TRANSIENT`, or `retryable`). A `retryable` failure stops the
job, the repair pass and `images.syncPublic` at that item. After one that no retry heals, such as a full disk, they try the
next item: when the store refuses that one for good too, they stop and keep their place at the first, and no size loses an
attempt; when it takes a write, only the first counts as failed. The sync job then counts it under `failed` and one attempt
of its first size, so that `images.resume` tries it again up to `maxAttempts` times, and `images.syncPublic` counts it under
`missing`. A stopped job becomes `error` with the text in `error` and the `details.reason` in `reason`; `images.resume`
still resumes a stalled job and then answers the failure. While the store refuses, each run of `images.resume` tries two
items for its repair pass and two for the job. The first run after the fix goes on where the job stopped; nothing has to be
retried by hand.

**A render that hangs** (a pathological image that keeps sharp busy, a blocked file descriptor) is
given up on after `renderTimeoutMs`. sharp gets the same limit, rounded up to whole seconds, and stops
its own processing when it passes; an encoder that reports no progress (AVIF) runs to its end in the
background regardless, and its result is dropped: the variant already carries the failed attempt, and
writing the late result would resurrect a variant the admin was told had failed. The timeout counts as
a normal failed attempt with the error text `render timed out after <n>ms`, and the remaining sizes of
the same item are not rendered in that run, unless that attempt was the size's last; they stay as
they are for the next one, which `images.resume` starts once `staleAfterMs` has passed. Without the limit the render
would hold its slot for good and no other picture would render. A `planned` row
whose render fails this way is left `planned`, not counted as an attempt, and handed to the
background loop to place and render right after the request.

**The size of an original** is capped by `limitInputPixels`, the most pixels (width times height) an
original may have; the default is 52000000, which covers 8K in the usual photo ratios and camera and phone files of the
50-megapixel class; a 61-megapixel full-frame camera or a phone photo at its full 64 megapixels needs a higher value. An original above it is rejected
from its header before any pixel is decoded, so it counts as not decodable: its variants are `failed` with
`cannot decode`, and their paths keep answering the original. A PNG with Adam7 interlacing of 16383 x 16383
pixels is a few dozen kilobytes and needs close to 900 MB to render each size, which the default refuses.
Set a value in the size of the largest originals you expect; the image library's own limit, which is
the highest value that is useful, is `268402689` (16383 x 16383). A value below the size of an original
makes it undecodable: new uploads and the variants an existing one gets when it is planned again (a new
size, a changed spec, format or framing) fail with `cannot decode`.

### Decoding the original once

A run with two or more different renders open decodes the original once and renders every size from those pixels,
if the picture is 8 bit, not CMYK, and what it has to reserve fits into what `decodeOnceMaxBytes` has left over all
running renders. A picture reserves width × height × channels (at least three channels), and twice that when it is
progressive (an interlaced PNG included) or turned by its EXIF orientation, because it is then held a second time
while it is decoded. The default of 160000000 holds two plain pictures of 24 megapixels, or one progressive or
turned picture of 26; with transparency a picture takes a third more. `0` turns it off. A run that does not fit
reads the original for every size, at once and without waiting, and so does a renderer of its own.
The pixels are freed, and their share given back, when the run ends; a render that is still running then, after a
timeout, keeps both until it has settled.

If the decode fails, what it reserved is given back and the run reads the original for every size, so each size
records its own attempt and error. The decode has its own `renderTimeoutMs`; if it times out, the first open size
records the attempt and the run ends, unless that attempt was the size's last. What it reserved stays taken until
the decode settles; a decode that never does keeps its share, and pictures that no longer fit are read per size.

A variant rendered this way can differ slightly from one read per size: of a JPEG or WebP original, which is read
at full size instead of at reduced scale (for JPEG a mean difference of 0 to 5 of 255, largest at 320 px), and of a
PNG that is turned by its EXIF orientation. Variants that exist are not rendered again for it.

In a container of 512 MB set `decodeOnceMaxBytes: 0` until the memory has been measured there, or a value around
`80000000`, which holds one plain picture of 24 megapixels and no progressive or turned one of that size.

Time and extra memory of rendering 18 sizes of one picture as WebP with and without decoding once, measured on a
workstation (32 cores, glibc, Node 22, operation cache off, `MALLOC_MMAP_THRESHOLD_=131072`, synthetic pictures),
with sharp alone and no server, three runs each. Other hardware and other sizes give other numbers:

| Original | reserved | read per size | decoded once |
|---|---|---|---|
| 24 MP baseline JPEG | 72 MB | 2.8–2.9 s, 85–87 MB | 2.3 s, 140–143 MB |
| 12 MP progressive JPEG | 72 MB | 4.0–4.1 s, 136–138 MB | 2.2 s, 108–110 MB |
| 24 MP progressive JPEG | 144 MB | 5.8–5.9 s, 156–159 MB | 2.4–2.5 s, 150–154 MB |
| 52 MP progressive JPEG | 312 MB | 10.2–10.4 s, 242–245 MB | 3.1 s, 325–327 MB |

The last row does not fit the default and is read per size unless `decodeOnceMaxBytes` is raised.

Extra memory of one and of five overlapping renders of 24 MP originals with the default budget, measured on the
same workstation through this module (18 sizes, two of them cropped, SQLite in memory, written files discarded, no
server, resident memory over that at the start of the renders, two runs each, the machine busy with other work):

| Original (24 MP) | reserved | one, per size | one, default | five, per size | five, default |
|---|---|---|---|---|---|
| baseline JPEG | 72 MB | 85–89 MB | 134 MB | 243–250 MB | 348–367 MB |
| JPEG turned by EXIF | 144 MB | 145 MB | 185 MB | 392–408 MB | 475–502 MB |
| progressive JPEG | 144 MB | 157–161 MB | 149–150 MB | 460–466 MB | 477–516 MB |
| PNG | 72 MB | 65 MB | 134 MB | 182–185 MB | 327–328 MB |

Extra memory of a queue, a saved crop and the repair pass of `images.resume` at the same time, for
`renderConcurrency` 1 and 2, measured in a control group limited to 512 MB with 2 cores (16 sizes, the module in a
bare process without a server, anonymous resident memory):

| Original | limit 1 | limit 2 |
|---|---|---|
| 24 MP JPEGs, alternately turned by EXIF and progressive | 203–207 MB | 271–285 MB |
| 49 MP baseline JPEG | 227–228 MB | 281–284 MB |
| 49 MP progressive JPEG | 281 MB | 448–475 MB |
| 49 MP progressive JPEG turned by EXIF | 376–377 MB | killed at 512 MB |

The figures for one render, in the first two tables, hold for the default `renderConcurrency: 1`, those for five overlapping
renders for `renderConcurrency: 5`. With one picture at a time `decodeOnceMaxBytes` is in effect a ceiling per
picture; with more they share it, and what each render needs besides adds up. Uploading and placing need no slot and
hold the original in memory as well.

### How many pictures render at the same time

One process renders at most `renderConcurrency` pictures at once (default `1`), whatever starts the render: an
upload, `images.generate`, `images.refresh` and `images.retryFailed`, a saved crop, the sync job, `images.resume`, or
a run in the background. A slot covers a whole picture, from loading its original to its last size. Placing, saving a
framing, hiding, showing, `images.syncPublic` and deleting need none, so they go through while renders wait. The limit
holds per process: two processes on one store render up to twice as many.

A run that waits holds neither the lease on its item nor its original. It leaves a request on the item, so
`images.resume` renders the item when the process ends before its turn. Further calls for the same picture join the
waiting run. Slots are given out in the order of arrival within two groups, the runs an HTTP trigger started and all
others; while both wait, they take turns, so a saved crop waits for the running picture and at most one more per crop
ahead of it, and a long queue still moves.

- **From an HTTP trigger** `images.generate`, `images.refresh` and `images.retryFailed` for one item do not wait: with
  a free slot they render in the request, otherwise they answer the stored rows, those still to render as `pending`,
  and the run goes on in the background. The old variants are served until then. `images.attach` shows the progress,
  and `images.variantsChanged` follows as for any render.
- **From an event or cron trigger** they wait for their slot and answer the finished rows. With inline event delivery
  (`events-direct`, or `events-queue` where the upload's own pipeline runs `images.generate`), uploads that arrive
  together therefore answer one after another; a queuing event delivery avoids that, since the upload answers before
  the render.

**The wait counts as run time of the event in `events-queue`.** A run that waits longer than `runTimeoutSeconds` (unset
by default) counts as a failed attempt although nothing failed. A run that waits longer than `lockTtlSeconds` (default
300) is delivered again: by its own process without counting an attempt, by another process that shares the queue as a
failed attempt, so after `maxAttempts` (default 5) such waits its row is `dead`. The picture renders once all the
same, by whichever run gets its slot first. This concerns wirings where many runs wait at once: `relayPipelines: "all"`
with `events.relay` in the upload and no lane for the image pipelines, image pipelines in several lanes, and several
processes on one queue. There are two ways out:

- one lane for all pipelines that run `images.generate` or `images.refresh`, as in `lanes: { images:
  ["generateImageVariants", "refreshImageVariants"] }`: a lane runs one row at a time and the upload does not relay it, so at most
  one of its runs per process waits;
- `lockTtlSeconds`, and `runTimeoutSeconds` where it is set, above the longest wait to expect.

While a run has waited for longer than 60 seconds, whatever started it, the module logs a warning, at most one a
minute: it names the picture that waits longest, the time it has waited (`waitedSeconds`), how many pictures wait
(`waiting`) and, in `hint`, these two ways out.

**`images.resume` must run from a trigger**, a cron every few minutes as in `examples/minimal`: it is what renders a
picture whose run still waited when the process stopped, a saved crop included. The start reports a boot warning
(check `resume-without-trigger`) when no trigger runs it.

At a shutdown no further slot is given out. A render under way finishes; a waiting run ends without an attempt and
its request stays for `images.resume`.

A render that exceeds `renderTimeoutMs` keeps its slot until the image library has really stopped, at most another
`renderTimeoutMs`; the next size of the same picture waits for it too. After that the slot is given back and an error
that names the picture is logged. Only in that case can more pictures than `renderConcurrency` allows be in memory:
one more for each render that still hangs, so several hung renders add up until they end or the process restarts. A
renderer passed as `deps.render` gets a `signal` in its options, which is aborted at the time limit, so it
can stop early. With `isolation.process` the render's process is ended at the time limit, so its slot is free at once
and no render is left over.

### Rendering in a process of its own

With `isolation: { process: true }` the module reads the headers of originals, decodes and renders in child processes
instead of the server. A crash of the image library, a kill or a render that never returns then ends that process and
costs the variant it was rendering one attempt (code `render-crashed`, `render-over-memory` over `memoryLimitMb`, or
`render-timeout` at the time limit); the next size renders in a new process, and the server goes on. It is off by
default, and then nothing of it is loaded or started. The variants are the same bytes either way.

One process serves one picture at a time, so there are at most `renderConcurrency` of them, and one more while a
picture is placed during renders. A process starts in about a tenth of a second, which does not count into
`renderTimeoutMs`, is kept for the next picture and ends after 30 seconds without work. Original and results travel
between the server and the process, so the server still holds both.

`memoryLimitMb` (at least 128) is the most resident memory one process may use. The process checks itself every
20 milliseconds and ends itself at once when it is over the limit, also in the middle of a decode, so the memory can
pass the limit for a moment: with a limit of 150 MB a 51-megapixel progressive JPEG peaked at 150–205 MB, where a
decode that runs to its end takes about 265 MB read per size and 420 MB decoded once for all sizes. Without it a
process has no limit of its own. `decodeOnceMaxBytes` counts per process with the option. After a crash the run reads
the original once per size, which needs less memory than decoding it for all sizes.

A process over the limit ends itself with the signal `SIGVTALRM`, which nothing else in it uses. By that signal the
server knows the reason: the variant gets the code `render-over-memory` and the error
`the render process went over memoryLimitMb (150 MB)`. Raise the limit or use a smaller original then. The code
`render-crashed` with an error that names `SIGKILL` means that something else ended the process, on Linux often the
kernel for lack of memory. Windows does not know `SIGVTALRM`: the process ends there as by `SIGKILL`, and the code
stays `render-crashed`.

On Linux the server offers each process to the kernel as the first to end when memory runs out (`oom_score_adj`
1000). That protects the server in most cases, not in all, and it needs a setting under systemd, see the
[operations guide](../../docs/operations.md#rendering-images-in-a-process-of-its-own). `memoryLimitMb` ends a process
before the kernel has to; on other systems it is the only protection.

A process holds no file of the server, the database among them, and gets no environment variable of it except those
that decide how the image library uses memory, threads, temporary files and untrusted formats (`RENDER_ENVIRONMENT` in
`renderProcess.ts`), so neither secrets nor `NODE_OPTIONS`. What the project sets through the image library's own
functions, such as `sharp.block()` or `sharp.concurrency()`, holds in the server only; use the environment variables
`VIPS_BLOCK_UNTRUSTED` and `VIPS_CONCURRENCY` for both. It ignores `SIGTERM`, `SIGINT` and `SIGHUP`, because they
often reach the whole process group while the server still finishes its renders. It ends when the module is closed and
when the server is gone, also after a crash or a `SIGKILL` of the server.

**This is no sandbox.** A process runs as the same user as the server and can read and write the same files. It keeps a
crash and the memory of a render away from the server, not an attacker who runs code in it. The server checks the
shape of every answer and ends a process whose answer does not fit its request (code `render-crashed`), but bytes on
the connection that are no message at all still end the server, since Node.js throws while it reads them.

Time and memory of rendering 18 sizes of 24 MP progressive JPEGs with the default budget, without and with the option,
measured through this module in a process without a server (anonymous resident memory, about 45 MB of it before the
first render, `MALLOC_MMAP_THRESHOLD_=131072`, two runs each, the machine busy with other work):

| | without | with `isolation.process` |
|---|---|---|
| one picture | 1.6 s, 199–212 MB | 1.6 s, 267–273 MB: 66–70 MB in the server, 202–204 MB in the process |
| five in a queue, limited to 512 MB and 2 cores | 8.0–8.2 s, 203–205 MB | 8.3–12.2 s, 261–267 MB: 61 MB in the server, 213 MB in the process |

The option does not save memory: both together need about 60 MB more. It moves the part that grows with the picture
out of the server.

A header that ends its process is read once more in a new one. If that ends too, `images.plan` and what else places
the item answer `INTERNAL` (`the header of media/<id> could not be read`), and the item is not recorded as undecodable.

The start of the module starts one process and fails when that is impossible. The process runs the file
`renderChild.js`, which is looked for in the folder of `renderProcess.js`, by default `dist` of this package. A bundler
does not see it, since it is started and not imported: keep it in the folder of the file that holds the module's code,
together with the files it imports (`renderServer.js`, `session.js`, `generate.js`, `plan.js`, `sizes.js`) and the
packages `sharp`, `zod`, `@michaelthielemann/kestrel` and `@michaelthielemann/kestrel-contracts`. When it is missing,
the start fails with its path; a process that cannot be started later on costs the variant an attempt. A renderer passed as `deps.render` or `deps.decode` cannot run in another process and
is refused.

**The image library's operation cache** is turned off (`sharp.cache(false)`) when the module starts, also when
a renderer of its own is passed in. The cache keeps the decoders of recent renders open, and a progressive JPEG sits
there in full, so the memory of rendering its sizes grew with every size, past 1 GB for a 49-megapixel original;
without the cache it stays nearly flat, at the same render time. The setting holds for the whole process: it also
applies to the project's own calls of the image library, which can turn the cache on again after start-up.

**A process that ends during a render** (a crash, a kill, a platform stop before the render finished)
counts as an attempt: each render counts its attempt before it starts. It gives the attempt back when its
result is dropped because another request asked for the item. A render that another instance overtook after
`staleAfterMs` keeps its attempt, because that instance has counted on top of it; so a write that stalls past
`staleAfterMs` costs one attempt as well. A variant whose attempts are used up when its next render would start
becomes `failed` with the error `no attempts left; the last render did not finish` and is not rendered again;
without this limit it would restart after every `staleAfterMs`. A shutdown through `close()` waits for the
render in flight and costs nothing extra, so only a hard end counts, and the same variant would have to be hit
`maxAttempts` times. `planned` rows count no attempt, as with a failed render. `images.retryFailed` puts such a
variant back; its public path answers the original meanwhile.

**Repeated failure** is bounded by `maxAttempts`. A rendered variant whose private blob or public
copy cannot be written gets its attempt back when the store reports a cause outside the picture (code
`TRANSIENT`, whether `retryable` or not): it is left in `error` with the code `storage-write-failed` and is rendered
again by the next run, however long the store refuses. A placement or a public-copy writer whose
write fails answers the error and counts nothing. A render whose public copy cannot be written, or
whose check after writing it fails, puts the earlier render back at the private path and the public
copy; when the path had none, it removes its bytes from the private path and writes the original's
bytes to the public copy. The origin and the public copy then answer the same bytes under the row's
`?v=`; the item keeps a request that `images.resume` serves. When the private path cannot get its
earlier bytes back, the row records the render left there and writes it to the public
copy as well. The last failure sets `state: "failed"`
instead of `"error"`, and generate/sync/resume skip the variant from then on, so one broken original
cannot burn the whole budget of the job forever. `images.serve` does not hide such a variant behind
the original: for a size that has never rendered at its path it keeps answering with the original's
bytes and type, marked `x-kestrel-variant: original`, exactly like a `pending` one; a size with an
earlier render at the same path (a re-crop or a redefined size) keeps serving that render. A variant
never 404s once it has been placed. `images.readStatus` counts `failed` per size next to
`done`/`pending`/`error` and adds `failed: { variants, recent }` — the totals over all sizes plus the
twenty most recently failed variants with `mediaId`, `size`, `attempts`, `error`, `code` and `updatedAt`,
which is what an admin UI shows.

`code` is the stable form of `error`, set where the failure happens, so a client translates or rates it
without reading the English text: `undecodable` (the original cannot be decoded; retrying does not help),
`render-timeout` (a render exceeded `renderTimeoutMs`), `render-crashed` (with `isolation.process`, the render's
process crashed or was killed), `render-over-memory` (that process went over `isolation.memoryLimitMb`),
`content-mismatch` (the original's bytes do not match its media type), `render-failed` (the renderer raised an error),
`empty-render` (the renderer produced no bytes), `storage-write-failed` (the render could not be written to the
blobstore or its public copy),
`attempts-exhausted` (`maxAttempts` renders were begun without one finishing) and `unknown` (a row stored
before codes were recorded). They are exported as `IMAGE_FAILURE_CODES` with the type `ImageFailureCode`. The
variant row keeps the code in `errorCode`, which is `null` while the row has no error; the field is added to the
`images_variants` collection by `ensureCollection` at start-up, with no data migration.

**Getting out of it** is `images.retryFailed`: it sets every `failed` variant back to `pending` with
`attempts: 0` — all of them, or one media item's with `params.id`/`payload.id` — and then does the
work. The sizes of an original that cannot be decoded stay `failed` with `cannot decode` and are not
counted: their original does not change, so another attempt would fail the same way. For a single
item it regenerates right away and answers `job: null`; for all of them it opens a sync job that
starts at the first media item, because a paused job's cursor may already have passed the affected
ones. It answers `{ variants, media, job }`, and `{ variants: 0, media: 0, job:
null }` when nothing had given up. Redefining a size lifts the quarantine the same way, since a new
spec is new work. There is deliberately **no cancel**: a sync job holds no external resource, every
step it takes is a single idempotent variant write, and it stops by itself at the end of the
library — a cancel would only add a state in which rows are half-written and the next `images.sync`
has to guess whether to trust them. Stopping it is `close()` (teardown), which pauses the job at its
cursor. The job stops at the picture it is working on: a render under way finishes, and the pictures of the chunk
that were done already are counted again, not rendered again, when it goes on. `close()` also waits for an
`images.resume` or a sync start under way: `images.resume` stops before its next item and answers `CONFLICT`, and
neither starts the job again once the shutdown has begun.

## Licensing

`@michaelthielemann/kestrel-images-default` is Apache-2.0. It depends on [sharp](https://sharp.pixelplumbing.com)
(Apache-2.0), which installs two optional packages for the platform: `@img/sharp-<platform>`, sharp's native
addon (Apache-2.0), and `@img/sharp-libvips-<platform>`, the prebuilt libvips (LGPL-3.0-or-later). The libvips
package contains libraries under further licences (among them MPL 1.1 for cairo and BSD 2-Clause plus the AOM
patent licence for aom) and its `README.md` lists them all. Where a platform has no separate libvips package (for
example Windows or WebAssembly), `@img/sharp-<platform>` bundles libvips; its own `package.json` states the licence.
A build that bundles these libraries is subject to those licences when it is passed on.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-images-default` – module `images/default`: provides `images@1`; requires `blobstore@1`, `persistence@2`, `media@1`; optional `events@1`, `media-view@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `sizes` | array | no | – |
| `prefix` | string | no | `"media-variants/"` |
| `publicPath` | string | no | `"/media"` |
| `publicCopy` | object | no | – |
| `publicCopy.prefix` | string | no | – |
| `chunk` | integer | no | `20` |
| `staleAfterMs` | integer | no | `60000` |
| `maxAttempts` | integer | no | `5` |
| `renderTimeoutMs` | integer | no | `30000` |
| `limitInputPixels` | integer | no | `52000000` |
| `decodeOnceMaxBytes` | integer | no | `160000000` |
| `renderConcurrency` | integer | no | `1` |
| `isolation` | object | no | – |
| `isolation.process` | boolean | no | – |
| `isolation.memoryLimitMb` | integer | no | – |
| `storageMigrations` | enum | no | `"check"` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `images.register` | Replace the sizes registered by this instance – code-declared sizes are held in memory, never stored | – | `result` | { sizes: object[] } | object[] | 400 empty list or invalid size definition; 409 a size collides with a config size | – | no |
| `images.listSizes` | Effective sizes (defaults/config merged with the sizes registered in this process) | – | `result` | – | object[] | – | – | no |
| `images.plan` | Decide every effective size's format, extension, dimensions and path for one media item (id from params.id or payload.id), or for each id in payload.ids, and make its public copies answer with the original's bytes; never renders | – | `result` | { id?: string \| null, ids?: string[], … } | object | 400 missing media id | – | no |
| `images.generate` | Generate variants for one media item (id from params.id or payload.id), or for each id in payload.ids (unknown ids are skipped). A run an event started leaves out an unknown id given alone too, with result.items empty | – | `result` | { id?: string \| null, ids?: string[], … } | object | 400 missing media id; 404 media item not found or not ready | – | no |
| `images.refresh` | Plan the variants of one media item (id from params.id or payload.id), or of each id in payload.ids (unknown ids are skipped), again from its original's current bytes and render those again at their paths that do not show them yet: for an item whose original was replaced, so dimensions, crops and every rendered size follow the new bytes. A variant that is rendered from these bytes with the same size, crop and specification, and whose files are stored, stays as it is. Where media-view@1 says that the stored original is not the recorded one, nothing is planned and the log names it. A stored framing is fitted to the new picture as images.reframe does. An item without variants gets them as images.generate gives them. A run an event started leaves out an unknown id given alone too, with result.items empty | – | `result` | { id?: string \| null, ids?: string[], … } | object | 400 missing media id; 404 media item not found or not ready | – | no |
| `images.reframe` | After the original of the item params.id was replaced: fit its stored framing to the new picture, narrowing or removing each crop that does not fit, raise its version and add framingRefit to the result when a crop changed. It does this once per original and reads it only where a framing is stored; a failure is logged and the run goes on without framingRefit. Place it behind media.replace; images.refresh does the same | `params.id`, `result?` | `result.framingRefit?` | – | { framingRefit?: object, … } | 400 missing id | – | no |
| `images.sync` | Start a sync job, or resume a paused/error/stale one | – | `result` | – | { id: string, state: "running" \| "paused" \| "done" \| "error", total: number, done: number, failed: number, cursor: string, startedAt: number, updatedAt: number, finishedAt: number \| null, error: string \| null, reason?: string \| null, … } | 409 a fresh job is already running | – | no |
| `images.resume` | Place and render any item left unfinished (a repair pass), then resume a paused/error/stale sync job, or no-op (for cron) | – | `result` | – | object \| null | 409 images are shutting down | – | no |
| `images.retryFailed` | Put every variant that gave up after maxAttempts back to pending with a fresh attempt budget – all of them, or one media item's (id from params.id or payload.id) – and start the work that regenerates them. A run an event started retries nothing for an unknown id | – | `result` | { id?: string } | { variants: number, media: number, job: object \| null, … } | 404 media item not found or not ready; 409 images are shutting down | – | no |
| `images.prune` | Delete the variants of sizes that are no longer declared together with their paths (blob, row, public copy and retired paths), which then answer 404 | – | `result` | { sizes: string[] } | { sizes: number, variants: number, … } | 400 missing sizes, or a name is still declared or has neither variants nor retired paths | – | no |
| `images.readStatus` | Sizes with usage/variant counts, current job, the variants that gave up with their last error, and sizes whose variants are left over from a size the code no longer declares | – | `result` | – | { sizes: object[], job: object \| null, orphaned: object, registrySeen: boolean, failed: object, … } | – | – | no |
| `images.remove` | Delete one media item's variants and retired paths (blob + rows) | `params.id` | – | – | – | 400 missing id | – | no |
| `images.removeMany` | Delete variants for every id in result.ids (from media.listFolderItems, media.removeFolder or media.purge) | `result.ids` | – | – | – | – | – | no |
| `images.hideMany` | Hide the variants of every id in result.ids (from media.trash or media.trashFolder): their public copies are removed and their paths are neither served, exported nor copied again until images.showMany, while rows and stored variants stay; raises no images.variantsChanged; with result.trashVersions (from the same steps), an id whose variants a later move already showed is left alone | `result.ids`, `result.trashVersions?` | – | – | – | – | – | no |
| `images.showMany` | Show the variants of every id in result.ids again (from media.restore) and write their public copies; raises no images.variantsChanged; with result.trashVersions, an id whose variants a later move already hid stays hidden | `result.ids`, `result.trashVersions?` | – | – | – | – | – | no |
| `images.setFraming` | Replace the framing of one media item (params.id): a focus rectangle and manual crops keyed by reduced ratio, normalised to 0..1 on the oriented original; an empty one removes it. With expectedUpdatedAt, a framing changed since it was read answers 409 and stays as it is, unless the request is what is stored already. Re-plans the item, so each cover size whose crop changes renders again at its path while the old variant keeps being served; raises images.variantsChanged when the focus changes | `params.id` | `result` | { focus?: object \| null, crops?: object } ?expectedUpdatedAt: integer | { id: string, framing: object, … } | 400 missing id or expectedUpdatedAt that is no non-negative integer, an invalid focus or crop, or a framing its caller must not change (`details.reason` `kept-field`); 404 media item not found, not ready, hidden or without variants; 409 expectedUpdatedAt is stale (`details.reason` `stale`, `details.updatedAt`, `0` where nothing is stored) | – | no |
| `images.expectFraming` | Refuse a request without expectedUpdatedAt, the framing.updatedAt of the item as read (0 where nothing is stored), which a following images.setFraming compares. Place it before images.setFraming in a pipeline served over HTTP | `query` | – | ?expectedUpdatedAt: integer | – | 400 a request without expectedUpdatedAt | – | no |
| `images.importFraming` | Write the framing a transfer file holds for the item params.id, only where none is stored; another stored one stays and is named in the job's report (framing-kept), and the step then ends the pipeline itself (200) with an empty answer, so no following step runs | `params.id`, `payload`, `transferJob?` | `result` | { focus?: object \| null, crops?: object } | { id: string, framing: object, … } (ends: {  }) | 400 missing id, an invalid focus or crop, or a framing its caller must not change (`details.reason` `kept-field`); 404 media item not found, not ready, hidden or without variants | – | no |
| `images.attach` | Add available, variants[], variantCounts, focus and framing to a media item or list (result.id or result.items); a variant whose path has no object yet is never listed, a hidden item lists no variants and is not available, and framing.ratios has one entry per ratio of the cover sizes | `result`, `identity?` | `result.available?`, `result.variants?`, `result.variantCounts?`, `result.focus?`, `result.framing?` | – | { available: boolean, variants: object[], variantCounts: object, focus: object \| null, framing: object, … } | – | – | no |
| `images.serve` | The variant at its public URL (params.id, params.file), or the original's bytes when no render is at that path yet; x-kestrel-variant: original marks the fallback | `params.id`, `params.file` | `result` | – | – | 400 missing id or file; 404 media item not found, not ready or hidden, or the file is neither a current nor a retired size | – | no |
| `images.syncPublic` | Reconcile the public copies of every ready item's variants and retired paths with the stored rows: place missing sizes, write missing or mismatched copies, and remove copies of deleted or hidden items and foreign files (adds _publicVariants: { written, removed, planned, missing } to the result) | – | `result._publicVariants` | – | { _publicVariants: object, … } | – | – | no |
| `images.export:<arg>` | Copy every done variant of a ready, not hidden media item to <arg>/<folder>/<filename>.<size>.<ext> | – | `result.variants` | – | { variants: object, … } | – | – | no |

Used by 24 of 151 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Instance state
The module keeps nothing but instance state in `images_items`: every row comes from other stored data, the
configuration or the build, and is written again after a start on an earlier state. `IMAGES_INSTANCE_STATE` names the
table with what is in it. The definition of the module declares the same list, so the rollback of an update discards
such rows without a question. The other tables, which hold framings, hidden files, sizes, variants and jobs, count as
stored content.

## Blob areas

`blobAreas(config)` names the parts of the blob store the module writes, each with what its files are to a backup. A
host collects them in `blobAreas` of its `ops` hook, so `kestrel backup`, `restore` and `update` know them without an
entry in `kestrel.environments.json`. It reads only the settings that place files,
so it also answers for a configuration that lacks a value only the server has.

| Prefix | Role | Files |
|---|---|---|
| `prefix` | `derived` | the variants, which the module renders again |
| `publicCopy.prefix` + `publicPath`, with `publicCopy` | `delivery` | the public copies of the variants |
