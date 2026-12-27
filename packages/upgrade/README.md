# @michaelthielemann/kestrel-upgrade

**What.** The library behind `kestrel upgrade` (the command lives in `@michaelthielemann/kestrel-cli`):
it finds the breaks of the next major a project on the previous one meets, previews and applies a fix
for the ones that can be edited mechanically, asks about the ones a person must decide, offers
switching event delivery to the queue where the project can support it, reads a copy of a project's
database for the checks only stored data can answer, and converts a copy of the stored media to the
current storage shape. It upgrades from one major only: a project below it is refused (exit `2`)
with the command of the CLI that upgrades it to that major first.

**Why.** Every break in `CHANGELOG.md`'s Breaking section is real, but a consumer should not have
to read the whole file and grep their own project for each item by hand. This package turns that
list into findings against the consumer's own files, with a stable id, a tier (what it took to find
it) and a fix class (auto, ask, manual). It shares its check engine with `@michaelthielemann/kestrel`'s
`checkBoot()`, so it never drifts from what `boot()` actually enforces.

**Commands.** This package ships no binary. Run the commands through the kestrel CLI, locally or,
from a project still on the previous major, with `npx -y @michaelthielemann/kestrel-cli@<new major> upgrade …`
(or `pnpm dlx`):

```
kestrel upgrade check [--root <dir>] [--entry <file>] [--json] [--fail-on error|warning|info]
                      [--run-setup <use>]... [--data-report <file>]
kestrel upgrade fix   [--write] [--yes] [--answers <file>] [--save-answers <file>] [--allow-dirty]
                      [--data-report <file>] (+ the check flags)
kestrel upgrade data  --db <sqlite file> --root <dir> [--all] [--json] [--out <file>]
kestrel upgrade migrate --db <sqlite file> --blobs-dir <dir> [--root <dir>] [--plan] [--answers <file>] [--originals-gone] [--media-prefix <prefix>] [--json]
```

`check` never writes anything. `fix` without `--write` previews every finding, showing a unified
diff for each automatic edit; `--write` shows the same diff per file and asks `y`/`n`/`d` (any letter
case; any other answer asks again) on a terminal, or needs `--yes` without one (never silent). A question a finding's fix needs is asked
over `node:readline` in order, resolved from `--answers` first, then the prompt, then `--yes`'s
default; a question with no safe default stays open under `--yes`. `--data-report <file>` is the
JSON the `data` command's own `--out <file>` writes, read back through `RuleContext.project.dataReport`
(kept separate from a plugin's own `LoadedProject.data` so a report never overwrites it). `data` copies the given SQLite
file (and any `-wal`/`-shm` siblings), verifies the copy with `PRAGMA quick_check`, then reads it
through the project's own installed `persistence-sqlite`, so the storage layout stays that module's
knowledge. `--all` names every text of `data/unclean-html`, not only the first ten of a field. Besides `PRAGMA quick_check`, the tool itself only reads the table list from
`sqlite_master`, the columns of a table through `PRAGMA table_info` and, for `data/json-body-limit`, the `id` and the
stored size of every column of each row of a content collection (one `SELECT` with `length`), for `data/slug-length`, the `id` and the length of each slug above the bound, for `data/deep-json`, the `id` and the value of each `json` field, also in the trash, that is long enough to nest too deep, for `data/undeclared-content`, the `id` and the value of each `json` field with a schema in the `validate-jsonschema` config, for `data/not-a-reference`, the `id` and the value of each `ref` field, for the rules on accounts, the `id`, name, roles and password hash of each account of `authn-multi`, for `data/media-length`, the `id`, folder, file name and provenance of each item of `media-default`, for `data/expired-used-files`, the `id` and file name of each used item in the trash, for `data/unclean-html`, the `id` and the value of each field with a schema in the `validate-jsonschema` config and of each `richtext` field, for `data/empty-texts`, the number of empty texts of each text column and the JSON values that hold `""`, and the pipelines of the project for the conditions in their step arguments, for `data/unstorable-characters`, the `id` and
the value of each text that holds U+0000, U+FFFD or one of the two escapes in JSON (one `SELECT` per column) and, for `data/undelivered-outputs`, the count of the `delivery-static` status rows outside the delivered types and locales (one grouped `SELECT`), all read-only. Through `persistence-sqlite` it reads, for `data/translation-slug`, `data/inherited-noindex` and `data/inherited-values`, the localized fields of the published pages. Its `data/storage-shape` check runs the detection
step of the storage migrations that module packages such as `media-default`, `images-default` and `authn-multi` export under `./storage`.
`migrate` converts a copy of the database and of the filesystem blob store in place: it runs those
storage migrations through the project's own `persistence-sqlite` and `blobstore-filesystem`
(each package found from the project or one of its direct dependencies), writes each new blob
before the row switches to it, leaves the old blobs where they are, and continues where an
interrupted run stopped; a second run changes nothing. Each 5.x SVG is cleaned with the project's
own `sanitize.svg` step, set up offline with its module config, and stays an image; one the step
refuses, one without its original, and every 5.x SVG of a project without that step is kept as a
`.bin` download and named in the report; so is every one when the project's `svg` step takes an
argument, which media/default does not use to clean. `--plan` only detects and counts. It neither
takes nor honours the instance lock of the database, so a lock file left next to the copy does not
stop it. `docs/upgrading.md` § "Converting the stored media" walks through it. Exit codes: `0` nothing at or above `--fail-on`
(default `error`), `1` at least one finding, `2` the tool could not run (bad arguments, a dirty
write target, a copy that fails `quick_check`, an `--answers` value outside its question's choices,
a storage migration that failed, and for `migrate` also a database SQLite cannot open, a module
registering `sanitize.svg` that cannot be set up without other modules or whose `describe()` lists
`svg` while `steps()` does not return it, an original
missing without an `--answers` value for `media-default:id-key-layout:missing-original`, or a
`--blobs-dir` under which no original is found at all, whatever the answers say, unless
`--originals-gone` confirms that it is the root of a store whose originals are all lost); for `migrate`,
`1` means a migration is still pending or the stored data is older or newer than this release reads.
An `--answers` id no pass asked is ignored with a warning. A flag the command does not take,
a `--name=value` form (write `--name value`), a value flag without a value, a value after a switch
and an invalid `--fail-on` each print a warning on stderr; the run goes on as it did before (a switch given a value is still
on). `fix --write` applies edits that only
appear after earlier ones in the same run, for at most five passes.

**Config.** No `kestrel.config.ts` of its own; every option is a CLI flag or a call to the library
functions below.

**Library.** The root export carries the report types (`Finding`, `UpgradeReport`) and
`runUpgradeCli(argv, options?)`, the function `kestrel upgrade` calls with the plugin it discovered;
`options.prompt`/`options.isInteractive` let a caller supply its own UI instead of a terminal. A host
package registers its project loader and rules as a plugin through the `kestrel` field of its own
`package.json` (see `docs/upgrading.md` § Registering a plugin); `./hosts` reads that field from a
project's direct dependencies as data (`scanHosts`, `loadHostPlugins`, `selectHostPlugin`) and exports `BACKEND_PACKAGE_NAMES`, the packages released together with the core. `./plugin` carries the plugin API (`UpgradePlugin`, `Rule`, `RuleContext`,
`KestrelPluginFactory`, `KestrelPluginHost`, `HostProblem`, `OpsFacts`, `PLUGIN_API_VERSION`, `PLUGIN_API_MIN`,
and `createRuleContext` for a plugin's own rule tests) — see `docs/upgrading.md`'s "The plugin API" for the full surface, and `./codemods` for the edit,
verify and AST-reading primitives a plugin's own rule or locator is written with, so it never needs
a second copy of this engine's own edit machinery. A registered plugin's own `load()` (its config
import, any prepare step it runs) executes unconditionally, before any consent question — `--run-setup`
and its consent list only ever gate a module's own `setup()`, at the later boot tier. `./sandbox`
carries `sandboxBootInput()`, which rewrites a loaded project's storage modules to write into a
scratch directory instead of the project's own files, for a CI gate that wants `checkBoot()` without
a full `kestrel upgrade` run. `./project` (`loadBackendProject`) and `./scratch`
(`createScratchCopy`, `removeScratchCopy`) are the loader and scratch copy the kestrel CLI's
inspection commands share with the engine, and `./undeclared` finds what a project no longer declares in a database and in
the pipelines that hand it out; none of these subpaths loads the source parser.

**Not included.** Installing, committing, pushing or reaching the network — the tool prints the next
command and lets the consumer run it. Draining a queue, renaming a stored column or any other write
to a live database — the `data` command only reads, and `migrate` writes only into the copy it is
given. Converting media in an S3 bucket — `migrate` reads and writes a filesystem blob tree; the
update tooling runs the same migrations against a bucket. Deleting the 5.x originals the conversion
leaves behind, which is a separate cleanup.
