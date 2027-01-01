# transfer/default

**What.** Moves content, media and users between Kestrel sites as one file. This module owns the file
format, takes a file in parts, checks it and stages its entries in its own collections; it provides no
contract and reads or writes nothing of another module.

**The file.** Format version 1 comes in two shapes:

- a ZIP archive with `manifest.json`, one JSON Lines member per area (`content/<collection>.jsonl`,
  `media.jsonl`, `users.jsonl`) and the media files under `files/<n>`;
- one JSON object `{ "manifest": …, "content": { "<collection>": [ … ] }, "users": [ … ] }` without media,
  at most `maxJsonBytes`.

The manifest names the format (`"kestrel-transfer"`), its version, the Kestrel version that wrote it, when,
and per collection its kind, locales, fields, count and, for a collection whose file lacks hidden blocks,
`hiddenBlocksOmitted`: the `json` fields the hidden blocks were left out of, at least one, each a `json` field of the
collection's `fields` and named once; in the archive shape also the SHA-256 and size of every member. Every key of
format version 1's manifest is named here, and the manifest admits no other: a reader refuses a file whose manifest
carries an unknown key with reason `format`. A document is `{ id, locales: { "<locale>": { <fields> } } }` (a single type has no `id`); a media item
is `{ id, file, filename, folder, contentType, checksum, provenance, locales, framing? }`, where `framing` holds
`{ focus, crops }` as `images-default` stores it and each locale holds `{ alt?, title?, description?, textOrigin? }`;
`textOrigin` names, per text of that locale, its origin `{ kind: "ai" | "mixed", tool, model }` as `media-default`
records it, and is refused for a text the locale does not hold; a user is `{ id, username, roles, active }` and never carries a
password, hash, secret, session or token. Every id and every `ref` value is a lower-case UUID, and every object
admits only the members named here.

**Uploads in parts.** `transfer.createUpload` opens an upload with its size and SHA-256;
`transfer.uploadPart` appends one file per part, in order, each within the server's body limit; the part that
completes the size checks the SHA-256. An upload that broke off is kept for `uploadTtlSeconds`: when its user opens
an upload of the same size and SHA-256 again, `transfer.createUpload` answers with that one and keeps it for as long
again, and the next part has the number `parts` and starts at byte `received`. `transfer.cancel` removes an open upload
with its parts. When a user has `maxOpenUploads` other uploads open, the answer is `409` with the reason
`too-many-uploads` and lists them in `details.uploads`. `transfer.stage` then reads the file and stages one entry per document
locale, media item, framing and user. Parts and staged media files live in `blobstore@1` under `prefix`, which
must not be served publicly; jobs and entries are rows of `transfer_jobs` and `transfer_entries`.
`transfer.sweep` removes what has expired.

**Archive safety.** No member name is ever used as a path: members are read by position into rows and blobs
under generated keys. Staging refuses absolute names, `.`, `..` and empty segments, backslashes, drive letters,
control characters, names that are not UTF-8 or not NFC, duplicate names (letter case ignored), members the
manifest does not list, symbolic links, encryption, methods other than stored and deflate, ZIP64 records,
members that overlap, a local header that disagrees with the central directory, a member that inflates past its
declared size or a ratio of 100, JSON nested deeper than a `json` field may be (512 levels) inside the six levels
the format puts around it, and the keys `__proto__`, `constructor` and `prototype`. Sizes are counted while inflating. A refused file fails the job; `details.reason` names why
(`archive`, `format`, `format-version`, `invalid-entry`, `duplicate-id`, `checksum`, `limit`, `unsupported`).

**The job's mode in a run.** `transfer.loadEntry` writes `transferJob` (from
`@michaelthielemann/kestrel-contracts/transferContext`) next to `actor`: the job's mode (`migration` or `import`)
and `report`, through which a step of the import pipeline adds a line to the report of the entry it writes,
for example `workflow.guard` naming a workflow state it did not keep. Lines count only from the run that settles
the entry; a failed run's lines are dropped. `transfer.report` lists them per entry under `notes`.

**Export.** An export reads through export pipelines derived from the project's read pipelines (`exports` in the
config; `deriveTransferPipelines` derives them with the import pipelines): each starts with
`transfer.loadExportChunk:<pipeline>`, identifies the user who started the export with `authn.identifyActor`, runs the
read pipeline's other steps unchanged, its permission checks included, and ends with
`transfer.appendExport`, which only reads the answer. In place of `authz.fields` it runs `authz.keepFields`: a file without
the fields the user does not see would look complete, so the export fails with the reason `withheld-fields` instead. Let an
account export that sees every field, or leave the area out. `transfer.startExport` names the collections, media, users and
locales; `transfer.advance` raises one chunk at a time, as large as the `limit` maximum the read steps declare, retries
a chunk that fails transiently and fails the export, naming the member, when a read is refused. Media files come from
`media@1`, framing from the media list (with `images.attach` in it); trashed media are not listed and not exported.
The read pipelines page by `offset`, so an entry that is created, moved or deleted between two chunks can move another one
past the reader. An export therefore notes which entries of a collection or which media the store holds before it reads them,
and which ones its chunks answered. It reads them again from the start until every entry it noted was read in every chosen
language or is gone; entries that are created meanwhile do not hold it up. When the read pipeline hides an entry, nobody can
tell it from a missed one: the export then goes on once nothing changed during a round, or two rounds in a row answered the
same. The latter holds for users too, whose store it cannot ask, so more than one chunk of them is always read at least twice.
After five rounds without that it fails with the reason `kept-changing`, makes no file, and the fix is to export again when
less is being changed. The file therefore holds every entry the read pipelines show that was there at the start and at the end
of the read, in every chosen language; one that is created or deleted meanwhile is in it whole or not at all.
A document is in the file with every language it exists in, also with every text emptied, with every other language that
holds a text or a state of its own, and with the default language when it exists in none, so a draft with cleared fields is
not lost.
When every read is done the rows are packed into a ZIP archive in the transfer format, every entry checked against the
schema the import reads it with, compressed while it is written into blobs of `exportPartBytes`. `transfer.exportPart`
answers one part as binary to the user who started the export, and no one else, since the archive holds what that
user's rights let the read pipelines show; the job's `parts`, `size` and `sha256` describe the whole file. A finished
export is kept for `exportTtlSeconds`; a cancelled one goes at the next `transfer.sweep`. A user runs one export at a time;
a second start answers `409` (`details.reason` `export-running`). An export fails with `invalid-entry` for a media item
that lacks a member the format requires, and for a media item or an account with a longer folder, AI tool, name or role than
the format takes, see [Length limits](../../docs/api.md#length-limits). An export is complete or it has no file: `failure.message` of the job names
at most the first 20 such entries, each with its first three fields and their causes, and gives the number of the others, and until the job expires its report
holds every one of them, as `failed` with `failure.fields`. Change them, such as an account's name with `authn.updateUser`, and
export again; `kestrel upgrade data` lists the ones that are too long beforehand. A stored value of a `ref` field that is not
an id, such as a text a script wrote there, fails the export as well, and with the reason `not-a-reference` when nothing else
is in the way: the message names each entry and field with the value, its first 60 characters. Choose the entry again or empty
the field; `kestrel upgrade data` lists these too (`data/not-a-reference`). A media item whose file the store has lost
fails the export too, with the reason `media-file-missing` when nothing else is in the way: replace the file, or delete the
item. In the report each such item has an element `{ field: "file", message, reason: "media-file-missing" }` in
`failure.fields`, also when another of its fields is refused and `failure.reason` is `invalid-entry`.
A read pipeline that answers pages must declare the most it answers at once (`query.limit` maximum), or boot fails.
**Hidden blocks in an export.** A content route of `exports` may name `blockFields`, the `json` fields of its collection
that hold a block tree (`{ pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages",
blockFields: ["body"] }`); boot fails for a field the content model does not have or that is not `json`, a field named
twice, and `blockFields` on a media or users route. Only the named fields are filtered, never every `json` field, since
an ordinary `json` array may hold items with `hidden: true` that are not blocks. `transfer.startExport` takes
`omitHiddenBlocks` (default `false`): with it, every block marked `hidden: true` is left out of those fields with its
subtree (`omitHiddenBlocksIn` from `@michaelthielemann/kestrel-contracts/helpers/blocks`), a slot whose children were all
hidden stays an empty array, and the manifest marks each such collection with `hiddenBlocksOmitted`. The option applies to
the chosen collections that name `blockFields`; when none of them does, the start answers `400` and says so.
`transfer.describeExport` takes the same body and, without starting anything, answers
`{ omittableBlockFields: { "<collection>": ["<field>", …] } }`: per chosen collection whose route names `blockFields`,
those fields. It is resolved by the code the start's refusal uses, so a client offers the option exactly when
`omittableBlockFields` is not empty; every validation refusal (`400`) of the start answers the same there, while the
limit of one running export per user (`409`) is not predicted. Wire it as a `POST` taking the start's body behind the
export permission, next to `transfer.startExport`, for example `POST /api/transfer/exports/describe` beside
`POST /api/transfer/exports`. The export job shows the same object as `omittableBlockFields`, resolved when it started.
Without the option the file is the same as from a route without `blockFields`. A medium used only by a hidden block
stays in the file when media are exported: the option filters the documents, not the media.

An export whose read pipeline carries `site.omitHiddenBlocks` boots with a warning (check `export-omits-hidden-blocks`):
every file it writes leaves the hidden blocks of the fields that step names out, with or without the option, and its
manifest marks them. Export through the editors' reads, which carry no such step, and name `blockFields` so that each
export chooses with `omitHiddenBlocks`. The job view of a finished export shows the manifest's `areas`, the marker
included.

**Importing.** `transfer.check` starts the check pass of a staged file in one of two modes: a *migration* keeps the
file's ids, an *import* gives every entry a new id and rewrites the references between them (an entry that matches a
stored one by its unique value keeps the stored id). Every entry runs its check pipeline once, as the user who
created the job, and writes nothing; the verdict is `new`, `unchanged`, `changed`, `conflict` or `invalid`, and
`transfer.job` counts them per area. References to something neither the file nor the site holds, cycles of
required references and two entries that would get the same public path are found here. Only the user who created
the job can confirm it, and confirming is the one request that needs recent authentication. `conflictMode` decides what happens to changed and conflicting entries: `skip` (the default)
leaves them as they are, `overwrite` writes over them, `stop` refuses to start while there are any changed, conflicting or invalid entries and, in a running import, stops at the first failed entry and settles the entries not yet run as skipped (`stopped`, or `no-outcome` for one that had lost a run), which `transfer.retry` picks up along with the failed ones; `includeBroken` also imports entries with references to nothing. Entries run in waves, a wave starting when the
previous one has settled; a cycle of optional references is cut and the references are filled in at the end by a
relink pass. An import is not undone: cancelling stops further entries and keeps what was written. A user account is
created deactivated and without a usable password, and the importing account itself is never changed.
A field or a language that the file leaves out stays as stored, in a single as in a collection; a field it names empty
(`null` or `""`) is emptied, and an entry that differs only by what it leaves out is `unchanged`.
An import never deletes a working copy, on a live or an offline page: the derived pipeline leaves
`revisions.dropCopy` out, and the copy stays to be applied or discarded.

**Importing a file that lacks hidden blocks.** For a collection the manifest marks with `hiddenBlocksOmitted`, the check
pass reads, through `content@1`, the stored document of every entry whose verdict names one (`existingId`), in the
entry's locale, and counts the hidden blocks in each marked field with `countHiddenBlocks` from `helpers/blocks` (a hidden
block counts once, whatever it holds). The report lists them per entry as `problems.hiddenBlocks: [{ field, count }]`;
when the stored document cannot be read, every marked field is listed with `count: null`, and the entry is treated as
one with hidden blocks,
and the job's `hiddenBlocks` names, per marked collection, how many entries would remove stored hidden blocks (`null` for
a file without the marker). Only counts and field names are kept, never a block's content. In `overwrite` mode such an
entry is skipped with reason `hidden-blocks` unless `transfer.confirm` is given `removeHiddenBlocks: true` (default
`false`); the job shows the choice as `removeHiddenBlocks`. `skip` and `stop` work as without the marker, and refuse
`removeHiddenBlocks` with `400` (`details.reason` `remove-hidden-blocks`), since neither writes over a stored document. There is no
merging: block ids are optional and the place of a hidden block among changed siblings cannot be rebuilt, so importing a
marked file cannot update a document's visible blocks and keep its hidden ones; it either leaves the document as it is
or replaces the field whole.

A file without the marker can be imported the same way: `transfer.check` takes `omitHiddenBlocks` (default `false`),
which drops the hidden blocks of the incoming documents, with their subtrees, from the `blockFields` that the content
export route of each collection names, where the file declares them as `json` fields (`omitHiddenBlocksIn` again).
The fields are resolved when the check pass starts and kept on the job, so a later change of `exports` does not
change what a checked job drops; checking the job again resolves them anew. Every run of the check, the import and the
relink pass reads the entries that way, and the stored hidden blocks are counted and protected exactly as for a marked
file. When no collection of the file has such a route, the check answers `400`
(`details.reason` `omit-hidden-blocks`) and the job stays as it was. From staging on, the job's
`omittableBlockFields` names, per collection, the fields the option would drop the hidden blocks from, resolved by the
code the check's refusal uses; an empty object means the check refuses the option, `null` that the file is not staged
yet. The job shows the choice as `omitHiddenBlocks`; for an export it shows whether `transfer.startExport` was given the
option.

**Parts the site does not declare.** A stored entry can hold blocks or members that the schema of its field no longer
declares, and so can an entry of the file. An export carries them. A field that holds them and has the same value in the file
and in the stored entry is not written, so nothing is lost in it and nobody is asked. Otherwise the import can only lose them:
writing over the stored entry deletes its parts, and an entry of the file can only be stored without them. The check pass names
both per entry, without a value:

- `problems.undeclared: { places: [{ path, kind, name }], total, unhidden }` for what writing over the stored entry deletes.
  In `overwrite` mode such an entry is skipped with reason `undeclared-content`.
- `problems.undeclaredInFile`, of the same shape, for what the entry holds in the file. In every mode such an entry is skipped
  with reason `undeclared-in-file`. Everything else about it is judged without these parts, so an entry the site holds without
  them is `unchanged` and still names them.

`transfer.confirm` with `removeUndeclared: true` (default `false`) imports them all without the parts, for the whole run. A field
of which nothing is left then, such as a list that held only blocks of a removed type, is not written: a stored entry keeps
what it has there. The job's
`undeclared` says what that costs: `entries`, `parts` and `unhidden` count what an overwrite deletes of stored entries, and
`inFile.skip` and `inFile.overwrite`, each `{ entries, parts, unhidden }`, what the import leaves out of the file with that
`conflictMode` (`stop` counts like `skip`). `unhidden` counts the hidden blocks visitors see afterwards, because the mark
`hidden` is among the parts: name that number apart from the others. The job's own `overwrite`, `broken` and `incomplete` count
without the option, the three members of the same name in `undeclared` with it. `undeclared` is `null` when nothing is lost, and
before the check pass. The report of the finished import keeps both problems with the entry, so it says what was left out.
Without a `completeness@1` provider nothing is found, and an entry of the file with such a part is refused by the validation as
`invalid`.

**References to nothing.** The check names per entry what it refers to although neither the file nor the site holds it:
`problems.missing` for `ref` fields and `problems.broken` for links and media ids in a body, each with field, target and id. Without
`includeBroken` such an entry is skipped, and so is one that refers to it. With `includeBroken` it is written with the id as it
stands in the file; `references.report` lists the place, and it is whole again once something with this id exists.
A subpage whose page above is missing has no address until it gets another parent.

**What an overwrite would do.** A client that asks before an import writes over stored entries reads the answer
from the check, not from its own reading of the verdicts. After the check pass every entry of the report carries
`overwrite: { action, reason, requires }`: what `transfer.confirm` with `conflictMode: "overwrite"` does with it,
decided by the same planning the import runs. With every option named in `requires` on, `action` is `replace` (it
writes over the stored entry `targetId`), `write` (it writes an entry not stored yet), `unchanged` or `skip`, and
`reason` says why it skips (as the import's report would, for example `no-route`, `changed` without a stored
counterpart, or `exists` for a medium, which an import never writes over); `requires` lists `includeBroken`,
`removeHiddenBlocks` and `removeUndeclared` where the import skips the entry without that option (`broken-reference`,
`hidden-blocks`, `undeclared-content`, `undeclared-in-file`, or `parent-not-imported` for a translation whose document needs it). An entry thus replaces under a choice exactly when
its `action` is `replace` and the choice turns on every option of `requires`. An import with `conflictMode` `skip` or `stop`
writes the entries with `action` `write` and no other. For a job too long to page through,
the job's `overwrite: { total, areas }` counts the entries that would be replaced under each choice, as
`{ neither, includeBroken, removeHiddenBlocks, both }`, in total and per area of `summary` (`content.<collection>`,
`media`, `users`, `framing`). In phase `checked` the job's `blocking` counts the entries that are changed,
conflicting or invalid and `stopBlocked` says whether `conflictMode: "stop"` refuses to start; both are `null` in
every other phase. `overwrite` is `null` before the check pass and stays the check's answer until the job is checked
again. The job's `broken: { total, areas }` counts, from the same planning, the entries an import without
`includeBroken` skips with reason `broken-reference` (a `ref` field, a link or a media id that points at nothing, named per entry in `problems.missing` and `problems.broken`)
or `missing-target` (a `ref` field points at an entry that is skipped itself), in total and
per area of `summary`, as `{ skipped, skippedOverwrite }`: by an import with `conflictMode` `skip` or `stop` and by one with
`overwrite`. An entry that no option would bring in is not counted and keeps the reason for that, such as `changed` or
`no-route`. A client offers `includeBroken` and warns about it when the number for the chosen `conflictMode` is
above 0, without paging through the report. Like `overwrite`, it is `null` before the check pass and for an export.

**Drafts with cleared required fields.** An import takes what saving a draft on this site takes: `null` in a localized
required field or in a required text arrives, `null` in any other field without languages only where `content-default`
runs with `rejectNullRequired: false`. A required field the file leaves out is refused, and so is one other than a text
that is `null` in a single. The check
pass names what is refused as `invalid`, with the fields in the entry's failure, also what `completeWhen` of a type refuses.
The refusal by `completeWhen` shows only in the report of the import where the save pipelines run `workflow.guard` without
`content.complete`: the guard may write the entry in another state than the file names, so the check cannot know it.

**The languages of a stored document.** The first language the file lists of a document, the site's default language where
the file has it, decides which stored document it is; the other languages are written to the same one and are judged against
it, also where only the first one names the unique value it was found by. Such a language is `unchanged` or `changed` like any
other entry, and `new` only when the stored document holds nothing in it and the entry would change no field that all
languages share; one that was saved with nothing but empty texts is `unchanged` when the entry brings no text either.
With a provider of `content@1` alone nothing tells what was saved, and an entry without a text is `unchanged` in every language
the document holds nothing in. That holds for every language, the first one included, whether the document is found by the entry's id or by
a unique value. `conflictMode: "skip"` thus never replaces a stored text and fills a language that is empty, also one that
somebody emptied on purpose: the check reports it as `new` with the `targetId` of the document. An entry of a single is never
`new` over a stored one, since its save replaces all fields.
Where the unique values of the first language lead to different stored documents and none has the entry's id, nobody can tell
which one is meant: every language is a `conflict` with reason `unique`, the report names the documents under
`problems.matches`, nothing is written in any `conflictMode`, and entries that refer to it are skipped without `includeBroken`.

**A document somebody changes after the check.** An import writes over nothing the check has not seen. The check notes on
every entry which version (`updatedAt`) of the stored document it was judged against, and `transfer.recordWrite`, which the
derived pipelines run behind every write of a document, moves that version on for the job's own writes, so that languages of
one document, a retry and a run whose end was lost do not count as a change. Before an entry is written over a stored
document it is judged again when somebody else changed that document since: it is `unchanged` when the same values are stored
by now, it is written when the document still holds nothing in this language, no field all languages share would change and
the check has noted every part of the file the site does not declare, which it does not for a part the document held as well,
and otherwise it is `skipped` with reason `changed-since-check`, with `conflictMode` `overwrite` too, because the user agreed
to replace what the check showed. The version is that of the whole document, so `overwrite` leaves a language out also when
only another one was changed. A change between that look and the write is refused by the write (`expectedUpdatedAt`), and
the entry is judged once more. A single is not written after any change, since its save replaces all fields. In the relink
pass the entry stays `deferred` with that reason: its document is stored, and the references that waited are not filled in.
An entry without a noted version, as in a job that an older release checked, is judged the same way and left out as
`version-not-noted` where it would replace something; its relink pass fills the references in when the document otherwise
holds what the import wrote. Check the file again to import what was left out.

**An account somebody changes after the check.** An import with `conflictMode` `overwrite` changes the roles of a stored
account and whether it is active only as long as the account is in the state the check compared: the same account with the
same name, the same roles and the same active flag. When somebody took a role away, deactivated or renamed the account,
deleted it or created it again under its name, it keeps what is stored, and its entry of `users` and the one of its active
flag (`flag`) are `skipped` with reason `changed-since-check`. This also holds for a change between these two entries of a
running import, and for `transfer.retry`. The write itself compares the state (`authn.updateImportedUser`,
`authn.activateImportedUser` and `authn.deactivateImportedUser`, which the derived pipelines run in place of the steps of the
save pipelines), and `transfer.recordAccount` notes in the same transaction which state it left, so that the import does not
take its own writes for a change. A new password is no change. An account without a noted state, as in a job that an older
release checked, is left alone as `version-not-noted`. Two entries of a file can match the same account, one by its
id and one by its name. The import changes the account with the first it writes; the other one is `skipped` as
`same-account`, and so is its `flag`. Keep one entry per account in the file and check it again: with both, every further
import would change the account to the values of the other one.

A route that changes a stored account needs a save pipeline that runs the step of its `kind`: `authn.updateUser` for
`updateUser`, `authn.activateUser` for `activateUser`, `authn.deactivateUser` for `deactivateUser`.
`deriveTransferPipelines` refuses any other. Run that step in the save pipeline, or remove the route.

**A stored medium.** An import replaces no stored file, whatever `conflictMode` says: an entry whose id or name in the folder
is taken is skipped.

**The texts of a medium.** Alt text, title and description are written after the file, one entry per language, and only into
a text the medium does not have. Somebody can have typed one by then, above all when `transfer.retry` repeats an entry that
failed: that text stays, and the entry gets the note `{ reason: "text-kept", document, locale, field, value, written }` with
the text of the file in `value` and the one that stays in `written`. An entry of which no text was written is `skipped`
with the same reason; a text the medium already holds as the file does needs no writing and gets no note.

**The framing of a picture.** Focus and crops are written with `images.importFraming`, only where none is stored. A framing
somebody set by then stays: the entry is `skipped` with `framing-kept` and the note `{ reason: "framing-kept", document,
field: "framing" }`. One that is stored as the file has it needs no writing and gets no note.

**What a refused entry leaves.** An entry whose check run is refused leaves a stored document or medium as it is, and the
document's other languages and the entries that refer to it are still imported. A medium is found under its id, a stored
document under the entry's id or by the text or number in a unique field. Where nothing is stored, or two unique fields lead
to different documents, the others are skipped as `parent-not-imported` and, without `includeBroken`, `broken-reference`. The same holds when the creator
of the job may not write the collection (401 or 403): a document is then looked up under the entry's id only, so that the
report does not tell which unique values are taken.

**Entries with empty required fields.** Where the save pipelines run `content.complete` (see the content-default README,
§ Required fields of live content), an import puts no empty required field into live content, and an incomplete entry does
not stop the rest of the file. The check pass judges every entry with `content.planComplete` and names under
`problems.incomplete: { action, shared?, gaps: [{ locale, paths, total }], total }` the empty places and what the import
does:

- `action: "offline"`: the entry is written in the initial state instead of the live one, and the report gets the note
  `{ reason: "incomplete", document, locale, field, value, written }`. When the languages of a document share the state
  (`shared`), one language with a gap keeps the whole document offline, and all its entries carry the gaps.
  The check counts on every entry of the file, the import does not: it judges an entry with the other languages as they
  are stored, so such a document goes live with the entry that fills its last gap. Until then, and when that entry fails
  or the job is cancelled, it stays in the initial state, and the entries written before carry the note although the
  check named nothing. The note is taken back once the document has the state of the file. The default language is
  written first, whatever order the file lists. The other languages of a new document wait for it: when it fails, they are
  skipped as `parent-not-imported`.
- `action: "skip"`: the entry is not written and its outcome is `skipped` with reason `incomplete`, because a live stored
  document would get the gaps, or because the type has no state that is not live, such as a single. What is stored stays.
  The other languages of a stored document are still imported. An entry that stays out without the gaps too has the reason
  for that instead: that of its verdict, such as `changed`, over a stored entry the import does not overwrite, or `no-route`.
  `broken-reference` and `hidden-blocks` come after the gaps, since no option imports the entry.

The job's `incomplete: { total, areas }` counts them before anything is written, in total and per area of `summary`, under
each choice as `overwrite` does: `{ neither, includeBroken, removeHiddenBlocks, both }`, each
`{ skipped, skippedOverwrite, offline, offlineOverwrite }`. That is how many entries are left out as `incomplete` and how
many are written offline, each by an import with `conflictMode` `skip` or `stop` and by one with `overwrite`.
`removeHiddenBlocks` changes only the numbers for `overwrite`. The counts come from the planning the import itself uses, and
under one choice no entry is counted twice: it is skipped as `broken-reference` (the job's `broken`, which holds for the two
choices without `includeBroken`), left out as `incomplete` or written offline, never two of them. An entry with a dead link
and an empty required field thus counts in `broken` under `neither` and in `offline` under `includeBroken`; one that would
put the gap into live content counts in `skippedOverwrite`, and in `skipped` too when it is not stored yet. Where the
languages of a type share the state, an entry is not counted when its gap is filled only by a language this choice leaves
out: it is written offline, and the report names it.
No option imports them live. Each run judges the entry again over what is stored by then: an entry whose document went live
after the check is skipped as `incomplete` too, unless it is left out as `changed-since-check` or `version-not-noted` before that.

**Migration and workflows.** With `workflow-default`, a document written by a migration keeps the file's workflow
state only where that is the initial state or the job's creator may make a transition into it; otherwise it starts
in the initial state. A migration onto a stored document keeps the stored state. Each state not kept appears in the
report of the entry as a note (`state-not-kept`) with the document, the locale, the file's state and the state
written. An import keeps the workflow's ordinary rules.

<a id="corrected-names"></a>**Corrected names and addresses.** An import corrects a user name, a role name, a redirect
address, a folder name and the name of a medium as any other write does (see [api.md](../../docs/api.md#corrected-values)). A
correction is a note of the entry, `{ reason: "corrected", document, field, value, written, path, changes, removed, markup }`:
`value` is the one of the file and `written` the stored one, each left out when it is longer than 1024 characters, and
`path`, `changes`, `removed` and `markup` are those of `_corrected`; a `field` over 1024 characters is cut as a `path` is. The outcome of the entry stays what it is.

A text of the content or of a medium stays as the file has it, other than U+0000 and a surrogate without its partner, which
no text column holds. They are removed, and the note names the place and the characters. HTML of the content and an SVG file
are cleaned as in a save and an upload, and the `href` of a link in such a text loses control characters and white
space at its edges, which the note names with `edge-white-space` or `control-characters`. For markup the note then has the change `disallowed-markup` and names in `markup` what was taken
out (see [Removed markup](../../docs/api.md#removed-markup)), without `value` and `written`; for a file its `field` is `file`.

The notes name the first 50 corrections of an entry, in the order the file holds them. When there are more, one last note
gives the exact number of all and how many values have each change; a value with two changes counts for both:

```json
{
  "reason": "corrected-more",
  "document": "1a1a1a1a-0000-4000-8000-00000000001a",
  "value": "1200 corrected values, each as sent in the file",
  "written": "each as stored in the entry; changes: 1200 edge-white-space, 30 address-form",
  "total": 1200,
  "counts": { "edge-white-space": 1200, "address-form": 30 }
}
```

`value` and `written` say it in English; `total` and `counts` are for a program that says it otherwise. To see the values that are not named, compare the entry in the file with the stored one.

The check compares the corrected values, so an entry that differs from the stored one only in what a write corrects is
`unchanged`, and so is one that repeats a stored value that was never corrected. It does not judge a redirect, since an
automatic redirect in its way may be gone before the import: a rule no save takes ends in the import as `failed`, with the
step `redirects.validate` and its reason.

**The report.** `transfer.report` pages through one line per entry: area, source and target id, a label, the check
verdict, the outcome (`created`, `updated`, `unchanged`, `skipped`, `failed`, `cancelled` or `deferred`), why, the
passes it ran, its attempts, the failure and the notes. A failure names the step and its `details.reason`; one of an
entry that was started and left no outcome has the `reason` `no-outcome` or `attempts`, or `links-no-outcome` when the
entry was written and the run that fills in its cut references left none. An entry whose write landed before its outcome
was recorded counts as created, and in a migration says it may have been written by this job. After a cancel, or once an
import with `conflictMode` `stop` has stopped, nobody looks whether such a write landed: an entry that had lost a run
and was still to get its outcome ends as `cancelled` or `skipped` with the `reason` `no-outcome`, and its document may
be written.
`transfer.retry` schedules the failed entries of a finished job again.

`transfer.check` and `transfer.retry` take the job first and change its entries only then. When two requests meet, or one
meets a `transfer.confirm`, the later one is answered `409` with the phase the job is in now, and has changed nothing. A
check or a retry whose job is cancelled before all its entries are changed is answered `409` as well, and an entry it has
not changed yet keeps its verdict or the cause of its failure. A request that is cut off while it changes the entries is
finished by `transfer.advance` after `stuckAfterSeconds`; until then it starts no entry of the job.

**Watching a job.** While an import runs its waves, the job's `step: { current, total }` says which of the waves it
planned is running, for a display such as "step 2 of 5"; it is `null` before the import planned, in the relink pass
that may follow, in every other phase and for an export. A retry runs again through the waves it planned first.
`progress: { total, settled }` counts the entries and those that ended their current pass. While the import is planned,
which a job in phase `importing` with `step: null` shows, `settled` is 0.
`transfer.running` lists the jobs of either kind that have not ended yet (every phase but `finished`, `failed` and
`cancelled`), oldest first and at most 100, as `{ items: [{ id, kind, phase, createdAt, mine }], total }`; the list names
no creator, and `mine` is true for the jobs the calling identity created. Every caller the route's permission
admits sees every such job. `transfer.readRunning:<kind>` lists those of one kind. Wire it behind the same
permission as reading a job, for example `GET /api/transfer/jobs/running` with `transfer.running` beside
`GET /api/transfer/jobs/:id` with `transfer.job`, or `transfer.readRunning:import` and `transfer.readRunning:export`
behind the import and the export permission. The list holds a staged or checked job that waits for its creator, and
an upload not yet complete, until `transfer.sweep` removes them.

**Running it.** The module raises one event per entry and pass through `events@1`, named
`transfer.<pipeline>.scheduled` after the derived import, check or export pipeline that handles it, each carrying a `coalesceKey` that keeps a second row out of `events-queue` while the first is pending; the names come
from the module's config (`emitsFromConfig`), and `deriveTransferPipelines` returns the triggers that connect them.
Nothing is raised in a request. `transfer.check`, `transfer.confirm`, `transfer.retry` and `transfer.startExport` answer
first and move the jobs on in the background of the same process, and so does the end of every entry's run; a project
wires nothing for that. Each time, a job goes on step by step until an entry runs or another process holds the job: the
import is planned, the next wave or the relink pass begins, the job is finished. Up to `raiseBatch` entries of a job are
taken at a time, from the current wave only. Between two steps other requests get their turn, and the job is read again,
so a cancelled one ends there.

`transfer.advance` does the same and has to run on a schedule: it takes a job up again after a restart, a lost event or
a failure of the store. Give it a cron pipeline of its own that runs every minute or so, and
`transfer.sweep` another that runs hourly or daily. It also releases an entry whose run reported nothing for
`stuckAfterSeconds` (a crashed process) and counts that as an attempt. Each run claims its entry first, so an event
delivered twice writes once, and several processes can move the same job on. The entries a cancelled import had not run end
as `cancelled`; those the cancel itself could not settle, and a run that never reports back, are settled here as well.

When a store fails while a check is completed, an import planned or an export packed, the log names the cause, the other
jobs go on, and the next `transfer.advance` tries again; after `stuckAfterSeconds` when the store refuses the release of the
job as well, which the line then says. Until then nothing in the background tries the job again, unless a user confirms,
retries or cancels it.

Both delivery modules work. With `events-queue` events are durable rows, a failed run is retried with backoff, and
the derived pipelines can sit in a lane of their own so a long import does not hold up other events; set the queue's
`maxAttempts` above the module's. The queue repeats every failed run, also one after which the module has settled the
entry as refused; when the entry has moved on by then, because the import was confirmed or the check repeated, that run
ends at once and changes nothing. With `events-direct` every event runs its pipeline inline without retries, so an
entry that failed transiently is not repeated: `transfer.advance` settles it as failed after `stuckAfterSeconds`,
and `transfer.retry` repeats it. A failure that is not
`retryable` (validation, conflict, missing right, a store on a full disk) fails the entry at once with either module;
after the cause is gone, one `transfer.retry` of the job schedules all its failed entries again. `transfer.finished`
is emitted once when a job ends, with `jobId`, `userId`, `kind`, the counts and `failed`, the number of entries of an
import that ended `failed`. `transfer.failed` is emitted once, with `jobId`, `userId`, `kind` and `reason`, when a job
ends in phase `failed` without finishing: an upload or archive that is refused, or an export that cannot be read or
packed. An export that failed also leaves a warning in the log, with the job, the `reason`, the `cause` and, where one is
known, the fix as `hint`. Both events are declared in `emits`, so `audit.recordModuleEvent:userId` records either.

**Limits.** Each one is module config with a readable error when exceeded: `maxArchiveBytes` and
`maxUncompressedBytes`, `maxEntries` (archive members, below what a ZIP without ZIP64 records can hold),
`maxImportEntries` (entries across all areas), `maxEntryBytes`, `maxJsonBytes`, `maxParts`, `maxOpenUploads` per
user, `uploadTtlSeconds`, `exportTtlSeconds`, `jobRetentionDays`, `maxAttempts`, `stuckAfterSeconds`, `raiseBatch` (entries of a job taken at a time) and `exportPartBytes` (the size of one download part). The table
below lists the defaults. Every entry costs one save, so a site of a few thousand entries takes minutes, plus whatever
the site does after a save, such as rendering. An entry above `http.maxJsonBodyBytes` (default 1 MiB) imports, but its document can no longer be saved through a JSON route: keep `maxEntryBytes` at or below that limit, or raise the limit.

`maxEntryBytes` is the only bound on what one entry costs, and the server answers nothing while it reads, checks or
saves that entry. An entry of 8 MiB made of millions of small values takes several seconds and several hundred megabytes.
Lower `maxEntryBytes` for a container that
cannot afford that.

**Security.** There is no second write path: every entry is written by a pipeline derived from the project's own save
pipeline, which at boot is compared with the booted manifest, and boot fails on a difference. Each entry therefore
passes the project's authorization, validation, sanitizing and reference checks with the current roles of the user
who created the job. Recent authentication (`authn.requireRecentAuth`) belongs to the confirming request, which the host wires; the derived pipelines drop it because an event run has no session. An upload belongs to the
user who opened it (another user gets `404`), and only the user who created a job can confirm or retry it and only the
user who started an export can download it or read its report, which names the accounts, files and entries it failed at (`403`); reading a job or the report of an import, and cancelling a job or an export, is open to every caller the route's permission admits. Cancelling an export releases the lock that lets its creator start another. `transfer.job`, `transfer.report` and `transfer.cancel` serve jobs of either kind. A project that grants exports and imports separately wires `transfer.readJob:<kind>`, `transfer.readReport:<kind>` and `transfer.cancelJob:<kind>` instead, with `import` behind the import permission and `export` behind the export permission; they answer a job of the other kind with the same `404` as an unknown id and leave it as it is, and boot fails for any other argument. A step that takes a
given id accepts only the owning module's lower-case UUID form, so an id cannot be used as a path. Upload parts, staged files and the parts of a finished export live in the blobstore under `prefix`, which must never be served publicly. The file never carries a password,
hash, secret, session or token, and an import never writes one.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-transfer-default` – module `transfer/default`: provides no contract; requires `persistence@2`, `blobstore@1`, `events@1`; optional `content@1`, `content-locales@1`, `media@1`, `completeness@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `prefix` | string | no | `"transfer/"` |
| `maxArchiveBytes` | integer | no | `1073741824` |
| `maxUncompressedBytes` | integer | no | `4294967296` |
| `maxEntries` | integer | no | `65000` |
| `maxImportEntries` | integer | no | `100000` |
| `maxEntryBytes` | integer | no | `8388608` |
| `maxJsonBytes` | integer | no | `67108864` |
| `maxParts` | integer | no | `10000` |
| `maxOpenUploads` | integer | no | `2` |
| `uploadTtlSeconds` | integer | no | `86400` |
| `exportTtlSeconds` | integer | no | `86400` |
| `jobRetentionDays` | integer | no | `30` |
| `maxAttempts` | integer | no | `3` |
| `stuckAfterSeconds` | integer | no | `900` |
| `raiseBatch` | integer | no | `200` |
| `exportPartBytes` | integer | no | `8388608` |
| `exports` | array | no | `[]` |
| `routes` | array | no | `[]` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `transfer.createUpload` | Open an upload of a transfer file for the caller: its total size in bytes and its SHA-256; the parts follow with transfer.uploadPart. While the caller has an upload of the same size and SHA-256 open, that one is the answer and is kept for another uploadTtlSeconds: the next part is number `parts` and starts at byte `received` | `identity`, `body` | `result` | { size: integer, sha256: string } | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 missing or malformed size or sha256; 409 the caller has maxOpenUploads other uploads open (`details.reason` `too-many-uploads`, with id, size, received, createdAt and expiresAt of each in `details.uploads`); 413 the size exceeds maxArchiveBytes | – | no |
| `transfer.uploadPart` | Append part number `part` (from 0, in order, one file per part) to the caller's upload params.id; the part that completes the declared size checks the whole file against its SHA-256 | `params.id`, `identity`, `payload`, `files` | `result` | { part: string } | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 missing id or part, not exactly one file, an empty part, or a file that fails its SHA-256 (the upload is then failed); 404 no upload params.id of the caller; 409 a part out of order (`details.reason` `order`), or an upload that takes no more parts (`phase`, with `details.phase`); 413 the part goes past the declared size | – | no |
| `transfer.stage` | Read the caller's complete upload params.id as a transfer file (ZIP archive or JSON) with every safety check of the format and stage one entry per document locale, media item, framing and user; a refused file fails the job and names the reason | `params.id`, `identity` | `result` | – | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 the file is refused: details.reason names why (archive, format, format-version, invalid-entry, duplicate-id, checksum, limit); 404 no upload params.id of the caller; 409 the upload is not complete or is staged already (`details.reason` `phase`, with `details.phase`); 415 the file is neither a ZIP archive nor JSON | – | no |
| `transfer.job` | A transfer job: its phase, sizes, the manifest of a staged file and its counts per area, or why it failed | `params.id` | `result` | – | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 missing id; 404 no such job | – | no |
| `transfer.running` | The transfer jobs of either kind that have not ended yet (every phase but finished, failed and cancelled), oldest first, at most 100: per job its id, kind, phase, when it was created and whether the caller created it; total counts them all | `identity` | `result` | – | { items: object[], total: integer, … } | – | – | no |
| `transfer.sweep` | Remove uploads older than uploadTtlSeconds, finished, failed or cancelled exports older than exportTtlSeconds, and staged, checked, finished or cancelled jobs older than jobRetentionDays, with their parts, entries and staged files; at most 100 per run | – | `result` | – | { removed: integer, … } | – | – | no |
| `transfer.check` | Start the check pass of the caller's staged (or already checked) job params.id: mode migration keeps the file's ids, import gives new ones. Every entry runs its check pipeline once, as the caller, and writes nothing; the entries are raised in the background once the step has answered. omitHiddenBlocks (default false) drops the hidden blocks of the incoming documents from the blockFields each collection's export route names, as if the file were marked. For a collection the file marks as lacking hidden blocks, or whose hidden blocks omitHiddenBlocks drops, it counts the hidden blocks each stored document holds in those fields | `params.id`, `identity`, `body` | `result` | { mode: "migration" \| "import", omitHiddenBlocks?: boolean } | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 missing id or mode, an omitHiddenBlocks that is not a boolean, or omitHiddenBlocks when no collection of the file has an export route that names blockFields (`details.reason` `omit-hidden-blocks`); 404 no job params.id of the caller; 409 the job is neither staged nor checked, or was cancelled before the check began (`details.reason` `phase`, with `details.phase`) | – | no |
| `transfer.confirm` | Start the import of the checked job params.id, which is planned and run in the background once the step has answered; only the user who created the job may. conflictMode skip (default) leaves changed and conflicting entries alone, overwrite writes over them, stop refuses to start while the check found any; includeBroken imports entries whose ref fields, links or media ids point at nothing; removeHiddenBlocks, only with overwrite, lets it write over stored documents whose hidden blocks the file lacks, which it otherwise skips (reason hidden-blocks); removeUndeclared imports an entry of the file without what the site does not declare, and lets overwrite delete such parts of stored documents; it otherwise skips these entries (reasons undeclared-in-file, undeclared-content) | `params.id`, `identity`, `body` | `result` | { conflictMode?: "skip" \| "overwrite" \| "stop", includeBroken?: boolean, removeHiddenBlocks?: boolean, removeUndeclared?: boolean } | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 missing id, an invalid conflictMode, includeBroken, removeHiddenBlocks or removeUndeclared, or removeHiddenBlocks with a conflictMode other than overwrite (`details.reason` `remove-hidden-blocks`); 403 the caller did not create the job (`details.reason` `creator`); 404 no such job; 409 the job is not checked (`details.reason` `phase`, with `details.phase`), or stop mode and the check found conflicting, changed or invalid entries (`details.reason` `stop`) | – | no |
| `transfer.cancel` | Cancel the job params.id, an upload that is not staged yet, an import that is staged, checked or in its check pass or import, or an export that is reading or packing: no further entry or chunk runs; the parts of an upload are removed, what an import wrote stays, and the export's creator may start another | `params.id` | `result` | – | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 missing id; 404 no such job; 409 the job is past cancelling (`details.reason` `phase`, with `details.phase`) | – | no |
| `transfer.retry` | Schedule the failed entries of the finished job params.id again, which run in the background once the step has answered; only the user who created the job may | `params.id`, `identity` | `result` | – | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 missing id; 403 the caller did not create the job (`details.reason` `creator`); 404 no such job; 409 the job is not finished, or was cancelled before the retry began (`details.reason` `phase`, with `details.phase`), or has no failed entries (`none-failed`) | – | no |
| `transfer.report` | One page of the report of job params.id, in entry order, for an export only the entries it failed at: per entry its area, ids, a label, the check verdict, the outcome and why, the passes it ran, its attempts, the failure and, after the check pass of an import, what an import with conflictMode overwrite does with it | `params.id`, `query`, `identity?` | `result` | ?limit: integer, offset: integer, outcome: string | { items: object[], total: integer, … } | 400 missing id, or an invalid limit or offset; 403 the caller did not start the export (`details.reason` `creator`); 404 no such job | – | no |
| `transfer.readJob:<arg>` | A transfer job of kind <arg>: its phase, sizes, the manifest of a staged file and its counts per area, or why it failed; a job of the other kind answers like an unknown id | `params.id` | `result` | – | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 missing id; 404 no such job, or a job that is not of kind <arg> | – | no |
| `transfer.cancelJob:<arg>` | Cancel the job params.id of kind <arg>, as transfer.cancel does; a job of the other kind answers like an unknown id and stays as it is | `params.id` | `result` | – | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 missing id; 404 no such job, or a job that is not of kind <arg>; 409 the job is past cancelling (`details.reason` `phase`, with `details.phase`) | – | no |
| `transfer.readReport:<arg>` | One page of the report of job params.id of kind <arg>, as transfer.report answers it; a job of the other kind answers like an unknown id | `params.id`, `query`, `identity?` | `result` | ?limit: integer, offset: integer, outcome: string | { items: object[], total: integer, … } | 400 missing id, or an invalid limit or offset; 403 the job is an export the caller did not start (`details.reason` `creator`); 404 no such job, or a job that is not of kind <arg> | – | no |
| `transfer.readRunning:<arg>` | The transfer jobs of kind <arg> that have not ended yet, as transfer.running lists them | `identity` | `result` | – | { items: object[], total: integer, … } | – | – | no |
| `transfer.advance` | Move every running job on: release entries whose run reported nothing for stuckAfterSeconds, raise up to raiseBatch entries per job of the current pass and wave through events@1, complete the check pass, plan the import, start the next wave and the relink pass and finish jobs, one step after the other until an entry of the job runs; raise the next chunk of every export and pack an export whose reads are done | – | `result` | – | { jobs: integer, … } | – | – | no |
| `transfer.startExport` | Start an export for the caller: the collections named in content, media and users, in the locales named (all locales of the content model when none are). omitHiddenBlocks (default false) leaves the hidden blocks out of the blockFields of each chosen collection that names them and marks those collections in the manifest. transfer.advance reads it chunk by chunk through the export pipelines, as the caller, and packs it into an archive in parts | `identity`, `body` | `result` | { content?: string[], media?: boolean, users?: boolean, locales?: string[], omitHiddenBlocks?: boolean } | { id: string, kind: "import" \| "export", phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "exporting" \| "packing" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, removeHiddenBlocks: boolean, removeUndeclared: boolean, omitHiddenBlocks: boolean, omittableBlockFields: object \| null, hiddenBlocks: object \| null, wave: integer \| null, step: object \| null, summary: object \| null, overwrite: object \| null, broken: object \| null, incomplete: object \| null, undeclared: object \| null, blocking: integer \| null, stopBlocked: boolean \| null, finishedAt: integer \| null, sha256?: string \| null, progress?: object, notChecked: object[], … } | 400 nothing chosen, a collection, media or users no export pipeline reads, a locale the site does not have, or omitHiddenBlocks without a chosen collection whose export route names blockFields; 409 an export of the caller is still running (`details.reason` `export-running`) | – | no |
| `transfer.describeExport` | What transfer.startExport would do with the same body, without starting it: per chosen collection whose export route names blockFields, those fields, the ones omitHiddenBlocks leaves the hidden blocks out of. An empty omittableBlockFields means transfer.startExport refuses omitHiddenBlocks for that choice; every validation refusal (400) of transfer.startExport answers here the same; the running-export limit (409) is not predicted | `body` | `result` | { content?: string[], media?: boolean, users?: boolean, locales?: string[], omitHiddenBlocks?: boolean } | { omittableBlockFields: object, … } | 400 nothing chosen, a collection, media or users no export pipeline reads, a locale the site does not have, or omitHiddenBlocks without a chosen collection whose export route names blockFields | – | no |
| `transfer.exportPart` | Part `part` (from 0, default 0) of the caller's finished export params.id as binary; the header x-kestrel-parts and the job's parts, size and sha256 tell how many parts there are and what the whole file must match | `params.id`, `identity`, `payload` | `result` | ?part: integer | – | 400 missing id or a malformed part; 403 the caller did not start the export (`details.reason` `creator`); 404 no such export, or no such part; 409 the export is not finished (`details.reason` `phase`, with `details.phase`) | – | no |
| `transfer.loadExportChunk:<arg>` | Load the chunk of an export the event of export pipeline <arg> names (data jobId, nonce, generation), claim it for this run, and write the export's creator to actor and the chunk's limit, offset and locale to query and payload, as a list request would carry them. Refuses any trigger but the pipeline's own events; ends the run at once with an empty answer, which any field grant covers, for an export that is gone, cancelled or finished, an event another one replaced or whose chunk is read, and a claim another run holds | `payload` | `actor`, `query`, `payload`, `result?` | { jobId?: string, nonce?: string, generation?: integer, … } | – (ends: {  }) | 403 not an event of this pipeline, a wrong nonce, the job of an import, or a chunk of another pipeline | – | no |
| `transfer.appendExport` | Add the items the read steps answered (a page, a list or one document), to the export whose chunk this run holds, with the file of every media item loaded through media@1, and move the export on to its next chunk; refuse it when keptFields leaves out a field the file would hold | `result` | – | – | – | 403 the account may not see every field of the area; 409 the run holds no chunk of an export | – | no |
| `transfer.loadEntry:<arg>` | Load the entry the event of import route <arg> names (data jobId, entry, pass, nonce, generation) into body, payload, query, params and files as a request would carry it, claim it for this run, and write the job's creator to actor, the job's mode and its report to transferJob and the ids to rewrite to remap. For a route that changes a stored account it writes the state the account must still be in to expectedAccountState, and leaves the account alone when the check noted none. Refuses any trigger but the route's own events; ends the run at once with an empty answer, which any field grant covers, for a job that is gone or cancelled, a settled entry, an event of the job for an earlier run of the entry, a claim another run holds, an entry left alone because of what is stored by now and a change to the importing account itself; the job's entries and report tell why | `payload` | `actor`, `transferJob`, `params`, `body`, `payload`, `query`, `files`, `remap`, `importedDocument?`, `removeUndeclared?`, `acceptsBroken?`, `expectedAccountState?`, `result?` | { jobId?: string, entry?: integer, pass?: string, nonce?: string, generation?: integer, … } | – (ends: {  }) | 403 not an event of this route, a wrong nonce, the job of an export, an entry the job does not have, or one not scheduled for this pass | – | no |
| `transfer.recordWrite` | Note on the entries of the document this import run has just written which version the write left (updatedAt of the result), so that the import does not take its own writes for somebody else's change; a further write of the same run is held to that version. deriveTransferPipelines puts it after every step that writes a document | `result`, `query` | `query` | – | – | 409 the run no longer holds its entry | – | yes |
| `transfer.recordAccount` | Note in which state this import run has just left the account of its entry (accountState), so that the import does not take its own writes for somebody else's change; a further write of the same run is held to that state. Marks every other entry of the job that stands for the same account, so that it is left out as same-account. deriveTransferPipelines puts it after every step that changes a stored account, in the same atomic group, so that the write of a run that lost its entry is rolled back | `accountState` | `expectedAccountState` | – | – | 409 the run no longer holds its entry | – | yes |
| `transfer.recordCheck:<arg>` | Record on the entry this check run holds what the check steps before it wrote, <arg>: importCheck (the verdict), foundRefs after references.remap, importLoss after content.planImport, importGaps after content.planComplete, accountState after authn.planImport, separated by commas; deriveTransferPipelines fills them in | `importCheck?` | – | – | – | 409 the run holds no entry of a check pass | – | no |

<!-- kestrel-docs:end -->

## Reasons

Three exported lists name the reasons a client may find, each with the situation it stands for. A value in two lists means
the same in both. A value is never renamed, a minor release may add some, and a client treats one it does not know as
`unknown`. A job or an entry keeps the value it was stored with.

**A refused request.** `TRANSFER_REQUEST_REASONS` lists the values of `details.reason`. A `TRANSIENT` failure of the storage
behind the module carries the storage reason there, which is none of these.

| Reason | Situation |
|---|---|
| `archive` | the archive cannot be read safely: it is broken or encrypted, or a member is missing, unlisted or unsafely named |
| `format` | the file or its manifest does not match the transfer format |
| `format-version` | the file has a version of the transfer format this site does not read |
| `invalid-entry` | an entry does not match the transfer format |
| `duplicate-id` | two entries of an area carry the same id or username |
| `checksum` | the bytes do not match their SHA-256 |
| `limit` | the file or its upload exceeds a limit, which `limit` names |
| `unsupported` | the file is neither a ZIP archive nor a JSON object |
| `phase` | the job is in a phase that does not allow the request; `phase` names it |
| `order` | the part is not the one the upload expects next; `expected` names it |
| `size` | the parts hold more bytes than the upload was opened with |
| `too-many-uploads` | the user has as many uploads open as the site allows at once |
| `export-running` | another export of the user is still running |
| `part-missing` | a stored part of the upload or of the finished export is gone from the blobstore, or not the size it was written with |
| `file-missing` | the staged file of a media item is gone from the blobstore, as after a restore of a backup, which leaves such files out |
| `creator` | only the user who created the job may do this |
| `stop` | the check found entries at which an import with conflictMode stop does not start; `count` says how many |
| `withheld-fields` | the account that started the export may not see every field of an area, and a file without them would look complete |
| `none-failed` | the job has no failed entry and no unlinked reference to try again |
| `omit-hidden-blocks` | no chosen collection has block fields that omitHiddenBlocks could apply to |
| `remove-hidden-blocks` | removeHiddenBlocks was asked for with a conflictMode that never writes over a stored document |
| `unknown` | the failure names no reason of this list |

**A limit.** `TRANSFER_LIMITS` lists the values of `details.limit` and of `failure.limit` of a job, each the config option
that was exceeded. `maxOpenUploads` comes with the reason `too-many-uploads`, the others with `limit`. A minor release
may add some.

| Limit | Situation |
|---|---|
| `maxArchiveBytes` | the upload is opened with more bytes than allowed |
| `maxParts` | the upload is sent in more parts than allowed |
| `maxUncompressedBytes` | the members of the archive inflate to more bytes than allowed |
| `maxEntries` | the archive has more members than allowed |
| `maxImportEntries` | the file holds more entries than allowed |
| `maxEntryBytes` | an entry, a line or the manifest is longer than allowed |
| `maxJsonBytes` | a file in the JSON shape is larger than allowed |
| `maxOpenUploads` | the user has as many uploads open as allowed |

**A failed job.** `TRANSFER_JOB_REASONS` lists the values of `failure.reason` and of `reason` in `transfer.failed`. `cause` of
a failure is the `details.reason` of the run that could not read an area, for example a storage reason.

| Reason | Situation |
|---|---|
| `archive` | the archive cannot be read safely: it is broken or encrypted, or a member is missing, unlisted or unsafely named |
| `format` | the file or its manifest does not match the transfer format |
| `format-version` | the file has a version of the transfer format this site does not read |
| `invalid-entry` | an entry does not match the transfer format |
| `duplicate-id` | two entries of an area carry the same id or username |
| `checksum` | the bytes do not match their SHA-256 |
| `limit` | the file or its upload exceeds a limit, which `limit` names |
| `unsupported` | the file is neither a ZIP archive nor a JSON object |
| `file-missing` | the staged file of a media item is gone from the blobstore, as after a restore of a backup, which leaves such files out |
| `model` | a collection of the export is not in the content model |
| `route` | the export pipeline of an area is not configured any more |
| `plan` | the stored export does not say what it reads |
| `not-a-reference` | a ref field holds a value that is not an id, which no import would take |
| `media-file-missing` | a media item is stored, and the store has lost its file, so an export would lack it |
| `read` | an area of the export could not be read; `cause` holds the reason a failed run gave |
| `forbidden` | the user who started the export has no right to read an area |
| `withheld-fields` | the account that started the export may not see every field of an area, and a file without them would look complete |
| `unauthenticated` | the user who started the export could not be identified when an area was read |
| `kept-changing` | entries of an area were created, changed or deleted during every read of it, so no file was made |
| `attempts` | the work was started `maxAttempts` times without success, and no cause was recorded |
| `expired` | the export was still running when its time was over |
| `unknown` | the failure names no reason of this list |

**An entry of the report.** `TRANSFER_ENTRY_REASONS` lists the values of `reason`, of `overwrite.reason` and of the `reason` of
a note, those the check steps of the other modules give included. A step of a project can add its own. `failure.reason` is
the `details.reason` of the step that failed or, when no run left a cause, `no-outcome`, `links-no-outcome` or `attempts`
of this list.

| Reason | Situation |
|---|---|
| `missing-target` | a ref field points at something neither the file nor the site holds |
| `required-cycle` | entries refer to each other in required fields, so none of them can be written first |
| `path-duplicate` | another entry of the file gets the same public path |
| `no-route` | the site has no import pipeline that writes entries of this kind |
| `references-not-rewritten` | the entry needs new ids, and the import pipeline of its collection does not rewrite references |
| `check-failed` | the check of the entry failed; `failure` says at which step and why |
| `no-outcome` | the entry was started and no outcome of the run was recorded |
| `links-no-outcome` | the entry was written, and whether its cut references were filled in is not known, since no outcome of that run was recorded |
| `attempts` | the work was started `maxAttempts` times without success, and no cause was recorded |
| `invalid` | the check found the entry invalid and named no reason |
| `conflict` | the entry collides with a stored one, and the check named no reason |
| `changed` | the site holds the entry with other content, and the import does not write over it |
| `changed-since-check` | somebody changed or deleted the stored document or account after the check, so the import leaves it alone; check the file again to compare it with what is stored now |
| `version-not-noted` | the check noted no version of the stored document or no state of the stored account, so nobody can tell whether it was changed since, and the import leaves it alone; check the file again to compare it with what is stored now |
| `same-account` | another entry of the file stands for the same stored account, and the import has already changed the account with that one; keep one entry per account in the file and check it again |
| `not-checked` | the check pass has no result for the entry |
| `broken-reference` | a link or media id in the entry points at nothing, and includeBroken is off |
| `hidden-blocks` | the stored document has hidden blocks the file lacks, and removeHiddenBlocks is off |
| `undeclared-content` | the stored document has parts the site no longer declares, which the write would delete, and removeUndeclared is off |
| `undeclared-in-file` | the entry has parts in the file that the site does not declare, and removeUndeclared, which imports it without them, is off |
| `incomplete` | a required field of live content is empty: the entry is left out or, with a note, written offline |
| `parent-not-imported` | the document or media item the entry belongs to is not stored |
| `own-account` | the entry is the account that runs the import, which an import never changes |
| `invalid-entry` | an entry does not match the transfer format |
| `not-a-reference` | a ref field holds a value that is not an id, which no import would take |
| `media-file-missing` | a media item is stored, and the store has lost its file, so an export would lack it |
| `stopped` | an import with conflictMode stop ended at an earlier failed entry |
| `relink-not-run` | the job was cancelled before the references cut from the entry were filled in |
| `target-not-imported` | the entry is written without a reference, because the import did not write the entry it refers to |
| `exists-possibly-written-by-this-job` | an entry with this id is stored, and an earlier run of this job may have written it |
| `written-before-lost-outcome` | an earlier run of this job wrote the entry, and its outcome was lost |
| `text-kept` | a note, and the reason of an entry of which no text was written: the media item holds another text in this language, so the text of the file was left out |
| `framing-kept` | a note, and the reason of the entry of a framing that was not written: the media item holds another focus or other crops, so those of the file were left out |
| `state-not-kept` | a note: the workflow state of the file was not kept |
| `corrected` | a note: a value of the file was stored in a corrected form |
| `corrected-more` | a note: more values of the entry were stored in a corrected form than the 50 named one by one; it gives the number of all and that of each change, and the values are in the file as sent and in the entry as stored |
| `differs` | the site holds the entry with other content |
| `unique` | another stored entry holds a value that must be unique |
| `exists` | a media item with this id is stored with other bytes or in another place |
| `location` | another file with this name is stored in the folder |
| `same-file` | the same file is stored in this folder under another id |
| `username` | another account has this username |
| `path` | the public path of the entry is taken or reserved |
| `unknown` | the failure names no reason of this list |

## Blob areas

`blobAreas(config)` names the parts of the blob store the module writes, each with what its files are to a backup. A
host collects them in `blobAreas` of its `ops` hook, so `kestrel backup`, `restore` and `update` know them without an
entry in `kestrel.environments.json`. It reads only the settings that place files,
so it also answers for a configuration that lacks a value only the server has.

| Prefix | Role | Files |
|---|---|---|
| `prefix` | `transient` | the parts of uploads and exports and the staged media files; a backup leaves them out, and an import whose files are gone ends as `failed` with reason `file-missing` |
