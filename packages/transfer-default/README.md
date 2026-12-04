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
and per collection its kind, locales, fields and count; in the archive shape also the SHA-256 and size of every
member. A document is `{ id, locales: { "<locale>": { <fields> } } }` (a single type has no `id`); a media item
is `{ id, file, filename, folder, contentType, checksum, provenance, locales, framing? }`, where `framing` holds
`{ focus, crops }` as `images-default` stores it; a user is `{ id, username, roles, active }` and never carries a
password, hash, secret, session or token. Every id and every `ref` value is a lower-case UUID, and every object
admits only the members named here.

**Uploads in parts.** `transfer.createUpload` opens an upload with its size and SHA-256;
`transfer.uploadPart` appends one file per part, in order, each within the server's body limit; the part that
completes the size checks the SHA-256. `transfer.stage` then reads the file and stages one entry per document
locale, media item, framing and user. Parts and staged media files live in `blobstore@1` under `prefix`, which
must not be served publicly; jobs and entries are rows of `transfer_jobs` and `transfer_entries`.
`transfer.sweep` removes what has expired.

**Archive safety.** No member name is ever used as a path: members are read by position into rows and blobs
under generated keys. Staging refuses absolute names, `.`, `..` and empty segments, backslashes, drive letters,
control characters, names that are not UTF-8 or not NFC, duplicate names (letter case ignored), members the
manifest does not list, symbolic links, encryption, methods other than stored and deflate, ZIP64 records,
members that overlap, a local header that disagrees with the central directory, a member that inflates past its
declared size or a ratio of 100, JSON nested deeper than 64 levels, and the keys `__proto__`, `constructor` and
`prototype`. Sizes are counted while inflating. A refused file fails the job; `details.reason` names why
(`archive`, `format`, `format-version`, `invalid-entry`, `duplicate-id`, `checksum`, `limit`, `unsupported`).

**The job's mode in a run.** `transfer.loadEntry` writes `transferJob` (from
`@michaelthielemann/kestrel-contracts/transferContext`) next to `actor`: the job's mode (`migration` or `import`)
and `report`, through which a step of the import pipeline adds a line to the report of the entry it writes,
for example `workflow.guard` naming a workflow state it did not keep. Lines count only from the run that settles
the entry; a failed run's lines are dropped. `transfer.report` lists them per entry under `notes`.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-transfer-default` – module `transfer/default`: provides no contract; requires `persistence@1`, `blobstore@1`, `events@1`; optional `content@1`, `media@1`.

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
| `routes` | array | no | `[]` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `transfer.createUpload` | Open an upload of a transfer file for the caller: its total size in bytes and its SHA-256; the parts follow with transfer.uploadPart | `identity`, `body` | `result` | { size: integer, sha256: string } | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, wave: integer \| null, summary: object \| null, finishedAt: integer \| null, progress?: object, notChecked: object[], … } | 400 missing or malformed size or sha256; 409 the caller has maxOpenUploads uploads open; 413 the size exceeds maxArchiveBytes | – | no |
| `transfer.uploadPart` | Append part number `part` (from 0, in order, one file per part) to the caller's upload params.id; the part that completes the declared size checks the whole file against its SHA-256 | `params.id`, `identity`, `payload`, `files` | `result` | { part: string } | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, wave: integer \| null, summary: object \| null, finishedAt: integer \| null, progress?: object, notChecked: object[], … } | 400 missing id or part, not exactly one file, an empty part, or a file that fails its SHA-256 (the upload is then failed); 404 no upload params.id of the caller; 409 a part out of order, or an upload that takes no more parts; 413 the part goes past the declared size | – | no |
| `transfer.stage` | Read the caller's complete upload params.id as a transfer file (ZIP archive or JSON) with every safety check of the format and stage one entry per document locale, media item, framing and user; a refused file fails the job and names the reason | `params.id`, `identity` | `result` | – | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, wave: integer \| null, summary: object \| null, finishedAt: integer \| null, progress?: object, notChecked: object[], … } | 400 the file is refused: details.reason names why (archive, format, format-version, invalid-entry, duplicate-id, checksum, limit); 404 no upload params.id of the caller; 409 the upload is not complete or is staged already; 415 the file is neither a ZIP archive nor JSON | – | no |
| `transfer.job` | A transfer job: its phase, sizes, the manifest of a staged file and its counts per area, or why it failed | `params.id` | `result` | – | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, wave: integer \| null, summary: object \| null, finishedAt: integer \| null, progress?: object, notChecked: object[], … } | 400 missing id; 404 no such job | – | no |
| `transfer.sweep` | Remove uploads older than uploadTtlSeconds and staged, checked, finished or cancelled jobs older than jobRetentionDays, with their parts, entries and staged files; at most 100 per run | – | `result` | – | { removed: integer, … } | – | – | no |
| `transfer.check` | Start the check pass of the caller's staged (or already checked) job params.id: mode migration keeps the file's ids, import gives new ones. Every entry runs its check pipeline once, as the caller, and writes nothing; transfer.advance raises the entries | `params.id`, `identity`, `body` | `result` | { mode: "migration" \| "import" } | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, wave: integer \| null, summary: object \| null, finishedAt: integer \| null, progress?: object, notChecked: object[], … } | 400 missing id or mode; 404 no job params.id of the caller; 409 the job is neither staged nor checked | – | no |
| `transfer.confirm` | Start the import of the checked job params.id; only the user who created the job may. conflictMode skip (default) leaves changed and conflicting entries alone, overwrite writes over them, stop refuses to start while the check found any; includeBroken imports entries whose links or media ids point at nothing | `params.id`, `identity`, `body` | `result` | { conflictMode?: "skip" \| "overwrite" \| "stop", includeBroken?: boolean } | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, wave: integer \| null, summary: object \| null, finishedAt: integer \| null, progress?: object, notChecked: object[], … } | 400 missing id, or an invalid conflictMode or includeBroken; 403 the caller did not create the job (`details.reason` `creator`); 404 no such job; 409 the job is not checked, or stop mode and the check found conflicting, changed or invalid entries (`details.reason` `stop`) | – | no |
| `transfer.cancel` | Cancel the job params.id in its check pass or import: no further entry runs; what was written stays | `params.id` | `result` | – | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, wave: integer \| null, summary: object \| null, finishedAt: integer \| null, progress?: object, notChecked: object[], … } | 400 missing id; 404 no such job; 409 the job is past cancelling | – | no |
| `transfer.retry` | Schedule the failed entries of the finished job params.id again; only the user who created the job may | `params.id`, `identity` | `result` | – | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed" \| "checking" \| "checked" \| "importing" \| "relinking" \| "finished" \| "cancelled", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, mode: "migration" \| "import" \| null, conflictMode: "skip" \| "overwrite" \| "stop" \| null, includeBroken: boolean, wave: integer \| null, summary: object \| null, finishedAt: integer \| null, progress?: object, notChecked: object[], … } | 400 missing id; 403 the caller did not create the job (`details.reason` `creator`); 404 no such job; 409 the job is not finished or has no failed entries | – | no |
| `transfer.report` | One page of the report of job params.id, in entry order: per entry its area, ids, a label, the check verdict, the outcome and why, the passes it ran, its attempts and the failure | `params.id`, `query` | `result` | ?limit: integer, offset: integer, outcome: string | { items: object[], total: integer, … } | 400 missing id, or an invalid limit or offset; 404 no such job | – | no |
| `transfer.advance` | Move every running job on: release entries whose run reported nothing for stuckAfterSeconds, raise up to raiseBatch entries of the current pass and wave through events@1, complete the check pass, plan the import, start the relink pass and finish jobs | – | `result` | – | { jobs: integer, … } | – | – | no |
| `transfer.loadEntry:<arg>` | Load the entry the event of import route <arg> names (data jobId, entry, pass, nonce, generation) into body, payload, query, params and files as a request would carry it, claim it for this run, and write the job's creator to actor, the job's mode and its report to transferJob and the ids to rewrite to remap. Refuses any trigger but the route's own events; ends the run at once (skipped) for a cancelled job, a settled entry, a claim another run holds and a change to the importing account itself | `payload` | `actor`, `transferJob`, `params`, `body`, `payload`, `query`, `files`, `remap`, `result?` | { jobId?: string, entry?: integer, pass?: string, nonce?: string, generation?: integer, … } | – (ends: { skipped: string, … }) | 403 not an event of this route, an unknown job or entry, a wrong nonce, or an entry not scheduled for this pass | – | no |
| `transfer.recordCheck` | Record the verdict of the check steps (importCheck) and the references found (foundRefs) on the entry this check run holds | `importCheck?`, `foundRefs?` | – | – | – | 409 the run holds no entry of a check pass | – | no |

<!-- kestrel-docs:end -->
