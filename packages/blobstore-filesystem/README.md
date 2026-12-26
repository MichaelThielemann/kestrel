# blobstore/filesystem
`blobstore@1` on a local directory: key `a/b.png` becomes `<root>/a/b.png`, nothing else. The
store keeps bytes only – the `contentType` hint of `put` is ignored, the module owning an object
knows its type (media from its row, images from the variant row, delivery from the extension).
Keys must be relative, without `.`/`..` segments, and must not end in `.meta.json` or
`.kestrel-tmp`: files with either suffix are ignored by `list` and cannot be written. Config:
`{ root: "./data/blobs" }`.
`privatePrefixes` (default none) names key prefixes, such as `replica/`, `backup/` and `transfer/`, whose files are
created for their owner only (`0600`; `0660` where the directory lets the group write, and a replaced file keeps its
group permissions). A directory the store newly creates at or below a prefix gets `0700` (`0770` where the directory
above lets the group write). Name what holds the database or accounts, never what a web server serves. A key starts with
a prefix as `list` matches it, so end it with `/`. Existing files and directories and every directory outside the
prefixes stay as they are, `move` keeps the permissions of the file, and Windows has no such permissions.

`remove` and `move` delete the directories they leave empty, except the root and the directories directly below it. The
owner and the permissions you set on one of those, such as `<root>/media`, therefore stay when its last file goes. A
directory further down goes, and the next one of that name gets the permissions of a new directory.

`list(prefix)` visits only the directories that can hold keys with that prefix: the
directory part of the prefix, and below it the entries whose name starts with the last, possibly partial, segment.

For local development and tests; on ephemeral disks use `blobstore-s3`.

`put` replaces a file atomically: it writes the bytes to a temporary file in the same directory
(`.<24 hex digits>.kestrel-tmp`, whose length does not depend on the key) and renames it onto the
key, which is atomic within one file system. A reader – this store's `get`, or a web server serving the directory directly – always sees the
old file or the new one, never a partially written one. A crash between the write and the rename
can leave a temporary file behind; it is never listed or read, and its name is unguessable.

## Errors

An error of the file system answers `Err(TRANSIENT)` with the message `blobstore/filesystem: could not write the file:
<reason>`, the [reason](../../docs/contracts.md#storage-reasons) in `details.reason`, and the key and the original error in
the `cause` chain, for the log. `retryable` is `true` for `EBUSY`, `EMFILE`, `ENFILE` and `EAGAIN` and `false` for a cause that stays until
somebody removes it, such as a folder without write permission (`EACCES`), a full disk (`ENOSPC`) or an exhausted quota
(`EDQUOT`), also when it keeps the folder of a new file from being created. A key with a name or a path longer than the file
system allows fails a `put` with `storage-name-too-long`; `get` answers `Ok(null)` and `remove` `Ok` for it, since no file
can be there. `move` from a missing key answers `NOT_FOUND`.
A key that leaves the root and a bug in the module throw.
Calls that run at the same time do not fail each other: `list` leaves out a file that vanishes while it reads, and `put`
and `move` create the folder a second time when another call removed it as empty.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-blobstore-filesystem` – module `blobstore/filesystem`: provides `blobstore@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `root` | string | yes | – |
| `privatePrefixes` | array | no | `[]` |

<!-- kestrel-docs:end -->
