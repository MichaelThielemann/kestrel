# Upgrade fixtures

`fixtures/upgrade/<version>/` holds the data of a real instance of a published release: the SQLite
database, the blob tree and the replica (snapshot plus write-ahead-log segments). Tests use it to boot
newer code against the storage formats an older release wrote, without network access.

The content is invented. Nothing in it comes from a real site; the users are `admin` / `kestrel-demo`
and `fixture-editor` / `fixture-editor-pw`.

## What `5.8.1/` contains

| Path | Content |
|---|---|
| `kestrel.db` | the database, checkpointed into one file (no `-wal` or `-shm` next to it) |
| `blobs/media/…` | originals under `media/<folder>/<filename>`: nested folders, the same filename in two folders, one PDF, one SVG, one item whose original is missing |
| `blobs/media-variants/<id>/<size>.<ext>` | variants in three sizes, one of them in the original format; one medium has two extra rows for the same size |
| `blobs/site/…` | the static export: pages in two languages, `llms.txt`, `llms-full.txt`, `redirects.json` |
| `blobs/site/media/<folder>/<filename>[.<size>.<ext>]` | the media copies the export writes for every `/media/<id>/file` and `/media/<id>/variants/<size>.<ext>` reference in a page: both `photo.png` files side by side, a nested folder, a PDF, an SVG, webp variants, one in the original format, and a variant whose original is gone |
| `blobs/backups/kestrel.db[.<time>]` | what `backup-blobstore` writes: the database and two timestamped versions of it |
| `blobs/replica/gen/<generation>/…` | one snapshot and three segments spread over two log lineages; restoring them reproduces `kestrel.db` row for row |
| `manifest.json` | the pinned package versions, the ids of the special cases, the image sizes and trigger setup the instance booted with (`config`), the row count of every collection and the list of blobs |

Pages, revisions (one of them labelled) and the reference index point at media; there are two users,
three audit entries, a redirect rule set, settings in two languages and a link index entry.

## What `6.0.1/` contains

| Path | Content |
|---|---|
| `kestrel.db` | the database, checkpointed into one file (no `-wal` or `-shm` next to it); `kestrel_storage_versions` records `media/default` and `images/default` at the 6.0.0 storage shape |
| `blobs/media/<id>/<name>` | originals in the id-key layout: items in nested folders, the same filename in two folders, one PDF, one SVG (sanitised on upload), one item whose original is missing |
| `blobs/media-variants/<id>/<size>.<ext>` | variants in three sizes, one of them in the original format; one row per slot (`<id>/<size>`) |
| `blobs/site/media/<id>/<name>` | the public copy of every original, written by `media-default` with `publicCopy`, including the one whose original is missing |
| `blobs/site/media/<id>/variants/<size>.<ext>` | the public copy of every variant, written by `images-default` with `publicCopy` |
| `blobs/site/…` | the static export: pages in two languages, a child page (`about/geschichte/`), `llms.txt`, `llms-full.txt`, `sitemap.xml`, `robots.txt`, `redirects.json` |
| `blobs/backups/kestrel.db[.<time>]` | what `backup-blobstore` writes: the database and one timestamped version of it |
| `blobs/replica/gen/<generation>/…` | one sealed generation: a snapshot and two segments; restoring them reproduces `kestrel.db` row for row; `sealed.json` names no `kestrelVersion` |
| `manifest.json` | as for `5.8.1/`, plus the public `path` of every medium; there are no duplicated variant rows (`duplicatedVariant` is absent) |

Pages reference media by their public URLs (`/media/<id>/<name>`, `/media/<id>/variants/<size>.<ext>`) and
through the `hero` reference; the pages, the revisions (one of them labelled), the reference index, the users,
the audit entries, the redirect rules, the settings and the link index are filled as for `5.8.1/`. No page links
the original that is missing; one links a variant of it.

## What `6.1.0/` contains

The instance boots with options and modules beyond its `examples/minimal`; `manifest.json` lists them under
`config.modules`.

| Path | Content |
|---|---|
| `kestrel.db` | the database, checkpointed into one file (no `-wal` or `-shm` next to it); `kestrel_storage_versions` records `media/default` and `images/default` at the 6.0.0 storage shape. Beyond the content of `5.8.1/`: password hashes in the `scrypt2` format (`authn-multi` `hashFormat`) and the open session's `lastSeenAt` (`idleTimeoutSeconds`); one applied `recovery` in `authn_recoveries` and in `mfa_recoveries`, with the empty factor row it leaves in `mfa_factors`, and the editor's confirmed factor with one known device, a wrong code from it and a past lock of the known devices' path (`knownFailures`, `knownLocks`); a page moved from `/umzug` to `/umgezogen` whose old files the blobstore refused to remove, so its `delivery_publish_status` row keeps them in `pendingRemoval`; an alt text with its origin in `media_items.textOrigin`; a hidden block in the stored body of `about`; `news` under the `default` workflow with its `workflow_history` (one transition run by a planned schedule, recorded with the author `schedule` in the revisions) and two pending `workflow_schedules`; in `transfer_jobs` and `transfer_entries` a finished export of pages, news, media and users without hidden blocks, and a finished migration of that file onto the same site, which skipped the page whose stored hidden blocks the file lacks |
| `blobs/media/<id>/<name>` | originals in the id-key layout: items in nested folders, the same filename in two folders, one PDF, one SVG (sanitised on upload), one item whose original is missing |
| `blobs/media-variants/<id>/<size>.<ext>` | variants in three sizes, one of them in the original format; one row per slot (`<id>/<size>`) |
| `blobs/site/media/<id>/<name>` | the public copy of every original, written by `media-default` with `publicCopy`, including the one whose original is missing |
| `blobs/site/media/<id>/variants/<size>.<ext>` | the public copy of every variant, written by `images-default` with `publicCopy` |
| `blobs/site/…` | the static export: pages in two languages, a child page (`about/geschichte/`), `llms.txt`, `llms-full.txt`, `sitemap.xml`, `robots.txt`, `redirects.json`, and a gzip copy (`.gz`) of every rendered page, `llms.txt`, `llms-full.txt`, `sitemap.xml` and `robots.txt` (`delivery-static` `precompress`); the rendered pages leave the hidden block out; `umzug/` holds the files the moved page left |
| `blobs/transfer/…` | the part of the finished export and the media files the migration staged |
| `blobs/backups/kestrel.db[-sha256][.<time>]` | what `backup-blobstore` writes: the database, one timestamped version, and the SHA-256 checksum of each |
| `blobs/replica/gen/<generation>/…` | one sealed generation: a snapshot and two segments, each with a `.sha256` checksum next to it; restoring them reproduces `kestrel.db` row for row; `sealed.json` names the `kestrelVersion` |
| `manifest.json` | as for `5.8.1/`, plus the public `path` of every medium the ids of the news (`news`), of both transfer jobs (`transfer`) and of the moved page (`movedPage`); there are no duplicated variant rows (`duplicatedVariant` is absent) |

Pages reference media by their public URLs (`/media/<id>/<name>`, `/media/<id>/variants/<size>.<ext>`) and
through the `hero` reference; the pages, the revisions (one of them labelled), the reference index, the users,
the audit entries, the redirect rules, the settings and the link index are filled as for `5.8.1/`. No page links
the original that is missing; one links a variant of it.

## Regenerate

```
node scripts/seed-upgrade-fixture.mjs [--version <x.y.z>] [--out <dir>] [--keep-work]
```

`--version` picks the release; it defaults to `5.8.1`, and the output directory defaults to
`fixtures/upgrade/<version>`. The generator holds one seed per release it knows (`VERSIONS` in the script),
because each release fills the instance through the API of its own `examples/minimal`; an unknown version is
refused before anything is installed.

The generator needs network access, `git` with the tag `v<version>` and Node 22.18 or later. It

1. takes the reference instance (`examples/minimal`) from the release tag,
2. installs every `@michaelthielemann/kestrel*` package of it, plus `kestrel-backup-blobstore`, from the npm
   registry, pinned to exactly the release version, and refuses to continue if the install resolves anything else,
3. boots it in-process with three image sizes, fills it through its own pipelines and writes the special cases directly
   (page bodies reference media by URL; in 5.8.1 the export copies them, from 6.0.1 on `media-default` and `images-default`
   write the public copies and the seed waits for the background export to settle; for 6.1.0 it also installs
   `kestrel-transfer-default` and `kestrel-mfa-totp`, derives the transfer pipelines from the instance's own save and read
   pipelines and runs an export and a migration through them),
4. replicates in several steps, stops the instance, backs the database up (twice for `5.8.1`, once from `6.0.1` on) and copies `data/` to the
   output directory.

Ids, blob paths and timestamps are new on every run, so two runs are not byte-identical; the shape of
the manifest, the special cases it names and the row counts are stable. `sharp` and `zod` are not pinned by kestrel; their resolved versions are recorded
in the manifest.

### A fixture for a new release

`scripts/upgradeFromFixtures.test.ts` and `scripts/blobKeyTemplates.test.ts` run on the fixtures named in
`FIXTURE_VERSIONS` (`scripts/upgradeFixtureCopy.ts`): the last release of the previous major, the release the CI job
`ops-published-runtime` installs as the previous release (`scripts/ops-published-runtime.mjs` reads its version from its
`manifest.json`, `6.0.1/`) and the last published release of the current one. Once a release is on the npm
registry:

1. add a seed for it to `SEEDS` in `scripts/seed-upgrade-fixture.mjs`, written against the `examples/minimal` of its
   tag (start from the seed of the release before it),
2. run `node scripts/seed-upgrade-fixture.mjs --version <x.y.z>`,
3. add its expectations to `scripts/upgradeFixture.test.ts`, replace the release it supersedes in
   `FIXTURE_VERSIONS` and remove that fixture directory, unless it is the last release of the previous major or the
   previous release of `ops-published-runtime`,
4. run the tests.

## Booting it on its own release

`scripts/upgradeFixtureRelease.test.ts` boots 5.8.1 on a copy of the `5.8.1/` data,
before and after `kestrel upgrade migrate --plan` read it, and checks that it signs in, serves a medium
and lists the pages. It needs that release installed and is skipped otherwise. Point it at the project
directory `--keep-work` leaves for 5.8.1 (`<work>/project`), or at any copy of the tag's `examples/minimal` with
the release's packages installed; the test itself reads no network:

```
KESTREL_UPGRADE_RELEASE_PROJECT=<work>/project pnpm vitest run scripts/upgradeFixtureRelease.test.ts
```

## Reading it in a test

`scripts/upgradeFixtureCopy.ts` copies a fixture, runs the `kestrel upgrade` commands in-process and boots the
reference instance of this release on the copy. Boot a fixture with the configuration recorded in `manifest.json` under `config`: the three image
sizes (`config.images.sizes`, the same specs `images_variants.spec` holds) replace the default sizes of
`images-default`, and only the event triggers are registered: no HTTP triggers and no cron triggers (`config.httpTriggers`,
`config.triggers`). A cron run would change the data of the copy, for example by expiring the admin session. With the default sizes
every `thumb` and `small` variant counts as outdated and every `wide` variant as an orphaned size. The options under `config.modules` are laid over the
reference configuration of the modules the reference instance runs, for example `precompress` of `delivery-static`;
`recovery`, which applies once at a start, is left out, so the boot signs the admin in with the stored hash.

Open a copy of `kestrel.db`, never the file itself: SQLite creates `-wal` and `-shm` next to a
database in write-ahead-log mode even for a read-only connection, and a stray file there fails the
integrity test. The blob tree is read-only for every consumer. `.gitattributes` keeps git from converting line endings in
the fixture, so every checksum holds on every platform.
