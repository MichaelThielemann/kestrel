# @michaelthielemann/kestrel-cli

**What.** The `kestrel` command. It starts a Kestrel project, checks its boot without starting it,
explains a pipeline or an event, prints the project's manifest, writes an OpenAPI document and runs
the major-version upgrade assistant. With `@michaelthielemann/kestrel-ops` in the project it also
reports, backs up and restores a deployed environment. The package installs the same program under
two names, `kestrel` and `kestrel-cli`.

**Install.** A backend project lists it in `dependencies`, next to `@michaelthielemann/kestrel`,
because `kestrel` starts the production server:

```
pnpm add @michaelthielemann/kestrel @michaelthielemann/kestrel-cli
```

A project a host package starts (see "Host packages" below) lists it in `devDependencies`. The CLI
runs the project's own installed `@michaelthielemann/kestrel`; its major must match the CLI's.

**Commands.**

```
kestrel [start]
kestrel check    [--root <dir>] [--json] [--fail-on error|warning] [--run-setup <use>]... [--no-plugins]
kestrel explain  <pipeline> [--json | --mermaid] [--depth <n>] [--root <dir>] [--run-setup <use>]... [--no-plugins]
kestrel explain  --event <name> [--json | --mermaid] [--depth <n>] [--root <dir>] [--run-setup <use>]... [--no-plugins]
kestrel manifest [--json] [--root <dir>] [--run-setup <use>]... [--no-plugins]
kestrel openapi  [--out <file>] [--title <t>] [--version <v>] [--server <url>] [--mount <path>]
                 [--root <dir>] [--run-setup <use>]... [--no-plugins]
kestrel upgrade  check|fix|data [options]
kestrel upgrade  migrate --db <copy> --blobs-dir <dir> [--root <dir>] [--plan] [--answers <file>]
                 [--media-prefix <prefix>] [--originals-gone] [--json]
kestrel status   [--env <name>] [--json]
kestrel backup   create [--freeze] [--kind manual|scheduled|cutover] | list | verify <id> | prune [--dry-run]
kestrel restore  --backup <id> [--no-safety-backup]
kestrel restore  (--at <time> | --generation <name>) [--no-safety-backup]
kestrel restore  --to local <dir> (--backup <id> [--with-media] | --latest | --at <time> | --generation <name>)
                 [--keep-sessions | --scrub-accounts]
kestrel update   prepare [--full-media] | accept | rollback | status | resume | abort | cleanup [--dry-run]
                 [--run <id>]
kestrel user     set-password <name> [--root <dir>]
kestrel user     reset-mfa <name> [--root <dir>]
kestrel transfer export --url <server> (--user <name> | --email <address>)
                 (--content <collection>... | --media | --users) [--locale <locale>]... [--omit-hidden-blocks] [--out <file>] [--force]
kestrel transfer import <file> --url <server> (--user <name> | --email <address>) --mode migration|import
                 [--conflict skip|overwrite|stop] [--include-broken] [--omit-hidden-blocks] [--remove-hidden-blocks] [--remove-undeclared] [--part-bytes <n>] [--report <file>] [--yes]
                 (both: [--code <code>] [--openapi <url or file>] [--path <step>=<METHOD> <path>]... [--poll <ms>] [--json])
kestrel help [<command>] | kestrel --help | kestrel --version
```

- `start` (the default) boots the project in the current directory and starts its triggers. It
  takes no options: relative paths in module configs resolve against the current directory, so run
  it from the project root (a systemd unit sets `WorkingDirectory=`). Starting loads only the
  project's own core, never the inspection or upgrade code.
- `check` runs every boot check in a scratch copy of the project and prints each problem with its
  module and cause. Storage modules are rewritten into the copy; a module the sandbox does not know
  runs its `setup()` only when `--run-setup <use>` names it, and otherwise its pipelines are listed
  as not checked. Exit `0` clean, `1` a problem at or above `--fail-on` (default `error`), `2` the
  check could not run. A line that begins with `note` (`--json`: `notes`) is worth knowing and no problem.
  A `config/unset-env` warning names the environment variables that `kestrel.config.ts` or the project's
  other files read while loading and that have no value in the run; the result holds only for that
  assignment of the variables, so set them as the deployed environment does. The `--json` report lists
  it in `warnings` with `variables` (`name` and `files`) and `message`.
  A `mixed-versions` warning (in `--json` under `host`, with `module` set to the package name) names a
  backend package whose installed version differs from the core's: the packages are released together, so
  a partial update that boots without a message shows up here. With a host package, the version
  installed below it counts, since the host brings its backend modules in and loads that copy; otherwise the
  project's own copy does. A package outside the backend
  package list, such as a host package or a renderer, is never compared.
  An `undeclared-content-delivered` warning (in `--json` under `host`, with `pipeline`) names a pipeline an HTTP trigger
  reaches that reads a type with `content.get`, `content.list` or `site.resolve` and does not run
  `content.dropUndeclared:<type>` after it, so that visitors get what the schemas of the type no longer declare. It counts as
  read by an editor, and is not named, when it requires a permission of the type beyond `<type>.read`, or when each role of
  `authz-roles` that passes, and `anonymous`, has one; a sign-in, or a permission for something else, does not count.
  With `--db`, an `undeclared-content` note counts what the stored entries hold of it; a value too large to be looked into, or
  a schema that cannot be used, is a warning (in `--json` under `host`). See
  [`data/undeclared-content`](../../docs/upgrading.md#data-undeclared-content).
- `explain` shows a pipeline's triggers and steps (with atomic groups, the events each step emits
  and the relay), then every pipeline listening to those events with its delivery (direct, or queue
  with lane and whether the request relays it; unknown where the manifest redacts the lane),
  following listeners up to `--depth` levels (default 4). `--mermaid` prints the same graph
  as a Mermaid flowchart.
- `manifest` prints what `describe()` returns for the checked project: modules, contracts,
  pipelines and triggers, as tables or `--json`.
- `openapi` boots the project without HTTP inside the same sandbox and writes an OpenAPI 3.1
  document to stdout or `--out`. A module the sandbox does not know stops it (exit `2`) unless
  `--run-setup` names it, so it never opens the project's own database or files.
- `upgrade` runs the upgrade assistant of `@michaelthielemann/kestrel-upgrade` with the rest of
  the arguments unchanged; see the repository's `docs/upgrading.md`. `upgrade migrate` converts the
  storage shape of a copy of the database and the blob store offline.
- `user set-password <name>` sets a new password for an account of the project's user module
  (`authn-multi`) and ends that account's sessions, for an administrator who has lost the password and
  cannot sign in to change it. Run it from the project root, or pass `--root`, on the host that holds the
  database file. The password is read without echo and asked twice on a terminal, or taken as the first
  line of standard input (`read -rs PW && printf '%s\n' "$PW" | kestrel user set-password admin; unset PW`);
  it is never an argument and is never printed or logged. It must meet the module's `minPasswordLength` and is
  hashed in its `hashFormat`. The command boots only the module that provides `authn@1`, the audit module and
  what they require, without triggers, replication or HTTP. The server must be stopped and the database file reachable from where
  the command runs: `persistence-sqlite` holds an instance lock on the file, and the command is refused with exit
  `1` while a running server holds it. The lock is never bypassed, so the command does not work inside a
  container that runs the server. With `replication-sqlite`, the command does not ship the changed file: a
  change made without the server shipping it afterwards is lost on the next restore from the replica, so use it
  only where the server process starts next and ships the file; an audit entry written by the command shares that
  fate. With an audit module in the project (`audit-persistence`), the command records the entry `user.passwordSet`
  with `identityId` `cli`, the account's id in `params.id`, no `ip` and nothing else, and prints
  `recorded in the audit log` after the result. An audit module that does not boot or cannot store the entry does
  not stop the change: the command says on standard error that no entry was written and why, and still exits `0`.
  It prints the result before it writes the entry, and waits at most 5 seconds for the entry and for the modules
  to shut down; it names a module that does not. An audit module that cannot be imported, such as a package that is not installed, stops the
  command with nothing changed. An audit module
  whose setup takes longer than 10 seconds is skipped: the change is made without an entry, and the command says so on
  standard error. An entry that is not confirmed within 5 seconds may still be written. The
  account is found by its name or email as stored, ignoring case when that is unambiguous. Exit `0` done, `1`
  refused or failed, `2` usage or configuration error. A second factor stays as it is; `user reset-mfa` removes it.
  Where the server cannot be stopped, for example on Cloud Foundry, use the `recovery` option instead; see
  "Locked out" in the `authn-multi` README.
- `user reset-mfa <name>` removes the second factor of an account of a project with `mfa-totp`, for someone who
  has lost the device and the recovery codes and whom nobody can reset through the server, and ends that account's
  sessions. It takes `--root`, finds the account, refuses a running server and records an audit entry, here
  `user.secondFactorReset`, as `user set-password` does, and boots only the user module, `mfa-totp`, the audit
  module and what they require. With
  `requireEnrollmentCode` it prints the one-time enrollment code on standard output: hand it to the account's owner
  on another channel, who sends it with the password to set up the new factor. It is stored only as a digest and
  is not shown again; running the command again issues a new one. Such a project also gets a code for an account
  that never had a factor. Without `requireEnrollmentCode` the account sets up a new factor with its password
  alone, so set a new password first if the old one may be known; an account without a factor is left unchanged
  and the command exits `1`. A project without `mfa-totp` exits `2`.
- `transfer export` and `transfer import` move content, media and users between running servers that
  use `transfer-default`, as an HTTP client of the server at `--url`, which must use https unless it is
  `localhost`. They sign in with an existing account (`--user` or `--email`); the password, and the code of a
  second factor when the account asks for one and `--code` is not given, are read without echo on a terminal, or
  as the first and second line of standard input. When the description names an `authn.logout` operation, the
  session is logged out at the end. The operations are found in the server's API description, read from
  `<server>/openapi.json` or from `--openapi` (a URL, or a file `kestrel openapi` wrote): for each step the
  command needs (`authn.login`, `transfer.startExport`, `transfer.exportPart`, `transfer.job` for an export;
  `authn.login`, `transfer.createUpload`, `transfer.uploadPart`, `transfer.stage`, `transfer.check`,
  `transfer.confirm`, `transfer.job`, `transfer.report` for an import) the one operation whose pipeline runs it; an
  export also uses the operation of `transfer.report` where there is one.
  For `transfer.job` and `transfer.report` an operation running the kind-scoped step of the command comes first:
  `transfer.readJob:export` and `transfer.readReport:export` for an export, `transfer.readJob:import` and
  `transfer.readReport:import` for an import;
  the unscoped step is used when the description names none.
  `--path "transfer.job=GET /transfer/jobs/{id}"` gives an operation directly, for a server that serves no
  description or runs a step in more than one operation; it names the unscoped step for a kind-scoped operation as
  well. An export waits until the server has packed the
  archive, downloads it in parts into a temporary file next to `--out`, checks it against the size and sha256 the
  job names and only then renames it; an existing file is replaced only with `--force`, or after asking on a
  terminal. When the server cannot write an entry into the file, such as an account whose name is too long or a `ref` field whose value is not an id, the command
  writes no file, prints every such entry with its cause and the fix on standard error and ends with exit code `1`.
  `--omit-hidden-blocks` sends `omitHiddenBlocks`: the server leaves the hidden blocks out of the block
  fields its export routes name (`blockFields`) and marks those collections in the manifest; when no chosen
  collection names block fields, the server refuses and the command prints its reason. An import reads and uploads the file in parts of `--part-bytes` (default 4 MiB, below the server's body limit), goes on
  where an earlier upload of the same file broke off, as long as the server keeps it (`uploadTtlSeconds`), stages and checks it,
  prints the check's overview per area and what the import will do (with `--include-broken`, first the entries it
  imports although a relation, link or media id in them points at nothing), and starts it with `--conflict` (default
  `skip`). Before it replaces stored entries (`--conflict overwrite`) it says how many and asks; without a terminal it
  needs `--yes` and otherwise imports nothing. The numbers follow the plan of the check, so a changed or conflicting entry
  that the chosen options leave alone counts as left, and there is no question when nothing is replaced. It also says how
  many entries are left out because a relation, link or media id in them points at nothing (without `--include-broken`) or because
  they would put an empty required field into live content, and how many are imported offline because of one; an entry left
  out for either does not count as left once more. With `--conflict stop` it says none of this when the server refuses to
  start the import. On import,
  `--omit-hidden-blocks` sends `omitHiddenBlocks` with the check: the server drops the hidden blocks of the file's
  documents from the block fields its export routes name, as if the file were marked, and refuses when no collection
  of the file names block fields. When the file lacks the hidden blocks of a collection (`hiddenBlocksOmitted` in its
  manifest, or by `--omit-hidden-blocks`), an overwrite leaves each entry whose stored
  document has hidden blocks as it is and says how many; `--remove-hidden-blocks` (only with `--conflict overwrite`)
  replaces them too, and the question before the import names how many lose hidden blocks. An overwrite also leaves an
  entry as it is when it would delete parts of the stored document that the site no longer declares, such as a block of a
  removed type, and lists each of these entries with the places of the parts; `--remove-undeclared`
  replaces them too. The question then lists them and says how many hidden blocks become visible
  to visitors because the mark that hides them, or the block they are in, is among these parts. With every `--conflict`, an
  entry that holds such parts in the file is left out and listed the same way; `--remove-undeclared` imports it without them,
  and the command lists these entries and the hidden blocks that become visible before the import starts. The server's
  `transfer.advance` moves the jobs on; the command only reads their progress, every `--poll` milliseconds
  (default 1000), and prints it to standard error. The summary counts the
  created and updated entries as imported, names how many ended otherwise (unchanged, skipped, written without all of their
  references, cancelled or failed), and lists the notes of the report, such as a
  workflow state a migration did not keep, with document and locale. A control character in a name or a text it prints is
  shown as its escape, such as `\u001b`, so nothing a transfer file holds acts on the terminal. `--report` writes the import's report as JSON; `--json` prints
  the result as JSON. When a request gets no answer, the command names the address and why, such as a refused
  connection or a certificate that is not accepted, and for a started import that the server goes on with it: read
  its state in the admin before running the command again. Exit `0` done, `1` refused, failed or an import with failed entries, `2` usage error. What a job does,
  its modes and its report are described in the README of `@michaelthielemann/kestrel-transfer-default`.
- `status`, `backup`, `restore` and `update` work on the environments `kestrel.environments.json`
  describes, through `@michaelthielemann/kestrel-ops`: the state of the app, its replica and its
  backups; verified backups of the database, the originals, the public output and every other stored file; a restore of one
  of them, or of the database into a local directory; and the update assistant of the installed
  kestrel-ops (exit `2` when it brings none, `3` when a hard failure after the stop was rolled back
  automatically). `update --help` lists the seven commands an operator runs; `update prepare`,
  `update bundle` (which writes the `.kestrel-ops/` directory a deploy job runs), `update resume` and
  `update verify` pass the facts the project's host plugin contributes, such as its readiness path, to
  kestrel-ops; the other `update` commands load no host plugin. `status`, `backup create`, `backup prune` and `restore` pass
  the plugin's facts as well, such as where the modules keep their files; all but `backup create` go on without them when
  the plugin fails. The repository's `docs/operations.md` describes an
  update from `prepare` to `cleanup`. The CLI does not
  depend on kestrel-ops, so installing the CLI brings no S3 client, and loads it only when one of
  these commands runs. Add it, and the target package for where the app runs, to the project:

  ```
  pnpm add -D @michaelthielemann/kestrel-ops @michaelthielemann/kestrel-target-cloudfoundry
  ```

  Without it these commands print that hint and exit `2`. The kestrel-ops README documents the
  environments file, the options and the questions a restore asks.

To upgrade a project that still has the previous major installed, run the target version's CLI
without installing it:

```
npx -y @michaelthielemann/kestrel-cli@6 upgrade check
pnpm dlx @michaelthielemann/kestrel-cli@6 upgrade check
```

Both pick the `kestrel-cli` name, so an older `kestrel` binary in the project is never run instead.

An error names what failed and the cause; where a fix is known, it follows on standard error as a line of its own
that begins with `hint:`.

**Host packages.** A package that loads a project in its own shape registers a plugin in its own
`package.json`:

```json
"kestrel": { "plugin": "./cli/plugin.mjs", "pluginApi": 9, "engine": "^6.0.0" }
```

The CLI reads this field from the project's direct dependencies only, as data, before importing
anything. `plugin` is a `.mjs` or `.js` file inside the package; its default export receives
`{ pluginApiVersion, cliVersion }` and returns an `UpgradePlugin`. `engine` is the range of CLI
versions the plugin is built for, of the form `^<major>.<minor>.<patch>`. A field that is malformed
or points outside its package stops every command except `start`; a plugin built for another
version is reported as `deps/host-outdated` and never runs. Two plugins that both detect the
project stop the command and name both. `--no-plugins` loads no plugin, but an
outdated or refused one is still reported. The configuration docs
describe the field in full.
