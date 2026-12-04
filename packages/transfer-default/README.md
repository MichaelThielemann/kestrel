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

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-transfer-default` – module `transfer/default`: provides no contract; requires `persistence@1`, `blobstore@1`.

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

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `transfer.createUpload` | Open an upload of a transfer file for the caller: its total size in bytes and its SHA-256; the parts follow with transfer.uploadPart | `identity`, `body` | `result` | { size: integer, sha256: string } | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, … } | 400 missing or malformed size or sha256; 409 the caller has maxOpenUploads uploads open; 413 the size exceeds maxArchiveBytes | – | no |
| `transfer.uploadPart` | Append part number `part` (from 0, in order, one file per part) to the caller's upload params.id; the part that completes the declared size checks the whole file against its SHA-256 | `params.id`, `identity`, `payload`, `files` | `result` | { part: string } | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, … } | 400 missing id or part, not exactly one file, an empty part, or a file that fails its SHA-256 (the upload is then failed); 404 no upload params.id of the caller; 409 a part out of order, or an upload that takes no more parts; 413 the part goes past the declared size | – | no |
| `transfer.stage` | Read the caller's complete upload params.id as a transfer file (ZIP archive or JSON) with every safety check of the format and stage one entry per document locale, media item, framing and user; a refused file fails the job and names the reason | `params.id`, `identity` | `result` | – | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, … } | 400 the file is refused: details.reason names why (archive, format, format-version, invalid-entry, duplicate-id, checksum, limit); 404 no upload params.id of the caller; 409 the upload is not complete or is staged already; 415 the file is neither a ZIP archive nor JSON | – | no |
| `transfer.job` | A transfer job: its phase, sizes, the manifest of a staged file and its counts per area, or why it failed | `params.id` | `result` | – | { id: string, phase: "uploading" \| "uploaded" \| "staging" \| "staged" \| "failed", size: integer, received: integer, parts: integer, createdAt: integer, expiresAt: integer, failure: object \| null, manifest: object \| null, counts: object \| null, … } | 400 missing id; 404 no such job | – | no |
| `transfer.sweep` | Remove uploads older than uploadTtlSeconds and staged jobs older than jobRetentionDays, with their parts and staged files; at most 100 per run | – | `result` | – | { removed: integer, … } | – | – | no |

<!-- kestrel-docs:end -->
