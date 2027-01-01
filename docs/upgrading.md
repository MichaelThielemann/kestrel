# Upgrading kestrel

`kestrel upgrade` finds the breaks of the next major a project meets, previews a fix for the ones it
can edit mechanically, asks about the ones only a person can decide, reads a database copy for the
checks only stored data can answer, and converts the stored media of a copy to the current storage
shape. It never installs, commits, pushes or reaches the network on its own. The command belongs to
`@michaelthielemann/kestrel-cli`; the engine behind it is the library
`@michaelthielemann/kestrel-upgrade`.

Each major's CLI upgrades from the major before it, one major after the other. The 7.x CLI upgrades a
6.x project; on a project below 6 (the installed `@michaelthielemann/kestrel`, or the range its
`package.json` declares when nothing is installed, or `--from`) `check`, `fix`, `data` and `migrate`
stop with exit code `2` and name the command to run first.

## Coming from 5.x

Version 6 of the CLI runs the rules for the upgrade from 5.8 to 6.0; this version does not have them.
Upgrade a 5.x project to 6.x first, with `npx @michaelthielemann/kestrel-cli@6 upgrade`:

```
npx -y @michaelthielemann/kestrel-cli@6 upgrade check
```

The guide for that step, with a section for every rule of version 6, is
[`docs/upgrading.md` at the `v6.1.0` tag](https://github.com/MichaelThielemann/kestrel/blob/v6.1.0/docs/upgrading.md).
The 6.x CLI links each finding to a section of this page on `main`; the link of a rule this version no
longer has leads here, and the guide at `v6.1.0` describes that rule.

A deployed environment that `@michaelthielemann/kestrel-ops` manages also finishes that update with the
6.x CLI: run `kestrel update cleanup` for an update from before 6 before the switch to 7, since ops 7 no
longer reads a running release below 6. Then follow the steps below from 6.x;
[6.x → 7.0](#6x--70) lists what changes in 7.0.

<a id="authz-anonymous-read-only"></a>
<a id="authz-field-grant-unknown"></a>
<a id="authz-media-list"></a>
<a id="boot-dependency-cycle"></a>
<a id="data-media-layout"></a>
<a id="delivery-export-llms"></a>
<a id="delivery-index-triggers"></a>
<a id="delivery-robots-policy"></a>
<a id="delivery-site-url"></a>
<a id="deps-zod-range"></a>
<a id="events-images-variants-changed"></a>
<a id="imports-contract-helpers"></a>
<a id="imports-redirects-impl"></a>
<a id="imports-removed-export"></a>
<a id="modules-delivery-media"></a>
<a id="modules-event-bus"></a>
<a id="modules-event-delivery"></a>
<a id="modules-images-media-option"></a>
<a id="modules-images-render-timeout"></a>
<a id="pipelines-field-step"></a>
<a id="pipelines-images-plan"></a>
<a id="pipelines-media-serve"></a>
<a id="pipelines-optional-read-order"></a>
<a id="pipelines-require-role"></a>
<a id="pipelines-unwritten-optional-read"></a>
<a id="pipelines-verified-user"></a>
<a id="redirects-requires-persistence"></a>
<a id="responses-anonymous-fields"></a>
<a id="responses-binary-cache-control"></a>
<a id="responses-breaking-step-shapes"></a>
<a id="responses-delivery-members"></a>
<a id="responses-thrown-error-text"></a>
<a id="runtime-anonymous-media-list"></a>
<a id="runtime-authz-anonymous-floor"></a>
<a id="runtime-bus-handler-throws"></a>
<a id="runtime-restore-freshness"></a>
<a id="runtime-single-process"></a>
<a id="runtime-sort-field-grant"></a>
<a id="site-path-wiring"></a>
<a id="steps-output-fold"></a>
<a id="steps-removed"></a>
<a id="steps-terminal-output"></a>
<a id="steps-undeclared-output"></a>
<a id="steps-undeclared-required"></a>
<a id="tests-run-pipeline-validates"></a>
<a id="types-breaking-signatures"></a>
<a id="updating-within-6x"></a>
<a id="zod-object-default"></a>
<a id="zod-record-key"></a>

## 1. See what breaks

With the 6.x packages still installed:

```
npx -y @michaelthielemann/kestrel-cli@7 upgrade check --from <the 6.x version the project runs>
```

(`pnpm dlx @michaelthielemann/kestrel-cli@7 upgrade check` is the same.) The runner fetches the new
CLI without installing it; it runs the package's `kestrel-cli` binary, never the project's own
`kestrel`, which would start the server instead. Once `fix --write` has bumped
`@michaelthielemann/kestrel-cli` and the install is done, `kestrel upgrade …` runs the local copy.

At this point the tool sees the **source tier** only — it reads `kestrel.config.ts`, every pipeline
file, every local module file and `package.json` as text, without importing the new packages.
Every finding the tool did not name explicitly but the checker underneath still catches shows up as
`boot/<code>`, so a break nobody wrote a rule for is still listed.

## 2. Bump and install

`kestrel` and `kestrel upgrade` run on Node 22.18 or newer in the 22 line and on Node 24.11 or newer. Update Node first, also
in CI and in the image of the app when it starts with `kestrel start`; Node 23 and 24.0 to 24.10 are not supported.

```
npx -y @michaelthielemann/kestrel-cli@7 upgrade fix --write --from <the 6.x version the project runs>
pnpm install
```

`fix --write` bumps every `@michaelthielemann/kestrel*` range to the new major and adds
`@michaelthielemann/kestrel-cli` (see [`deps/kestrel-range`](#deps-kestrel-range)); it rewrites
scripts that call removed binaries ([`scripts/kestrel-binaries`](#scripts-kestrel-binaries)) and moves
a `.describe()` that an object method such as `.strict()`, or `.or()`, follows
([`zod/describe-order`](#zod-describe-order)).

`fix` without `--write` only previews: it shows a unified diff of every file it would change and
never touches the project. `--write` on a terminal shows the same diff per file and asks `y` (write
it), `n` (skip it) or `d` (show the diff again), in any letter case, and asks again on any other
answer; without a terminal it needs `--yes` or is refused (exit 2) rather than write silently. It refuses a file with uncommitted changes unless
`--allow-dirty` is also given, so `git diff` shows exactly the tool's edits and `git checkout`
reverts them. When an applied edit brings up a new finding (a question that only makes sense once the
first edit is in, say), `--write` checks again and applies it in the same run, for at most five passes;
a finding already handled in an earlier pass is not applied again, and an answer given in one pass
holds for the later ones. With `--json`, `--write` prints the report of every pass on stdout,
including a finding that only the last pass's edits brought up. The tool never runs `pnpm install`
itself. A run that stops with exit 2 after resolving questions, because an answer is not one of its
choices or a file it would now change has uncommitted changes, still lists every file it already wrote
(and the `pnpm install` reminder) and saves `--save-answers`, keeping the entries of the `--answers`
file it was given; the report of `--json` is left out.

## 3. Full check

After installing the new packages, running `check` again also loads the config, every module and
every pipeline, and boots the instance in a scratch copy of the project — never the project itself
— to run the same checks `boot()` runs. A module the tool does not know is safe to run `setup()`
against (anything beyond kestrel's own storage modules) does not run unless named with
`--run-setup <use>`; its pipelines are then reported as not checked instead of run against a real
config.

The scratch copy holds the files git tracks or would add (untracked files that are not ignored).
Outside a git repository it holds every file except `.env` files, database files, files over 10 MB,
and anything under a hidden directory (a name starting with `.`), `node_modules` or `dist`. Either
way, the project's own `node_modules` is linked into it, not copied.

## 4. Answering questions

A finding whose fix needs a person's decision carries a question. `fix` on a terminal asks each one
in turn, with its default shown; pressing enter takes the default. Without a terminal it never
prompts: pass `--answers <file>` (a JSON object of `{ "<question id>": "<answer>" }`) to supply
them, or `--yes` to take every default — a question with no safe default (whether an output
property is always present, for one) stays open under `--yes` either way. `--answers` giving a
closed-choice question (`yes`/`no`, say) a value outside its choices is refused (exit 2), naming the
id and the offending value. An id no pass of this run asked is not refused: it is ignored with a
warning on stderr when it belongs to no built-in rule's question family (a plugin's question a later
run asks, or a typo), and only noted when it does (an earlier run's answer that run's own edit has
since resolved, say), so one answers file kept across several runs keeps working.
`--save-answers <file>` writes down what was answered interactively, to replay with `--answers` next
time.

`fix`'s preview always shows the boot result the edited project would have: how many errors remain,
how many still need an answer, how many stay manual.

## 5. Switching event delivery to the queue

A project on `events-direct` is offered the switch to `events-queue`, never forced. `check` reports
`offer/event-queue`: which conditions block it (no event trigger to move, no durable
`persistence@2`, a serverless marker suggesting no long-lived worker, an open `steps/closed-event-input`
or `modules/emits` finding, or the switched config itself failing to boot on a sandboxed preview), or
that it can switch. `fix` then asks `switch-to-queue` (default
**no**), explaining that uploads and similar requests answer at once while other subscribers move to
the worker with retry, a failing subscriber no longer fails the request that emitted the event, and
an event may now reach a pipeline more than once. A "yes" asks `idempotent:<pipeline>` for every
consumer event pipeline — any "no" withdraws the switch — then `relay-pipelines` (default: the
pipelines with a `delivery.publish`/`delivery.unpublish` step), which becomes `relayPipelines` on
`events-queue`. The codemod swaps the module-list entry, updates `package.json`, and inserts
`events.relay` after the last `events.emit` of the moved event, in whichever pipeline emits it.

## 6. Data

```
kestrel upgrade data --db <a copy of the database> --root <project>
```

The tool copies the given file (and any `-wal`/`-shm` siblings) into its own temp directory and
never opens the path it was given again. It verifies the copy with `PRAGMA quick_check` before
reading anything else — the only SQL it issues itself; a copy that fails this, or does not open, is
refused (exit 2) rather than read, since a plain file copy of a live database can be torn. It then
reads the verified copy through the project's own installed `persistence-sqlite`, so the collection
layout stays that module's knowledge, and reports stored `events_queue` rows not yet fanned out to a
pipeline or a dead-letter row with no pipeline assigned, translations published without a slug of
their own ([`data/translation-slug`](#data-translation-slug)), and translations that 7.0 no longer hides from search engines or
fills from the default language ([`data/inherited-noindex`](#data-inherited-noindex),
[`data/inherited-values`](#data-inherited-values)). Take a consistent snapshot close to
cutover: of a running server a replication snapshot, of a stopped one the files or `sqlite3 <db> ".backup <copy>"`.
Do not open the database of a running 6.x server, see "Opening the database next to a running server" in
[operations](operations.md).

The `data` command also runs the detection step of the storage migrations that module packages such as
`media-default`, `images-default` and `authn-multi` export under `./storage`, as the project has them installed,
and reports data in an older shape as [`data/storage-shape`](#data-storage-shape). [Converting the stored
media](#7-converting-the-stored-media) runs those migrations.

`delivery-static` deletes files in the blob store once after the upgrade, in a `delivery.resumeStale`
run of the recovery cron and without a command of its own: see
[delivery-orphan-removal](#delivery-orphan-removal). That removal and the restore
detection wait for `delivery.checkBuild`, which no trigger runs at boot: the host runs its pipeline once
after `start()` (see [delivery-restore-check](#delivery-restore-check)). With `replication-sqlite` or
`backup-blobstore` backing up the database, wire their `checkRestored` step directly before
`delivery.checkBuild`, so that a restored database is rendered again and never runs that removal.

## 7. Converting the stored media

6.0.0 stores an original under `<prefix><id>/<name>`, where 5.x stored it under
`<prefix><folder>/<filename>`, and gives every variant row a `slot`. `media-default` and
`images-default` refuse to start on 5.x data and name the storage migration that converts it
(`storageMigrations: "check"`, the default). The check is no dry run: before a module refuses, it
adds its 6.0.0 columns and tables (the new columns of `media_items` for `media-default`, those of
`images_variants` and the table `images_retired` for `images-default`) and the table
`kestrel_storage_versions` to the database, which a 5.8 instance would not mind. A
`replication-sqlite` set up before them has by then shipped and sealed a replica generation of that
database. The media conversion copies blobs, so it never runs at start-up. Run it once, offline, on a copy of the data:

```
kestrel upgrade migrate --db <copy of the database> --blobs-dir <copy of the blob store> --root <project>
```

1. Stop the 5.8 instance, so that the database and the blob store no longer change.
2. Copy both: the database (`sqlite3 <db> ".backup <copy>"`, or the file of the stopped instance
   together with its `-wal` and `-shm` files, which hold the last writes until SQLite folds them
   into the file; after a crash or a killed process, take the `.backup`) and the root of the
   filesystem blob store with everything below it. Keep the originals as they are; they are the backup that 5.8 starts on again if the update is abandoned.
3. With the 6.0.0 packages installed, run `migrate --plan` on the copy to see what it would
   convert, then `migrate` without `--plan` to convert it. When the plan names items whose original
   is missing, decide for them with `--answers` (see below). Each 5.x SVG is cleaned with the
   project's `sanitize.svg` and stays an image; one that cannot be cleaned is named and served as a
   download from then on (see [SVG files](#svg-files)).
4. Run `kestrel upgrade data --db <copy> --root <project>`; `data/storage-shape` no longer appears.
5. Start 6.0.0 on the converted copy. Run `media.syncPublic` and `images.syncPublic` (with
   `publicCopy`) and publish the site again, so that the public copies and the exported pages use
   the new keys.

`migrate` works in place on the files it is given. It runs the storage migrations of every module
whose collections the database holds, taken from the `./storage` export of the module package the
project has installed (found from the project or from one of its direct dependencies), through the
project's own `persistence-sqlite` and `blobstore-filesystem`, in order: `media-default:id-key-layout`,
then `images-default:variant-slots`; from 7.0 also `authn-multi:username-key`. The media prefix comes from `media-default`'s entry in
`kestrel.config.ts`. When that file does not load by itself (it reads environment variables that
are not set, or an import only a host package resolves), the module configs come through the
project's host plugin; when that does not load them either, `migrate` stops with exit code `2`,
naming the error, before it converts anything. Without a `kestrel.config.ts` and without a host
plugin the prefix is `media/`, and a store that holds a 5.x SVG stops the run (see [SVG files](#svg-files)). The report names the prefix and where it came from. Each original is copied to its new key, checked against the item's size and sha256 (a
difference is reported, and the item records those of the copy), and only then is the item
switched to it. The duplicate variant rows of a slot are reduced to the newest finished one. Each
module then gets a storage version row, which the start-up check of 6.0.0 reads.

- `--plan` detects and counts without converting a row or writing a blob. To read the data it adds
  the 6.0.0 columns to the copy, which a 5.8 instance would not mind.
- `--answers <file>` answers the questions of a migration, for example
  `{ "media-default:id-key-layout:missing-original": "trash" }` to move an item whose original is
  missing to the trash, or `"keep"` to switch it to its new key anyway.
- An item whose original is not under `--blobs-dir` stops the run before it converts anything,
  with exit code `2`, the number of such items and a few of them, unless `--answers` answers
  `media-default:id-key-layout:missing-original`. When none of the originals is there and
  `--blobs-dir` holds no blob under the media key prefix, it most likely names another directory
  than the copy of the blob store's root, such as a directory one level too deep; the run then stops
  with exit code `2` whatever the answers say, and names what `--blobs-dir` holds. `--plan` reports
  the same as a note. An item switched
  with `keep` is not looked at again by a later run: when its original turns up after all, copy it
  to the item's new key (`media.reconcile` lists that key under `rowsWithoutBlob`).
- `--originals-gone` is for a blob store whose originals are all lost: it confirms that
  `--blobs-dir` is the root of the copy although none of the originals is under it. Together with an
  answer to `media-default:id-key-layout:missing-original`, the run then applies that answer to every
  item and says so in a note. Check the entries the refusal names first: the root holds the other
  prefixes of the store, such as the variants of `images-default` or the delivery prefix, while a
  directory a level too deep holds the folders and files of the media themselves.
- `--media-prefix <prefix>` names the media key prefix (`media-default`'s `prefix`, such as
  `media/`) in place of the one of the config, also when the config does not load. Without the
  config, `migrate` cannot see the project's `sanitize.svg`, so a store that holds a 5.x SVG still
  stops the run with exit code `2` before anything is converted (see [SVG files](#svg-files)).
- `--json` prints the report (`schema: 1`, one entry per module with its migrations, what they found
  and what they did).
- Exit codes: `0` every module is in the shape of the installed release, `1` a migration is still pending (always
  after `--plan` on 5.x data, and on 6.x data with `authn-multi` accounts) or the stored data is older or newer than
  the installed release reads, `2` the run
  could not start, an original is missing without an answer, no original is under `--blobs-dir` at
  all and `--originals-gone` is not given, or a migration failed.
- A database that does not pass `PRAGMA quick_check` stops the run with exit code `2` before
  anything is converted; take a consistent copy. A database SQLite cannot open at all, because its
  directory has no free space or no write access for the `-wal` and `-shm` files, is reported as
  such: make room or grant write access next to it, and keep the copy.

A second run finds nothing to do and changes nothing. A run that stops part-way, through an error
or a killed process, leaves the copy in a state the next run continues from; nothing of what it
already did is undone, and the result is the same as that of an uninterrupted run. The command
neither takes nor honours the instance lock that `persistence-sqlite`, `replication-sqlite` and
`backup-blobstore` take on their database file: a `<file>.instance-lock` or `<file>.instance` that the stopped instance left next to the copy does not stop it, and it says
so. Make sure no process uses the copy while it runs.

### SVG files

6.0.0 serves an SVG as `image/svg+xml` only when its bytes passed `sanitize.svg`, and a 5.x release
kept no record of that. `migrate` therefore runs each 5.x SVG through the `sanitize.svg` step of the
project, the same step and module config a new upload goes through, set up offline from the module
entry in `kestrel.config.ts` (or the host plugin) that registers it. The cleaned file becomes
`<id>/<stem>.svg`, typed `image/svg+xml` and marked as sanitised like an upload; the item keeps its
id, so every page, setting and document that uses it still does, its size and sha256 are those of
the cleaned file, and its `updatedAt` is the time of the run, so `media.export:<dir>` writes the
cleaned file over a 5.x export of it. The 5.x original stays under its old key. The cleaning turns
`style` attributes and the plain class rules of `<style>` elements into presentation attributes and
drops the rest of the CSS, so an SVG whose look depends on other CSS is shown without it afterwards;
`sanitize-svg`'s README lists what is dropped and says how to export such a file with presentation
attributes and upload it again. `migrate --plan` and
the report count these items as `svgSanitized`, and a note names the module entry whose step cleaned
them. Publish the site again after the update (step 5), so that the public copies and the exported
pages use the new names.

An SVG that cannot be cleaned becomes `<id>/<stem>-svg.bin`, and 6.0.0 serves it, and writes its
public copy, as `application/octet-stream`: its URL answers `200`, but an `<img>` or a CSS background
no longer shows it. That happens when `sanitize.svg` refuses the file (markup without an `<svg>` root,
a file above its `maxBytes`), when the cleaned file's root element is not in the SVG namespace (an
SVG that declares the namespace through an entity of its DOCTYPE, which the cleaning removes, as
some older drawing programs export it), when its original is missing, and for every 5.x SVG when no
module of the project registers `sanitize.svg` as a plain step, which the report says in a note. A
module that registers `svg` as a step taking an argument (usable only as `sanitize.svg:<arg>`) does
not count: media/default cleans only with a plain `sanitize.svg` step, and the note names that
module. An SVG whose original is missing stays an image only when an earlier, interrupted run already wrote its cleaned
copy: the one `.svg` file in the item's `<id>/` folder that no other item uses as its key and that
`sanitize.svg` leaves unchanged.

- `migrate --plan` names each such item with the reason, such as "is an SVG that sanitize.svg
  refuses (invalid svg: …)", and counts them as `svgDemoted`; check that list before the update.
- To show one as an image again, upload the file again through a pipeline that runs `sanitize.svg`
  before `media.upload`. The upload is a new item with a new id, because the converted item keeps its
  `.bin` name; point every page, setting and document that uses the old item at the new one and
  publish them again, then delete the old item.
- When the module that registers `sanitize.svg` cannot be set up on its own, without the contracts of
  other modules, its config does not parse, or start-up refuses its config schema (a 5.x
  `sanitize-svg` next to 6.0.0 media packages), or its `describe()` lists `svg` while its `steps()` does
  not return it, `migrate` stops with exit code `2` before it converts anything.
- When the config does not load, or a module entry does not load and no other one registers
  `sanitize.svg`, `migrate` does not know whether the project would clean its SVGs. If the store
  holds a 5.x SVG, it stops with exit code `2` before it converts anything, and `migrate --plan` says
  so in a note; make every module entry load and run it again. The same holds when `--root` has no
  `kestrel.config.ts` and no host plugin loads the project, such as the root of a workspace whose
  project lives in a subdirectory: name the directory that holds `kestrel.config.ts` with `--root`. An entry without `config` is set up with `{}` and the defaults, as at start-up.
- Only a module whose name starts with `sanitize/` and whose `describe()` lists an `svg` step is set
  up. Another `sanitize/*` module, such as one with only an `html` step, is neither parsed nor set up.
  A `sanitize/*` module whose `describe()` cannot be read without its instance is set up to find
  out; when that fails, it counts as an entry that does not load.

### Files of an unlisted type

5.x stored the content type the client declared. 6.0.0 serves a file as its own type only when the
type is listed in `EXTENSION_BY_TYPE` (`image/jpeg`, `image/png`, `image/webp`, `application/pdf` and
the other common ones); an item stored as `image/apng`, `image/jpg`, `image/x-png` or another unlisted
type becomes `<id>/<stem>-<ext>.bin` and is served as `application/octet-stream`, so an `<img>` no
longer shows it. An item stored as `application/octet-stream` is not affected.

- `migrate --plan` and the report count these items as `typeDemoted`, name each with its stored type
  and its new name, and say how many there are in a note. `kestrel update prepare` and `deploy` warn
  with the count and the item ids.
- To show one as an image again, upload the file again with a listed type and point everything that
  uses the old item at the new one, as for an SVG above.

### Image metadata

6.0.0 removes EXIF, GPS, XMP and IPTC data from JPEG, PNG, WebP and GIF files when they are uploaded
(`stripImageMetadata`, on by default). It does not clean what is stored already: every original a 5.x
release stored keeps its metadata through `migrate`, and its public copy and `/media/<id>/<name>` publish
it as before. Uploading the same file again answers the stored item and stores nothing, and a cleaned
copy at the same place is refused with `CONFLICT`. AVIF, HEIC, HEIF and TIFF files, and a JPEG or PNG
that cannot be read to its end, keep their metadata in 6.0.0 too. They keep being stored as sent; the
option `unstrippableImages: "reject"` of later releases refuses them instead (the `media-default` README
describes it).

After the update, check the converted blob store for originals that still carry a position or a
camera, for example with
`exiftool -r -if '$GPSLatitude or $Make or $Model' -p '$Directory/$FileName' <blob store root>/<media prefix>`,
and clean them. Releases after 6.0.1 have the step `media.stripStored` for the JPEG, PNG, WebP and GIF
originals: it rewrites each original and its public copy without the metadata, in place, so the URLs, the
pages and the variants stay as they are, and running it again changes nothing. It needs `stripImageMetadata`
on, a pipeline behind `authz.require:media.manage` and an `events.emit:media.updated` after it; the README
of `media-default`, section [Cleaning the stored originals](../packages/media-default/README.md#cleaning-the-stored-originals),
has the details and how to walk a large library in pages. For the other types, and for 6.0.0 and 6.0.1
without that step: clean the file locally, upload it under another name, point the pages
that use the old item at the new one, publish them, then move the old item to the trash and purge it.
`media-default`'s README, section [What keeps its metadata](../packages/media-default/README.md#what-keeps-its-metadata),
has the commands and the `deniedTypes` entries that keep HEIC, HEIF, TIFF and AVIF out.

### Leftovers

The conversion leaves these in place on purpose:

- The 5.x originals under `<prefix><folder>/<filename>`. Their keys are recorded in
  `media_legacy_keys`; `media.reconcile` lists them as `legacyKeys`, apart from `blobsWithoutRow`,
  and `media.reconcileDelete` never deletes them. They keep the backup taken before the conversion
  complete until the update is accepted.
- An item whose original was missing keeps its row (or moves to the trash, see `--answers`);
  `media.reconcile` lists its new key under `rowsWithoutBlob`. Its variants still serve.
- Some of the 5.x static export copies under the delivery prefix (`site/media/<folder>/<filename>`
  and `….<size>.<ext>`). `media.syncPublic` removes those exactly one folder deep, because they sit
  where its own copies `<id>/<name>` go; a copy directly under the media path or in a deeper folder
  stays. [`data/site-media-leftovers`](#data-site-media-leftovers) names the entries of that
  directory that are not an `<id>/` directory of a stored item; delete those by hand once every page
  that might link them is published again, and keep the `<id>/` directories.

### Not included

- Converting media in an S3 bucket. `migrate` reads and writes a filesystem blob tree only; for a
  bucket, `kestrel update` runs the same migrations with server-side copies.
- Deleting the 5.x originals and their `media_legacy_keys` rows. That is a separate cleanup after the
  update has been accepted.
- Any change to the 5.8 data: the copy is converted, the original stays a 5.8 backup.

## Cutover

A deployed environment that `@michaelthielemann/kestrel-ops` manages moves to the new major through its update
assistant rather than by hand. `kestrel update prepare` plans the update on a copy of the newest replica
generation, rehearses it and writes a receipt; the deploy job (`node .kestrel-ops/run.mjs deploy`) stages the
new release while the old one serves, stops the app, takes a verified cutover backup, converts a copy of its
database with the same storage migrations `kestrel upgrade migrate` runs, writing blobs only to new keys,
promotes it, starts the new release and verifies it, and rolls back to the cutover state on a hard failure unless the new
release already wrote.
Old releases of the app are deleted only after the new one passed verification. [`operations.md`](operations.md)
describes each step, the rollback and what to do with an interrupted run.

Switching an already-running project's event delivery to `events-queue`, or draining it before a
later switch back, moves stored events through the queue rather than losing them. The order is:
stop writes, drain, stop the old process, deploy the new one.

1. Take a consistent snapshot of the database close to the moment of cutover: a replication snapshot while the process
   keeps running. Do not open the database of a running 6.x server with anything else.
2. Run `kestrel upgrade data --db <copy> --root <project>` against it. `data/queue-unfanned` names
   every event name with rows not yet delivered to any pipeline; `data/queue-dead-unassigned` names
   dead-letter rows with no pipeline assigned yet. Neither blocks a deploy — they describe what the
   first tick after boot will do. Both count only rows with no pipeline assigned yet, so they stop
   being useful once a row has been fanned out at least once; they are a pre-deploy heads-up, not
   the drain condition below.
3. Deploy. On `events-queue`'s first scheduled tick, it fans every unfanned row out to every
   pipeline currently subscribed to that event, and re-fans a dead-letter row the same way on its
   next retry.
4. Take another snapshot after the first few ticks and run `data` again to confirm both counts have
   dropped to 0 (or are only events still arriving normally).
5. To move back to `events-direct`, or to stop running `events-queue` at all, stop writes first,
   then drain: call `events.readQueueStatus` on the running project and wait for both `pending` and
   `running` to reach 0. This counts every row regardless of pipeline assignment, so it is the
   correct condition after the first tick has already given every row a pipeline — `data`'s
   pipeline-less counts no longer see those rows. With several worker processes, poll each one;
   `running` must be 0 on all of them. Only once drained, swap the module. A row still in the queue
   when the module is removed is never delivered.

## Updating within a major

`check` and `fix` run every rule unless told where the project comes from. Name the kestrel version
the project runs before the update with `--from`:

```
kestrel upgrade check --from 6.0.1
kestrel upgrade fix --write --from 6.0.1
```

A rule can carry `since`, the version whose change it checks for. With `--from <version>` such a
rule runs only while `<version>` is below its `since`; a rule without `since` runs on every check.
Without `--from` every rule runs, also after `pnpm install`, when the installed packages already show
the new version, so the flag is the only way to drop a rule. The rules for the jump to the next major
carry `since`; the others run on every check, since they report what a project on the current major
can still get wrong: `deps/kestrel-range` and `scripts/kestrel-binaries`, for example.

`--from` takes a prerelease such as `6.1.0-rc.1` as well; it counts as below `6.1.0`. A `--from`
above this engine's major, a `--from-host` when no host plugin owns the project, and a plugin rule
whose `since` is not a plain version are reported as `upgrade/from` warnings; the run goes on, and
the rule with such a `since` runs. A `--from` below the major this engine upgrades from stops the run
with exit code `2`, as described at the top.

A host plugin's rules give `since` as a version of the host package instead. `--from-host <version>`
names the version of the host package the project comes from and filters those rules the same way;
without it every rule of the plugin runs, whatever `--from` says. A value that is not
`<major>.<minor>.<patch>` is a usage error (exit `2`).

An update to the next major runs that major's CLI, one major after the other.

## 6.x → 7.0

`kestrel upgrade check --from 6.1.0` lists a 7.0 break that fails the boot as `boot/<code>`; the changes below are
the ones a project has to act on. Each is also an entry under `### Breaking` of the changelog.

### Step schemas

The validator behind every step's `input` and `query` evaluates `maxItems`, `maxProperties`,
`exclusiveMinimum`, `exclusiveMaximum` and a schema-valued `additionalProperties`. A 6.x declaration
that carried one of these as documentation only now refuses a request that breaks it with `400`
(`VALIDATION`). Under `boot({ validateOutput: true })` and in `testing/runPipeline` the same limits
in `output`, `extendsOutput`, `extendsItems` and `terminalOutput` fail a run whose result breaks
them; without `validateOutput` results are not checked. Compare the limits your own modules declare
with what their steps accept and return; move a limit that is not meant to hold into `description`.

A keyword outside the supported set, or a supported one with a value the validator cannot evaluate
(`exclusiveMinimum: true`, `maxItems: "10"`), fails `boot()` with `unsupported-schema-keyword`,
where 6.x only warned or ignored it. `kestrel check` and `kestrel upgrade check` (as
`boot/unsupported-schema-keyword`) list each one with the module, the step and the JSON path of the
keyword, such as `$.input.allOf`. The supported keywords are `type`, `enum`, `const`, `pattern`,
`minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minItems`,
`maxItems`, `items`, `properties`, `required`, `additionalProperties`, `maxProperties`, `oneOf` and
`anyOf`; the annotations `description`, `title`, `default`, `examples`, `format`, `$comment`,
`deprecated` and `x-*` are accepted everywhere. `writeOnly` is accepted only in `input` and `query`,
`readOnly` only in `output`, `extendsOutput`, `extendsItems` and `terminalOutput`: a `writeOnly`
property in an answer, accepted by 6.x, now fails boot; take the property out of that schema.
`$schema` is accepted only at the root of a declaration, with
`https://json-schema.org/draft/2020-12/schema`, `https://json-schema.org/draft/2019-09/schema` or
`http://json-schema.org/draft-07/schema#`; under 2020-12 an array-form `items` is refused. `$id`
is refused. Remove any other keyword, or express it with the supported ones (an `allOf` of object
schemas becomes one schema with the merged `properties` and `required`) and check the rest in the
step.

### Patterns in step declarations

A `pattern` in `input`, `query`, `output`, `extendsOutput`, `extendsItems` or `terminalOutput` needs a `maxLength` at
the same node. Without it `boot()` fails with `unsupported-schema-keyword`, and `kestrel check` lists the step and the
path, such as `$.input.properties.code.pattern`. Add a `maxLength` that no valid value exceeds (with zod: `.max(n)`).
This also reaches a schema made with `z.toJSONSchema`, which writes a `pattern` without `maxLength` for formats such as
`z.email()`, `z.uuid()`, `z.iso.date()`, `z.iso.datetime()`, `z.iso.time()`, `z.cidrv4()` and `z.cidrv6()`: add
`.max(n)` there too.

At run time the length is judged first: a value outside `minLength` or `maxLength` gets only the length problem.

### Slugs have at most 255 characters

A `slug` field takes at most 255 characters, the longest name of one path segment. A write that carries a longer value
answers `400`, imports and revision restores included. A stored longer value stays readable, and writes that do not
carry the slug still work; an editor that sends the whole document carries it. A trash entry with such a slug cannot be
restored. Under `boot({ validateOutput: true })` a result that holds one fails. `kestrel upgrade data --db <copy>` lists
the stored values as [`data/slug-length`](#data-slug-length): shorten them before the update.

### JSON fields that nest deep

The value of a `json` field may have at most 512 lists and objects inside each other. A write with more answers `400` with
`details.reason` `value-too-deep`, imports, working copies and restores from a version or from the trash included. 6.x had
no bound for a field without a schema: from about 3,000 on a save or the page itself answered 500, and one such value stopped
the build of the reference index. A field with a schema keeps the tighter `maxDepth` of `validate-jsonschema`, 32 by default.
A block inside a block takes three levels, so 512 are about 170 blocks inside each other.

What is stored already is read as before, and an entry with such a value can be saved in its other fields. An editor that sends the
whole document carries the value and is refused. An export with such an entry fails and names every one with its field; 6.x wrote
the file, and its import refused the whole file from 65 levels on. `kestrel upgrade data --db <copy>` lists such values as
[`data/deep-json`](#data-deep-json), those in the trash on their own.

### One length limit per kind of value

Each kind of value has one greatest length on every way that writes it, counted in characters as `maxLength` of a JSON
Schema counts them, so an emoji is one. A name or a folder is judged in the form it is stored in.

| Value | Characters | Refused before |
|---|---|---|
| name of an account, name of a role an account is given | 200 | only by an import |
| media folder, the whole path | 1024 | only by an import |
| name of a file at a rename, without the folders before it | 255 | never |
| AI tool and model of a file or a text | 200 | for a text and by an import |
| one-time code | 64 | only at the set-up of a second factor |

A write over its limit answers `400` and changes nothing; for a name, a role, a folder, a file name and the AI tool and
model of a file `details` holds the `reason` `too-long`, the `field` and the `limit`. What is stored already stays
readable and usable: an account signs in with a name of up to 320 characters and keeps a longer role, and a longer
folder can be filled, renamed to a shorter one and deleted. An export fails on a longer account name, role, folder or AI
tool, as on 6.x, and now names every account and media item with one. `kestrel upgrade data --db <copy>` lists them before
the update as [`data/name-length`](#data-name-length) and [`data/media-length`](#data-media-length). 6.x counts an emoji
as two characters, so it refuses a transfer file of 7.0 in which a name is within the limit only because an emoji counts
as one.

An upload is never refused for the length of its file name: a longer one is shortened in front of its extension, as on
6.x, and an import does the same, where 6.x refused the transfer file. The answers of an upload and of a rename now say
in `_corrected` when the stored name is not the sent one, with one or more of `address-form`, `control-characters` and,
when a part of the name was lost, `shortened`, see [Corrected values](api.md#corrected-values). Most uploads have a name
that is put in another form, such as `Summer photo.jpg`, so a client that takes `_corrected` for an exception has to
look at `changes`.

The least length of a password (`minPasswordLength`) counts characters as well, so a new password of emoji needs twice
as many of them as before.

### Step arguments of the `site.*` reads

`site.resolve`, `site.resolveLinks` and the other `site.*` reads filter on the last entry of a key that their
argument names twice, and the boot check now reads that same entry. A pipeline such as
`site.resolve:pages?status=published&status=draft` without `authn.requireUser` before it served drafts and passed the
check on 6.x; it now fails the boot with the message `must carry status=published`. Delete the entry that is not the
one the route's `liveWhen` names. No rule edits this, because the right entry is a decision of the project.

### Content step arguments, locale codes and reserved field names

- A `content.*` step whose argument names a type, a filter field or an `enum` value the model does not have fails the
  boot with `step-argument`; 6.x warned and built it. `kestrel upgrade check` shows it as `boot/<code>` with the
  pipeline and the step. Fix the argument or the model.
- A locale code in `locales` or `defaultLocale` outside letters, digits, `_` and `-` fails the boot even when no field
  is localized. Rename the code, and the URL prefixes and `?locale=` values that carry it;
  [`config/locale-code`](#config-locale-code) finds the codes in `kestrel.config.*` before the update.
- A type with a field named `sortable` or `filter` fails the boot. Rename the field and move its stored values: for a
  `persistence-sqlite` collection that is a new column and an `UPDATE` that copies the old one.
  [`model/reserved-field-name`](#model-reserved-field-name) lists the fields in `kestrel.config.*` and
  `kestrel upgrade data` counts the stored values ([`data/reserved-field-stored`](#data-reserved-field-stored)); no rule
  renames them.

### The content model is stored: renames and removals are acknowledged

`content/default` records the declared content model of every type in the persistence collection `content_model`, one row
per type, and compares it with the declared model at every start. A type may not be named `content_model` (nor
`content_trash`); rename a type of that name, and move its stored documents to the new collection, before the update.
Every existing database has no rows yet, so the first start of 7.0 records them and reports nothing.

From then on a start reports what changed without being acknowledged, as a boot warning that also stops a deploy
(`kestrel check --db <copy>` and `kestrel update` treat it as an error; the instance itself still starts):

| Check | Reported when |
|---|---|
| `model-field-removed` | a stored field is no longer declared |
| `model-field-renamed` | a field is removed and a new one of the same type and `localized` flag is declared in the same start |
| `model-localized-changed` | a field's `localized` flag differs from the stored one |
| `model-locale-removed` | a locale of the stored model is no longer in `locales` |
| `model-type-removed` | a stored type is no longer declared |
| `model-rename-uncopied`, `model-rename-mismatch` | a `renames` entry whose successor has no values or does not have the type of the old field |

Retire a field in two releases. The first release declares the field that replaces it and a migration that copies the
values; deploy it and let the migration run. The second release removes the old field from the model and lists it,
which acknowledges the change: `renames: { article: { summary: "teaser" } }` when `summary` replaces `teaser`, which
also checks that the types match and that `summary` holds values, or `dropped: { article: ["teaser"] }` when the
values are given up on purpose. `dropped: { note: true }` gives up a whole type that is no longer declared, and
`droppedLocales: ["fr"]` a locale. The acknowledgements may stay in the config. Both release steps keep the old
values in the database, so the previous release can still start.

A field whose type changes between `text` and `json`, or between `number` and `boolean`, while values are stored fails
the start; the stored values would be misread or overwritten. Move them to a new field the same way. Without stored
values the change is harmless and goes through.

### Writing `null` to a required field and zoneless dates

- `rejectNullRequired` of `content-default` is `true` by default: an update that sends `null` for a required field that
  is not localized is `400`. Make the client send a value, or set `rejectNullRequired: false` in the module's config. A
  `text` or `richtext` field takes `null` all the same, see the next section. Before the switch, count the stored documents
  that hold `null` in such a field: this change refuses new nulls and does not touch stored ones.
- A direct call of the content module that writes a `date` value as a string is refused unless it is a plain date
  (`2024-05-01`, midnight UTC) or an ISO date-time ending in `Z` or `±hh:mm`; `2024-05-01T10:00`, `2024/05/01 10:00`
  and `May 1, 2024` are refused. A caller sends the ISO form with the offset it means, or milliseconds.
- Over HTTP a `date` field takes these ISO forms as well as milliseconds, where 6.x took only milliseconds. A step of
  your own behind `content.validate`, `content.planImport` or a write step sees the text as sent in `ctx.payload`: read
  the milliseconds from `ctx.result` behind a write, or accept both forms.

### An emptied text is stored as `null`

`content-default` stores an empty text as `null`, whether the field is required or not. That holds for a field of the
type `text` or `richtext`, and for a text inside a JSON field where the schema of `validate-jsonschema` lets it be
`null`, as `{ "type": ["string", "null"] }` does. The answer of the write and every read after it show `null`. White
space, an empty paragraph such as `<p></p>`, an empty list, a slug and a choice stay as they were sent, and so does a JSON
field without a schema.

Two kinds of texts stay `""` as in 6.x, because `null` says something else there:

- in a further language, one other than the default language, every localized field: an emptied text stays `""` there and
  shows nothing, as in 6.x. On a page a text that was never entered, `null`, shows nothing either ([a page shows only the
  values of its own language](#delivery-static-a-page-shows-only-the-values-of-its-own-language)); the two differ where a
  read asks for the default language, such as a data file with `fallback: true`, which fills `null` only;
- a field that a condition of the project reads and answers differently for `""` than for `null`. `{ ne: "intern" }`
  holds for `""` and never for `null`, so a page with an empty `section` would otherwise go offline with
  `liveWhen: { section: { ne: "intern" } }`. `""` as the value and `in` with `""` in the list are such conditions as well;
  `published` alone is none. Such a condition is a `liveWhen` in the config of any module, a `statusField` with its
  `publishedValue`, or a fixed value in a step argument, as in `content.list:pages?section=`.

The first start of 7.0 converts the stored texts once. **Take a backup of the database before it**, since this is the
only way back to 6.x. Every document keeps its languages: where the title of the default language was empty, the same
write that stores `null` records that the language was saved. The conversion begins once every check of the start has passed, so a start that is
refused changes nothing, and it goes on while the server answers: every read shows `null` from the first request, and
a save wins over what the conversion read. Only a filter for `null` misses the texts it has not reached yet. 50,000
documents of 16 KB, half of them with empty texts, take ten to forty seconds, depending on the schemas and on what else
the machine does, and a request waits 30 ms longer at most as a rule meanwhile.

`updatedAt` stays, so no open form gets a conflict; no version is added and nothing is published again. Versions, the
trash and working copies are not rewritten: an empty text in them becomes `null` when it is written back. A conversion
that is cut off is continued by the next start, one that fails is tried again and logs why. Later starts convert only a
field whose empty texts nothing but a condition kept until then, and a JSON field that gets its first schema, not one whose
schema changes. A line in the
log says when it is done. `kestrel upgrade data --db <copy>` counts the texts beforehand as
[`data/empty-texts`](#data-empty-texts). What to change in a project:

- **Code that reads a text** without a guard, such as `text.length`, `text.trim()` or a type that is `string` alone,
  takes `null`: `text ?? ""`.
- **A filter for `""`** no longer finds the documents whose text is `null` now. Filter for `null`. A filter with `ne` in
  code of yours, such as `content.list("pages", { section: { ne: "intern" } })` in a step or a module, no longer finds them
  either, and the start cannot see it there. Move the condition to a `liveWhen` in the config of that module, which keeps
  the empty text, or name the values that count with `in`.
- **A condition you add later** finds `null` in the texts that were converted before. The start then logs a warning with the
  field, the number of entries and the fix (`empty-text-condition-added`). One you remove, or state so that `""` and `null` get
  the same answer, sets the texts free that it alone kept: the next start stores them as `null`. `kestrel check` names each field a
  condition keeps, with the condition and how to state it (`empty-text-condition`).
- **Another default language.** A text that was emptied while its language was the default one holds `null`. When you change
  `defaultLocale` after the conversion, that language is a further one, and with a fallback the text shows what the new default
  language has, where 6.x showed nothing. The database cannot tell such a text from one that was never entered.
  `kestrel check --db <copy>` names each of these fields with the number of its entries (`empty-text-default-language-changed`),
  and `kestrel update prepare` asks before a release with the change goes live. Save the texts that are to stay empty again
  after the update: they are stored as `""` from then on. In the language that becomes the default one, the emptied texts
  stay `""` until a write sends them again, so with `defaultLocale` set back every page shows what it showed before.
- **Another required field.** For an entry that 7.0 never saved in the default language, the localized fields that are
  required, or all of them where none is, decide whether it exists there. When a change of the model makes a field decide,
  such an entry that holds `null` in it no longer exists in that language. `kestrel check --db <copy>` names the field with
  the number of entries (`empty-text-decides-existence`), and `kestrel update prepare` asks. Save these entries once in the
  default language before the change, with a text in the field or without one.
- **A `unique` field** takes any number of documents without a text, where a second empty one was refused.
- **An alternative text** that an editor empties in a block arrives as `null`. In HTML, `alt=""` marks a decorative image.
  Where a component of yours shows the text of the file for `null`, the image now has that text. To keep it decorative, give the
  block a switch of its own, and let the component set `alt=""` when it is on. The rule names how many stored `alt` are
  concerned.
- **A schema of your own** decides per text: write `["string", "null"]` where an emptied text is to become `null`. A text
  declared as `"string"` alone stays `""`, and so does one that a condition of the schema, such as `if` or `contains`, tells
  from `null`. Where a schema refuses `null` for one of these texts by another rule than its type, such as `then`, the whole
  value of that JSON field keeps its empty texts, so that it stays valid.
- **A client that sends back what it read** needs no change: `null` is accepted for a required text wherever `""` is, also when
  a document is created and with `rejectNullRequired: true`. A required text that is left out of a new document is still
  refused, and an empty one still keeps a document from going live.

**Going back to 6.x** takes that backup. Do not start 6.x on the converted database: where an entry holds `null` instead
of an empty title in the default language, 6.x does not know the record beside it and takes the entry for missing in that
language, so a published page answers with a redirect or `404`. A language that is removed under 6.x would also be back
after the next update. `kestrel update rollback` and the automatic rollback of `kestrel update deploy` are not affected: they
bring back the state of the cutover and never run 6.x on the converted database. `kestrel update rollback` counts the
converted documents among those the release changed.

### When a document exists in a language

In 6.x `_translations` said whether every required localized field held something other than `null`, and an emptied title,
stored as `""`, was enough. Emptied texts are `null` now, so 7.0 records when a language was saved. A language is `true`
once it was saved and its required fields that are no texts, such as the slug, hold a value; a required text may be empty.
In a type that requires no localized field, a saved language is always there. Whatever an editor saved, translated, emptied
or removed in 6.x answers as before, with the same addresses. New is:

- **A language that was only begun** through the API, with a teaser and without its title, was `false`. It counts as present
  from the next save in it on, unless its slug or its state is still missing. What 6.x stored that way stays `false` until
  somebody saves it; a content migration that changes it is no save. An import is one: a language begun in 6.x and never saved since is `false` in the site it is
  exported from and `true` in an empty database it is imported into.
- **Such a language is judged**, like any other, when the document goes live or stands live: fill in what is missing, or
  delete the translation.
- **`content.removeTranslation`** removes a language that was begun, where it answered `404`, also one from 6.x that has its
  title and waits for its slug. The last language that is present stays refused, whatever else was begun.
- **`completeWhen`** refuses to take a document live whose title was emptied in the default language, with `title missing`;
  6.x took the empty text for a title. A document that stands live that way stays live and takes every other change: refused
  is only a save that empties a required field or brings the document into the state.
- **A data file of `delivery-static`** still holds an entry whose required text was emptied. In the default language the
  text is `null` there, where it was `""`.
- **Code that reads `_translations` to learn whether a title is there** reads the title. What is missing in a language is
  what `content.complete` answers.
- **Code that calls `translatedLocales()` on rows of its own** declares the number column `stampColumn(CHANGED, locale)` of
  each language as well. All three are in `@michaelthielemann/kestrel-content-default/impl`.

### Publishing a translation that has a slug and no title

`requireTranslatedFields` of every `site-default` route is `true` by default. A save that leaves a locale other than
the default locale live with its own slug while a required localized field, the title among them, is empty is `400`
on the slug field. This also hits a save in the default locale when the status is shared by all locales and another
locale holds only a slug. Fill the field, remove the slug in that locale, or set `requireTranslatedFields: false` on
the route to keep the 6.x behaviour. Rows stored in that state before stay as they are. In a type that requires no
localized field, a language that was saved goes live with any of its texts empty; one that never was is refused.

### Deleting what is used

In 6.x a document or file something refers to could not be deleted, and neither could a page with subpages or a mounted collection. In
7.0 the request may agree to it: `?breakReferences=<n>` and `?breakAddresses=<n>` name how many documents may be left
with a broken reference or without an address. Without them the same requests answer 409 as before; `details` of the
answer holds `reason`, `consent`, `total`, `hidden` and the referrers the caller may read, instead of all of them. A client that reads `result.referrers`
finds the number of all referring documents in `result.total`.

What changes in own pipelines:

- After every step that trashes, restores or purges files, run `references.recheck:<target>`, such as
  `references.recheck:media`, behind the `images.*` step that hides or deletes the pictures: should it fail, they are
  no longer public already. Without it `references.report` lists the places of such a file only after the next
  `references.scan`, and `kestrel check` names the pipeline (`media-change-without-reference-recheck`).
- A step that writes back what was stored before needs to say so: `references.check:<type>?origin=trash` in a restore from the trash and
  `?origin=revision` in one of an older version. Without it a value from there that refers to something deleted is refused.
  Give `site.indexPath` of the pipeline that restores an older version `?origin=revision` as well, or a version whose parent page
  was deleted since is refused with `parentMissing`.
- `references.dropReferenced:<target>` in front of `content.purgeTrash` or `media.purge` leaves used items in the trash. For the runs
  that a person starts that is the safe choice; the body may name `breakReferences: { "<id>": <n> }` to purge them all the same.
  In a run that purges what expired it keeps used items beyond their retention time. The retention time is
  `trashRetentionDays` of `content-default` and of `media-default` (30 days unless set); leave the step out of that
  run to have it hold for everything. **The first such run after the update then deletes every file in the trash whose time is over, also a used one.**
  [`data/expired-used-files`](#data-expired-used-files) lists them, so restore what is still needed before the update.

`references.report` now also lists files that lie in the trash. The first start builds the reference index anew.

### Restoring published documents from the trash

A restore writes the default locale first and the translations after it. Where the locales share slug and status, a
published document would be live in every locale at once, the others without their translated fields. With
`requireTranslatedFields`, `true` by default from 7.0, `site.indexPath` refuses that with `400`, at every attempt, and the
document is deleted for good when its time in the trash is over. Boot warns about each pipeline this can happen to
(`restore-without-address`). A model with one locale is not affected.

Only a project that wrote its restore pipelines itself has to change them. Add `content.complete` before the write, in its
atomic group, and give `content.requireRestorable` the same `initial` and `address`, the slug field of the route:

```ts
"content.requireRestorable:pages?liveField=status&live=published&initial=draft&address=slug",
{ atomic: ["content.complete:pages?status=published&initial=draft&origin=trash&address=slug", "content.createWithId:pages?origin=trash", "content.dropTrash:pages", "site.indexPath:pages"] },
```

The document then comes back as a draft, and the answer names what is missing in `_incomplete`. Restore its translations
and publish it. With `requireTranslatedFields: false` on the route nothing changes, and `address` stays out.

In the same pipelines, write each `validate.check:<type>.<field>` as `validate.check:<type>.<field>?origin=trash`. Without
it, an entry outside a bound its field has now, such as `maxLength` or `maxItems`, one that holds a value a choice does not
offer now (mark a choice inside a block or an object with `x-kestrel-choice: true`, see the `validate-jsonschema` README), one that breaks a rule of
`x-kestrel-rules`, such as `noEmptyContent`, `email` or a pattern rule, or one that holds a block or a member the site no
longer declares, is refused at every attempt and is deleted for good when its time in the trash is over.

### Required fields when a document goes live

`workflow-default` refuses every transition into the live state while a required field is empty, with `409` and the code
`incomplete`. Before, only a transition whose `when` names `"complete"` was refused, and only for a field that was
missing or `null`. New are:

- An empty text and an empty list count as empty.
- `approve` of the template `review`, and a transition of your own without `"complete"`, is refused too.
- With `validate-jsonschema`, a place its schema names in `x-kestrel-filled` counts, at any depth of a field. A schema
  without that keyword is judged as before, by the field alone.
- When the status field is not localized, each locale with a translation is judged beside the default locale. One
  translation with an empty required field therefore keeps the whole document from going live, the default language
  included. There are two ways out. Fill the field in that language. Or give the translation up: removing it deletes the
  texts stored in that language, and only then is the language no longer judged (`content.removeTranslation`).

What is live stays live, and a live document can always be taken offline. A live document with an empty required field
that was taken offline goes live again only once the field is filled, so fill it first when the page has to come back
soon. A publish planned before the update is judged when it is due: if a field is empty then, the schedule is `missed`
with `incomplete` and the document stays as it is. Look at the planned ones before the update; `workflow.status` of a
document shows after it what would be refused.

The `details` of the code `incomplete` have another form, in the `409` (`details.details`), in `workflow.status`
(`blocked.details`) and in a missed schedule: `{ locale, gaps: [{ locale, paths, total }], total }`, where they were
`{ locale }`. A client reads the empty places from `gaps`. Without locales in the content model `locale` is missing, where
it was `*`. A schedule missed before the update keeps the row it has, with the locale one level deeper
(`blocked.details.details.locale`) and without `gaps`, so a client that shows missed schedules treats `gaps` as optional.

A save is judged only where you ask for it: a pipeline that writes live content without a transition, such as an update
of a published page, a single type or a type without a status field, needs the new step
`content.complete:<type>?<field>=<live>&initial=<state>` last before the write, in the same atomic group. Without it such
a save stores an empty required field as before. With it, live content that already has a gap can be saved again only once
the gap is filled, or the row that has it is removed or the block hidden, so look for such documents before you add the
step. The step, and its forms for a new document, for the trash and for a restored revision, are described in the
content-default README, § Required fields of live content.

### Import pipelines written by hand

Only for a project that lists the pipelines of `transfer-default` itself: their steps changed, and the boot stops until the
lists match. Best call `deriveTransferPipelines` with the save pipelines and the routes and boot what it returns. To keep a
list, write `transfer.recordCheck:importCheck` where `transfer.recordCheck` stood and start once: the boot error names each
pipeline that differs and its derived steps, which you copy. Among them is `transfer.recordWrite` behind every write of a
document, without which an import would take its own writes for changes somebody made after the check,
`authn.updateImportedUser`, `authn.activateImportedUser` and `authn.deactivateImportedUser` with `transfer.recordAccount` in
place of `authn.updateUser`, `authn.activateUser` and `authn.deactivateUser`, without which an import would give an account
back a role somebody took away after the check, and
`media.importTexts` in place of `media.update` and `images.importFraming` in place of `images.setFraming`, without which an
import would replace a text or a crop somebody set meanwhile.

### Imports that change accounts with a step of the project

Only for a project with a route of `kind` `updateUser`, `activateUser` or `deactivateUser` in `transfer-default` whose save
pipeline changes the account with a step of its own. `deriveTransferPipelines` refuses such a route and the server does not
start, because an import could then write over an account that somebody changed after the check. There are two ways out:

- Run the step of the `kind` in the save pipeline: `authn.updateUser` for `updateUser`, `authn.activateUser` for
  `activateUser`, `authn.deactivateUser` for `deactivateUser`. A step of the project may stand beside it, but must not write
  the roles or the active flag itself: an import does not hold that write to the account the check compared.
- Remove the route. An import then leaves entries that need it out as `no-route`.

### Uploads of transfer files

Only for a client that calls `transfer.createUpload` itself. When the caller has an upload of the same size and SHA-256
open, for example because the connection broke, the answer is that upload and not a new one. Send the next part with the
number `parts` of the answer and the bytes of the file from `received` on; for a new upload both are `0`. When the answer
has the phase `uploaded`, stage it. `kestrel transfer import` of 6.x always begins with part 0 and gets 409 `order` for
such a file: use the command of 7.0, or cancel the open upload with `transfer.cancel` first.

### Reasons of transfer jobs and entries

A client that shows its own text for `details.reason` of a `transfer.*` step, for `failure.reason` of a job, for `reason` of
`transfer.failed` or for the `reason` of an entry and its `failure.reason` needs texts for the new values. `limit`,
`attempts`, `no-outcome` and `relink-not-run` stood for several causes in 6.x and now stand for one each; the CHANGELOG
lists what took the place of the others, and the README of `transfer-default`, § Reasons, every value.

The update changes no stored row. A job or an entry stored before it keeps its value, a finished or failed export for
`exportTtlSeconds` and an import for `jobRetentionDays`, so for that time `attempts`, `no-outcome` and `relink-not-run` can
still stand for the causes 6.x gave them.

### Imports checked before the update

An import now writes only over the version of a document that its check has seen. A job that was checked before the update and
is confirmed or still running after it has no such version, so with `conflictMode` `overwrite` its entries that would replace
stored content are skipped as `version-not-noted`. The same holds for an account: an import changes its roles and its active
flag only in the state the check has seen. Check the file again after the update and confirm that check.

### Page tree rules

`site.indexPath` additionally refuses a save that gives a page with subpages or a mounted collection the home slug,
or that moves subpages deeper than `maxDepth`. Trees that already break a rule stay as they are and are still
served. Their pages can be saved, and they are repaired in any order: rename the home page or move the pages below
it away, one save at a time. Only a save that makes the tree worse is refused. Nothing has to be changed before
the update.

An import that makes a page the home page and moves its subpages away can fail for that page when it runs before
them; `transfer.retry` then succeeds for it, but its translations in the file were skipped as `parent-not-imported`,
which a retry does not repeat, so import the file again for those.

### kestrel-ops

kestrel-ops 7 serves only environments whose app runs a release from 6 on: `update
prepare`, `update deploy`, `update rollback`, `backup create --freeze` and `restore` end with exit 1
before the app stops when the running versions name an earlier release, and point to
`npx @michaelthielemann/kestrel-cli@6`. Before you switch the project to 7, make sure no update run
from a release before 6 is still open: finish it with the 6.x CLI, including `kestrel update
cleanup`. Backups taken under 6 stay restorable; a 6.0 seal that names no kestrel version counts as
major 6. Scripts that read `ownGeneration` from the JSON of `restore`, pass `generationWaitMs` to
`runOps` or import `SEALING_MAJOR` drop them.

A script around `kestrel update` needs a look:

- A deploy whose verification failed can end with exit 1 and the state `halted`, with the new release serving, where it
  ended with exit 3 and the previous release. Read `kestrel update status`, then run `update resume`, `accept` or `rollback`.
- The questions `stale-replica`, `unready-previous` and `missing-env` are new, and `--yes` answers none of them. See
  [Exit codes and questions](operations.md#exit-codes-and-questions).
- `update deploy` ends with exit 1 before the stop when the disk of its machine has less than four times the size of the
  database free, or five times with storage migrations.

### Calls to `run()` after `stop()`

`kestrel.run()` once `stop()` has drained and begins tearing modules down returns `{ status: 503, code: "TRANSIENT", retryable: true }` and
runs no step. Before, it logged a warning and ran the pipeline against modules that were already torn down.
Search for `.run(` calls that can outlive the shutdown, such as timers, signal handlers and queue consumers of
the host, and stop them before `stop()` or treat the `503` as the end of the work. Runs that start while `stop()`
is still draining are accepted as before, and `stop()` waits for them.

### The instance lock

The lock that keeps a second process off a SQLite database file is held by the operating system from 7.0: the files
`<file>.instance-lock` and `<file>.instance-lock.info` replace the heartbeat file `<file>.instance`, and a killed process
no longer leaves a lock to wait out. A process of 6.x does not see the new lock, and 7.0 does not see a running 6.x
process's heartbeat unless the file is there, so 7.0 refuses to start with `instance-locked` while a `<file>.instance`
whose last heartbeat is younger than its TTL (60 s by default) lies next to the database. Stop the 6.x process before
the first start of 7.0, and never run both on one file. A `<file>.instance` that a killed 6.x process left behind
counts as abandoned once its TTL has passed and can be deleted.

Copy and backup scripts that leave `<file>.instance` out leave out `<file>.instance-lock` and `<file>.instance-lock.info`
as well; the lock needs a local disk. A module of yours that calls `acquireInstanceLock` imports it from
`@michaelthielemann/kestrel-contracts/helpers/instance-lock` instead of `@michaelthielemann/kestrel/instanceLock` and no
longer passes `ttlMs` or `heartbeatMs`. The replication note code `lock-heartbeat-failed` is `lock-check-failed`.

Keep one copy of the core in the process. A second, 6.x copy of `@michaelthielemann/kestrel` next to the 7.0 one, a
broken install that package managers can produce, shares the process-wide registry of lock holders with it and
misreads the 7.0 holders, so a 7.0 holder is dropped from the registry and the process counts its shares wrongly. `npm ls
@michaelthielemann/kestrel` must list one version.

### Cron expressions

A cron trigger outside the documented syntax no longer boots; the boot fails with `invalid-trigger` and a message
naming the field and the part. In 6.x the same expression booted with a warning and was read differently, for
example `-30 3 * * *` as `0-30 3 * * *`. Look in the log of the running 6.x process for the warning
`cron "<expression>" for pipeline "<name>"` and write the intended expression, or run
`kestrel check` against the 7.0 packages, which lists every expression that fails. `kestrel upgrade check`
reports each one before the update as [`cron/syntax`](#cron-syntax), with the file, the line and the part.

### Patterns of your own schemas

`validate-jsonschema` runs `pattern` and `patternProperties` on re2js, so no value can make a match take longer than
linear time. A pattern that does not compile as RE2 syntax does not boot, and some that do mean something else.
[`validate/schema-pattern`](#validate-schema-pattern) lists the patterns concerned before the update. The differences:

| In a pattern of 6.x | From 7.0.0 | Write instead |
|---|---|---|
| lookahead, lookbehind | does not boot | a further pattern under `allOf` or `not` |
| `\1`, `\k<name>` | does not boot | the alternatives, such as `(?:aa\|bb)` |
| `\u00e9` | does not boot | the character itself |
| more than 1000 repetitions, nested counts multiplied | does not boot | `maxLength` for the length, or `a{1000}a` for `a{1001}` |
| `\p{Letter}`, `\p{General_Category=L}` | does not boot | `\p{L}` |
| `\p{Script=Greek}`, `\p{Emoji}` | does not boot | the characters as ranges of a class |
| `[^]` | does not boot | `[\p{L}\P{L}]` |
| `\cJ` | does not boot | `\x0a` |
| `[\b]` | does not boot | `[\x08]` |
| `\s`, `\S` | ASCII white space only | `[\t\n\v\f\r\p{Z}<U+FEFF>]`, negated with `^` |
| `.` | also matches `\r`, U+2028, U+2029 | `[^\n\r\p{Zl}\p{Zp}]` |

`<U+FEFF>` stands for that character itself, written `\uFEFF` in a JSON or JavaScript string. The forms of the last
column work on 6.x as well, so you can change them before the update.

### HTML and references in composed schemas

`validate.sanitize` cleans HTML where a schema says `format: "html"`, and the reference index finds an id where one says
`x-kestrel-ref`. 6.x missed both at some places of a schema. 7.0 reads them there, and refuses to start where it does not:

| Place of the mark | HTML in 6.x | Reference in 6.x | From 7.0.0 |
|---|---|---|---|
| `properties`, `additionalProperties`, `items`, a `$ref` by JSON Pointer | read | read | read |
| `additionalProperties`, for a member with a name every object has, such as `constructor` | not read | not read | read |
| `allOf` | not read | read | read |
| `patternProperties`, `prefixItems`, a `$ref` to `#`, to an `$anchor` or through a list | not read | not read | read |
| the second branch of a union for the same type, a union in a branch without `type` | not read | read | read |
| a branch with a `const` under `properties.type`, for a value without a `type` | not read | not read | read |
| `properties` or `items` beside `oneOf` or `anyOf` | not read | read | read |
| `properties` at the target of a `$ref` that has `properties` beside it | not read | not read | read |
| `if`, `then`, `else`, `not`, `contains`, `dependentSchemas`, `propertyNames`, `unevaluatedProperties`, `unevaluatedItems`, an unknown keyword, a `$ref` by address, a `$ref` in a part with an `$id` that is named `properties`, `patternProperties`, `enum`, `dependencies` or `definitions` | not read | not read | stops the start |

[`validate/schema-mark`](#validate-schema-mark) lists the places of the last row before the update. State the mark beside
the condition, which then only says what else holds. This form works on 6.x as well:

```json
{ "type": "object", "properties": { "text": { "type": "string", "format": "html" } }, "if": { "required": ["title"] }, "then": { "required": ["text"] } }
```

Definitions belong under `$defs`; a mark there counts where a `$ref` by JSON Pointer, such as `#/$defs/text`, names it.
A pattern of `patternProperties` in a schema of `references-default` is RE2 syntax, as in
[Patterns of your own schemas](#patterns-of-your-own-schemas).

In 6.x `items` and `additionalProperties` also cleaned an entry `prefixItems` describes and a member `patternProperties`
describes, although only the more specific schema counts for them; a plain text there now stays as it was sent. The
reference index still takes an id there for one, as 6.x did, because the entry may have been saved before the more specific
schema was added.

Stored content may no longer fit its schema, for example after an `enum` was narrowed or the `type` of a block was renamed.
From 7.0 on the reference index and `data/unclean-html` then look in every branch such a block may have been saved for, so its
ids still protect their targets.

[`data/unclean-html`](#data-unclean-html) lists stored HTML that 7.0 would clean. The first start rebuilds the reference
index once, so an id at a place 6.x did not read keeps its target from being deleted from then on.

A string that one branch of a union takes as HTML is cleaned as well when the value matches another branch, for which it is
plain text, and that changes plain text such as `a <b`. `kestrel check` reports such a union as `html-or-plain-text`: tell the
branches apart by a `const` or an `enum` under one property, such as `type`, that they require, or give the plain text a
property of its own.

### Pipelines that store HTML without cleaning it

`format: "html"` in a schema marks the texts `validate.sanitize:<type>.<field>` cleans. A pipeline without that step stored
them as they were sent, a script included, and nothing said so. So did one that cleans and never runs
`validate.check:<type>.<field>`, for HTML in a value of another shape, such as a list where the schema has a text. 7.0 refuses
to start with either:

```text
validate/jsonschema: pipeline "createNote" runs content.create:notes, which stores the field "body" of "notes", without
validate.sanitize:notes.body before it, although the schema of the field marks HTML with format: "html", so a script would
be stored as it was sent; add validate.sanitize:notes.body and validate.check:notes.body behind validate.check:notes.body,
or, when the HTML comes from a system you trust, name the field with the reason in rawHtml of validate-jsonschema
```

[`validate/raw-html`](#validate-raw-html) lists these pipelines before the update. For each one:

1. Add the steps the message names, at the place it names. 6.x runs them as well, so do it before the update. Only a place
   inside an atomic group waits for the update: 6.x does not start with these steps in a group, 7.0 does.
2. Or keep the field raw, when a system you trust or a step of your own writes the HTML. The config takes `rawHtml` from 7.0
   on, so it goes in with the update: `rawHtml: { "notes.body": "written by our own form builder only" }`. The site then
   cleans or escapes the field where it outputs it.
3. Run `kestrel upgrade data --db <copy>`: [`data/unclean-html`](#data-unclean-html) lists what such a pipeline has stored so
   far.

A pipeline whose steps leave open whether they clean the field starts and is reported as `html-not-cleaned`. The
[README of `validate-jsonschema`](../packages/validate-jsonschema/README.md#fields-no-pipeline-cleans) says what counts as
cleaning, and which writes no pipeline makes and the check therefore does not see, such as a migration.

### Time zone of cron expressions

Nothing to change: without `cron.timezone` the expressions are read in the time zone of the process, as in 6.x. With
`cron: { timezone: "Europe/Berlin" }` they are read in that zone, which moves every cron trigger of the project by the
difference to the process zone. A time in the hour that zone skips for daylight saving time does not run that day, and a
time in the hour it repeats runs twice.

### HTML and SVG that nest deep

A text in HTML and an SVG file may have at most 512 elements inside each other, those cleaning takes out included. A write
with more is refused with `400` and `details.reason` `markup-too-deep`; 6.x read it, which took up to 20 seconds for 1 MiB and
stopped every other request meanwhile. A field is refused as well when its texts have more than 1,000 `<iframe>` elements and
pieces of text directly in them (`frames-too-complex`), or when formatting such as `<b>` or a link stays open around so many
paragraphs that a browser would build more than 20,000 elements for it (`formatting-too-complex`), and an SVG file when one of its styles has more than 100,000 rules,
declarations and comments, or when its styles take more than `maxBytes` once they are copied to the elements (see
[Limits](../packages/sanitize-svg/README.md)). Content that people write does not come near: a list in a list takes two
levels, of 22,045 SVG files of a Linux desktop none has more than 16, and formatting inside its paragraph does not count at
all.

The API answers with what is stored already as before, but a site that reads its texts to the same limits shows the page
without such a text. An entry with such a text cannot be saved with it, brought back from the
trash or restored from a version. The version stays, and the entry stays in the trash until its time there ends. `kestrel
upgrade data --db <copy>` lists such texts as [`data/deep-html`](#data-deep-html), those in the trash on their own.

### Request body limits

These limits changed, all to protect the server from bodies, which are read and parsed before any step runs, so before
authentication.

- `http.maxJsonBodyBytes` is 1 MiB. A body that is not `multipart/form-data` above it answers 413 before the pipeline
  runs. Raise it in the `http` block (never above `maxBodyBytes`), or give `createKestrelHandler` the same
  `maxJsonBodyBytes`. Multipart keeps `maxBodyBytes`, but its text fields together have the limit of a JSON body.
- The h3 adapter answers 408 to a body that is not multipart and takes longer than 30 s to arrive. Raise
  `jsonBodyReadTimeoutMs` for slower clients; `bodyReadTimeoutMs`, unset by default, still bounds every body,
  multipart included, and wins when it is lower.
- The core server answers 408 to a body that takes longer than `http.timeouts.requestMs` (30 s) after the headers. Node
  checked that limit only every 30 s, so a slow upload had up to twice the time. Raise it for clients that upload over
  slow connections. `requestMs: 0` used to leave a body without a deadline; a body now has 30 s then, so write the time
  the slowest upload needs instead of `0`.
- The bodies of all requests together are limited to eight times `maxBodyBytes` plus four times `maxJsonBodyBytes`
  (84 MiB with the defaults), each counted until its run has ended. The two parts are separate: 4 MiB for JSON bodies and
  form fields, the rest for uploads. A request whose body does not fit answers 503 `TRANSIENT` with `details.reason`
  `body-budget` and `Retry-After`. A client that sends more than eight uploads of the largest size at once, such as an
  import script, waits that time and sends the request again, or sends fewer at once.
  Set `http.maxBufferedBodyBytes`, or `maxBufferedBodyBytes` of `createKestrelHandler`, to raise or lower the part for
  uploads, and `maxJsonBodyBytes` to change the part for JSON. With the default limits, both parts full take up to
  480 MiB of memory. For a container with less, lower `maxJsonBodyBytes` first;
  [`configuration.md`](configuration.md#request-bodies-held-at-the-same-time) has the measured factors and an example.

`transfer-default` admits an import entry of up to 8 MiB (`maxEntryBytes`), so an import can store a document that no
editor can save any more, because saving sends the whole document as one JSON body. `kestrel check` does not read stored
documents; `kestrel upgrade data --db <copy>` does and reports every collection of the content model with a document above
the project's JSON body limit as [`data/json-body-limit`](#data-json-body-limit). To measure by hand instead, for example a table outside the
content model, run this against a copy of the database (here the collection `pages`; the byte count is the stored size of
every field, close to the size of the JSON body an editor sends):

```
cols=$(sqlite3 <copy> "select group_concat('coalesce(length(cast(\"'||name||'\" as blob)),0)', '+') from pragma_table_info('pages') where name <> 'id'")
sqlite3 <copy> "select id, $cols as bytes from pages order by bytes desc limit 5"
```

A document above the limit (1 MiB unless the config raises it) needs a higher `http.maxJsonBodyBytes` (and `maxBodyBytes` at least as high) before an
editor can save it again.

### Route parameters

A `:param` no longer matches a segment that decodes to `.`, `..`, or a value holding `\` or NUL, and a `*rest`
no longer matches a segment holding `\` or NUL; such a request answers `404`. A percent-encoded `/` was refused
before. A project whose routes only receive ids, slugs and file names sees no change.

### `maxAge` in `redirects.json`

An automatic redirect carries the further field `maxAge` in `redirects.json`, in `redirects.render` and in the answer of
`redirects.lookup`: a client of yours that refuses unknown fields has to accept it, or set `autoMaxAge: false` in
`redirects-default`.

### delivery-static: a moved page keeps its old files for a while

The files at the old path of a moved page are deleted 120 seconds after the page is delivered at its new one, not with the
move, and are public until then. A script or a check of yours that expects the old address to be gone at once waits that long, or set
`movedFilesSeconds: 0`.

### media-default: file names keep every script

A file name keeps the letters, marks and digits of every script; 6.x replaced every other than an ASCII one. An upload
of `фото.jpg` is stored and published as `фото.jpg`, and the `path` of the item holds it percent-encoded. A check of yours
that expects file names of `[A-Za-z0-9._-]` accepts other letters now. A proxy or bucket rule in front of the media that
allows only those, such as an nginx `map` or `location` on `^/media/[^/]+/[A-Za-z0-9._-]+$`, answers `404` for a new name
such as `фото.jpg`: let the last segment be any run without `/`, as `^/media/[^/]+/[^/]+$` does. nginx matches such a
rule against the decoded address, a bucket or CDN rule may see the percent-encoded one, so it has to admit `%` as well. Stored names and addresses do not change. An item
a 5.x release stored is renamed by the storage migration by the same rule.

### delivery-static: outputs of removed types and locales go offline

The first `delivery.resumeStale` on 7.0 unpublishes every status row of `delivery-static` that is not `deleted`
and whose type is not in `types` or whose locale is not in the content model's `locales` (a site without
locales delivers the locale `""`), also when the type or locale was removed in an earlier version, which kept
such outputs online. Their files go a `claimTtlSeconds` later, except at a path a delivered output serves by then.
The pass waits while delivered outputs are marked or rendering or a published document has no output yet; run
`delivery.markAll` or `delivery.checkBuild` to let it through. It logs a warning with the count per type and
locale, lists them in `undelivered` of the result and of `delivery.readStaleStatus`, and runs once per database;
afterwards only types and locales removed later are unpublished.

Before switching, run `kestrel upgrade data` on a copy of the database: [`data/undelivered-outputs`](#data-undelivered-outputs)
names the count per type and locale of the rows that will go offline. To list them by hand on a `persistence-sqlite` copy:

```
SELECT type, locale, COUNT(*) FROM delivery_publish_status WHERE state <> 'deleted' GROUP BY type, locale;
```

Rows of a type missing from `types` or of a locale missing from the model's `locales` go offline. Add the type or
locale back to keep it, or run `delivery.publishAll` for it after the update to deliver the pages again.

### Content the schemas no longer declare is not delivered

A block type or a member taken out of the schema of a `json` field stays in the stored entries. 6.x gave it out with the rest:
in the JSON of a public read, in the state of a hydrated page, in the search index and in the data files. In 7.0
`delivery-static` leaves it out of everything it writes, without a setting. Three things remain:

- Add `content.dropUndeclared:<type>` to every pipeline a visitor reads documents from. It stands after the read
  (`site.resolve`, `content.get` or `content.list`) and after `site.omitHiddenBlocks`, and before `site.resolveLinks`. Leave it
  out of every read an editor saves from: the save would delete what the read left out. `kestrel check` names each pipeline
  that lacks it (`undeclared-content-delivered`).
- Files written by 6.x keep the old content until the page is rendered again. Publish every page once, as described in the
  next section; the search index, `llms-full.txt` and the data files follow once the pages are done.
- A page that shows something the schema does not know, because its component reads a member nobody declared, loses it. Declare
  the member before the update. This goes for `noindex` in the `seo` field too: a page that has it stored stays out of the
  sitemap, the llms files and the search index, but its own robots meta is gone when the schema does not declare `noindex`.

A block that is hidden stays hidden: where the schema does not declare `hidden`, the block is left out as a whole.

`kestrel upgrade data` counts the stored parts by name before the update ([`data/undeclared-content`](#data-undeclared-content)),
and `kestrel check --db` and `kestrel update prepare` print the same text.

The parts stay stored until somebody saves the field. In 6.x such a save deleted them without a word; now `content.update` and
`content.set` answer `409` with `details.reason` `undeclared`, the places and the number, and delete them only when the request
carries `?dropUndeclared=<total>`. After that they are gone from the entry, and only the version history still has them. Four
things follow:

- A client that saves entries has to show this refusal and send the request again with the number once somebody agreed. A script
  that writes such a field needs the parameter too, or it is refused at the first entry that holds such a part. When `unhidden` is above 0, say
  that this many hidden blocks become visible to visitors.
- A client that confirms imports sends `removeUndeclared: true` when somebody agreed to lose such parts for the whole import;
  `kestrel transfer import` takes `--remove-undeclared`. Without it the import skips an entry whose stored document would lose
  parts, and one that holds parts in the file, which 6.x refused as invalid. A file exported before the update holds what the
  site stored then, so this concerns files of 6.x as well.
- To keep the parts, declare them in the schema again before anybody saves, then run `kestrel upgrade data --db <copy>` on a
  new copy. Nothing cleans HTML in a part nobody declares, not even a restore, since nothing says that it is HTML. Visitors do
  not get it as long as the part is undeclared; from the moment it is declared again they do, as it is stored.
  [`data/unclean-html`](#data-unclean-html) names each such text.
- A role with a field grant is asked about the fields it sees alone. When it applies a working copy or restores a translation that
  would delete such parts in another field, the answer is `400` with `kept-undeclared` and no number; an account that sees every
  field has to do it.

An older version that holds such parts can be restored now, which 6.x refused, and so can an entry of the trash. The parts
come back as they were, and the answer names them in `_undeclared`. In a restore pipeline of your own, write
`validate.check:<type>.<field>?origin=trash` and `validate.sanitize:<type>.<field>?origin=trash` behind `content.loadTrash`,
and the same steps with `?origin=revision` behind `revisions.restore`; the boot warns about a missing origin
(`undeclared-in-version`, `trash-entry-refused`). A role with a field grant gets `_undeclared` only when the grant names it. A
file that only such a part uses can be deleted, since nothing tells that a text there is the id of a file; an internal link in
it still counts. Where a declared block type for the same place keeps a file under a member of the same name, the file counts
as used all the same, and deleting it answers `409`.

The values of a field that was removed from the content model come back as well: they stay in the database as before, and an
entry of the trash keeps them beside its other values. No answer shows them. When the database has no place for one any more,
another entry holds a value that had to be unique, or the entry holds a text or a value no step can write,
`content.requireRestorable` answers `409` with the parts in `details.omit`; ask the editor, and send the same request with
`?omitFields=<names>` to restore the entry without them. In a restore pipeline of your own, put `validate.findUnrestorable:<type>?html=<fields>` before `content.requireRestorable`, with the
fields that hold a text in HTML as a whole; without it an entry with such a text is refused and stays in the trash. A
workflow state the site no longer has comes back as the initial one, and `_replaced` in the answer names both. Two kinds of
entries still stay in the trash: a translation into a language the site no longer has (`409`, `language-removed`), until the
site has the language again, and an entry with a field over the size limits, which is `maxNodes` and `maxDepth` of
`validate-jsonschema` for a field with a schema, until these are raised, and 512 lists and objects inside each other for any
field, which [`data/deep-json`](#data-deep-json) names before the update.

An entry with a value above `maxDepth` or `maxNodes` of `validate-jsonschema` can no longer be delivered, because nothing can say
what in it is undeclared. Writes refuse such a value in 6.x already, so it is only there when the limit was lowered or the
value was stored before the field had a schema. Its page goes offline, and the log and the state of the page name the field,
the cause and the fix.

### delivery-static: a page shows only the values of its own language

In 6.x a field that was never entered in a translation showed the value of the default language on the page, in `sitemap.xml`,
`llms.txt`, `llms-full.txt` and the search files, while the default language was published. In 7.0 `fallback` of `delivery-static`
is `false` by default: a page holds the values of its own language and those all languages share, and an empty field stays
empty. An address was never taken from another language, so links, the language switcher and the languages a page has stay as
they are.

**Pages hidden from search engines.** `noindex` is a member of the SEO field. A translation without SEO details of its own
took it from the default language and stayed out of search engines, `sitemap.xml` and `llms.txt` with it. From 7.0 on they get
it. Set `noindex` in each translation that is to stay hidden and save it before the update.

Before the update, run `kestrel upgrade data` on a copy of the database. It names each published translation that is hidden
that way only ([`data/inherited-noindex`](#data-inherited-noindex)), and each other one with fields only the default language
fills ([`data/inherited-values`](#data-inherited-values)). Fill what is to be on the page, or leave it empty on purpose.

The project then has one of two forms, and the pages and the live answer have to agree in it:

- Each language for itself: nothing in the config of `delivery-static`, and no `fallback=true` in the steps `site.resolve` and
  `site.resolveLinks` of the pipelines that answer a page.
- As in 6.x: `fallback: true` in the config of `delivery-static`, and `fallback=true` in `site.resolve` as before. The step
  has never filled anything without it.

The index files are written again with the first export after the update. A page takes the change when it is rendered next, so
render every page once, see [below](#delivery-static-publish-every-page-once). `fallback` of a data file is an option of its
own and stays as it is set.

### delivery-static: publish every page once

In 6.0.0 to 6.1.0 a page that was withdrawn or moved while it was being rendered could overwrite the file of the page that
took over its address, and nothing rendered that page again. 7.0 no longer does this, but it does not look for files
damaged before. Render every page once after the update:

- A project whose boot pipeline runs `delivery.checkBuild` with a build id that changes with every deploy does this with the
  first start on 7.0, which marks every output; they are rendered in the background.
- Any other project runs "publish all" (`delivery.publishAll:<type>`, or `delivery.markAll:<type>` in the background) for
  every delivered type.

This repairs every page that is delivered. In both cases, also look at the addresses that are redirected by then, because
rendering stores no new file there. Status rows get the new column `writtenHashes` with their next render, the hash of the
files the page itself stored. A page that is already redirected at its first render on 7.0 has no such hash, so with
`redirectedFiles: "keep"`, the default, it keeps whatever is stored at its address, also the text of another page. For each
of them the log has one warning, `… is redirected and keeps the files stored at <path>, but its status row does not say
whether its own render stored them`. When the redirect is answered in front of the files, nobody sees these files.
Otherwise open each named address without the redirect, and if one shows another page:

1. Set `redirectedFiles: "remove"` in the config of `delivery/static` and restart.
2. Publish the named pages once, or run "publish all". This removes the kept files of every redirected page it renders, so
   those addresses answer `404` until the redirect answers them.
3. Set the option back to `"keep"` and restart.

After a rollback to 6.x and another update, a page saved in between counts as one without a hash; the same applies to it.

A file whose content no longer has that hash counts as the output of another page: `llms-full.txt` and the search index take
no text from it, and a redirected page does not keep it. A job of your own that rewrites delivered HTML in place, to minify
it for example, therefore belongs in the renderer.

### Media and images

- **A focus or crop is saved against the version that was read** (`images-default`). `images.attach` gives a signed-in
  reader `framing.updatedAt`, and `images.setFraming` takes it as `?expectedUpdatedAt=` (`0` for none) and answers `409`
  with `details: { reason: "stale", updatedAt }` when the framing changed since. A save whose content is stored already
  succeeds. Without the parameter nothing changes for a client; to refuse such a request, put `images.expectFraming` in
  front of `images.setFraming`, and then a script of your own that sets crops sends the parameter. Where the admin
  replaces originals, `images.reframe` behind `media.replace` fits the stored crops to the new picture and names them.
  `images_framing` gets the column `originalHash` at start-up; a stored row needs no converting.
- **Texts of a file are written against the version that was read** (`media-default`). `media.update` takes
  `?expectedUpdatedAt=`, the `updatedAt` of the item as the client read it, and answers `409` with
  `details: { reason: "stale", updatedAt }` when the item changed since; read it again and compare. Without the
  parameter nothing changes for a client, except that two changes at the same time, such as the texts of two
  languages, are both kept. To refuse a change of `alt`, `title` or `description` without it, put the new step
  `media.expectTexts` in front of `media.update` in the pipeline behind `PATCH /media/:id`; a rename, a move and a
  change of the provenance pass without it.
- **`unstrippableImages` defaults to `"reject"`** (`media-default`). While `stripImageMetadata` is on, an upload of an
  AVIF, HEIC, HEIF, TIFF or JPEG XL image, or of a JPEG, PNG, WebP or GIF that cannot be read to its end, is refused
  with `UNSUPPORTED` (415), so a phone's HEIC that was stored before is now an error for the editor who uploads it.
  Items already stored stay as they are. To keep the earlier behaviour set `unstrippableImages: "store"` in the
  config of `media/default`; the README of `media-default`, section "Images whose metadata cannot be removed", has
  the details.
- **`limitInputPixels` defaults to `52000000`** (`images-default`). The earlier default was the image library's own
  limit, `268402689`. An original with more pixels fails to decode: a new upload gets `failed` variants with
  `cannot decode`, and an existing item gets them the next time it is planned again (a new size, a changed spec,
  format or framing). Look for originals above 52 megapixels before the update, or set
  `limitInputPixels: 268402689` to keep the earlier limit.
- **One picture renders at a time** (`images-default`, `renderConcurrency`, default `1`). A wiring that rendered
  several pictures at once in 6.x renders them one after another: `events-direct`; `events-queue` with
  `relayPipelines: "all"`, the default, and `events.relay` in the upload pipeline; and `generateImageVariants` and
  `refreshImageVariants` in separate lanes. With inline delivery, uploads that arrive together answer one after
  another; a queue that renders outside the upload avoids that. To restore the earlier behaviour set
  `renderConcurrency` to the number of pictures that may render at once, up to 16. Each one needs memory of its own;
  the README of `images-default`, section "How many pictures render at the same time", has the details. A crop saved
  while another picture renders is stored and answered at once with `pending` variants, and renders in its turn.
  `events-queue` counts the wait as run time: a run that waits longer than `runTimeoutSeconds` (unset by default) counts
  as a failed attempt, and one that waits longer than `lockTtlSeconds` (default 300) is delivered again, by another
  process that shares the queue as a failed attempt, up to `dead`; its picture still renders, once. This concerns
  `relayPipelines: "all"` with `events.relay` in the upload and no lane for the image pipelines, image pipelines in
  several lanes, and several processes on one queue, when many pictures arrive at once. Either put all pipelines that
  run `images.generate` or `images.refresh` into one lane, or raise `lockTtlSeconds` and `runTimeoutSeconds` above the
  longest wait. While a run has waited for longer than 60 seconds, the log carries a warning with the time waited, at
  most one a minute. Keep a cron trigger on `images.resume`: it renders what still waited when the process stopped, and
  the start warns (`resume-without-trigger`) when no trigger runs it.
- **Stored originals are checked for metadata.** No migration runs: an original stored by 6.x has no recorded state,
  and a JPEG, PNG, WebP or GIF without one counts as not yet looked at. While there are such originals, the boot of
  the instance reports a `metadata-pending` warning with their number; `kestrel check` boots a scratch copy and does
  not read the stored rows, so it cannot show it. Run the step `media.stripStored` (the pipeline of `examples/minimal`
  behind `POST /admin/media/strip-stored`) until `pending` in its answer is 0 or
  counts only the items whose `reason` in `failed` is `missing` or `not-as-recorded`; use `limit` and `after` to page through
  a large library. It rewrites each original and its public copy without EXIF, GPS position, camera and the like, and
  **it cannot be undone**: the metadata is gone from the stored file (the checksum it had before stays in
  `sourceChecksum`), so take a backup first if the files are not kept elsewhere. Public copies are served as
  `immutable` for a year, so a CDN or a browser that already fetched one keeps the file with its metadata: purge the
  cache for the media paths after the run. An original whose bytes are missing stays in the count, and the step names it
  under `failed`: put its bytes back from a backup or trash the item to end the count. So does one that is not the original its row
  records (`not-as-recorded`): put the recorded one back or send the right file with `media.replace`. While `unstrippableImages` is `"reject"`, the boot also reports `metadata-uncleanable` with the ids of
  stored originals that the setting would refuse today, an AVIF, HEIC, HEIF, TIFF or JPEG XL file or a JPEG, PNG, WebP
  or GIF that cannot be read to its end: convert or save the file as JPEG or PNG, upload it, point the pages at the new
  item, then trash and purge the old one. With `"store"` that warning is not raised, and the list stays in the answer
  of `media.stripStored`. A fresh installation never shows either warning, under either value.
- **`images.prune` always removes the paths.** `POST /admin/images/prune` takes only `{ sizes }`; a body with
  `removePaths` answers `400`. A pruned size no longer leaves its paths answering the original: the variant row, the
  private blob, the public copy and the retired paths of the size are deleted, and the paths answer `404`. Pages that
  were published with a link to a pruned path show a broken image until they are published again. A path that a
  6.x prune retired keeps answering the original's bytes after the update; to remove it, send `images.prune` the
  size name again: it accepts a size that has only retired paths left and deletes them. A client of the
  endpoint, such as an admin front end written for an earlier release, must drop `removePaths` from its request.

### audit-persistence: `retentionDays` defaults to 90 days

Before 7.0, a project without `retentionDays` kept every audit entry: `audit.prune` answered `400` and the module
reported the boot warning `retention` at every start. From 7.0 the default is 90 days, so `audit.prune` removes
every entry older than that. The boot warning `retention` now appears only while `retentionDays` is not set and
entries older than 90 days exist: it names their count and says the next `audit.prune` removes them, and it ends once
none is older. The default changes nothing for a project that wires no
`audit.prune` trigger; a project that does has deleted nothing so far and starts to with its next run.

Before you update, look in `kestrel.config.ts` for the `audit-persistence` entry and for a trigger whose pipeline runs
`audit.prune`. If the entry has no `retentionDays` and a prune trigger exists, set `retentionDays` to the number of
days your own policy names, or to the number of days of entries you want to keep, before the first run on 7.0:

```ts
{ use: "@michaelthielemann/kestrel-audit-persistence", config: { retentionDays: 365 } }
```

[`audit/retention-days`](#audit-retention-days) finds the entry and asks for the number of days, so `kestrel upgrade fix`
writes it for you; the boot warning stays the signal for a project that did not run it.

### `boot()` takes its modules keyed by `use`

`BootInput.modules` of `boot()` and `checkBoot()` is a record keyed by the `use` of the `config.modules` entry that names
the module, not a list that is paired with `config.modules` by position:

```ts
await boot({
  config,
  modules: { "@michaelthielemann/kestrel-persistence-sqlite": persistenceSqlite, "./modules/notes.ts": notes },
  pipelines,
});
```

`config.modules` alone decides what runs and in which order. A `use` without a key stops the boot with
`module-not-loaded`, naming it; a key no entry lists is ignored, so one registry of imported modules can serve every
config. `loadModules()` returns the record, which a host that passes its result straight to `boot()` does not notice.
A host that built the list itself keys each module by the `use` of its entry; one that mapped over the loaded modules
maps over `Object.entries()` instead. `module-count` and `module-entry-mismatch` are gone, since the order of the
modules no longer matters. `StepCatalogue` takes the record. `kestrel upgrade` has no rule for this: it is the call
in the project's own code.

A host package's plugin returns `LoadedProject.input` in the same shape. `PLUGIN_API_VERSION` is `9` and
`PLUGIN_API_MIN` is `9`, so a host that declares a lower `pluginApi` is reported as outdated and not run.

### A host that calls `boot()` itself passes `localStart`

Every `kestrel update prepare` and `update deploy` starts the release on a copy of the data, also when no content
migration is pending. `kestrel start` and the server of a host package say so to `boot()`. A server entry of your own
does it itself, and writes the report the tool reads:

```ts
import { boot, localStartRequested, writeBootReport } from "@michaelthielemann/kestrel";

const kestrel = await boot({ config, modules, pipelines, localStart: localStartRequested() });
writeBootReport(kestrel);
await kestrel.start();
```

Without `localStart` the copy behaves as the deployed app: it runs the cron pipelines and the queue, and with a
configuration that names the blob store directly it writes there, a new replica generation included. `kestrel update`
refuses such a release after its first start, naming the host.

When that happened with the blob store of the deployed app, run a pipeline with the step `replication.snapshot` on the
deployed app before it restarts, for instance with `POST /admin/replication/snapshot` of the example project. The deployed
app goes on writing into its own, older generation, and a start on an empty disk restores the newest one, which is that
of the copy: everything saved since would be missing. The snapshot begins a generation that is newer again.

`KESTREL_LOCAL_START` belongs to the tool: when it is set
on the deployed app, a start without a database file ends with `local-start-without-database`. `kestrel upgrade` has no
rule for this: it is the call in the project's own code.

### Database files are created for their owner only

From 7.0 on a new database file, and every new copy of it, is created with `0600`, or `0660` where its directory lets
the group write; the user mask no longer decides. Existing files stay as they are. See
[Permissions of the database files](operations.md#permissions-of-the-database-files).

Check what reads these files under another user before the update: a backup program, a second process, a script that
copies a snapshot, or a container that runs with another user id. Give it the user of the service, or a shared group
on the data directory with setgid and group write (`chmod 2770`); without setgid a file gets that group only when it is
the group of the process that creates it, and is `0600` otherwise. `kestrel upgrade` has no rule for this: it is the setup of the machine.

### Host plugins: `readyPath`, `exportChecks` and `migrationSwitches` are gone

The members of `OpsFacts` (the answer of a host plugin's `ops` hook) were deprecated in 6.1.0 and are removed in 7.0,
together with the same members of the facts `kestrel update bundle` writes into `bundle.json`. No update step read
them. A plugin written in TypeScript no longer type-checks while its `ops` hook returns one: delete the member. A plugin
that still returns one at run time keeps working; `kestrel update` ignores it. The readiness path of a local start is
`update.localBoot.readyPath` of `kestrel.environments.json`. `kestrel upgrade` has no rule for this, since the plugin's
source is not part of the project it checks.

### kestrel-ops: restore asks when a key of the stored data differs from the backup's

`kestrel backup create` records salted fingerprints of the app's secret environment variables in the manifest, and
`kestrel restore --backup` compares them with the running configuration before it stops the app. A differing key the
host names in the new `storedDataSecretEnvNames` of its `ops` hook (the keys that seal second factors and known
devices) makes the restore ask: it stops unless the answer `secrets-changed` accepts it, which `--yes` never gives, so
a script that restores a backup after such a key changed has to supply the answer in its answers file. Any other
differing key is only a warning, and without `storedDataSecretEnvNames` every differing key is. Backups written before
7.0 carry no fingerprints and are reported as not checkable.

### kestrel-ops: name the tables that hold only instance state

An update whose verification fails goes back on its own only when the new release wrote no stored content since its start.
A release also writes for itself, such as the outcome of a render, and without more knowledge the tool has to count that as
content too. The modules of Kestrel name their tables that hold nothing else themselves, so a project that uses only these
has nothing to do.

A module of your own names its tables in `instanceState` of its definition:

```ts
export default defineModule({
  name: "search/words",
  instanceState: { search_index: "the words of the stored documents, built again from them" },
  // …
});
```

For a module you cannot change, the host plugin names them in the new `instanceStateTables` of its `ops` hook, a list of
table names. Name a table only when every row comes from other stored data, the configuration or the build and the module
writes it again after a start on an earlier state. A table in which one row is there because a person entered or decided
something does not qualify: a rollback discards named tables without a question. `update prepare` and the gate of a deploy
refuse the tables of Kestrel with stored content in that list, such as the media library, the accounts, the audit log or
the versions, and every content type that is recorded in the database; a release before 7 records none. They cannot check
a table of your own module. A table that nobody names holds the rollback, and the message lists it.

A module of your own that converts stored content beside the running server answers the tables it changed in `settled` of
its definition, see [Work beside the running server](submodule-template.md#work-beside-the-running-server).

### kestrel-ops: the modules name where their files are

`kestrel.environments.json` no longer has to repeat the prefixes of the modules, and a file no entry mentions is no longer
missing in a backup. A host plugin collects the parts of the blob store in the new `blobAreas` of its `ops` hook from
the `blobAreas(config)` functions the module packages export:

```ts
import { blobAreas as deliveryAreas } from "@michaelthielemann/kestrel-delivery-static";
import { blobAreas as mediaAreas } from "@michaelthielemann/kestrel-media-default";

ops: () => ({
  blobAreas: [
    ...mediaAreas(mediaConfig).map((area) => ({ ...area, module: "media" })),
    ...deliveryAreas(deliveryConfig).map((area) => ({ ...area, module: "delivery" })),
  ],
});
```

`backup-blobstore`, `delivery-static`, `images-default`, `media-default`, `redirects-default`, `replication-sqlite` and
`transfer-default` export the function. A module of your own that stores files gets an entry with its prefix and a role:
`delivery` for files of the public site, `derived` for files it writes again, `transient` for files of running work. With
any other role its files are backed up and put back, and no command deletes them. A prefix that ends with `/` stands for
every file under it, any other one for exactly that file; `rest: ".*"` makes it stand for every file that begins with it.
When the configuration cannot be read, return the reason in `blobAreasProblem` instead of throwing; when only one module
cannot be asked, return the areas of the others beside it.

An existing `kestrel.environments.json` keeps working. Before the first backup or deploy with 7.0:

1. Run `kestrel status --env <name>`. Its line `files:` shows where the replica, the originals and the public site are.
2. When it reports that `app.replicaPrefix`, `app.mediaPrefix` or `app.deliveryPrefix` names another place than the
   modules, remove that line. Until then every command that writes ends with exit 2. If the app runs with
   this configuration, the entry was wrong before too, and the backups so far lack the files it should have named.
3. When it warns about files in no area, decide whose they are. Those of your project belong in a backup and need
   nothing, or a named area to end the warning. Those of another system in the same bucket would be copied into every
   backup: list their prefixes in `app.foreignPrefixes`.

Backups now also hold the stored files outside the originals and the public site, under `stored/` of the backup location,
so the first one copies them and takes longer. `kestrel restore` and an update rollback put missing ones back and delete
none. Backups of 6.x restore as before; a 6.x kestrel-ops ignores these files in a backup of 7.0.

`kestrel status`, `backup prune` and every form of `restore` load the host plugin now. A plugin that is refused, fails or is
built for another kestrel no longer ends `kestrel restore --backup` with exit 2: the prefixes of
`kestrel.environments.json` apply, the output names the reason, and every secret variable that differs from the backup's
needs the answer `secrets-changed`, since it is unknown which of them the stored data depends on.

Code that calls `@michaelthielemann/kestrel-ops`: `precopy(ctx)` takes no prefixes any more, and `OpsContext.env` is an
`OpsEnvironment`, which `resolveEnvironment(environment, facts)` makes from an entry of `kestrel.environments.json`.

### Restores need a checksum

From 7.0, `replication-sqlite` and `backup-blobstore` refuse to restore a snapshot, WAL segment or backup that has no
SHA-256 checksum next to it. 6.1 writes one next to everything it uploads; 6.0 and earlier wrote none. A start on
an empty disk that finds only objects without a checksum fails to boot, and `replication.prepareRestore` and
`backup.restore` answer `409`. What to do before the switch depends on how the project runs:

- **Deployed with `kestrel-ops`:** nothing. The update rebuilds the 6.0 replica, checking every checksum that
  exists and reporting the objects it applied unchecked, and promotes a generation with a checksum, which 7.0 starts
  from. A generation whose `sealed.json` names a Kestrel version, which 6.1 and later write, is rebuilt only from
  checked objects.
- **Without `kestrel-ops`, on a disk whose database file survives the start:** start 7.0, then call
  `replication.snapshot` and `backup.run` once. The start does not restore anything, and an app that writes nothing
  starts no new generation, so without the call the replica and the backup stay without checksums.
- **Without `kestrel-ops`, on a disk that is empty at every start:** move to 6.1 first and call
  `replication.snapshot` and `backup.run` once there; then switch to 7.0.

Generations and versions written before these steps stay in the store until retention removes them. A point in time
before the switch is restored with `kestrel restore --at` of `kestrel-ops`, which rebuilds such a generation
unchecked and reports it, not with `replication.prepareRestore`, which refuses it. When a start of 7.0 refuses an
object without a checksum, its boot error names these ways; none of them needs the 7.0 app to run. For
`backup-blobstore` it also names a repair in the store: copy the newest version `<key>.<time>` that matches its
checksum over `<key>`, and its checksum `<key>-sha256.<time>` over `<key>-sha256`.

With `versions: 0`, `backup-blobstore` has no version to check `<key>` against when a `backup.run` stopped between
its upload of `<key>` and of the checksum, and the start refuses that backup. The boot error names a repair in the
store: download `<key>`, look at its newest entries, since it can be an older backup whose upload arrived late, check it
with SQLite's `integrity_check`, and write `{"sha256": <hex>, "size": <bytes>}` over `<key>-sha256`. A `backup.run` from an empty database replaces the only backup. Setup warns when `restoreOnStart` is
on with `versions: 0`.

### replication-sqlite: a full disk under 6.x

On 6.0.0 to 6.1.0 a full disk can make the replica wrong. A write that failed for that reason and was rolled back is in
the replica all the same, the writes after it are missing, and after the next checkpoint the replica cannot be restored
at all. Every sync reports success, and neither the health nor the log says that the replica is wrong.

**Before the switch.** Switching to 7.0 restarts the app. Where the next start or `kestrel-ops` works from the replica,
such as on a disk that is empty at every start, do these three steps before every switch to 7.0, also when you know of no
failure. Do them while the app still runs, do not restart it before, and do not open its database with another program.

1. Make room on the disk if it is full.
2. Save something in the app, such as an entry in the admin, and check that it was saved. This write replaces what a
   failed one left in the write-ahead log.
3. Call `replication.snapshot`. It answers the name of the new `generation`.

From 6.0, these steps come before everything in [Restores need a checksum](#restores-need-a-checksum), also before a move
to 6.1.

Then switch. The order matters: a snapshot taken before such a write does not help, because the next sync ships the
failed write again. When another write fails before the switch, start over at the first step. The generation before the
new one stays wrong, so do not restore to a point in time between the failure and the snapshot. The three steps work on
6.0.1 and on 6.1.0.

**After a restart on an empty disk.** When the app has already restarted from a wrong replica, one of two things happened:

- **It runs, and what was saved last is missing.** The database lacks every write after the failed one and holds the
  failed one, and its integrity check passes, so nothing reports it. Compare the newest entries with what the editors
  remember. The missing writes are in no generation of the replica, and going back to an earlier time does not bring them
  back. Only a backup that `backup.run` uploaded between the failure and the restart holds them; `kestrel backup create`
  copies the database out of the replica, so its backups lack them too. The first sync after the restart writes a new
  generation, and from then on the replica matches the database.
- **It does not start.** The boot error says that the database rebuilt from the newest generation fails SQLite's
  `quick_check`. 6.x says `failed quick_check`. Go back to a time before the failure; what was saved after it is lost
  unless a backup of `backup.run` holds it. The log line of the failed write has the time.
  - With `kestrel-ops`: `kestrel restore --at <time>`. It asks for the answer `unreadable-current`, because it cannot read
    the newest generation. `kestrel restore --to local <dir> --at <time>` writes the same state into a directory first,
    without touching the app, so you can look for the right time.
  - Without `kestrel-ops`: rebuild the database with `restoreFromBlobs` of
    `@michaelthielemann/kestrel-replication-sqlite/impl` and `{ at: <time in milliseconds> }`, with
    `{ acceptMissingChecksums: true }` for a replica of 6.0. Then place it as in
    [Put the rescued database back](operations.md#put-the-rescued-database-back).

### replication-sqlite: an upload that arrives late after going back to 6.x

When the upload of a snapshot fails without an answer, 7.0 writes `abandoned.json` into that generation, and 7.0 and its
`kestrel-ops` leave the snapshot out if the store finishes the upload later. 6.x does not know the file. After going back
from 7.0 to 6.x, a start on an empty disk takes such a snapshot when it arrives late and sorts after every other
generation, and then lacks what was saved after it. 7.0 tries a new snapshot, which sorts later, at intervals of a
minute to an hour until the store takes one, so this concerns an app that stopped before that. `kestrel update rollback` and `kestrel restore` place a
generation that sorts after all of these, and are not affected.

Before you start 6.x by hand on an empty disk, start 7.0, call `replication.snapshot`, and go back once it reports
success. The new snapshot holds the whole database and sorts after every generation 7.0 gave up, so it does not matter
whether one of their uploads still arrives.

When 7.0 cannot be started any more, list `<prefix>gen/` and move every generation that holds `abandoned.json` and sorts
after the newest good one, which has a `snapshot.db` and no `abandoned.json`, out of `<prefix>gen/`, with all its files.
This does not cover an upload that arrives after the move: the snapshot is then back under its old name, and 6.x takes
it.

### replication-sqlite: alerts on `lastSyncAt`

`lastSyncAt` of `replication.readStatus` now goes on while the disk of the database is full, because the sync still ships
every change; only the write-ahead log cannot be written back into the database file. An alert on an old `lastSyncAt` or
on failed syncs does not notice that any more. Let it read `notes` as well: `write-back-failed` for a disk that needs
space, `sync-behind` for a replica that lacks changes.

It also goes on while the store does not take a snapshot. 7.0 tries such a snapshot again at growing intervals of up to
an hour, where 6.x uploaded the whole database with every sync. The syncs still fail until it is stored, and the note is
`snapshot-failed`. Do not restart the app while it stands, unless the fix needs it: before the first snapshot of a
process is stored, nothing is shipped and every sync uploads the whole database, as in 6.x.

### replication-sqlite: `siteId` is required

The config of `replication-sqlite` needs `siteId` from 7.0; a start without it fails with `invalid-module-config`.
The value names the site the replica belongs to, as any string, and two values name the same site only when they are
equal character by character. Give every environment its own value, such as one read from a setting that is not part
of the blobstore's credentials, since a value stored beside them travels with a copied configuration and protects
nothing. Do not derive it from the site address: the address is the setting that is corrected or moves, and every
change would stop the start.

Set the value on the platform before the update. `kestrel update deploy` cannot know which variable a project reads it
from, so a host plugin names that variable in the new `requiredEnv` of its `ops` hook, with the text that says how to
set it. A deploy that finds it neither among the app's own variables nor in the configuration of the release then asks
`missing-env` before it stops the app, which `--yes` does not answer, and `kestrel update prepare` warns about it; without
the entry the app is stopped first, and the new release refuses to start. When the app gets the value in another way,
such as from a variable group of the platform or a bound service, answer `"missing-env": "accept"` in the file for
`--answers`. The answer names no variable: in a file that is kept for later updates it also accepts one a later release
starts to need, so remove it after this update.

```ts
ops: () => ({
  requiredEnv: { REPLICA_SITE: "set REPLICA_SITE on the app to a name of this site that no other environment has" },
});
```

The first start with `siteId` takes over a replica that has no `<prefix>replica.json`, which includes every replica
written before 7.0, writes the file and logs one line. From then on a start with another `siteId` fails before it
restores or writes anything. A deliberate move, such as a new domain, replaces the file with
`{ "siteId": "<new value>" }`. `kestrel-ops` records the value in each backup and refuses to place a backup
under a file that names another site.

### A field whose column has a type of the other kind stops the start

`persistence-sqlite` refuses a field declared as a number or boolean whose existing column is stored as text, or a
field declared as text or JSON whose column is stored as a number, where 6.x logged a warning at every start
("is declared as REAL but stored as TEXT") and went on. The module that declares the field fails to boot. Before the
switch, look for that warning in the log of the running 6.x instance, or run `kestrel upgrade data`, whose
[`data/column-type`](#data-column-type) finding names the collection, the field and the declared and stored type of
each such field. For each field, either declare the
field with its stored type again, or, to keep the new type, rename it in two phases as described under
[model-underscore-field](#model-underscore-field): add a new field with the new type, copy the values over with a
migration, then remove the old field.

### A replica generation stamped ahead stops the start

The rebuild of a missing file at the start refuses a generation whose snapshot is stamped more than five minutes
after the machine's time, where 6.x restored it and reported the boot warning `generation-ahead`. Check that the
clocks of the machines that write the replica are right before the switch. When the start refuses, correct the
clock, or move the named generation out of `<prefix>gen/` to start from the one before it.

### backup-blobstore: `source` is required

An entry of `backup-blobstore` without `source` stops the start (`invalid-module-config`); 6.x uploaded `file` itself
and logged a warning. Add a step `persistence.snapshot:<path>` before `backup.run` in the pipeline that backs up, and
set `source` to `<path>`: next to a running `persistence-sqlite` database the `-wal` file is not part of the file
itself, so a copy of it can lose transactions or be unusable. `backup.run` answers 500 and uploads nothing when
`source` names `file` itself and `<file>-wal` holds data.

### A storage fault makes the instance not ready

`persistence-sqlite` turns `reportStorageFaults` on by default: after a call failed with a full disk, an I/O error,
a corrupt or foreign database file or a read-only database, `health()` reports `ok: false` with
`restartRequired: false` until the process restarts, so `kestrel.health()` is not ok and a readiness probe takes
the instance out of rotation. A platform that restarts the process on a failed readiness check restarts it again and
again while the disk stays full; let it restart only on `restartRequired`, which the `/health` endpoint answers with
503, or set `reportStorageFaults: false` to keep the 6.x behaviour. A `snapshot()` whose copy finds its target disk
full is no longer recorded. The new `restartOnStorageFault` asks for a restart on an I/O error or a corrupt or
foreign file; turn it on only where the restart rebuilds the database, such as an ephemeral disk with replication
`restoreOnStart`.

Apart from `restartOnStorageFault`, nothing asks for a restart after a storage fault: `restartRequired` stays
`false`, and the call that failed still answers `500` (`INTERNAL`). Once the disk has room again, restart the
instance yourself; behind a readiness probe it stays out of rotation until then.

### references-default: the index is built while the server answers

In 6.x the first start after a change of the content model or of the config of `references-default` built the
reference index before the server answered anything. It now goes on beside the server after one second, and
until it is complete `references.guard`, `guardAll`, `dropReferenced`, `referrers`, `referrersMany`, `report`
and `scan` refuse with `TRANSIENT` (503, `details.reason` `reference-index-building`, `Retry-After: 5`). A
client of these routes shows that as a wait and never as "not used". A pipeline of your own that runs right
after the boot, such as a scan, is refused the same way; run `references.rebuild` before it, which waits for the
index.

The same refusal now holds from a call of `references.rebuild` until it is complete, also over a restart; in 6.x
such a call blocked the server instead. The start also builds the index anew when `migrations/default` has applied a
migration since the last build, and `references-default` is set up after it whatever the order in the config. The
index of 6.x does not record which migrations it knows, so every site with an applied migration, however old, builds
its index once at the first start with this major, even when nothing else changed. A cron that is refused during a
build does its work at its next schedule, and the report of missing targets is empty until the next
`references.scan`. A host with a health route of its own passes the state on with
`publicProgress(kestrel.health().modules)`. See `docs/operations.md` § The reference index after an update.

**Stop every 6.x process on the database before 7.0 starts.** With `allowConcurrentProcesses: true` or a persistence module
of your own, a 6.x process can still save entries then. It stores their references by its own rules and leaves no sign
of it, so a file in use can count as "not used". If one did run beside 7.0, call `references.rebuild` once after it ended.
Between two processes of 7.0 this is noticed: until the entries are read again the steps above refuse.

### site-default: new paths are computed while the server answers

In 6.x a start compared and computed the paths of every routed entry before the server answered anything. It now goes on
beside the server after one second. After a change of the routes, `prefixPrimary`, `reservedPaths` or a `liveWhen`, saves and deletes of
routed entries and changes of the mounts are refused with `TRANSIENT` (503, `details.reason` `site-paths-building`,
`Retry-After: 5`) until every new path is stored; pages are served at the earlier paths meanwhile. A client of these routes shows that as a wait
and sends the save again. A start that finds nothing to change refuses nothing.

A script that boots the site, works and stops has to wait after a change of the routes, since a stop leaves the new paths to the next
start and the script would find the earlier ones at every run. `delivery.publishAll` waits by itself, for ten minutes at most; run
it before the index files and the redirects are exported. A script that saves, or that reads addresses, waits after `start()`:

```ts
const isBusy = () => kestrel.health().modules.some((entry) => entry.module === "site/default" && entry.ok && entry.progress !== undefined);
while (isBusy()) await new Promise((resolve) => setTimeout(resolve, 200));
```

`site.planRebuild` stores more than 1,000 changed paths itself, outside the atomic group of `site.applyRebuild`, and saves are
refused with the same reason meanwhile. The first start of this major waits for the new paths when it also changes
the routes, since 6.x did not record which paths it can go on with. A host that calls `createSitePaths` itself calls
`end()` of the paths before it closes the store. See `docs/operations.md` § The path index after a change of the routes.

With several processes on one database, a process of 7.0 whose routes are not those of the stored paths refuses saves of entries with an address
with `TRANSIENT` (503, `details.reason` `site-routes-differ`). A 6.x process beside it does not: it stores addresses by its own
routes, and no start notices. If one did save beside 7.0, run a pipeline with `site.planRebuild` and `site.applyRebuild` once after it ended.
When the 6.x process also started beside 7.0 with other routes, its routes are the stored ones and 7.0 refuses these two steps as well:
restart 7.0 first in that case.

Before you go back to 6.x, stop every 7.0 process, and only then start 6.x. A save 7.0 takes while 6.x stores the paths at its start keeps an address by
the routes of 7.0, and later starts of 6.x do not notice. If 7.0 did run then, stop it and run a pipeline with `site.planRebuild` and
`site.applyRebuild` once in 6.x.

### revisions-default: no 6.x process prunes beside 7.0

With several processes on one database, a 6.x process deletes the versions its retention rules dropped when it read them. A version
that 7.0 names or restores in that moment can be gone, or its restored version be left without a parent.
The same happens to a version a 6.x process restores while 7.0 prunes. Two processes of 7.0 keep both. Stop every 6.x process before
7.0 starts; a 6.x process that must go on for a while runs no `revisions.prune` and has `pruneOnWrite: false`.

### references-default: a migration that is not applied refuses deletes

Only `mode: "off"` of `migrations-default` lets a start pass with a migration that is not applied. In 6.x such a site deleted
media and entries as "not used" although entries that wait for the migration refer to them. Now `references.guard`, `guardAll`,
`dropReferenced`, `referrers`, `referrersMany`, `report` and `scan` refuse with 503, `details.reason`
`reference-index-migration-pending` and `retryable: false`, until somebody applies it; pages and saves go on. Find out before
the update with `kestrel check --db <copy>`, which names every migration that database lacks as `migration-not-applied`. Then
apply them with a start in `mode: "apply"` or with a pipeline that runs `migrations.apply`. Taking a migration out of the config
ends the refusal, too, but leaves what only the waiting entries refer to unprotected.

### events-queue: `exclusiveStore` on a shared database file

`exclusiveStore: true` in `events-queue` fails the boot while `persistence-sqlite` has `allowConcurrentProcesses:
true`; set `exclusiveStore` to `false` where other processes share the database file.

### Step effects

Every step declares `effect` in its `describe()` entry: `"none"`, `"read"` or `"write"`. The kestrel modules
declare it for every step; a step that leaves it out counts as a write. For your own modules, add it;
`steps/effect` lists the steps of the project's own modules that leave it out. For a module from another author,
that author has to add it in a release of the module: there is no setting in the config that overrides a step's
effect. Until then, a pipeline in which a caller without an identity reaches such a step needs a gate in front of
it or an entry in `publicWrites`.

### Write pipelines without sign-in

With authz-roles, a pipeline an HTTP trigger runs, whatever its method, fails the boot (`attach-failed`, module
`authz/roles`) when a caller without an identity reaches a step that writes, or declares no effect, before any step
that requires a signed-in caller or a permission `anonymous` lacks. A gate after that step does not count; a `POST`
pipeline that only reads passes. Gate it, or name it in `publicWrites` when it is meant to be reachable without
signing in (a login, the second-factor setup). `pipelines/public-write` lists every such pipeline.

### Accounts with more rights

This concerns projects with `authn-multi` in which a role without all rights may run a pipeline that changes accounts.

In 6.x the permission of such a pipeline, `users.manage` in most projects, was full access: its holder could set an
administrator's password or give itself any role. The steps now compare the rights of the caller with those of the account
and of the role. They answer 403 with `details.reason` `account-beyond-rights` or `role-beyond-rights` when the caller lacks
a permission or a field.

- `kestrel upgrade check` names the roles this concerns, each with the roles whose accounts it can no longer change (`authn/account-rights`).
- A role that is to look after accounts needs everything the roles of these accounts grant, beside the permission of the pipelines.
  With `users.manage` alone it looks after accounts without further rights.
- `updateUser`, `deactivateUser` and `deleteUser` answer 409 `LAST_GRANTOR` when afterwards no active account could give one of
  the roles any more. Keep an account with all rights, in practice one with `*`, and better two.
  Run these steps in an atomic group, `{ atomic: ["authn.deactivateUser"] }`: outside one, two requests at the same moment can each
  remove the account the other one relied on.
- A client offers what `_changeable` of an account and `grantableRoles` of `authz.listRoles` allow. Behind `authz.fields:users` the grants
  have to name `_changeable`.
- A reset with a mailed link, a pipeline without sign-in whose own step checks a token before `authn.setPassword`, `authn.activateUser` or `mfa.reset`,
  answers 403 too. Let that step hand on `trigger: { kind: "event", name: "password-reset" }` and name `trigger` in its `writes`; the rest of the
  run then counts as the site's own work. See "A reset with a mailed link" in the `authn-multi` README. `kestrel upgrade check` names each such pipeline.
- The rights that count are those the caller's stored account has when the step writes. An `identity` that a step of the site writes for something that is no
  account, such as a service, changes no account any more (401): let that step hand on an event as the trigger as well, and no identity.
- An account with a role the configuration does not declare is changed only by a caller with `*`. Before you rename a role, give its accounts the new one.
- A sign-up without an identity takes `authn.createUserWithRoles:<role>` in place of `authn.createUser` when the accounts are to get a role.
- An `authz@1` module of your own provides `rights@1` as well. Until it does, only accounts with `adminPermission` change others and
  give roles, and `kestrel check` reports `rights-not-compared`.

If you are locked out after the update, because no active account has all the rights of a role, set `recovery` with `roles`; see "Locked out" in the
`authn-multi` README.

### A field grant holds for writing too

This concerns projects whose `authz-roles` config names a content type under `fields` for a role that writes it.

In 6.x the grant cut only the answers of pipelines that end with `authz.fields`. A save by such a role emptied the
fields it does not see in an entry of a single type, a restored version put them back to an old value, and the answer to
the write contained them all. The role can now change only the fields its grant names whole, and the boot refuses
(`attach-failed`, module `authz/roles`) a pipeline that writes the type without the two steps:

```ts
steps: ["authn.requireUser", "authz.require:pages.write", "authz.keepFields:pages", "validate.check:pages.body",
        { atomic: ["content.update:pages"] }, "revisions.record:pages", "authz.fields:pages?shape=item"]
```

- `authz.keepFields:<type>` stands behind `authz.require` and in front of every step that handles the entry, also in the
  pipelines that restore a version, save, apply or discard a working copy, restore from the trash, run or plan a transition,
  take a plan back and remove a translation, and in front of `persistence.createOne` and `persistence.updateOne`.
- `authz.fields:<type>?shape=item` comes last, behind the steps that write, in every one of them that answers the entry,
  also where `content.get` or another read stands behind the write.
- `revisions.reportCopy` stands behind the writes of the pipeline that runs `revisions.applyCopy`, as `revisions.reportRestore`
  does for a restore. It tells the role that the copy went in with the fields it does not see.
- Name in the grant what the client reads of the answer: `_corrected`, `_incomplete`, `_unoffered`, `_undeclared`, `updatedAt`, `_translations`, and
  `restore` for a restored version, `_appliedCopy` for an applied working copy. Name the state field for a role that runs or plans transitions.
- A client must leave out the fields the role does not receive, and must not send them as `null`: the write answers 400 with
  `details.reason` `kept-field` and changes nothing.
- A role that does not see a required field cannot create an entry of the type. Grant the field, or let another role create.
- With a grant for media items or accounts, `authz.keepFields:<resource>` stands in front of `media.update`, `media.upload`,
  `media.uploadWithId`, `media.replace`, `images.setFraming`, `authn.createUser` and `authn.updateUser` too, and the write refuses
  a text, the folder, the provenance, the framing, a name or the roles the grant leaves out. The refusal of `images.setFraming`
  names `framing`, which holds the focus and the crops. A client of such a role uploads without `folder` and `provenance`; the
  file then goes into the top folder. An import by such a role fails for each account and each file that names one of them.

`kestrel check` lists the pipelines of which the boot cannot be sure (`restricted-write`): only several such roles
together hold the permissions, or the grant names the resource by another word than the type. It also names a role whose grant
leaves out `updatedAt` although the pipelines it writes with refuse a request without `expectedUpdatedAt`: add `updatedAt` to
the grant. For files that concerns a role that sees `alt`, `title` or `description`. The pipelines of bulk jobs, of
imports and of exports are derived from these. Where you pass `moduleOfSteps` a list of your own to derive them, add
`authz.keepFields` and `authz.fields` to the steps of `authz/roles` in it.

Look at entries of single types such a role has saved with 6.x: an empty field the role does not see may have been lost by
that save. The versions of the entry (`revisions.list`, `revisions.read`) hold the earlier value.

### A field grant holds for reading in every pipeline

This concerns projects whose `authz-roles` config names a resource under `fields` for a role.

In 6.x the grant cut an answer only where the pipeline ended with `authz.fields`, and nothing said when it did not. An
earlier version, the page tree, a path preview, a workflow state and an export showed the role fields its grant leaves
out, or their absence nowhere. The boot now refuses (`attach-failed`, module `authz/roles`) each pipeline such a role
reaches that lacks the step for what it answers:

- `authz.fields:<resource>?shape=item` or `?shape=list` at the end of a pipeline that answers an entry, a list of entries or
  of the entries with a working copy, a media item or an account, also of one that changes or uploads a media item.
- `authz.keepFields:<type>` behind `authz.require` and in front of `revisions.read`, `revisions.readCopy` and
  `content.listTrash`. Put it in front of `revisions.list`, `revisions.label`, `workflow.status`, `workflow.history`,
  `site.readTree` and `site.previewPath` too; for these `kestrel check` only reports it (`restricted-read`).
- Nothing for the steps no other one cuts, such as `references.guard` and `delivery.readStatus`. `kestrel check`
  prints them as `note`, which `--fail-on warning` does not count. `links.report`, `insights.readStats` and `events.listDead` can
  repeat a value and stay warnings: give their permission to roles without a field grant for a content type. The README of `authz-roles` lists what each one shows.
- `authz.keepFields:media` in front of `media.upload`, `media.uploadWithId` and `media.replace`, next to `authz.fields:media` at
  the end. The boot otherwise refuses the answer of the two uploads to a file that was there already.

A client finds `notice.code` `withheld-fields` in the answers of the second group. It must not read a missing field as an
empty one there. An empty `path` in a preview then means that the address is not shown. `bytes` is missing in the versions and
the working copies such a role receives, because the size tells how much the other fields hold; a view has to do without it.

`media.list` with `folder=` or `type=` answers such a role, and an anonymous caller, 400 with `details.reason`
`unreadable-field` unless its grant names `folder` or `contentType`. Add the field to the grant where a client offers the filter.

An export of a collection the user sees in part now fails with the reason `withheld-fields` and has no file. Let an account
export that sees every field, or leave the area out.

`links.report`, `references.report`, `references.referrers`, `references.referrersMany`, `insights.readStats`,
`site.applyRebuild`, `delivery.servedPaths` and `events.listDead` answer for entries of every type, `delivery.readStatus` and
`delivery.readTypeStatus` name addresses of entries, and `references.guard` names in its refusal the fields that refer to the
item. No step cuts these. `kestrel check` reports a pipeline with one of them that such a role reaches. Give its permission
to roles without a field grant for a content type.

### Rate limit on public writes

While a module registers `ratelimit.check` (`ratelimit-memory`, for example), a pipeline in `publicWrites` that does
not run it before its first step outside `ratelimit.*` fails the boot as well; 6.x warned with
`public-write-rate-limit`. Put `ratelimit.check:<bucket>` first, or, when something in front of the server limits
the pipeline, name it in authz-roles' new list `unlimitedPublicWrites`, which exists from 7.0 on and goes in with the
update (the 6.x config schema is strict); `ratelimit.check` works on 6.x too. Without such a module nothing changes.
`pipelines/public-write` lists every such pipeline.

### Second factor at sign-in

With mfa-totp, `mfa.check` must follow `authn.login` directly, or the boot fails (`attach-failed`, module
`mfa/totp`). `pipelines/mfa-check` inserts it.

### Password hashes

A three-part `scrypt$` hash in the config that checks no password, or that has further parts, stops the start
(`authn/password-hash`). New hashes are `scrypt2` by default, which kestrel before 6.1.0 cannot read
(`authn/hash-format`).

### Account names that differ only by letter case

authn-multi stores each account's name folded (trimmed, in Unicode NFC and in lower case) in the unique column
`usernameKey` of `authn_users`. The storage migration `authn-multi:username-key` fills it in on the accounts stored
before: `kestrel upgrade migrate` or `kestrel update` runs it, and so does the start with the module's
`storageMigrations: "apply"`; with the default `check` the start refuses until it has run. Two stored names that fold
alike, such as `max` and `Max`, make the migration fail with an error that names both accounts. Before the update,
rename or delete all but one account of each group on the running release; [`data/username-fold`](#data-username-fold)
lists them. Until the migration has run, `kestrel upgrade data` on a copy of the 6.x data reports the error
`data/storage-shape:authn/multi` (see [`data/storage-shape`](#data-storage-shape)), which names the migration. The
import of a user (`authn.importUser`, `authn.planImport`) compares names folded as well.

### Names and addresses are corrected on a write

A user name, a role name, the `from` and `to` of a redirect and a folder name are stored without control characters and
without white space at the edges, names in Unicode NFC, addresses inside the site with a slash at the start, a `from`
without one at the end. The answer of the write names each correction in `_corrected`; see
[Corrected values](api.md#corrected-values).

- A control character in a user name is removed, where 6.x stored it. In a role name, a redirect and a folder name it is
  removed too, and `"editor "` is accepted as `editor` and a space at the edge of a folder part is removed: 6.x answered
  these with `400`. A client or a test that expects that `400` sees `200`.
- The `from` or `to` of a redirect that consists of slashes and white space only, such as `/ /`, answers `400` with the
  reason `only-slashes`; a single `/` stays the home page.
- A client that refuses unknown members of an answer has to allow `_corrected` on the writes of users, redirects, media and
  media folders. It must not send the member back.
- A pipeline of your own that ends such a write with `authz.fields` has to grant `_corrected`. Without the grant the boot
  warns with `corrections-cut`, and one that ends `media.uploadWithId` with `authz.fields:media` does not boot.
- A pipeline of your own that runs `redirects.validate` and answers with something else than the result of `content.set`
  boots with the warning `corrections-not-answered`. See
  [Correcting a Value and Saying So](pipelines.md#correcting-a-value-and-saying-so).
- A role name in the config of `authz-roles`, or a name in `bootstrap` of `authn-multi`, that is not in the corrected form
  boots with a warning that gives the form to write.

Stored values stay as they are and need no migration. An account whose name has a control character signs in as before and
changes its name only when it is renamed. A list of redirects is stored corrected with its next save.

### Cleaning says what it took out of HTML and SVG

The answer of a write names each text and each uploaded SVG from which cleaning took an element, an attribute or an address, in
`_corrected` with the change `disallowed-markup`; 6.x changed them without a word. The same markup is taken out. In
addition `validate.sanitize` and `validate.sanitizeHtml` store the `href` of a link without control characters and
without white space at its edges; write `?origin=trash` behind the step in a restore from the trash, which keeps what
the trash holds. See [Removed markup](api.md#removed-markup).

- An answer that had no `_corrected` can have one, for a page as for an upload. Most SVG files of drawing programs get one,
  since they hold elements and attributes of the program that no browser needs, such as `metadata` or `data-name`.
- An import names the same in the report of the entry, and a bulk job that writes HTML names it per entry in `bulk.job`.
- A pipeline of your own that cleans and then stores with a step that does not answer corrections boots with the warning
  `corrections-not-answered`. See [Correcting a Value and Saying So](pipelines.md#correcting-a-value-and-saying-so).

### Texts are stored as typed, and U+0000 is removed

A text is stored as it was sent, control characters included. Only U+0000 and a surrogate without its partner are removed,
since a text column of SQLite cannot give either back, and the answer of the write names them in `_corrected`; see
[Corrected values](api.md#corrected-values).

- **Before the first save:** a title or another text column that holds U+0000 reads as ended there, and a save writes back only
  what is read. Run `kestrel upgrade data --db <copy>` before the update. For each such text
  [`data/unstorable-characters`](#data-unstorable-characters) gives the place and the full stored text; enter it again by
  hand, before or after the update, but before the entry is saved for another reason. Nothing is migrated. Moving the entry
  to the trash loses the rest as well: the trash keeps the entry as it is read, so a restore brings back the cut text.
- Alternative text, title and description of a medium, and `tool` and `model` of a text origin, accept every control
  character, where 6.x answered some of them with `400`. A client or a test that expects that `400` sees `200`. A place of your
  own that prints such a text where a control character acts, such as a terminal, a log or a plain-text file read line by line, masks it, for
  example with `printable()` of `@michaelthielemann/kestrel/logger`.
- The name of a version and the comment of a workflow step are stored as typed, where 6.x cut white space at the edges. A
  name of white space alone is a name. A required comment of white space alone is still refused.
- A comment for a workflow transition that takes none (`comment: "none"`, the default) answers `400` with
  `details.reason: "comment-not-taken"`, where 6.x ran the transition and dropped the comment without a word. Leave the
  comment out, send it empty, or set `comment` to `"optional"` for the transition, which keeps it in the history.
  A pipeline that runs several transitions on one body, such as `submit` with a comment and `approve` without, refuses
  the comment as a whole. When each transition has an atomic group of its own, the ones in front of the refusing one stay
  stored. The boot warns of such a pipeline (`comment-taken-by-some`), and refuses one in which a transition needs a comment
  and another takes none, since no request could succeed. Set `comment` to `"optional"` for the transition that takes none.
- `provenance` with a `tool` or `model` that is no text, or an `at` that is no number, `null` included, answers `400` and
  names the member, where 6.x left it out without a word. Leave the member out instead.
- A module of your own that writes U+0000 or a surrogate without its partner into a `string` field or an `id` gets the
  write refused: `503`, `retryable: false`, `details.reason: "text-not-storable"`, nothing written. That includes a key
  joined with U+0000; join with a character a text column holds, or store `JSON.stringify([...])`. Correct what somebody typed with
  `correctSentTexts(ctx)`, and pass a store that takes machine values through `maskedPersistence(db)`. See
  [Correcting a Value and Saying So](pipelines.md#correcting-a-value-and-saying-so).
- A request body that is not UTF-8 answers `400` with the place of the first wrong byte, in JSON, in a field of a form and
  in the header of a part. 6.x stored U+FFFD for each such byte. A client that sends Latin-1 has to encode its text as UTF-8.
- A pipeline of your own that ends a write of content, a version name, a working copy or a workflow step with
  `authz.fields` has to grant `_corrected`, as [above](#names-and-addresses-are-corrected-on-a-write).
- **After a rollback to 6.x**, the version list of an entry whose first version 7.0 stored names no current version, and the
  next save starts a new line there, because 7.0 stores the current version of an entry under a key without U+0000. Every
  version stays. After the next update 7.0 goes on from the current version that was stored last, whichever release stored it.

### Steps that read the identity

`authz.require`, `revisions.record`, `events.emit`, `mfa.startSetup`, `authn.deactivateUser` and `authn.endSessions`
declare `identity?` in their reads, and `authn.changePassword` declares `token?`. So do `authn.createUser`, `importUser`,
`planImport`, `listUsers`, `getUser`, `updateUser` and `activateUser`, `mfa.forget`, `images.attach`, `authz.listRoles`,
`transfer.report` and, with `reportVerb`, `references.guard`, `guardAll`, `referrers` and `referrersMany`. A pipeline that runs one of them
before the step that writes the key, such as `authn.identifyUser` or `authn.requireUser`, fails the boot with
`optional-read-order`; move that step in front. A sign-up that runs `authn.createUser` before `authn.login` cannot do that:
run `authn.createUserWithRoles:<role>`, which reads no identity, or sign the user in with a request of its own. A pipeline that runs one of them in a project where no step writes
the key boots with the warning `unwritten-optional-read`. `pipelines/identity-read-order` lists both.

### Boot warnings: `hint` and new checks

A boot warning has its fix in `hint`, no longer in `message`; a host that prints the warnings adds it. A CI that runs
`kestrel check --fail-on warning` can fail on wiring 6.x did not name, such as `write-without-revision`,
`write-without-reference-index`, `write-without-link-index`, `schedule-event-without-trigger`, `resume-without-trigger` and
`schedule-outside-atomic-group`. Wire the step, the trigger or the group the `hint` names.

### persistence@2 replaces persistence@1

`persistence-sqlite` provides `persistence@2` and no longer `persistence@1`. A module of the project that imports
`@michaelthielemann/kestrel-contracts/persistence` fails to load with `Cannot find module` (`ERR_MODULE_NOT_FOUND`). One
that brings an older copy of the contracts package and requires or optionally uses `persistence@1` fails the boot with a
missing provider, and the message names the `persistence@2` provider. Rebuild such a module against `@michaelthielemann/kestrel-contracts` 7: `PERSISTENCE` is the new
contract, and it lives in `@michaelthielemann/kestrel-contracts/persistence2` (the suite in `persistence2.contract.test`),
so the imports of `.../persistence` change. Two differences reach the code that calls it:

- `findMany` counts only with `withTotal: true`. Without it the page has no `total` and nothing is counted; the
  compiler lists every place that reads `total` from a result of `findMany`. A call that passed `withTotal: false`
  drops the option.
- `ensureCollection(name, schema, { indexes })` declares secondary indexes, lists of field names. A call that passes
  `indexes` names the complete set for the fields of its `schema`; pass `indexes: []` to drop the last one. A call
  without `indexes` leaves every index as it is.

The modules that ship with kestrel declare their own indexes. The first start on existing data builds them once while
the module sets up, which takes milliseconds for thousands of rows; a build that takes longer than a second is
logged as a warning with the collection and the duration. The file format is unchanged, so going back to 6.x needs no
conversion: 6.x ignores the new indexes. [`contracts/persistence-v2`](#contracts-persistence-v2) lists the modules of the
project that still name `persistence@1`.

### renderer@2 replaces renderer@1

`delivery-static` requires `renderer@2`, and `renderer-plain` provides it instead of `renderer@1`. A module of the
project that imports `@michaelthielemann/kestrel-contracts/renderer` fails to load with `Cannot find module`
(`ERR_MODULE_NOT_FOUND`); one that brings an older copy of the contracts package and provides or uses `renderer@1` fails
the boot with a missing provider. Rebuild it against
`@michaelthielemann/kestrel-contracts` 7: the contract lives in `@michaelthielemann/kestrel-contracts/renderer2`
(the suite in `renderer2.contract.test`). `render()` answers `{ kind: "rendered", ... }` with the members of the old
result, or `{ kind: "withheld", reason: "redirected", target }` or `{ kind: "withheld", reason: "gone" }` when the
address is not shown as a page. A renderer of another author needs a release of its own.
[`contracts/renderer-v2`](#contracts-renderer-v2) lists the modules of the project that still name `renderer@1`.

### insights@2 replaces insights@1

`insights` provides `insights@2` instead of `insights@1`: an entry of `stats().recentFailures` may have `requestId`, the
request the run goes back to, and `reason`, the `details.reason` of the failure. A module of the project that imports
`@michaelthielemann/kestrel-contracts/insights` fails to load: `cannot load <file>: Cannot find module` with the path of
the missing file, `ERR_MODULE_NOT_FOUND`. One that brings an older copy of the contracts package loads and then fails the
boot with a missing provider, whether it requires `insights@1` or uses it optionally; the message names both contracts
and what to change. Import from `@michaelthielemann/kestrel-contracts/insights2` (the suite from
`insights2.contract.test`). For a reader one more thing changes: `code` is absent when it is not shaped like a code, that
is letters and digits joined by `-`, `_` or `.`, at most 64 characters; `reason` follows the same rule. A module that
provides the contract itself fills both members from the `runEnd` event. It boots with an older copy of the contracts
package, but nothing reads `insights@1` any more.

`stats().ratelimit` is gone, also from the answer of `insights.readStats` and so from `GET /admin/insights/stats`; it was
always an empty list. Remove what reads it, and the type `RateLimitStats`: a page that takes `stats.ratelimit.length` fails
without it. New are `maxMs`, the longest duration of a pipeline or step since the start, and `groups`, one entry per atomic
group with how often it ran, how it ended, how long it held the store and how long it waited for it. A module that provides
the contract fills `groups` from the `groupEnd` event of the run observer and answers the new method `load()`, what the
process uses. The step `insights.readLoad` answers it; a project that wants the numbers adds a pipeline with it behind
`authz.require:insights.read` and a route, as `examples/minimal` does with `GET /admin/insights/load`.

The numbers live in memory and start at zero with every boot, so no stored data is
affected. [`contracts/insights-v2`](#contracts-insights-v2) lists the modules of the project that still name `insights@1`.

### delivery-static: redirected and gone addresses

A withheld answer is not a failure. The page gets the state `withheld`, is not retried, and leaves `sitemap.xml`,
`llms.txt` and `llms-full.txt`. `PublishStatus` has the new member `withheld`, `delivery.readStaleStatus` answers
`withheld: { redirected, gone, redirectedFiles }`, and `delivery.publishAll` counts `withheld`. Code that
switches over the state of a page or compares these results literally needs the new members.

The files of a redirected address stay as they are by default, so nothing changes at the address on a static host.
Set `redirectedFiles: "remove"` in the module config when something in front of the files answers the redirect at
once; the files go with the next render of each page. The files of a gone address are always removed.

Pages that stand as failed at a redirected address from before 7.0 settle with one run of `delivery.retryStale` (the
retry button for failed pages) once the site's renderer answers them as redirected. The status table gets one nullable
column, `withheld`. After going back to 6.x, run `delivery.publishAll:<type>` for every delivered type, or save each
withheld page. A "publish all" wired to `delivery.markAll` does not bring them back: 6.x marks no withheld row and
creates none for a document that has one.

### redirects-default: a redirect waits for its page

In 6.0.0 to 6.1.0 `redirects.json` names the redirect from an old address as soon as the page is saved. While the render at the
new address fails, a host that answers from the static files and `redirects.json` sends visitors of the old address to one
without a page, although the last version still lies at the old one. 7.0 keeps this unless the project turns on
`waitForDelivery`, because its pipelines need a new step. `kestrel check` and `kestrel upgrade check` name a project with
`delivery-static` and automatic redirects without it (`redirects/before-delivery`). In a project with pipelines of its own:

1. Set `waitForDelivery: true` in the config of `redirects/default`.
2. Put `delivery.deliveredPaths` in front of every `redirects.export`, `redirects.skipCurrent`, `redirects.render` and
   `redirects.listAuto`, such as `["delivery.deliveredPaths", "redirects.skipCurrent", "redirects.export"]`. After
   `delivery.publishAll:<type>` it stands between the two steps.
3. Trigger the pipeline that writes `redirects.json` on `delivery.pathsChanged`, besides `redirects.stale` or
   `site.pathsMoved` and a cron.

Boot names each pipeline that lacks the step, and a missing trigger. Rules of editors and `redirects.lookup` stay as they
are. A project whose pages are answered by the server alone changes nothing: the server has the page at the new address as
soon as it is saved. `examples/minimal` is wired this way. See the README of `redirects-default` § Redirects wait for the
delivered page.

### delivery-static: files the blob store does not delete

A page counts as offline only when its files are gone. Until then its publish status names the address that is still
online:

- **`error` on a withdrawn page.** After a withdrawal, an expired publication, a removed translation, a trash or a delete
  the state is `error` instead of `draft`, with the address in `path`, `stale: true` and the cause in `error`. Before the
  store has answered, the state is `live` and `error` is `null`.
- **`error` on a `live` page.** A page that moved, or whose compressed copy has to go, stays `live` and carries `error`
  while the old file is online. Show `error` whatever the state is.
- **`failures` and `removals` in `delivery.readStaleStatus`** count the failed renders, the refused deletions and the
  addresses that still have a file that has to go. The entries, also those that no longer exist, are listed by the new
  step `delivery.readTypeStatus:<type>`, one type at a time; put `authz.require:<type>.manage` before it.
- **Errors stored by 6.x are not shown.** They can hold the text of the blob store with its keys and accounts, so the
  publish status and the list say `the render failed: cause unknown, because an earlier release recorded it`, and
  `exports` says the same of an export. Run `delivery.retryStale` once the last 6.x process has stopped: it repeats the
  renders whose attempts were used up and records the cause. The next export replaces its own outcome. A 6.x process that
  still runs beside 7.0 can store such a text on a row 7.0 wrote, where it is shown, possibly beside the `reason` or
  `staleReason` of the text it replaced; the same run replaces both. After a rollback to 6.x and another update such a
  row can be there as well: run `delivery.retryStale` again.
- **`delivery.unpublish` succeeds** when the store refuses a deletion, and the steps after it run. It failed before, with
  503 or, when the store threw, with 500. It still answers 503 when the database fails. A pipeline that has to know reads
  the publish status.

The deletions are repeated on their own, and `delivery.retryStale` repeats them at once.

**A 6.0.x process beside a 7.0 process makes files of withdrawn pages stay public.** `dependencies.claimTtlSeconds` after
a page was withdrawn or deleted, 6.0.x removes its status row without looking whether 7.0 still has to delete its files. A
deletion the blob store had refused is then forgotten: the page stays online, and neither its status nor the log names
it. 6.1.0 keeps these rows. Two versions run side by side, for example in a rolling deploy, only

- with a persistence module of your own over a database several processes share, or
- with `persistence-sqlite` and `allowConcurrentProcesses: true`; without that option one process holds the file.

In both cases stop the old version before the new one starts.

A 6.x process takes every row whose next attempt is due and leaves the due time of a deleted entry as it is, so it would
take that row again for ever. 7.0 therefore gives a deleted entry no due time: its deletion is repeated by the recovery
pass alone, not after `dependencies.backoffSeconds`.

### delivery-static: going back to 6.x

- **Go back only when no file waits to be deleted.** 6.0.x does not know these files, so a page that was withdrawn or
  deleted stays online for good. 6.1.0 knows them, but while the store refuses with an error it throws, such as
  `AccessDenied`, every recovery pass of 6.1.0 stops there, and it reports the page as `draft` although it is online. So,
  on 7.0:
  1. Repair the rights or whatever else makes the blob store refuse deletions.
  2. Let nobody save or publish from here until 7.0 has stopped.
  3. Wait `dependencies.claimTtlSeconds`, then let one recovery pass (`delivery.resumeStale`) run. It also removes the
     files of a render that ended after its page was withdrawn; `removals` counts them only once the store has refused to
     delete them.
  4. Go back only when `delivery.readStaleStatus` answers `removals: 0`. This number holds the refused deletions, those
     the store has not answered for, and the pages of a type or language that was taken out of the delivery. Those go
     offline only when no other page waits for its render, so let `stale` and `rendering` reach 0 and two more recovery
     passes run, `dependencies.claimTtlSeconds` apart. 6.0.x never takes them offline.

  `failures.total` need not be 0, since it also counts failed renders. 6.x repeats those that have attempts left. The
  others stay as they are, as on 7.0: those whose attempts are used up until `delivery.retryStale`, and a page with
  `no public path` until it is saved with an address.
- **Do not turn off `sitemap`, `llms.full` or `siteUrl` in the same step.** 6.x cannot read what 7.0 recorded about
  `sitemap.xml` and `llms-full.txt`, so it takes them for files of the site's own and leaves them online as they are. Go
  back with the options on, let one export run, then turn them off; or delete the two files and their `.gz` copies by hand.
- **Delete `_search/` and `_data/` below `prefix`.** 6.x writes neither the search index nor the data files, so what they
  hold stays online, also of pages that are withdrawn later. Turning off `search.enabled` and emptying `data.collections`
  on 7.0 before going back, followed by one `delivery.exportIndexes`, removes them too.

## Rule reference

Every finding's `docs` field links to one of the anchors below.

Rules read each module entry's effective config: its `config` laid over its `defaults`, if it has
any (see [configuration](configuration.md#host-supplied-defaults)). A fix writes only into `config`.
Where writing an array would replace one the defaults supply, the rule goes manual, so the default
entries are never dropped. A fix that swaps one module for another writes the new entry without the
old entry's `defaults`, because they belong to the module being removed.

| Rule id | Tier | Fix | What it checks |
|---|---|---|---|
| [`pipelines/public-write`](#pipelines-public-write) | boot | manual (error / warning) | with authz-roles, a pipeline an HTTP trigger runs, whatever its method, in which a caller without an identity reaches a step that writes or declares no `effect` before a gate, not in `publicWrites` (error); while a module registers `ratelimit.check`, a pipeline in `publicWrites` that does not run it first, not in `unlimitedPublicWrites` (error); an exception list entry naming no pipeline (warning) |
| [`pipelines/mfa-check`](#pipelines-mfa-check) | load | auto / manual | `authn.login` without `mfa.check` right after it, with mfa-totp |
| [`pipelines/identity-read-order`](#pipelines-identity-read-order) | boot | manual (error / warning) | a step that declares from 7.0 on that it reads `identity` or `token` before the step that writes it (error), or in a project where no step writes it (warning) |
| [`contracts/persistence-v2`](#contracts-persistence-v2) | source | manual (error) | a module of the project that requires or optionally uses `persistence@1` |
| [`contracts/renderer-v2`](#contracts-renderer-v2) | source | manual (error) | a module of the project that provides, requires or optionally uses `renderer@1` |
| [`contracts/insights-v2`](#contracts-insights-v2) | source | manual (error) | a module of the project that provides, requires or optionally uses `insights@1` |
| [`steps/effect`](#steps-effect) | source | manual (warning / error) | a step of a project module whose `describe()` entry declares no `effect`, or one other than `none`, `read` and `write` |
| [`validate/schema-pattern`](#validate-schema-pattern) | load | manual (error / warning) | a `pattern` or `patternProperties` key of a `validate-jsonschema` schema that is no RE2 syntax (error) or uses `\s` or `\S` (warning) |
| [`validate/schema-mark`](#validate-schema-mark) | load | manual (error) | `format: "html"`, `x-kestrel-filled` or `x-kestrel-filled-unless` in a `validate-jsonschema` schema, or `x-kestrel-ref` or `x-kestrel-accept` in a `references-default` one, at a place 7.0 refuses to start with |
| [`validate/raw-html`](#validate-raw-html) | boot | manual (error / warning) | a pipeline that stores a field with `format: "html"` in its `validate-jsonschema` schema without `validate.sanitize` and `validate.check` for it (error), or whose steps leave open whether they do (warning) |
| [`authn/password-hash`](#authn-password-hash) | load | manual | a three-part `scrypt$` hash in authn-single's `passwordHash` or authn-multi's `bootstrap.passwordHash` that checks no password or has further parts |
| [`authn/account-rights`](#authn-account-rights) | boot | manual (info / warning) | with authn-multi and authz-roles, a role that may run a pipeline which changes accounts and lacks a right or a field of another configured role, whose accounts it can no longer change; a routed pipeline that changes an account without a sign-in, such as a reset with a mailed link (warning) |
| [`delivery/page-fallback`](#delivery-page-fallback) | load | none (info) | `delivery-static` without `fallback` over more than one language, whose pages show only the values of their own language from 7.0.0 on |
| [`authn/hash-format`](#authn-hash-format) | load | none (info) | authn-multi without `hashFormat`, which writes `scrypt2` from 7.0.0 on |
| [`runtime/bus-subscriber-queue`](#runtime-bus-subscriber-queue) | source | none (info) | a local `events.on` subscriber under `events-queue` |
| [`data/queue-unfanned`](#cutover), [`data/queue-dead-unassigned`](#cutover) | data | none (warning / info) | stored queue rows the `data` command finds |
| [`data/underscore-field-stored`](#model-underscore-field) | data | none (warning) | the `data` command counted a stored value under a `_`-prefixed content field |
| [`data/reserved-field-stored`](#data-reserved-field-stored) | data | none (warning) | the `data` command counted a stored value under a field named `sortable` or `filter` |
| [`data/json-body-limit`](#data-json-body-limit) | data | none (warning) | a stored document of a content collection whose columns add up to more than the JSON body limit (`http.maxJsonBodyBytes`, 1 MiB by default, or `http.maxBodyBytes` if smaller), which no editor can save from 7.0 on |
| [`data/slug-length`](#data-slug-length) | data | none (warning) | a stored value of a `slug` field longer than 255 characters, which 7.0 refuses on every write |
| [`data/not-a-reference`](#data-not-a-reference) | data | none (warning) | a stored value of a `ref` field that is not an id, with which every export of the entry fails |
| [`data/deep-json`](#data-deep-json) | data | none (warning) | a stored value of a `json` field with more than 512 lists and objects inside each other, which 7.0 refuses on every write |
| [`data/undeclared-content`](#data-undeclared-content) | data | none (info / warning) | stored parts of a `json` value that its `validate-jsonschema` schema does not declare, such as blocks of a removed type, which visitors no longer get from 7.0 on, counted by name |
| [`data/unstorable-characters`](#data-unstorable-characters) | data | manual (warning) / none (info) | a stored text with U+0000, which reads as ended there and loses the rest with its next save (warning, with the full text), or with a surrogate without its partner (info) |
| [`data/unclean-html`](#data-unclean-html) | data | none (warning) | a stored text at a `format: "html"` place of a `validate-jsonschema` schema or in a `richtext` field that loses markup, such as a script, when it is cleaned |
| [`data/deep-html`](#data-deep-html) | data | none (warning) | a stored text at such a place, or in a `richtext` field, that is over a limit on HTML: a write refuses it, and a site may show its page without it |
| [`data/empty-texts`](#data-empty-texts) | data | none (info) | stored empty texts, counted per field and language: those 7.0 stores as `null` after its first start, the alternative texts among them, and those that stay, with the condition that keeps them |
| [`data/column-type`](#data-column-type) | data | none (error) | a field of the content model whose `persistence-sqlite` column is stored as the other kind of type, text against number, which 7.0 refuses to open |
| [`data/password-hash`](#data-password-hash) | data | none (error / warning) | an `authn-multi` account whose stored password hash checks no password: a `scrypt$` hash with more than three parts, which can no longer sign in from 7.0 (error), or one that already fails on 6.x (warning) |
| [`data/username-fold`](#data-username-fold) | data | none (error) | `authn-multi` accounts whose names differ only by letter case, Unicode form or surrounding spaces, for which the storage migration `authn-multi:username-key` of 7.0 refuses to run |
| [`data/name-length`](#data-name-length) | data | none (warning) | an `authn-multi` account whose name or role has more than 200 characters: 7.0 takes none for a new account, and an export fails while there is one |
| [`data/expired-used-files`](#data-expired-used-files) | data | none (warning) | a file in the trash that a document uses and whose `trashRetentionDays` are over |
| [`data/media-length`](#data-media-length) | data | none (warning) | a `media-default` item with a folder of more than 1024 characters, a file name of more than 255 or an AI tool or model of more than 200: 7.0 takes none for a new value, and an export fails on the folder, the tool and the model |
| [`data/undelivered-outputs`](#data-undelivered-outputs) | data | none (warning) | a `delivery-static` status row that is not `deleted` and whose type is not in `types` or whose locale is not in the content model's `locales`, which the first `delivery.resumeStale` of 7.0 unpublishes |
| [`data/inherited-noindex`](#data-inherited-noindex) | data | none (warning) | a published translation without SEO details of its own that only the default language's `noindex` hides from search engines, which get it from 7.0 on |
| [`data/inherited-values`](#data-inherited-values) | data | none (info) | a published translation with fields that hold nothing and that the default language fills, which stay empty on its page from 7.0 on |
| [`steps/closed-event-input`](#steps-closed-event-input) | source | manual | an event-triggered pipeline's step closes its input schema |
| [`modules/emits`](#modules-emits) | source | ask / auto / manual (warning) | a local module's heuristic `.emit(` calls, undeclared in `emits` |
| [`modules/media-public-path`](#modules-media-public-path) | source | auto (warning) | `images-default`'s `publicPath` not matching `media-default`'s |
| [`modules/references-media-target`](#modules-references-media-target) | source | auto (warning) / none (info) | a `references-default` target reading `media_items`, or any other collection, directly |
| [`pipelines/media-repair`](#pipelines-media-repair) | source | auto (info) | `publicCopy` set with no pipeline running the public-copy repair |
| [`pipelines/images-resume-cron`](#pipelines-images-resume-cron) | source | manual (warning) | `images-default` configured with no cron-triggered `images.resume` |
| [`pipelines/media-delete-order`](#pipelines-media-delete-order) | source | auto (warning) / none (info) | an images cleanup step running before the media delete it follows from, or a folder delete not raising `media.deleted` |
| [`data/translation-slug`](#data-translation-slug) | data | manual (error) | a stored translation of a routed type that is published without a slug of its own, or below a page without a slug in its locale |
| [`data/storage-shape`](#data-storage-shape) | data | none (error / warning) | rows in an older storage shape, found by the storage migrations module packages export under `./storage`, such as 5.x media or variant rows or 6.x accounts; `kestrel upgrade migrate` converts them; named `data/media-layout` in 6.x |
| [`data/redirect-reserved-paths`](#data-redirect-reserved-paths) | data | manual (warning) | a stored `redirects-default` rule or automatic redirect whose source can match a reserved path (`/admin`, `/api`, `/media` unless `reservedPaths` says otherwise) |
| [`data/site-media-leftovers`](#data-site-media-leftovers) | data | manual (warning) | a leftover 5.x static export copy next to the public copies `media.syncPublic` writes |
| [`data/blobstore-tmp-suffix`](#data-blobstore-tmp-suffix) | data | none (info) | a stored filesystem-blobstore key already ending in `.kestrel-tmp` |
| [`data/blobstore-scan-incomplete`](#data-blobstore-scan-incomplete) | data | manual (info or warning) | the blobstore-filesystem root or a directory below it could not be read, so the blob checks did not run in full |
| [`pipelines/query-body-member`](#pipelines-query-body-member) | source | manual (warning) / none (info) | a step reading a member of its own input schema from the query without declaring it, every undeclared input member of a step on a `GET` or `HEAD` route, and an HTTP pipeline running `migrations.apply` |
| [`runtime/user-cleanup-guard`](#runtime-user-cleanup-guard) | load | manual (warning) | an HTTP route running `audit.anonymize` or `revisions.reassignAuthor` without `authn.requireAbsentUser` before it |
| [`delivery/dependents`](#delivery-dependents) | source | none (info) | `delivery-static` publishing on events without marking dependent outputs |
| [`redirects/before-delivery`](#redirects-before-delivery) | boot | none (info) | `redirects-default` without `waitForDelivery` beside `delivery-static`, with pipelines that record moves and answer the redirects |
| [`steps/ctx-done-terminal-output`](#steps-ctx-done-terminal-output) | source | none (info) | a local module calling `ctx.done()` |
| [`http/trusted-proxies`](#http-trusted-proxies) | source | none (info) | `http.trustProxy` or `http.trustedHeader` set without `http.trustedProxies` |
| [`delivery/restore-check`](#delivery-restore-check) | load | none (info) | a pipeline running `delivery.checkBuild` without the `checkRestored` step of a `replication-sqlite`/`backup-blobstore` on the persistence-sqlite file directly before it |
| [`site/routed-slug-unique`](#site-routed-slug-unique) | load | auto (error / warning) | a `unique` slug field on a type in `site-default`'s `routes` |
| [`site/path-events`](#site-path-events) | load | manual (error / warning) | `routes` without an `events@1` provider, or without a pipeline on `site.pathsMoved` |
| [`upgrade/from`](#updating-within-a-major) | source | none (warning) | a `--from` above the engine's major, a `--from-host` without a host plugin, or a plugin rule's `since` that is not a version |
| [`deps/kestrel-range`](#deps-kestrel-range), `deps/mixed-majors`, `deps/pre-install` | source | auto / manual / none | a `@michaelthielemann/kestrel*` dependency range |
| [`zod/describe-order`](#zod-describe-order) | source | auto / manual (warning) | a `.describe()` followed by `.strict()`, `.partial()`, `.or()` or another method that drops it; a `.describe("secret")` that a later `.describe()` on the same node overwrites |
| [`scripts/kestrel-binaries`](#scripts-kestrel-binaries) | source | auto / manual (warning) | a `kestrel-openapi` or `kestrel-upgrade` command, or an unscoped `npx kestrel`, in `package.json` scripts or another project file |
| [`deps/host-outdated`](#deps-host-outdated), `deps/host-refused` | source | manual | a direct dependency whose plugin is not built for this version, or whose `kestrel` field is refused |
| [`offer/event-queue`](#offer-event-queue) | source | none / ask / auto | the switch from `events-direct` to `events-queue` |
| [`cron/syntax`](#cron-syntax) | source | manual (error) | a cron trigger in `kestrel.config.*` whose expression leaves the documented syntax, which 7.0 refuses with `invalid-trigger` |
| [`config/locale-code`](#config-locale-code) | source | manual (error) | a locale code in `content-default`'s `locales` or `defaultLocale` outside letters, digits, `_` and `-`, which 7.0 refuses at boot also when no field is localized |
| [`model/reserved-field-name`](#model-reserved-field-name) | source | manual (error) | a content type of `content-default` with a field named `sortable` or `filter`, which 7.0 refuses at boot |
| [`audit/retention-days`](#audit-retention-days) | source | ask / auto (warning) | an `audit-persistence` entry of `kestrel.config.*` without `retentionDays`, whose 7.0 default of 90 days lets the next `audit.prune` delete older entries |
| [`storage/restore-checksum`](#storage-restore-checksum) | source | manual (warning) | a `replication-sqlite` or `backup-blobstore` entry of `kestrel.config.*` in a project that comes from before 6.1, which wrote no checksums, so that 7.0 refuses to restore its snapshots, segments and backups |
| [`replication/site-id`](#replication-site-id) | source | manual (error) | a `replication-sqlite` entry of `kestrel.config.*` without `siteId`, which 7.0 requires |
| [`boot/<code>`](#boot-code) | boot | manual | any boot error no rule above claims |
| `boot/not-checked` | boot | none (warning) | a module or pipeline `checkBoot()` could not check safely |
| `load/failed` | source | manual | a config, module or pipeline file that failed to load |
| [`config/unset-env`](#config-unset-env) | load | none (warning) | an environment variable the project's files read while loading that has no value in this run |
| [`sandbox/blobstore-standin`](#sandbox-blobstore-standin) | boot | none (info) | a `blobstore@1` provider the sandbox replaced to keep the boot tier open |
| [`sandbox/unmatched-entry`](#sandbox-unmatched-entry) | boot | manual (warning) | a plugin's sandbox key that matches no module-list entry |
| [`plugin/hook-failed`](#plugin-hook-failed) | source | manual | a plugin hook (`dataModel`) or a rule's own `check()` threw instead of returning |
| [`preview/edit-refused`](#preview-edit-refused) | boot | none (warning) | a boot-preview edit could not be verified (its target escaped the preview copy, or the copy could not reload) |
| [`data/config-load-failed`](#data-config-load-failed) | data | manual | the module configs could be loaded neither from `kestrel.config.ts` nor through the host plugin, so the `data` command's checks that read them did not run |

#### pipelines-public-write
From 7.0.0 on authz-roles refuses to boot (`attach-failed`, module `authz/roles`) a pipeline an HTTP trigger runs,
whatever its method, in which a caller without an identity reaches a step that writes before a gate: a step whose
`effect` is `write` or missing (see [`steps/effect`](#steps-effect)), with no step before it that requires a
signed-in caller, such as `authn.requireUser`, and no `authz.require` before it with a permission `anonymous`
lacks. `authz.fields` is no gate; it only cuts the answer. Compared with the 6.x boot warning `public-write`, which
looked at `POST`, `PUT`, `PATCH` and `DELETE` routes only, the check now covers `GET` routes too, a gate after the
write step no longer counts, and a pipeline that only reads passes whatever its method. Run `authn.requireUser` and
`authz.requireRole` before that step, or name the pipeline in authz-roles' `publicWrites` when it is meant to be
reachable without signing in, such as a login and, with mfa-totp, its setup pipeline.

While a module registers `ratelimit.check`, authz-roles also refuses to boot a pipeline in `publicWrites` that does
not run `ratelimit.check` before its first step outside `ratelimit.*`; 6.x warned (`public-write-rate-limit`). Put
`ratelimit.check:<bucket>` first, or name the pipeline in `unlimitedPublicWrites` when something in front of the
server, such as a proxy, limits it. `unlimitedPublicWrites` exists from 7.0 on: the config schema of authz-roles 6.x
is strict, so add the entry together with the update, not before; `ratelimit.check` works on 6.x too and can go in
first. Without such a module nothing is reported.

The rule computes both from the checked manifest and the authz-roles config, and reads them from the boot error of
an installed 7.x authz-roles and from the boot warnings of a 6.x one. A 6.x core takes no `effect` into account, so
before the update the rule computes only the missing rate limit and otherwise lists what 6.x warned about, even when
you have added `effect` to your own modules; run it again after the update for the full list. Each
is an error, and the fix is left to you.

An entry of `publicWrites`, `rolelessPipelines`, `permissionlessPipelines` or `unlimitedPublicWrites` that names no
booted pipeline, and an entry of `unlimitedPublicWrites` that `publicWrites` does not name, is a boot warning of
authz-roles 7.x (check `unknown-pipeline`), which the rule lists as a warning: correct the name or remove the entry.

#### pipelines-mfa-check
With mfa-totp, every pipeline that runs `authn.login` must run `mfa.check` as the very next step; from 7.0.0 on
mfa-totp refuses to boot any other, since a sign-in through it would open a session with the password alone. The
fix inserts the step after `authn.login`; an `mfa.check` that sits further down is reported for you to move.

#### pipelines-identity-read-order
From 7.0.0 on `authz.require`, `revisions.record`, `events.emit`, `mfa.startSetup`, `authn.deactivateUser` and
`authn.endSessions` declare `identity?` in their `describe().reads`, and `authn.changePassword` declares `token?`.
Each read them before as well, without declaring it, so the boot could not check the order. The other steps under
[Steps that read the identity](#steps-that-read-the-identity) read the identity from 7.0.0 on; those of
`references-default` count only with `reportVerb`. In 6.x `authz.require` before `authn.identifyUser` answered `401` to every caller, and `revisions.record` before it recorded revisions without an
author. Now boot refuses a pipeline that runs such a step before the step that writes the key, unless a step in
front of it writes the key already, with `optional-read-order`. The rule lists each such step as an error and leaves
out a step of the same name that a project module registers; move the writing step, such as
`authn.identifyUser` or `authn.requireUser`, in front of it. A pipeline that runs such a step in a project where no
registered step writes the key boots with the warning `unwritten-optional-read`, which the rule lists as a warning;
add a module whose steps write the key, such as an authn module, or accept the warning. Both are computed from the
checked manifest, so they show before the update too.

#### contracts-persistence-v2
From 7.0.0 on `persistence-sqlite` provides `persistence@2` and not `persistence@1`, so a module that requires it can
no longer boot. The rule lists each module of the project's own files that requires or optionally uses
`persistence@1`. Rebuild it against `@michaelthielemann/kestrel-contracts` 7 (see
[persistence@2 replaces persistence@1](#persistence2-replaces-persistence1)); a module from another author needs a
release of its own that does the same.

#### contracts-renderer-v2
From 7.0.0 on `delivery-static` requires `renderer@2`, so a module that provides only `renderer@1` can no longer serve
it. The rule lists each module of the project's own files that provides, requires or optionally uses `renderer@1`.
Rebuild it against `@michaelthielemann/kestrel-contracts` 7 (see
[renderer@2 replaces renderer@1](#renderer2-replaces-renderer1)); a module from another author needs a release of its
own that does the same.

#### contracts-insights-v2
From 7.0.0 on `insights` provides `insights@2` and not `insights@1`, and `@michaelthielemann/kestrel-contracts` no longer
has the file of `insights@1`. The rule lists each module of the project's own files that provides, requires or optionally
uses `insights@1`. Rebuild it against `@michaelthielemann/kestrel-contracts` 7 (see
[insights@2 replaces insights@1](#insights2-replaces-insights1)); a module from another author needs a release of its own
that does the same.

#### steps-effect
From 7.0.0 on every `describe()` entry carries `effect`: `"none"` for a step that touches nothing beyond the run's
context and its module's configuration, `"read"` for one that reads stored state and changes none, `"write"` for
one that creates, changes or removes state or makes something else do so (emits or relays an event, starts work,
changes a remote system, counts the request towards a limit). Resolving a session counts as a read. A step without
the field counts as a write: authz-roles refuses to boot a pipeline an HTTP trigger runs in which a caller without
an identity reaches it (see [`pipelines/public-write`](#pipelines-public-write)). Boot refuses any other value
with `invalid-effect`. The rule lists each step of the project's own modules that declares no effect (warning) or
another value (error); which one fits is yours to decide.

#### validate-schema-pattern
`validate/schema-pattern` reads the `schemas` of the `validate-jsonschema` entry, inline ones and files, and compiles
every `pattern` and `patternProperties` key as RE2 syntax, also behind a `$ref` by JSON pointer; a schema with a `$ref` by anchor, `$id` or address is named as not judged behind it. One that does not compile is an
error: 7.0 refuses to start with it. One with `\s` or `\S` is a warning: it boots and matches ASCII white space only.
The finding names the form to write; the table under [Patterns of your own schemas](#patterns-of-your-own-schemas) has
them all. No fix is written. A schema file that cannot be read is left to the boot check.

#### validate-schema-mark
`validate/schema-mark` reads the `schemas` of the `validate-jsonschema` and the `references-default` entry, inline ones
and files, and names each mark at a place 7.0 refuses to start with, and each `$ref` it cannot follow in a schema with a
mark. The finding says under which keyword the mark stands;
[HTML and references in composed schemas](#html-and-references-in-composed-schemas) shows what to write instead. No fix is
written. A schema file that cannot be read is left to the boot check.

#### validate-raw-html
`validate/raw-html` reads the `schemas` of the `validate-jsonschema` entry, inline ones and files, and the pipelines of the
checked project, and names each pipeline that stores a field with `format: "html"` without checking and cleaning it before,
with the steps to add and their place. From 7.0 on the start fails with it (error). Where the declarations of the steps leave
open whether the field is checked, cleaned or taken at all, the finding is a warning, and 7.0 starts and reports the same. A field in
`rawHtml` is left out. It needs a project that passes the boot check far enough to have a manifest. No fix is written:
[Pipelines that store HTML without cleaning it](#pipelines-that-store-html-without-cleaning-it) shows both ways.

#### authn-password-hash
A three-part `scrypt$<salt>$<hash>` whose salt or hash is not hex of even length, whose hash is under 16 bytes, or
that has further parts checks no password. From 7.0.0 on authn-single refuses to start with such a `passwordHash`,
and authn-multi with such a `bootstrap.passwordHash` while there is no user yet; 6.x started with a warning. Write
a new hash with `hashPassword()`. A hash with further parts was read from its first three parts before 7.0.0; an
account whose stored hash has them signs in no more and gets a new password from another admin through
`authn.setPassword`. [`data/password-hash`](#data-password-hash) lists such accounts before the update.

#### authn-account-rights
From 7.0.0 on nobody changes an account that has a right they lack, and nobody gives a role with such a right (see
[Accounts with more rights](#accounts-with-more-rights)). The rule compares the configured roles: for each one that may
run a pipeline with `authn.createUser`, `authn.importUser`, `authn.updateUser`, `authn.deleteUser`, `authn.setPassword`,
`authn.activateUser`, `authn.deactivateUser`, `authn.endSessions`, `mfa.reset` or `mfa.forget`, it names the roles that
grant a permission or a field the role does not have. It is a note: nothing refuses to boot. Give the role what it
lacks if its holders are to look after those accounts. Otherwise make sure that somebody who has all these rights can
sign in, since only such an account gives those roles from now on.

It also warns about each routed pipeline that changes an existing account without a sign-in before it, such as a password
reset whose own step checks the token of a mailed link (`authn/account-rights:no-sign-in:<pipeline>`). From 7.0.0 on such a
request has the rights of a caller who is not signed in, and the step answers 403 for every account that has more. The step
that proves the request says that the rest of the run is the site's own: it answers
`{ ...ctx, params: { ...ctx.params, id }, trigger: { kind: "event", name: "password-reset" } }` and names `params.id` and
`trigger` in its `writes`. The rule finds nothing for a pipeline with such a step in front.

#### authn-hash-format
From 7.0.0 on `hashPassword` writes `scrypt2$<N>$<r>$<p>$<salt>$<hash>` by default, and authn-multi's `hashFormat`
defaults to `"scrypt2"`: new users and password changes get `scrypt2` hashes, and a three-part hash is rehashed at
the next successful login or password confirmation. kestrel before 6.1.0 refuses `scrypt2`, so after a rollback
below 6.1.0 those accounts cannot sign in until their password is set again. Keep the default, or set
`hashFormat: "scrypt"` to keep writing three-part hashes.

#### delivery-page-fallback
`delivery-static` in the config has no `fallback`, and the content model has more than one language. From 7.0.0 on the
option is `false` by default, so an empty field of a translation stays empty on its page and in the index files, where 6.x showed
the value of the default language. Set `fallback: true` to keep the behaviour of 6.x, or `fallback: false` to state the one of
7.0; either ends this notice. With the one of 7.0, take `fallback=true` out of each `site.resolve` step the notice names, so that
the live answer and the static files agree. See [a page shows only the values of its own
language](#delivery-static-a-page-shows-only-the-values-of-its-own-language). A project a host plugin loads gets no notice, since
the host sets the option.

#### model-underscore-field
A content field name must not start with `_`. `data --db <file>` opens a copy of the store and,
through `persistence@2`, counts non-null stored values under such a field: one
count per locale column for a localized field (`{ ne: null }` on `<field>__<locale>`), one count for an unlocalized
field. For a declared field `foo` it also counts the column of `_foo`, which a rename from `_foo`
leaves behind. Every count that is not zero is reported as `data/underscore-field-stored`; a missing
table or column is reported as not counted, never as `0`. `--out <report>.json` writes these counts
alongside the other findings.

Rename a field that holds stored values in two phases instead of trusting a mechanical edit:

1. Add the new field next to the old one and a `defineMigration` that copies `_foo` to `foo`.
2. Deploy that change and let it apply to every stored document.
3. Remove `_foo` from the config.

After
step 3, `persistence-sqlite` logs a warning at every start naming the old column and the number of
values it still holds ("is not part of the schema but holds N values"); the data stays in place so that
the previous release can still boot against the database and be rolled back to. Nothing in the content
API or in a migration can empty a column the model no longer names, so the warning does not end by
itself. `content/default` also reports the removed field as `model-field-removed`, or as `model-field-renamed`
next to a new field of the same type, and `kestrel check --db` and the update assistant treat it as an error until the
project acknowledges it. As step 3 of the rename, list the old field under `renames` of `content/default`, which
asserts that the new field replaced it and checks that the values were copied (`model-rename-uncopied`):
`renames: { <type>: { foo: "_foo" } }`. A field whose values are given up instead is listed under `dropped:
{ <type>: ["_foo"] }`. Either acknowledgement keeps the values for a rollback and ends the warning of
`persistence-sqlite`. The other ways out are to declare the field again, or to
empty the column directly on the database (`UPDATE "<table>" SET "<column>" = NULL` with the instance
stopped and a backup taken), which gives up the rollback copy of those values. A field declared as a
number or boolean whose column is stored as text, or the other way round, fails the start from 7.0 on (see
[6.x → 7.0](#a-field-whose-column-has-a-type-of-the-other-kind-stops-the-start)); one stored with another
type of the same kind, such as `INTEGER` for `REAL`, is reported the same way as the orphaned column, once
per start, and is not converted; a change between `string` and `json` is not reported, as both are `TEXT`.

#### runtime-bus-subscriber-queue
A local module subscribes to `events@1` with `.on(...)` for an event a trigger also listens to.
Under `events-queue`, a pipeline step's `events.emit` never touches the bus, so this subscriber
stops seeing it.

#### steps-closed-event-input
An event-triggered pipeline's step closes its input schema (`additionalProperties: false`), which
can now reject the event payload.

#### modules-emits
A local module raises an event from `setup()` (found heuristically via `.emit(` calls) without
declaring it in `emits`. The default answer lists the names found. The answer `none`, for an event
that only a pipeline step raises, closes the question without changing `emits`.
An answer that names only some of the events leaves the others reported by name until they are declared
or the module's `emits` is completed by hand; `kestrel upgrade` offers no switch to `events-queue` meanwhile.
A module that computes event names from its config through `emitsFromConfig` is only partly checked: the names
it returns for the project's config count as declared, an answer never adds one of them to `emits`, and an info
finding says that names built at run time (a template literal rather than a string) are not seen by this check.

#### modules-media-public-path
`images-default`'s `publicPath` must match `media-default`'s exactly — no trailing slash, which a
5.x regex allowed on either. A mismatch answers 404 for every image variant path.

#### modules-references-media-target
A `references-default` target `{ collection: "media_items" }` reads `media-default`'s collection
directly. With `media-default` configured, the fix sets the target to `{ media: true }`, which reads
the ready files through `media@1`: an upload still in flight or a file being deleted then counts as a
dangling reference instead of an existing one. A target on any other collection gets an info
finding: `{ collection }` is meant for a collection the project owns itself, and data another module
owns is read through that module's contract.

#### pipelines-media-repair
`publicCopy` set needs a pipeline running `media.syncPublic` / `images.syncPublic`, or the public
copy tree drifts from what is stored without ever repairing itself. Auto when the project has a
pipelines directory: creates `repairPublicMedia.ts` (steps `authn.requireUser`,
`authz.require:media.manage`, then `media.syncPublic` and `images.syncPublic`) behind an admin HTTP
trigger, and `syncPublicMedia.ts` (the same two sync steps) on a nightly cron trigger, in one edit;
falls back to manual otherwise. `media.syncPublic` is included only when `media-default` has
`publicCopy`, `images.syncPublic` only when `images-default` has it. Each step counts on its own:
when one of them already runs in a pipeline and the other does not, the finding names the missing
step only, and the auto fix creates `repairPublicImages.ts` and `syncPublicImages.ts` for
`images.syncPublic` (the `Media` pipelines for `media.syncPublic`). It stays manual when a pipeline
of that name or the trigger path `POST /admin/images/repair-public` / `POST /admin/media/repair-public`
is already taken, whether or not the other step runs.

#### pipelines-images-resume-cron
`images-default` configured with no pipeline running `images.resume` on a cron trigger: a failed
placement, a missed plan or an idempotent re-upload now depends entirely on this background repair
pass, so availability regresses silently without it. Always manual, naming the `resumeImages`
pipeline and cron trigger to add — a pipeline that already runs `images.resume` without a cron
trigger gets a finding naming that instead of "no pipeline runs it".

#### pipelines-media-delete-order
A pipeline running `images.remove` before `media.remove`, or `images.removeMany` before
`media.removeFolder` or `media.purge`: a render finishing in the gap between the two can leave a
public copy or a private blob behind. Auto-swaps the two steps' own text in place when the pipeline's file can be
read; manual otherwise. A separate, info-only finding fires when a pipeline runs
`media.removeFolder` without `events.emit:media.deleted` afterwards, since a subscriber (a
`delivery.markDependents:media` pipeline, for one) never sees the deleted ids.

#### data-translation-slug
In 6.0.0 a locale is served only through its own slug: a translation published without one has no path,
answers 404, is not exported and cannot be saved as published again (`site-default`'s `site.indexPath`
refuses it). The `data` command reads every type `site-default` routes (its `routes`, or the ones a host
plugin's `dataModel` names) and reports each translation that passes the route's `liveWhen` in its own
locale, holds at least one localized value there and has no slug there. Set a slug in that locale, or
withdraw the translation. Where the default locale is published, the finding names its slug, which is
public already and may be copied; where it is not, the finding names only the document and locale, since
that slug is not public. It also reports every document published with a slug of its own in a locale
where a page above it (its parent chain, or the page its mounted collection lives under) has no slug:
6.0.0 takes every path segment from a slug of the path's own locale, so such a document has no path
there. Give that page a slug in the locale, or withdraw the documents below it. The tool does not change the database: make the change in the admin or through
the API, or with a migration on the running instance, then run `data` again.

#### data-storage-shape
The detection step of the storage migrations that module packages export under `./storage`, run by the `data`
command on its own copy of the database; 6.x named it `data/media-layout`. An error, with the id
`data/storage-shape:<module>`, names the module, the pending migration (`media-default:id-key-layout` for a
`media_items` row whose key is not `<prefix><id>/<name>` or that has no `location`, `images-default:variant-slots`
for an `images_variants` or `images_retired` row with no `slot`, `authn-multi:username-key` for an `authn_users` row
with no `usernameKey`), how many items it found with a few of their ids, and the command that converts them; its
suggestion names the module's storage version, before whose first start the migration has to run, since setup
refuses such data from then on. Run [`kestrel upgrade migrate`](#7-converting-the-stored-media) on a copy of the
data. A stored storage version that the installed release does not read is an error too. When the installed module
has no `./storage` export (an older release is still installed), the finding is a warning: install the packages of
the release you update to and run `data` again. The module configs, such as the media key prefix, come from
`kestrel.config.ts`, or through the project's host plugin when that file does not load by itself; when neither
loads, `data/storage-shape:config` warns that the check ran with the defaults.

#### data-redirect-reserved-paths
A rule stored by the redirect editor whose `from` equals, lies below or, through a wildcard (`/**`,
`/*`, `/*/login`), can match a path in `redirects-default`'s `reservedPaths` (default `/admin`, `/api`,
`/media`). From 6.0.0 the editor refuses such a source, and publishing leaves a stored one out of `redirects.json` and the lookup, logging the row, so the redirect
silently stops working. The `data` command reads the rules of the type and field the module is
configured for and lists up to five of them. An automatic redirect, the kind a renamed page leaves
behind, whose source is at a reserved path is left out the same way; it is listed in a second finding
for `redirects_auto_paths`. Manual: remove or move the rule before the upgrade, or
change `reservedPaths` if the path is not one your application serves itself. A catch-all such as `/**` is
left out for every path, not only for the reserved ones.

#### data-site-media-leftovers
An entry of the 5.x delivery-static media export directory (the delivery prefix and the old
`media.target` under the filesystem blobstore's `root`, resolved relative to the project root) that
is not an `<id>/` directory of an item in `media_items`. With `publicCopy`, `media.syncPublic`
writes its copies into the same directory, one `<id>/` directory per item, so those are never
reported. Before the first `media.syncPublic` the finding also names the 5.x copies one folder deep
(`<folder>/<file>`); that run removes them, so a link to one of them stops working with it, while a
copy directly under the media path or in a deeper folder stays. Manual: names the entries (up to ten,
with the count of the rest) and says to delete what is left of them, and only that, once every page
that might still link one has been republished.

#### data-blobstore-tmp-suffix
A stored filesystem-blobstore key already ending in `.kestrel-tmp`: 6.0.0 reserves that suffix for
its own atomic-write temp files, so such a key is now unlisted and unreadable through the store.
Info only, since a legitimate use of that literal suffix before 6.0.0 is unlikely but not impossible.

#### data-blobstore-scan-incomplete
`data/site-media-leftovers` and `data/blobstore-tmp-suffix` read the directory the
blobstore-filesystem `root` resolves to, relative to the project root. When that directory does not
exist, this finding names the resolved path as info and neither check runs; a project that never stored
a blob has nothing to check, while one whose blob store lives elsewhere runs `data` where the root
resolves to it. When the root or the delivery-static media export directory below it cannot be read
for another reason (permissions, a file where a directory belongs), it is a warning naming the path,
the cause and the check that did not run. A missing media export directory under an existing root is
not reported: there is nothing left over to find. Directories deeper in the blob store that cannot be
read are skipped by `data/blobstore-tmp-suffix` and counted in one info finding that names the first
cause.

#### pipelines-query-body-member
A request's query and body are merged into one payload, but a step's `input` schema checks only the
body. From 6.0.0 the runner answers `400 VALIDATION` (`details.problems` names the key) when the query
carries a key that is a member of the step's `input` schema, before the step runs, unless the step lists
that key in the `query` of its `describe()` entry. `?roles=admin` on a request with an empty body no
longer reaches `authn.createUser`, and `POST /admin/migrations/apply?dry=true` no longer applies the
migrations, because `dry` is a body flag. `content.create`, `content.set`, `content.update` and
`content.validate` declare `locale`, which stays valid in the query; a key the schema does not describe
is still ignored.

The rule reads the steps of the project's own modules. A step run by an HTTP pipeline whose own function reads
a member of its `input` schema through the query and does not declare it in `query` gets a warning. A `GET` or `HEAD`
route has no body, so every member of the step's `input` schema that the step does not declare in `query`
gets a warning there, whether or not the source reads it from the query or through `ctx.payload`. A step
built by `stepFactory` is checked with the description its `describe()` entry gives for the argument the
pipeline gives it, or with its static description. Fix it by declaring the key in `describe().query`, or
by reading it from the body and sending it there.

The source scan covers the function registered under the step's key in `steps()`, and the functions of the same
file that function calls. It recognises `ctx.query.<key>`, `ctx.query["<key>"]`, a destructuring such as
`const { <key> } = ctx.query`, and the same through a `query` taken from the context
(`const { query } = ctx`) or assigned from `ctx.query`. A variable that is only named `query` does not count. On a route
that takes a body, a step that reads `ctx.payload.<member>` is refused the same way for a client that
sends the member in the query, but the scan cannot see that. A second, informational finding names an
HTTP pipeline that runs `migrations.apply`: send `dry` in the JSON body.

#### runtime-user-cleanup-guard
`audit.anonymize` clears every trace of one user id from the audit log, and `revisions.reassignAuthor`
rewrites the author of every revision of one id. Both act on whatever id they are given. An admin route
that repeats one of them after a failed cleanup, such as
`POST /admin/users/:id/audit/anonymize`, must run `authn.requireAbsentUser` before it: the step answers
`409 CONFLICT` while `params.id` names a user, active or not, and `400` for an id that is not a UUID,
the form of every `authn-multi` user id, so the route cannot be aimed at an account that still exists.
Emit an event after the repair and record it with `audit.recordActor`, which keeps the caller but not
the id, so a run of the route leaves a trace of who ran it. The rule names an HTTP route running either
step without the guard before it. It is manual: add the step, then emit and record the event as in the
`examples/minimal` pipelines `retryAnonymizeAuditUser` and `retryReassignRevisionAuthor`. A pipeline
started only by an event, such as the one on `user.deleted`, is not named.

#### delivery-dependents
`delivery-static` publishes on events, but no pipeline runs `delivery.markDependents:<type>`, no cron runs
`delivery.resumeStale`, a pipeline runs `delivery.checkBuild` without `delivery.requestIndexes` (a changed `siteUrl` or
`robots.policy` then reaches the index files only with the next save or recovery pass), or `dependencies.render` is `"events"` without a trigger that runs
`delivery.republishOutput` on `delivery.outputStale` (boot fails in that last case). The jobs on
`delivery.indexesStale`, `delivery.llmsStale` and `delivery.searchStale` are not part of this check; with `dependencies.render:
"events"` boot fails without them.
Without marking, a published page is re-rendered only
when it is saved itself; a change to the settings, a document it shows or a page it links to leaves its
output stale. The `delivery-static` README ("Dependent outputs") shows the
wiring for both render modes. Outputs rendered before the upgrade have no recorded dependencies and are
re-rendered on every change until they render once; run "Publish all" (`delivery.publishAll`) or
`delivery.checkBuild` once after upgrading to record them all.

#### redirects-before-delivery
The project delivers static files and publishes automatic redirects, but `waitForDelivery` of `redirects-default` is off. The
redirect from the old address of a page then stands in `redirects.json` before the page is stored at the new one, and stays
there while the render fails: a static host leads visitors to an address without a page, and nobody notices, because the
save succeeded. The rule passes on the boot warning `redirects-before-delivery` of the installed `redirects-default`, which
`kestrel check` lists as well, so it appears once the packages are on 7.0. The steps are in
[redirects-default: a redirect waits for its page](#redirects-default-a-redirect-waits-for-its-page). A project whose server
answers every page itself can leave it as it is.

#### steps-ctx-done-terminal-output
A local module calls `ctx.done()`. A step that ends the run this way without declaring
`terminalOutput` fails that run with `INTERNAL` in every mode; under `validateOutput`, one whose
early result does not match its `terminalOutput` fails too. Boot cannot see the call by itself, so
the rule names every local module whose source calls it. Declare `terminalOutput` on each such step's
`describe()` entry, with the same schema as `output` when the early result has that shape.

#### http-trusted-proxies
`http.trustProxy` or `http.trustedHeader` is set, but `http.trustedProxies` is not. Forwarding headers
count only from a peer in `trustedProxies`, which defaults to loopback (`127.0.0.0/8`, `::1`). A
proxy that connects from another address — another host, a container network — is ignored, every
request is attributed to the proxy's address (one rate-limit key for all clients, and an allowlist
decides on the proxy), and the server logs `forwarding header from <peer> ignored` once per peer and
hour. List the proxy's address or network in `http.trustedProxies`.

#### delivery-orphan-removal
Older versions could leave a page's HTML at its old path after a failed render followed by a slug
change, still served. On a database that already held status rows when 6.0 first started, once no
output is marked or rendering, some output is `live`, every published document has a `live` output
and `delivery.checkBuild` has run in that process, `delivery.resumeStale` deletes every `index.<ext>`
file under `prefix` whose extension is one of `formats` (or one a status row recorded) at a path no
status row has, outside `reservedPaths`. The root page `<prefix>index.<ext>` is never deleted. It runs
only inside `delivery.resumeStale`, so it needs the `*/5` recovery cron (`resumeStalePages` in the
`delivery-static` README); a project without that cron never runs it. The first run only records the
paths it found; a run at least `claimTtlSeconds` later deletes those still unowned. Each deleted key is
logged at info level, and the run is recorded in `delivery_state`, so it never repeats on that
database. When more paths look orphaned than status rows own, it deletes nothing, logs a warning and records
the run. Paths at and below a directory under `prefix` that holds a `robots.txt`, `sitemap.xml` or
`llms.txt` are taken for another site and left alone. A new or empty database never
runs it, and it never runs with a `prefix` that does not end in `/`. A failure is logged and tried
again on the next recovery run. List the path of every other site below `prefix` that writes none of
those files (an uploaded tree of pages, a deployment of an older version) and of every hand-placed
`index.html` that no page owns in `reservedPaths`.

#### delivery-restore-check
`delivery.checkBuild` renders every output again after a database restore with an unchanged build
only when it is told about the restore: put `replication.checkRestored` (or `backup.checkRestored`,
when that module backs up the database) directly before it in the pipeline that runs it at boot, for
example `["replication.checkRestored", "delivery.checkBuild", "delivery.requestIndexes"]`. A step in
between that writes `result`, such as `delivery.resumeStale`, replaces the result and drops the
member; the boot check accepts that pipeline. The rule reports a pipeline that runs
`delivery.checkBuild` without such a step directly before it, offering only the step of a module whose
`file` resolves to the `persistence-sqlite` file. No trigger runs that pipeline at boot: the host runs
it once after `start()` with a build id it supplies,
`await kestrel.run("deliveryBuildCheck", { trigger: { kind: "event", name: "boot" }, payload: { build } })`.
Without that run (as in `examples/minimal`) there is no restore detection, no export of the index
files at boot and no orphan removal. In a pipeline without one of them before `delivery.checkBuild`, no step after it may
write `result`: boot rejects it with `optional-read-order`, so steps such as `delivery.resumeStale`,
`delivery.markAll:<type>` or `delivery.readStaleStatus` go into a pipeline of their own there. The step sets `result._databaseRestoredAt`
to the start of the boot that wrote the latest reported restore of the database file, and keeps that
value in later boots; `delivery.checkBuild` handles each value once, also when the restoring boot
stopped before the check. A prepared restore (`replication.prepareRestore`, `backup.restore`) is
reported, and so is backup-blobstore's restore of a missing file under `restoreOnStart`, which brings
back the last `backup.run` copy: on an ephemeral disk with that module, every start renders every
output again. Such a restore also records the orphan removal above as done, so it never runs on a
restored database. replication-sqlite's rebuild of a missing database file under `restoreOnStart`
brings back the latest replica and is no restore here, unless the generation it rebuilds from was
placed with `origin.json` (see
[Replica layout](../packages/replication-sqlite/README.md#replica-layout)): that rebuild is reported as
a restore. After any other rebuild that follows a stop without teardown, pages saved
since the last `replication.sync` keep files the rebuilt rows do not know. A database file copied into
place by hand is not detected either. After either one, run `delivery.markAll` for every delivered
type, or restore through one of those steps. The files of pages created or moved after the backup stay
under `prefix`: no status row owns them, so they are absent from `sitemap.xml` and `llms.txt` and
cannot be unpublished. Remove them by hand; they are the `index.<ext>` keys under `prefix` at paths
that no `delivery.readStatus` row reports.

#### site-routed-slug-unique
A type listed in `site-default`'s `routes` has a public path that is unique per locale, so its slug
field need not be `unique`; a `unique` slug would reject the same slug under two parents without
naming the occupant, and with a `parentField` or a mount setup fails. The fix removes `unique: true`
from the slug field's definition: in `content-default`'s inline config, or in the file and type a
plugin's `contentModel` and `locateModelFields` hooks point at; the index drops at the next boot. A
definition the tool cannot locate as an object literal is left to you. The finding names the
`site/default` module when setup fails for this cause (the error case), so it is not reported a second
time; the warning for a flat route names `content-default` and never hides another setup failure.

#### site-path-events
Routed mode needs an `events@1` provider to raise `site.pathsMoved`, and a pipeline on that event
for anything to follow a path change: `["redirects.recordMoves", "redirects.export"]` for automatic
redirects, or `["redirects.recordMoves", "redirects.requestRefresh"]` to write the file once for many moves (see the
README of `redirects-default`), and `["delivery.markMoved"]` for re-rendering static outputs. With static outputs, let the
redirects [wait for the page](#redirects-default-a-redirect-waits-for-its-page).

#### cron-syntax
`cron/syntax` reads every `kestrel.config.*` of the project and, for each trigger object with a string `cron` and a
`pipeline`, asks the same check the boot uses (`cronSyntaxProblems` of `@michaelthielemann/kestrel`) which parts of the
expression leave the documented syntax: decimal numbers only, a range is `a-b` with a number on both sides, an entry has
at most one `/step`. Each part is one finding with the file, the line, the field and the part, for example
`minute "-30": range needs a number on both sides of -`. It runs before the packages are updated, which is when the
expression still boots on 6.x with a warning and is read differently (`-30` as `0-30`).

There is no fix, because the intended expression is the project's decision. Write it in the documented syntax and check
what the schedule did before. A trigger that is not written as an object literal with a string `cron` in a
`kestrel.config.*` (a computed expression, triggers built in another file) is not read; after the update the boot fails
with `invalid-trigger` for it and `boot/<code>` lists it.

#### config-locale-code
`config/locale-code` reads the `content-default` entry of the module list in every `kestrel.config.*` and reports each
string in `locales` and `defaultLocale` that has a character outside letters, digits, `_` and `-`, with the file, the
line and the key. 6.x refuses such a code only when a field is localized; otherwise the model boots and the module
warns. 7.0 refuses it in every model.

There is no fix. The code is also part of the URL prefixes and `?locale=` values the site serves, and for a localized
field of a `persistence-sqlite` collection it names the stored columns `<field>__<locale>`, so renaming it means moving
those values to the new column too. The rule reads only the `config` literal of the entry, not the `defaults` that lie
under it, unlike the rest of the rule reference. A code that is not a plain string in the config literal, that a host's
`defaults` supply, or a `content-default` config that is not written inline, is not read; the 7.0 boot refuses it and
`boot/<code>` lists it.

#### audit-retention-days
`audit/retention-days` reads the module list of every `kestrel.config.*` and, for each `audit-persistence` entry whose
`config` is an object literal without `retentionDays`, asks how many days audit entries are to be kept. 6.x keeps every
entry when the key is missing; from 7.0 the default is 90 days, and the next `audit.prune` deletes every older entry,
which for a project with a prune trigger is the first run after the update. The answer is a whole number of days; it is
written as `retentionDays` into the entry's `config`, also when it is 90, so the default never applies unnoticed.
`kestrel upgrade fix --yes` writes `3650`, which keeps entries for ten years and shows the value
in the config, where you can shorten it. The question is `retention-days:<file>:<n>` in an `--answers` file, `<n>`
counting every `audit-persistence` entry of that file from 0, also one that has `retentionDays` or whose `config` the rule
cannot read, so an entry keeps its number after another one has been written. An entry that already has `retentionDays`, one whose `config` is not
an object literal or spreads another object, and a project without the module give no finding.

#### storage-restore-checksum
`storage/restore-checksum` reports each `replication-sqlite` and `backup-blobstore` entry of the module list in every
`kestrel.config.*`, with the file and the line, when the project comes from a version below 6.1.0. 6.0 and earlier wrote
no SHA-256 checksum next to a snapshot, a WAL segment or a backup, and 7.0 refuses to restore one without it. The rule
cannot see the stored objects; it names the module, and the finding links to [Restores need a
checksum](#restores-need-a-checksum), which gives the steps for a project with `kestrel-ops`, one without it, and one on
a disk that is empty at every start. Pass `--from <version>` so that a project that already runs 6.1.0 or later, and
has written checksums, gets no finding; without `--from` the rule reports every project that lists either module.
There is no fix, because the steps run against the running instance.

#### replication-site-id
`replication/site-id` reports each `replication-sqlite` entry of the module list in every `kestrel.config.*` whose
`config` has no `siteId`, with the file and the line, since 7.0 refuses to start without it. An entry whose `config` is not an
object literal or spreads another object cannot be read and gives no finding. There is no fix: the value must differ for
every environment, so the project names it. The finding links to [replication-sqlite: `siteId` is
required](#replication-sqlite-siteid-is-required).

#### model-reserved-field-name
`model/reserved-field-name` reads the `content-default` entry of the module list in every `kestrel.config.*` and reports
each field named `sortable` or `filter` of a type in `types.<type>.fields`, with the file, the line and the path. In 6.x
`?sortable=x` on such a type stays a fixed filter and the list step warns at boot; in 7.0 `sortable` is a step argument
of `content.list` and `filter` is reserved for one, so the model is refused.

There is no fix, because renaming the field in the config leaves its stored column behind and the values with it. Rename
the field, then move the stored values: for a `persistence-sqlite` collection that is a new column and an `UPDATE` that
copies the old one, or a `defineMigration` on the running release. `data --db <file>` counts the stored values of such a
field as `data/reserved-field-stored`, also after the rename, while the old column is still in the table. The rule reads
only the `config` literal of the entry, not the `defaults` that lie under it, unlike the rest of the rule reference; a
field declared in `defaults` or elsewhere than inline in `kestrel.config.*` is found by the counter through the loaded
config, not by the rule.

#### data-reserved-field-stored
`data/reserved-field-stored` is the count behind [`model/reserved-field-name`](#model-reserved-field-name): for each
content type, the `data` command counts the non-null stored values in the columns `sortable` and `filter` through
`persistence@2`, one count per locale column for a localized field, and reports every field with a count that is not
zero as a warning. It counts a column whether or not the model still declares the field, so the values left behind by a
rename are reported until they are moved; a column the table does not have is left out. Copy the values to the renamed
field with a migration before the update; a stored value under the old name is not read by 7.0.

#### data-slug-length
`data/slug-length` reads, for every `slug` field of the content model, the values longer than 255 characters in its
column, one column per locale for a localized field. One finding per collection names the number of values and the
longest ten with their entry `id`, field (the column), length and the bound. There is no fix: shorten the slug before the
update, and add a redirect if the long path is public. A plugin's `dataModel` marks such a field with `slug: true`. The
tool reads the verified copy only.

#### data-not-a-reference
`data/not-a-reference` reads, for every `ref` field of the content model, the stored values that do not have the form of
an id, one column per locale for a localized field. Such a value got there through a save that does not run
`references.check` for the type, which the boot reports as `write-without-reference-check`. One finding per collection
gives the number of values and names the first ten with their entry `id`, field (the column) and value. There is no fix:
choose the entry again in the admin or empty the field. An export with the entry fails until then and names every such field
(`not-a-reference`). An id whose document was deleted is not counted. The id of a document somebody wrote into the database
under a name of its own, such as `ada`, is counted, since a transfer file takes only lower-case UUIDs, for the document itself
too: store it under a new id. A plugin's `dataModel` marks such a field with `reference: true`. The tool reads
the verified copy only.

#### data-deep-json
`data/deep-json` reads the `json` fields of the content model, one column per locale for a localized field, and lists the
values with more than 512 lists and objects inside each other. One finding per collection names their number and the first ten
with their entry `id` and field (the column), or every one with `--all`. 7.0 still reads such a value where it can, but refuses
each write that carries it, see [JSON fields that nest deep](#json-fields-that-nest-deep). Save the field with a value that has
fewer lists and objects which only wrap others.

The values of entries in the trash are counted in a finding of their own, `data/deep-json:<type>:trash`, with the id of the
deleted entry. Such an entry cannot be brought back, and no step changes what the trash holds, so there is nothing to
correct; the entry goes for good when its time in the trash ends. A `dataModel` of a plugin names the `type` of its fields; one
without a `type` is read as JSON too. The tool reads the verified copy only.

#### data-undeclared-content
`data/undeclared-content` reads the `json` fields that have a schema in the `validate-jsonschema` config, one column per
locale for a localized field, and counts what their stored values hold and the schema does not declare: blocks of a type that
is gone, and members taken out of a block, a row or a slot. One finding per field gives the number of each name, such as
`type "quote" (3), "kicker" of "hero" (2)`, for the ten most frequent names, and the first ten values with their entry `id`
and field (the column); `--all` gives every name and value. A part inside another one is not counted on its own. The files of
`delivery-static` and every read with `content.dropUndeclared` leave these parts out, see [Content the schemas no longer
declare is not delivered](#content-the-schemas-no-longer-declare-is-not-delivered), and nothing deletes them until somebody
saves the entry and agrees. Declare a name again that was taken out by mistake, then run the tool on a new copy: the HTML
under that name was never cleaned, and visitors get it again, so look at what [`data/unclean-html`](#data-unclean-html) names.
Otherwise nothing has to be done, so the finding is an `info`.

The finding says separately how many hidden blocks have only an undeclared `hidden` to hide them. Once the entry of such a
block is saved without the member, it is an ordinary block and becomes visible. Delete the block or declare `hidden` before
the entry is saved.

A value above `maxDepth` or `maxNodes` of `validate-jsonschema` cannot be looked into. Its entry is not delivered at all, and
the warning `data/undeclared-content:<type>.<field>:unread` names it with the cause and the fix. A schema that cannot be used is
the warning `…:unchecked`. An entry at a fixed place of a list (`prefixItems`) is not counted here, because the entries behind
it would move to schemas that are not theirs: it is a value that does not fit its schema, and `validate.check` refuses it with
its place at the next save.

Entries in the trash are counted on their own (`…:trash`, and `…:trash:unread`, an `info` too), named by their document and
language. Older versions and working copies are not read. An entry or a version that is brought back keeps such parts, and the
answer names them. The tool reads the verified copy only.

`kestrel check --db` and `kestrel update prepare`, which reads the copy after the migrations, print the same text.

#### data-unstorable-characters
`data/unstorable-characters` reads the texts of the content model, the `alt`, `title`, `description` and `provenance` of
the media items, the names of versions, the comments of the workflow and the names of accounts, and reports those with
U+0000 or a surrogate without its partner:

- One warning per text in a text column that holds U+0000. Such a text reads as ended there, although the column holds all
  of it, and the next save stores only what is read. The message gives the entry, the field, the language, what is read
  and the full stored text as a JSON string, so `\u0000` is the character and `\n` a line break. Enter the text again by hand
  without the character before the entry is saved for the first time or moved to the trash. The report has every such text
  in full. No later save writes a comment of the workflow, so its column keeps the text, and an account signs in with its
  name as it is read; the suggestion of each says what to do.
- One info per collection with the places in JSON fields. These texts read in full; the next save takes the characters out
  and names them in its answer. Nothing has to be done.
- One info per collection with the texts that hold U+FFFD. SQLite stores this character in place of a surrogate without its
  partner, and the original is gone. Read the text at that place. A U+FFFD somebody entered is listed as well.

A collection of a module of your own is not read. For it, run
`SELECT id FROM <table> WHERE instr(<column>, char(0)) > 0` on a copy. A plugin's `dataModel` gives the check the
fields of its content; one without a `type` is read as text and as JSON. The tool reads the verified copy only.

#### data-unclean-html
`data/unclean-html` reads, for every field with a schema in the `validate-jsonschema` config and every `richtext` field of the
content model, the stored values, one column per locale for a localized field, and cleans each text at a `format: "html"`
place, and the whole text of a `richtext` field, as 7.0 does. In a value that no longer fits its schema, such as one saved
before an `enum` was narrowed, it looks in every branch of a union the value may have been saved for. A field in `rawHtml` is
left out, and so is a text in a part the schema does not declare, which [`data/undeclared-content`](#data-undeclared-content)
counts and visitors do not get. One finding per field names the number of texts that lose something and the first ten with their entry `id`, place
and the first five parts that are taken out, such as `<script>` or `onclick on <p>`; `kestrel upgrade data --all` names every
text. 50,000 entries with five short texts each take 6 to 20 seconds. 6.x stored HTML at some places of a composed schema as
it was sent, see [HTML and references in composed schemas](#html-and-references-in-composed-schemas), and so did every pipeline
[without the step](#pipelines-that-store-html-without-cleaning-it) and every migration. HTML in a value of another shape than the
schema has, such as a list where it has a text, is not listed, because cleaning leaves it as it is: the next save through a
pipeline with `validate.check` refuses the value and names its place. Look at each entry, then save it once
under 7.0, which stores the cleaned text; until then a page shows what is stored. Older versions of an entry are not read:
restoring one runs `validate.sanitize` where the restore pipeline has it. A `dataModel` of a plugin marks a `richtext` field
with `richtext: true`. A field whose schema cannot be used is named as
not checked. The tool reads the verified copy only.

#### data-deep-html
`data/deep-html` reads the same fields as [`data/unclean-html`](#data-unclean-html) and lists the texts over one of the limits
on HTML. One finding per field names their number and the first ten with their entry `id`, place and reason, or every one
with `--all`. A site that reads its texts to the same limits shows the page without such a text from the update on, and a
write that carries it answers `400` with the same `details.reason`, see
[HTML and SVG that nest deep](#html-and-svg-that-nest-deep). So change each text before the update:

| Reason | What the text has | What to do |
|---|---|---|
| `markup-too-deep` | more than 512 elements inside each other, those cleaning would take out included | paste the text again without its formatting, or take out the elements that only wrap others |
| `frames-too-complex` | with it the field has more than 1,000 `<iframe>` elements and pieces of text directly in them | take out the `<iframe>` elements |
| `formatting-too-complex` | formatting that stays open around so many paragraphs that a browser would build more than 20,000 elements for it | take out the formatting around the paragraphs and set it inside each one |

A field in `rawHtml` is listed as well. A write still stores such a text there, because no step cleans it, but a site may
leave it out of the page.

The texts of entries in the trash are counted in a finding of their own, `data/deep-html:<type>.<field>:trash`, with the id of
the deleted entry. Such an entry cannot be brought back, and no step changes what the trash holds, so there is nothing to
correct; the entry goes for good when its time in the trash ends.

#### data-empty-texts
`data/empty-texts` counts the stored empty texts of the content model per field and language, in up to five infos per
collection. None of them needs an action before the update; they say what [the first
start](#an-emptied-text-is-stored-as-null) changes and what it leaves:

- The texts that become `null`: for a text field their number, for a JSON field with a schema in `validate-jsonschema` the
  number of stored values that hold at least one. A value whose schema refuses `null` for one of them by a rule beside the
  type, such as `then`, keeps all of them and is not counted, and neither is a text that a condition of the schema keeps.
- The members named `alt` among them. An image whose alternative text was emptied to mark it as decorative can show the
  text of the file afterwards, depending on the component.
- The texts a further language lacks although the default language has them: the empty ones, and those without a value in a
  document that exists in that language. Neither changes in the database. A page of 7.0 shows nothing for both; 6.x filled
  the ones without a value from the default language ([`data/inherited-values`](#data-inherited-values) names the pages).
- The empty texts of the default language without which 6.x does not find a document there, such as an emptied title. They
  become `null` as well, and in 7.0 the document keeps the language and its address. Where this info has a number, 6.x can
  no longer run on the converted database, so take the backup before the update.
- The empty texts in a field that a condition reads and answers differently for `""` than for `null`, with the condition
  and its place, such as `routes.pages.liveWhen.section of site-default: {"ne":"intern"}`. They stay `""` as long as the
  condition is stated that way; the suggestion says how to state it so that they become `null`.

A schema that cannot be read is named, and its field is left out of the count. A plugin's `dataModel` marks the
text fields with `text: true` and the required ones with `required: true`. The tool reads the verified copy only.

#### data-json-body-limit
`data/json-body-limit` sums, for every collection of the content model, the stored size of every column of each row
(`length` of the value as bytes, a localized field counted once per locale column) and reports the collections that hold
a document above the JSON body limit of the 7.0 HTTP trigger: the smaller of `http.maxJsonBodyBytes` (1 MiB by default)
and `http.maxBodyBytes`, read from the project's `kestrel.config.ts` (or the host plugin's loaded config). One finding
per collection names the number of documents and the largest ten with their `id` and size. Saving such a document sends
it whole as one JSON body, which 7.0 answers with 413 before the pipeline runs; `transfer-default` admits entries of up
to 8 MiB, so an import can have stored one. The sum is close to the size of that body, not equal to it. When no config could be loaded, the rule measures
against the 1 MiB default and the finding says so. The tool reads the verified copy only.

There is no fix. Raise `http.maxJsonBodyBytes` (and `maxBodyBytes` to at least that value) before the update, or shrink
the document. A collection outside the content model is not measured; the query under
[Request body limits](#request-body-limits) does the same for any `persistence-sqlite` table.

#### data-undelivered-outputs
`data/undelivered-outputs` reads the status rows of `delivery-static` (`delivery_publish_status`) that are not `deleted`
and counts, per type and locale, those whose type is not a key of the configured `types` or whose locale is not one of
the content model's `locales` (a model without locales delivers the locale `""`; without a content model only the types
are compared). From 7.0 the first `delivery.resumeStale` unpublishes exactly these rows and removes their files after
`claimTtlSeconds`, also when the type or locale was removed in an earlier version. One finding names the count per type
and locale, up to ten groups. It reads the status table of the verified copy only, and reports nothing without the
`delivery-static` module in the config or without the table.

There is no fix. Add the type to `types` or the locale to the content model's `locales` before the update to keep those
outputs online; otherwise they go offline, and `delivery.publishAll` for the type delivers its pages again.

#### data-inherited-noindex
`data/inherited-noindex` names the published translations whose SEO field holds nothing while the published default language
has `noindex: true` in it. 6.x takes that value for the translation too and keeps it from search engines; [7.0 does
not](#delivery-static-a-page-shows-only-the-values-of-its-own-language), so search engines, `sitemap.xml` and `llms.txt` get the
page with the update. One warning per type names every one of them as `id (language)`. A type whose entries cannot be read is an
error that names the cause: this rule and the next one did not run for it.

There is no fix, because only an editor knows whether the translation is to be found. Set `noindex` in the SEO field of each
language that is to stay hidden and save it before the update. The SEO field is `llms.seoField` of `delivery-static`,
`"seo"` by default. The rule reads the same types as the next one.

#### data-inherited-values
`data/inherited-values` names the published translations with a localized field that holds `null` while the published default
language has something in it, with the fields: `about (en): teaser, body`. 6.x shows the value of the default language there, 7.0
shows none. One info per type names the first twenty and the number of the others. An empty text, an empty list, `false` and
an object that holds nothing else count as nothing, so a field that shows nothing in either language is left out, and so is one
an editor emptied, which 6.x shows empty already.

There is no fix, and nothing is copied: fill the fields in the translation, or leave them empty on purpose. The types are the
ones `delivery-static` delivers, read with its `slugField`, `statusField` and `publishedValue`, and none while its `fallback` is
`true`. In a project a host plugin loads they are the types of the `routes` its `dataModel` hook supplies, by the
`liveWhen` of each route. The tool reads the verified copy only.

#### data-column-type
`data/column-type` takes each field of the content model that has a storage type (`content-default` gives one for every
field; a plugin's `dataModel` names it in `type`), looks up the column of that name in the table of its collection, one
column per locale for a localized field, and asks `persistence-sqlite` itself whether the stored column type is of the
other kind: text against number, by SQLite's affinity rules. Every column it would refuse at the start is one error with
the collection, the field, the declared type and the stored one. A different type of the same kind, such as `INTEGER`
for `REAL`, a column without a type, a field without a column and a column outside the model are not listed. The tool
reads the verified copy only. There is no fix: [declare the field with its stored type again, or move the values to a
new field](#a-field-whose-column-has-a-type-of-the-other-kind-stops-the-start).

#### data-password-hash
`data/password-hash` reads the `authn_users` collection of the copy and gives each stored `passwordHash` to the check
`authn-multi` runs at sign-in (`checkPasswordHash` of the contracts). It lists every account whose hash is a `scrypt$`
hash that checks no password: with more than three parts, with a salt or hash that is not hex of even length, or with a
hash under 16 bytes. The listing is split by what 6.x did. 6.x read a hash with further parts from its first three, so an
account whose first three parts are usable could sign in until the update and cannot from 7.0: one error. An account
whose hash already fails in the check on its first three parts, such as bad hex or under 16 bytes, could not sign in on
6.x either: a separate warning that says so, which the update does not change. Both findings count the accounts per
reason and name up to twenty by user name and id, never the hash. A hash in `scrypt2` format or in the three-part format
that checks a password is not listed, and neither is a collection the project does not have.

There is no fix. Give each account a new password before or after the update: another admin does it with
`authn.setPassword`, and on a stopped server `kestrel user set-password <name>` does, which also covers the only admin
(see "Locked out" in the `authn-multi` README).

#### data-username-fold
`data/username-fold` reads the `authn_users` collection of the copy, folds each stored name as authn-multi does from
7.0 on (trimmed, in Unicode NFC and in lower case) and lists every group of two or more accounts that share a folded
name, by user name and id, up to twenty groups. All groups make one error: authn-multi stores the folded name in a
unique column, and its storage migration `authn-multi:username-key` refuses to fill it while such a group exists. A collection the project does not have, or one without
a `username` column, is not read.

There is no fix. Before the update, rename or delete all but one account of each group on the running release, with
`authn.updateUser` or `authn.deleteUser`; the release that stored them accepts the new names.

#### data-name-length
`data/name-length` reads the `authn_users` collection of the copy and lists every account whose name or role has more
than 200 characters in the form 7.0 stores it in, by id with the number of characters, up to twenty accounts. 7.0 gives
no account such a name or role, on any way: creating it, renaming it or importing it is refused with `too-long`. An
account that has one already keeps working: it signs in with a name of up to 320 characters, as on 6.x, its other roles
can be changed, and it keeps the long role. An export of `transfer-default` fails while there is one, as on 6.x, and names
every one of them. A collection the project does not have, or one without a `username` column, is not read.

There is no fix. Give the account a shorter name or role with `authn.updateUser`, before or after the update; a role
needs the shorter name in the configuration of `authz-roles` first.

#### data-expired-used-files
`data/expired-used-files` reads `media_items` and `references_index` of the copy and lists every used file that lies in the trash for
longer than the `trashRetentionDays` of `media-default`, with its name, its id and how many documents use it. 6.x left such a file in the trash. A nightly run
without `references.dropReferenced` deletes it for good, and the places that use it stay broken. Restore what is still needed before the update.

#### data-media-length
`data/media-length` reads the `media_items` collection of the copy and lists every item with a folder of more than 1024
characters, a file name of more than 255, or an AI tool or model of more than 200 in its `provenance`, by id with the field
and the number of characters, up to twenty items. 7.0 takes no such value for a new folder, a rename or a new `provenance`.
A stored one stays readable, and the item can be moved, renamed and deleted. An export of `transfer-default` fails while
there is an item with a longer folder, tool or model, as on 6.x, and names every one of them; a longer file name is
exported, and the import shortens it. A collection or a column the project does not have is not read.

There is no fix. Give the item a shorter value with `media.update`, or the folder a shorter name with
`media.renameFolder`, before or after the update.

#### deps-kestrel-range
A `@michaelthielemann/kestrel*` dependency is not on a 6.x range; `deps/mixed-majors` fires when
some are on 6.x and others are not, and `deps/pre-install` when the 5.x packages are still
installed (source tier only). `deps/kestrel-range` reads and edits `package.json` alone, so it
still runs — and `fix --write` still bumps the range — even when the project itself could not load
at all (a `load/failed` finding alongside it names why); install the bumped range and run `check`
again to see the rest.

The same rule adds `@michaelthielemann/kestrel-cli`, the package the `kestrel` command lives in
from 6.0.0, at the same range. A backend project gets it in `dependencies`, since its `kestrel`
command starts the production server and a production install omits `devDependencies`; a project
a host package's plugin loads gets it in `devDependencies`. An entry in the other block is moved in
the same edit, keeping its range when that is a protocol range or already 6.x; when both blocks list
it and the right block holds a usable range, only the extra entry is removed.

A range with no version to read (`latest`, `link:`, `workspace:*`, `catalog:`) is left untouched and
not reported, like in `deps/zod-range`. `^6`, `~6` and `6.x` count as 6.x. A `||` range counts as 6.x
only when every alternative does; `^6.0.0 || ^5` is set to `^6.0.0`. An `npm:` alias, a `file:`
tarball or an `owner/repo#ref` reference that names a version other than 6.x is reported without an
edit, since the rule cannot tell which release to point it at; one that names a 6.x version, or none,
is left alone. A short version counts there too: `npm:@michaelthielemann/kestrel@^5`, `file:../kestrel-5`
and `owner/repo#v5.x` are reported. A range with no lower bound, such as `<6` or `<6.0.0`, admits older
releases and is set to `^6.0.0`; `>=6.0.0 <7` is 6.x.

#### zod-describe-order
zod 4's object methods `.strict()`, `.passthrough()`, `.strip()`, `.catchall()`, `.extend()`,
`.safeExtend()`, `.merge()`, `.partial()`, `.required()`, `.pick()` and `.omit()` return a copy of
the schema without its description, and so do `.or()`, `.and()`, an enum's `.extract()` and
`.exclude()` and a tuple's `.rest()`. In `z.object({ user: z.string(), pass: z.string()
}).describe("secret").strict()` the `"secret"` mark is lost, and `kestrel describe`, the manifest
and the admin show `pass` in plain text; in `z.string().describe("secret").or(z.literal(false))`
the value shows the same way. The rule moves the `.describe()` after the last of these methods
that follows it: `z.object({ … }).strict().describe("secret")`,
`z.string().or(z.literal(false)).describe("secret")`. A wrapper after those methods
(`.optional()`, `.default()`, `.nullable()`) keeps the description and stays where it is. A schema
held in a variable and given an object method elsewhere, `const smtp = base.describe("secret")` and
later `smtp.strict()`, is not rewritten; keep `.describe()` the last call there by hand.

The rule also reports, as a warning without an edit, a `.describe("secret")` that a later `.describe(…)`
on the same node overwrites, as in `z.string().describe("secret").min(1).describe("Mail password")`: zod
keeps only the last description, so the `"secret"` mark is gone. A wrapper between the two
(`.optional()`, `.default()`, `.nullable()`) gives the later description its own node, and the mark
below it stays. Which description the author means is not known, so set `.describe("secret")` at the
end of the chain by hand.

#### scripts-kestrel-binaries
6.0.0 removes the `kestrel-openapi` and `kestrel-upgrade` binaries; both are subcommands of
`kestrel` now. In `package.json` scripts the rule rewrites them automatically:

| Before | After |
|---|---|
| `kestrel-openapi …` | `kestrel openapi …` |
| `kestrel-upgrade …` | `kestrel upgrade …` |
| `npx [-y] @michaelthielemann/kestrel-upgrade@<v> …` | `npx -y @michaelthielemann/kestrel-cli@<v> upgrade …` |
| `pnpm dlx @michaelthielemann/kestrel-upgrade@<v> …` | `pnpm dlx @michaelthielemann/kestrel-cli@<v> upgrade …` |
| `npm exec @michaelthielemann/kestrel-upgrade@<v> [--] …` | `npm exec @michaelthielemann/kestrel-cli@<v> -- upgrade …` |
| `npx [-y] kestrel-upgrade …` | `kestrel upgrade …` (an error) |
| `npx [-y] kestrel …`, `npx [-y] kestrel-cli …` | `kestrel …` (an error) |

The unscoped npm names `kestrel`, `kestrel-cli`, `kestrel-openapi` and `kestrel-upgrade` do not
belong to this project. A runner that installs a missing package on the fly (`npx` or `pnpx` without
`--no`, `npm exec`/`npm x` without `--no`, `pnpm dlx`, `yarn dlx`, `bunx`, with any flags before the name,
or naming the package through `-p`/`--package`) fetches whatever the registry holds under such a
name when the project's own `@michaelthielemann/kestrel-cli` is not installed, and runs it with
access to the project and its `.env`. Every such command is an error; in a script the runner is
dropped, since a script finds the locally installed `kestrel` on its `PATH`; a `-p`/`--package` form
is reported without an edit.

Only a command token is rewritten: at the start of the script, after `&&`, `;` or `|`, after
`node_modules/.bin/`, or behind a runner (`pnpm`, `pnpm exec`, `yarn`) or an environment prefix
(`VAR=value …`, `cross-env …`), which stays in place; a longer word containing the name stays. A script that still runs one of the removed binaries in a form the rule cannot
rewrite, or runs the path of a removed bin file (`…/kestrel-openapi/dist/cli.js`), gets a manual
warning. `kestrel openapi` refuses flags it
does not know, so a rewritten line that passes one gets a warning naming the flag. In other project
files (`Dockerfile*`, `*.service`, `*.yml`/`*.yaml`, `*.sh`, `Makefile`, `Procfile`, `*.json` and
`*.js`/`*.mjs`/`*.ts`, never lockfiles) the rule reports each such line as a warning with its file
and line and the new form, and edits nothing. A line in one of those files or in a Markdown file that
runs an unscoped name through a fetching runner is an error instead, with the safe forms as the
suggestion: `pnpm exec kestrel …`, `npm exec --no -- kestrel …`, `yarn kestrel …` for the installed
command, or `npx -y @michaelthielemann/kestrel-cli@6 …` for the scoped package. A plain mention of a
removed binary in Markdown is not reported.

#### deps-host-outdated
A direct dependency of the project (not one of kestrel's own packages) carries a plugin that is not
built for the running version: it depends on `@michaelthielemann/kestrel-upgrade` but declares no
`kestrel` field in its `package.json`, its `kestrel.engine` range does not include the running
version, or its `kestrel.pluginApi` is below `PLUGIN_API_MIN`. The plugin is never imported. The
finding is an error, so `check` exits 1; `fix --write` and `data` refuse to run (exit 2) and write
nothing, since the built-in rules alone would edit a project they cannot load the way its host
does. Install the dependency's release for the target major first, then run the command again.

`deps/host-refused` names a dependency whose `kestrel` field cannot be used at all: the plugin
path is absolute, leaves the package directory (also through a symlink), is not a `.mjs`/`.js`
file or does not exist, `pluginApi` is not an integer or needs a newer engine, or `engine` is not
of the form `^<major>.<minor>.<patch>`. Nothing of that package runs, and `fix --write` and `data`
refuse to run (exit 2) the same way as for an outdated one.

#### offer-event-queue
See [Switching event delivery to the queue](#5-switching-event-delivery-to-the-queue) above.

#### boot-code
A boot error no rule above claims a finding for; the code and message come straight from `boot()`.

#### not-checked
A module or pipeline `checkBoot()` left unchecked because a problem it depends on, or the sandbox
consent list, made it unsafe to check. Run with `--run-setup <use>` to include it.

#### load
A config, module or pipeline file failed to load; the message is the load error itself, and the
suggestion is "fix the file so it loads, then run check again". A project that only loads through
its host package's plugin gets this finding when the plugin is missing; a host package that is
installed but not built for this version is reported as [`deps/host-outdated`](#deps-host-outdated).

#### sandbox-blobstore-standin
A configured module provides `blobstore@1` but the sandbox neither rewrites its config (unlike
`blobstore-filesystem`) nor lists it as known-safe — a network object store reaches outside the
sandbox by design. Rather than leaving every module requiring `blobstore@1` unchecked, the boot
tier swaps it for a local, filesystem-backed stand-in scoped to the scratch directory, so media,
images, delivery, replication and backup modules still get checked. The real module's own `setup()`
never runs during the check.

#### config-unset-env
While `kestrel.config.ts`, the module files and the pipeline files load, the tool records every
environment variable they read that has no value in this run (`process.env.NAME`,
`process.env["NAME"]`, `const { NAME } = process.env`, an `in` test and `Object.hasOwn` alike; a variable set to the
empty string has a value). One warning lists each name once, sorted, with the project files that read
it. A read from a file below `node_modules`, or from a file outside the project, does not count.
The rules read the evaluated config, so a config that builds a key only when a variable is set
(`...(siteUrl ? { siteUrl } : {})`) is checked without that key, and a break that appears only with
the variable set, as the real environment sets it, goes unseen. The result holds only for this
assignment of the variables. Run `check` again with the variables set the way the deployed
environment sets them. The warning never fails a run on its own; `--fail-on warning` treats it like
any other warning; set the variables as the deployment does to clear it. Only reads while the files load are seen: a
read inside a function the config calls later, such as a module's `setup()`, or inside a getter, is not. A check
usually reports `NODE_ENV`, which the tooling that starts the run often leaves unset.

#### sandbox-unmatched-entry
A key of the active plugin's `sandbox` table matches no entry of the loaded project's module list,
so it rewrites nothing and the module it was meant for, if configured under another `use` string,
runs outside the sandbox or not at all. A key must be a module-list entry's full `use` string
without a `?`/`#` suffix; a key that carries such a suffix, or a bare module name, never matches.
The finding names the key and the plugin; the plugin's table needs fixing, not the project.

#### plugin-hook-failed
A plugin hook, or a rule's own `check()`, threw instead of returning or resolving; the message names
the plugin and the hook, or the rule's own id. `dataModel()` is the one plugin hook this covers, in
`check`/`fix` and in `data`; a throwing `check()` — a bug in it, or a `needs: "source"` rule reaching
into a project it was never given — is caught the same way in both the source and the project rule
loop, so one broken rule never aborts the run for every other rule. Always manual: the rule's own
code needs fixing, not the project being checked.

#### preview-edit-refused
A boot preview received an edit it could not verify: the edit's own file, or its mapped location in
the throwaway preview copy, resolved outside that copy (even through a symlink), or the preview copy
could not be reloaded after applying every edit. The affected rule's own finding still reports
unverified rather than clean; this finding names the specific path and the reason.

#### data-config-load-failed
The `data` command reads the module configs from `kestrel.config.ts`, and through the project's host
plugin when that file does not load by itself (it reads environment variables that are not set, or an
import only a host package resolves) or is absent. When neither loads, the checks that read a module
config do not run, and this finding names the cause and each check with the modules whose config it
reads: `data/redirect-reserved-paths` (`redirects-default`), `data/site-media-leftovers`
(`blobstore-filesystem`, `delivery-static`), `data/blobstore-tmp-suffix` (`blobstore-filesystem`),
`data/undelivered-outputs` (`delivery-static`) and, unless the host plugin provides a `dataModel` hook, the
underscore-field count, `data/translation-slug` (`content-default`, `site-default`), `data/inherited-noindex` and
`data/inherited-values` (`content-default`, `delivery-static`). A project with no `kestrel.config.ts` and
no host plugin is unaffected; those checks simply have nothing to read. Error severity, with or without
a host plugin, so the run exits with `1` instead of passing with checks left out; the finding names the
plugin when one was detected. A path in a module config that the host plugin resolved inside its scratch
copy of the project (a blobstore root under a data directory the host derives from the project root, say)
is read at the same place in the project itself.

#### plugin-api
A `plugin.rules` id that collides with a built-in one is a load error, naming the id and the plugin;
that rule is dropped from the merge and the built-in keeps running under the id. A `plugin.sandbox`
key the built-in sandbox table already rewrites is a load error the same way, naming the key and the
plugin; that entry is dropped and the built-in rewrite applies. See "Programmatic
use" below for the full plugin API surface.

## What the tool never does

- Run a module's `setup()` outside the sandbox table without `--run-setup <use>` naming it.
- Prompt without a terminal, or write under `--write` without one unless `--yes` says so.
- Write anything outside `fix --write` (and `--out`/`--save-answers`, when asked) and `migrate`, which
  writes only into the database copy and the blob directory it is given.
- Accept a torn database copy.
- Install, commit, push, or reach the network on its own; it prints `pnpm install` as the next step.

## CI

`--json` prints a report on stdout (progress goes to stderr) with a stable `schema` field; validate
it against your own tooling before trusting the exit code. Exit codes: `0` nothing at or above
`--fail-on` (default `error`), `1` at least one finding, `2` the tool could not run.

## Testing before a release

`check`/`fix` open the load and boot tiers only once the installed `@michaelthielemann/kestrel`
reports the engine's own major — a package built from a branch but not yet published still carries
its last released version, so testing against it sees the source tier only. Set
`KESTREL_UPGRADE_FORCE_MAJOR=<major>` in the environment to make that check treat the installed major
as `<major>` regardless of what `package.json` says, opening every tier the same way a real install
would. This is an environment escape hatch for `kestrel upgrade` when testing a not-yet-published
build, never part of the plugin API: `RunUpgradeCliOptions`, `UpgradePlugin` and `Rule` are
unaffected, and a caller of `runUpgradeCli` should rely on its project's real installed version
instead of setting this.

## Programmatic use

The sandbox helper composes with `checkBoot()` directly — see `docs/configuration.md` § Checking a
boot without starting it, which also lists every boot error code. `@michaelthielemann/kestrel-upgrade/plugin`
exports the plugin API (`UpgradePlugin`, `Rule`, `RuleContext`, `runUpgradeCli`,
`createRuleContext`, `KestrelPluginFactory`, `PLUGIN_API_VERSION`, `PLUGIN_API_MIN`) a host package
registers its own project loader and rules through, instead of shipping a second copy of the
check-and-fix engine; `runUpgradeCli` also takes a `prompt` and `isInteractive` override for a
caller with its own UI.

### Registering a plugin

A host package registers its plugin with a `kestrel` field in its own `package.json`:

```json
"kestrel": { "plugin": "./cli/plugin.mjs", "pluginApi": 9, "engine": "^6.0.0" }
```

- `plugin` — a `.mjs` or `.js` file inside the package. Node does not strip types under
  `node_modules`, so a TypeScript host ships a small JavaScript entry that loads the rest. Its default
  export is a `KestrelPluginFactory`: `(host) => UpgradePlugin | Promise<UpgradePlugin>`, where
  `host` is `{ pluginApiVersion, cliVersion }` of the running CLI.
- `pluginApi` — the lowest `PLUGIN_API_VERSION` the plugin needs.
- `engine` — the kestrel-cli versions the plugin is built for, of the form
  `^<major>.<minor>.<patch>` and nothing else. kestrel-cli shares `@michaelthielemann/kestrel`'s
  version, so a host derives this from its own `@michaelthielemann/kestrel` range.

The kestrel CLI reads the field from the project's direct `dependencies` and `devDependencies`
only (never a transitive dependency, a global install or a path flag), resolved from the project
root, and checks it as data before importing anything:

- The package is refused, and every command except `start` stops with exit 2 naming it, when
  `plugin` is absolute, leaves the package directory (also through a symlink), is not a `.mjs`/`.js`
  file or does not exist, when `pluginApi` is not an integer or is higher than the engine's
  `PLUGIN_API_VERSION`, or when `engine` is malformed.
- The package is outdated, reported as [`deps/host-outdated`](#deps-host-outdated) and never
  imported, when the running version is outside `engine`, when `pluginApi` is below
  `PLUGIN_API_MIN`, or when it depends on `@michaelthielemann/kestrel-upgrade` without declaring the
  field.
- Otherwise the entry is imported and its factory called. A factory or a `detect` that throws, or a
  result that is not a plugin, is a refusal naming the package. More than one plugin whose `detect`
  accepts the project is an error naming every one of them; there is no first match.

`--no-plugins` loads no plugin and uses the built-in loader; an outdated or refused host package is
still reported and still blocks `fix --write` and `data`. A plugin runs with the user's privileges
like any other code of the packages the project installed; the rules above limit it to direct
dependencies and make a second plugin taking over a project an error instead of a silent choice.
Its factory and `detect` run with a scratch copy of the project (`check`, `explain`, `manifest`,
`openapi`) or the project root (`upgrade`) as the working directory.

A plugin compares `host.pluginApiVersion`, the running engine's number, never the
`PLUGIN_API_VERSION` it imports from its own copy of this package: a project can hold two copies,
the CLI's engine and the one the host package depends on for `./codemods`.

### The plugin API

A caller of `runUpgradeCli(argv, { plugins })` passes the plugins itself; the kestrel CLI passes the
one it discovered. For a given `root`, the first plugin whose `detect(root)` returns `true` becomes
the active one for that run; none matching falls back to the built-in backend loader
(`kestrel.config.ts`, module list, pipelines directory) with only the built-in rules. The engine also
classifies the project's direct dependencies on its own (`RunUpgradeCliOptions.hosts` passes a
result the caller already has), so a direct caller gets the `deps/host-outdated` findings too; that
classification never imports a plugin.

- `kind: string` — the plugin's own project kind, shown as `report.project.kind`.
- `detect(root): boolean | Promise<boolean>` — whether this plugin owns the project at `root`.
- `load(root, scratch, cache): Promise<LoadResult>` — loads the project into `scratch`, a fresh,
  uniquely-named directory this call alone ever sees. This runs unconditionally, before any consent
  question is asked: importing `kestrel.config.ts` (or a plugin's own equivalent) and any prepare
  step a plugin's own loading performs is project code the tool executes just by being pointed at a
  project, the same way the source-tier-only `check` in step 1 never does but every later one does.
  `--run-setup <use>` and its consent list govern a module's own `setup()` only, at the later boot
  tier — never whether `load()` itself runs. `LoadResult` is `{ project?, issues }`, the same shape
  the built-in loader itself returns: one bad file becomes an `issues` entry (surfacing as a
  `load/failed` finding) without stopping the rest of the load; `project` is absent only when nothing
  could be loaded at all. `load()` runs again, with a new `scratch`, for every re-ask round and every
  edit preview within one `check`/`fix` invocation, and again for each project a host processing
  several in one process loads — a loader with its own module cache keyed by a fixed path (one that
  does not vary with `scratch`) must make that cache fresh per call or disable it, or a later call can
  silently answer from an earlier project's or an earlier preview's cached module. `cache` is one
  plain `Map`, shared by every `load()` call for this one invocation only (never across two different
  projects, or two separate invocations): a plugin whose own loading runs something as expensive as a
  build tool's own prepare step can stash the result there and skip repeating it for the same
  project's later scratch copies — but only a path-independent value (a parsed config object, a
  computed flag); a cached path or handle into `scratch` itself must be rebased on every call, or a
  later round silently reads through a directory an earlier round's cleanup already removed.
  `LoadedProject.data` is the plugin's own, in whatever shape it likes — `check`/`fix` never reads or
  writes it, and `--data-report`'s parsed content lands in the separate `LoadedProject.dataReport`
  instead, so a data report never overwrites what `load()` stored. `LoadedProject.pipelineFiles` is a
  list of `{ file, pipelines }` — more than one pipeline name per entry for a layout that keeps
  several in one file — instead of one file per pipeline name, so a rule that walks every pipeline
  file reports at most once per file even then.
- `sandbox?: Record<string, (config, scratch) => unknown>` — extra sandbox config rewrites, added to
  the built-in table. A key is a module-list entry's full `use` string without a `?`/`#` suffix: a
  package name in any scope (`"@acme/kestrel-archive"`), or a local path exactly as the config writes
  it. The rewrite receives the entry's config and the scratch directory and returns the config that
  module's `setup()` gets during the boot tier, which then counts it as sandboxed. A key the built-in
  table already rewrites (kestrel's SQLite, blob store, backup, migrations and JSON Schema modules) is a
  load error naming the plugin and the key; the built-in rewrite stays in force. A key that matches no
  module-list entry is a `sandbox/unmatched-entry` warning naming the key.
- `rules?: readonly Rule[]` — extra rules, run alongside every built-in one. An id that collides with
  a built-in one is a load error naming both, and that rule is dropped from the merge; reach for a
  locator or hook (`locateSteps`, `locateModelFields`, `dataModel`, `switchEdits`) when a built-in
  rule only needs a different project layout, so a later fix to the built-in rule's own logic still
  reaches every project. A rule's `check(ctx)` gets the full `RuleContext` (a loaded project, its boot
  check, both preview forms) and runs only once the project loaded, unless it declares
  `needs: "source"`: such a rule gets the smaller `SourceRuleContext` instead (`root`, `scratch`,
  `readFile`, `answers`, and `from` when `--from` names one — no project, boot check or preview) and runs whether or not the project
  loaded this round, so it still finds and fixes what never depended on that — a dependency range in
  `package.json`, say, the way the built-in `deps/kestrel-range` does. Declare `needs: "source"` only
  for a rule that genuinely reads and edits files by their own path; one that reaches into
  `ctx.project` has nothing to read when the project itself failed to load. A rule's optional
  `since` is the version of the host package whose change it checks for; `--from-host` then skips it
  for a project that already comes from that version or a later one (see
  [Updating within 6.x](#updating-within-a-major)). Available from plugin API `7`; an older engine runs
  the rule regardless.
- `locateSteps?`, `locateModelFields?` — locate a pipeline's step array(s) or a content type's fields
  object literal directly, for a project layout where a pipeline is not a
  `definePipeline({ name, steps })` call or a content type does not sit at
  `config.types.<typeName>.fields` on a module-list entry (for example, either living inside another
  call's options object). `RuleContext` carries the active plugin's own locators through, and
  `pipelines/verified-user` / `model/underscore-field` pass them to the codemod instead of only ever
  searching the built-in shape. Additive, not a replacement: absent, or returning nothing for the
  pipeline or type at hand (an empty array from `locateSteps`, `undefined` from `locateModelFields`),
  the exact built-in search runs for that target instead — a plugin's locator only needs to answer for
  the layouts it actually recognizes.
- `dataModel?(root): Promise<DataContentModel | undefined>` — supplies the content model the `data`
  command's underscore-field counter needs (`types`, each with a `fields` map of `{ localized?, required?, type?, slug?, reference?, text? }`,
  plus optional `locales`, `defaultLocale`, `routes`, `mounts`, `use` and `file`; `routes` names the
  types whose paths come from a slug per locale (a field marked `slug: true` is measured by `data/slug-length`, one marked `reference: true` judged by `data/not-a-reference`, one marked `text: true` counted by `data/empty-texts`), with `slugField`, `liveWhen`, `parentField` and
  `mount`, and `mounts` where the pages of mounted types are assigned, for `data/translation-slug`), for
  a project layout where it cannot be read from a
  `content-default` module's config on `kestrel.config.ts`. Consulted through the same `detect()` used
  for `check`/`fix`; `undefined`, from the hook or its result, skips underscore-field counting for
  this project without failing the rest of the `data` command, which stays SQLite-only either way.
  `check`/`fix` also derives `LoadedProject.contentModel` from this hook when `load()` did not set it
  directly, so `model/underscore-field` (including its orphaned-column warning) reads the same model a
  plugin need only describe once, whichever of the two it implements. `DataContentModel.file` is the
  file `model/underscore-field` reads and splices a verified-zero-count rename into; `LoadedProject.configFile`
  is used when absent, so a plugin whose content model does not live there (unlike the built-in
  `content-default`-on-`kestrel.config.ts` layout) still gets an automatic rename, not a manual one.
- `dataFindings?(db, root, model): Promise<readonly Finding[]>` — findings the `data` command adds for
  what the host package itself stores, a value shape its own fields write for example. `db` reads the
  verified copy through the project's own `persistence-sqlite`; declare a collection's columns with
  `ensureCollection` before querying it, and only read. `model` is what `dataModel` supplied, or
  `undefined`. A throw becomes a `plugin/hook-failed` finding and the rest of the `data` report still
  comes out. Available from plugin API `5`.
- `switchEdits?(ctx, relayPipelines): Promise<{ parts, blockers }>` — supplies `offer/event-queue`'s
  switch for a project layout where events-direct is not a `kestrel.config.ts` module-list entry:
  `parts` is the switch's edits as the same all-or-nothing `Record<label, Edit[] | undefined>` shape
  `combineEditParts` takes, and `blockers` names deployment markers that forbid the switch outright (a
  build setting that deploys the server as short-lived functions, say), the same role the built-in SERVERLESS_MARKERS
  check plays for a CLI/server backend project. The built-in rule keeps every gate (an open
  event-payload or emits finding, the serverless markers, no default when unverified) and only asks
  this hook for the edits and the extra markers, adding them to its own rather than replacing them;
  absent, the built-in kestrel.config.ts-shaped switch runs unchanged. Whichever edits end up in play,
  one boot preview of the full set is the one authority on whether the switch actually happened — with
  or without a plugin: the offer blocks unless the booted module list shows events-queue and not
  events-direct, naming this hook when it supplied the edits. A literal `"...events-direct"` string (any
  quote style, found by walking the parsed AST so a comment or a partial match never counts) decides
  nothing on its own; it only improves the blocker's message, naming the file and site to edit, so a
  module list built by a helper function or an imported constant is checked exactly the same way.
- `idempotentPipelines?(project): readonly string[]` — names pipelines this plugin already knows are
  safe to run more than once for the same event (its own preset's, audited and documented elsewhere,
  say). `offer/event-queue`'s own `idempotent:<pipeline>` question, gating the queue switch on a "yes"
  per consumer event pipeline, skips every name this hook lists, treating it as already answered "yes"
  without one in `--answers`; absent, every consumer event pipeline is asked about, unchanged. A
  project's own pipelines still get their own question — this only covers what the active plugin's own
  layout already vouches for.
- `mediaWiring?(project): MediaWiring | undefined` — supplies the host layer's own media wiring
  (`publicPath`, `copyPrefix`, and delivery-static's `reservedPaths`) for `modules/delivery-media`:
  with it, the rule compares each of delivery-static, media-default and images-default against these
  values directly and produces one auto-fixing finding per module entry that does not already match,
  instead of the single manual finding it falls back to when it cannot tell where a project mounts its
  own routes. Absent, or when it returns `undefined`, the built-in heuristic runs unchanged.
- `hostChecks?(project, bootCheck): readonly HostProblem[] | Promise<…>` — the checks the host's own
  server start runs beyond `boot()`, given the loaded project and its boot check. `kestrel check`
  lists what it returns (`code`, `severity` `error` or `warning`, `owner`, `reason`, optionally `hint`,
  `pipeline`, `module`, `file`) next to the boot problems; an `error` fails the check. The upgrade
  commands do not call it.
- `ops?(root): OpsFacts | undefined | Promise<…>` — what the operations tooling (backup, restore,
  update) needs about a project it cannot read from a `kestrel.config.ts`: `readyPath` (the path that
  answers 200 once a started instance serves requests), `localBootEnv` (variables without secrets for
  a local start of the project), `requiredEnv` (the variables the project refuses to start without on the
  platform, each with the text that says how to set it, which an update shows when it finds no value for one and
  then asks before it stops the app), `exportChecks` (paths inside the static export that must exist once
  the project has rendered again), `blobstoreFromEnv(env)` and `databaseFile(env)` (the blob store
  entry and the database file the project builds from an environment passed as a plain map, never
  `process.env`), `secretEnvNames` (variables the tooling never prints, logs or puts on a command line),
  `migrationSwitches` (the variables that switch content and storage migrations at start-up),
  `contentMigrations` (the ids of the content migrations the project's release brings, which an update
  rehearses and applies), `instanceStateTables` (the tables that hold only instance state, which a
  rollback discards without a question), `blobAreas` (the parts of the blob store the project's modules
  write, each with its prefix, its role in a backup and the module) and `blobAreasProblem` (why they could
  not be collected).
  `readyPath`, `exportChecks` and `migrationSwitches` are deprecated: the operations tooling passes them on
  and reads none of them. The readiness path of a local start is `update.localBoot.readyPath` of the
  environment file.
  Every member is optional. The upgrade commands do not call it. Available from plugin API `6`.

A `Rule` answers one of its own `ask` questions the same way every other finding changes: through
`ctx.answers` on the next `check()` call — there is no separate answer-to-edit path a plugin's rule
implements. `AskFix.closedChoices: true` marks `choices` as the complete, exhaustive set of valid
answers; only then is an answer checked against it before it reaches a rule — a question whose
`choices` are only a default or example (a comma list, a free-form name, a literal path) is never
validated, since the rule parses the raw answer itself. A rejected answer from `--answers` exits `fix`
with 2, naming the id and the value, the same as an unknown id, on every `fix` run (`--write` or not);
a rejected TTY answer is asked again instead.

`RuleContext` (passed to every `Rule.check()`) additionally carries `locateSteps`, `locateModelFields`
and `switchEdits` from the active plugin, and two forms of boot verification. `previewBoot(edits)` is
the low-level form: it applies the given edits to a scratch copy, reloads the project (through the
active plugin's own `load()`, or the built-in loader) and runs `checkBoot()` on it, returning the raw
`BootCheck` or `undefined` when the boot tier is not available, an edit's target could not be verified
this way (see `preview-edit-refused` above), or the reload itself failed — the mechanism `fix` itself
uses to report what remains after writing. A package a switch's own edits add but that is not
installed yet is not a refusal: the preview genuinely reloaded, so it stays on its own "install it"
line, never a `preview-edit-refused` finding. Repeated preview calls for the identical edit set within
one `check`/`fix` round may reuse the first boot instead of reloading again. `verifyEdits(edits, {
pipelines })` is the higher-level form built on it: it diffs the preview's errors against this run's own
baseline and folds in whether every name in `pipelines` was actually checked, answering `{ verified,
newErrors, unchecked }` — `verified` only when the preview booted and none of `pipelines` is in the
result's `notChecked`, so a rule that only diffed errors cannot mistake an unchecked pipeline for a
clean one. `offer/event-queue` verifies its own switch this way.

`createRuleContext(project, overrides?)` builds that `RuleContext` for a plugin's own rule tests,
without running the CLI: `root` and `scratch` default to the directory of `project.configFile`,
`bootCheck` to a check with no problems, `readFile` to reading from disk and `answers` to none;
`overrides` replaces any of them. A member `RuleContext` gains later gets its default there, so a
test built on it keeps compiling.

`PLUGIN_API_VERSION` is the version of this plugin API: `9`, which keys `modules` of the `BootInput` in
`LoadedProject.input` by the `use` of the `config.modules` entry instead of listing them in config order and adds
`text` and `required` to `DataContentField`
(`8` added `from` to `RuleContext` and `SourceRuleContext` and `type` to `DataContentField`, 6.1.0 ships `7`,
which added `Rule.since`, and 6.0.x ships `6`). It covers every type
`./plugin` exports, the ones a plugin returns to the engine as much as the ones it receives:
`UpgradePlugin`, `LoadResult`, `LoadedProject`, `LoadIssue`, `PipelineFile`, `DataContentModel` and
its parts, `SwitchEditsResult`, `Rule` with its `needs` values, `RuleContext`/`SourceRuleContext`, the
locator types, `Finding`/`Edit`, `KestrelPluginHost`, `HostProblem`, `OpsFacts` with its parts,
`KestrelPluginFactory` and `RunUpgradeCliOptions`. A member added to any of them later is an optional one, and a new `needs`
value is a new variant of `Rule`; each such addition raises the number by one. An engine older than
an addition ignores a hook or member it does not know, so a plugin that relies on one compares
`host.pluginApiVersion` first and reports the engine as too old instead. The number only grows: a
new major of this package continues from the previous major's value and never resets it.
`PLUGIN_API_MIN`, `9` since 7.0.0 and `4` in 6.0.0, is the lowest `pluginApi` the engine still runs; a major that
removes an API member raises it.

`@michaelthielemann/kestrel-upgrade/codemods` exports the primitives a plugin's own `Rule` or locator
writes edits with, so it never needs a second copy of this engine's own edit machinery:

- `applyEdits(source, edits)` — the edit primitive: splices non-overlapping edits into `source` in one
  pass; an edit that fully contains every already-accepted edit it overlaps takes their place, any other
  overlap drops the later-processed edit.
- `verifiesAfterEdit(file, text)` — the verify primitive: whether `text` (a file's content after
  applying edits) is still syntactically sound — valid JSON for a `.json` file, a `.yaml` or `.yml`
  file with no line indented by a tab (YAML is not parsed further), otherwise a TS/JS source with no
  array hole an edit can leave behind. An edit that fails this never gets written.
- `combineEditParts(parts)` — the all-or-nothing combine primitive: `Record<label, Edit[] | undefined>`
  becomes one accepted set, or none at all (`missing` naming every part that could not be located) —
  a multi-part edit (a module-list entry plus a `package.json` range, say) is never applied halfway.
- `scriptValues(source)` — reads the `scripts` block of `package.json` text: each entry's `name` (a colon,
  as in `build:api`, is part of it), its `raw` command and the `start`/`end` offsets of the command
  inside `source`, so a rule can rewrite a script in place with an `Edit`.
- `replaceModuleListEntry(file, source, { use, newUse, config? })` — replaces a `kestrel.config.ts`-shaped
  module-list entry named `use` with a new `{ use: newUse, config }` literal; `undefined` when the array
  or the entry cannot be found. The primitive `switchEdits`'s own built-in fallback is written with, for
  a plugin whose project layout keeps a hand-written module list of the same shape.
- `parseTs`, `walk`, `findAll`, `findCalls`, `firstArgument`, `objectProperty`, `objectPropertyNodes`,
  `propertyKeyName`, `propertyKeyNode`, `isAstNode`, `isArrayExpression`, `arrayElements`, `span`,
  `stringValue`, and the `AstNode` type — the AST reading primitives `locateSteps` and
  `locateModelFields` are written with; a babel AST node read generically (`type`, `start`, `end`),
  never depending on a more specific shape. The tree is the one of `@babel/parser` 8: a dynamic `import()` is an
  `ImportExpression` with the specifier in `source`, not a `CallExpression` with a callee `Import`.
