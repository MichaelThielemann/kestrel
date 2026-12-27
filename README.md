# Kestrel

A CMS backend in TypeScript, assembled from interchangeable building blocks instead of shipped as
one application. A **contract** describes a capability (`persistence@2`, `authn@1`, `content@1`); a
**submodule** implements one and contributes **steps**; a **pipeline** is an ordered list of step
names and holds the business logic; a **trigger** — an HTTP route, an event or a cron expression —
starts a pipeline. Two files wire an instance: `kestrel.config.ts` says *which* blocks are active
with what settings, `pipelines/` says *how* they work together.

The core is a registry, a boot check and a runner. It ships no contracts and no modules, so a
project installs exactly the packages it uses and swapping an implementation changes config, not
pipelines. Wiring mistakes — an unknown step, a missing contract, a step reading context nothing
wrote — stop the boot instead of failing on a request.

> **Status:** Kestrel is under rapid development. Breaking changes arrive as new major versions, and
> majors follow each other quickly; every one of them is listed in [`CHANGELOG.md`](CHANGELOG.md). Only the
> latest major receives fixes. For a project that has to run unchanged for years this is a limited fit —
> commit the lockfile, install with `--frozen-lockfile` (a `^` range never crosses a major) and plan time
> for upgrades.

New here? [`docs/getting-started.md`](docs/getting-started.md) goes from an empty folder to a
running instance with a login, a content type and a step of your own.

<!-- kestrel-docs:start -->
| Package | Purpose |
|---|---|
| `@michaelthielemann/kestrel` | Kestrel core: contract registry, boot check, pipeline runner and triggers. Ships no contracts and no modules. |
| `@michaelthielemann/kestrel-cli` | The kestrel command: starts a Kestrel project and checks, explains, describes, documents and upgrades it. |
| `@michaelthielemann/kestrel-contracts` | Kestrel standard contracts (persistence, authn, authz, blobstore, events, media and more) with contract test suites. |
| `@michaelthielemann/kestrel-h3` | Adapter: serves a Kestrel instance's HTTP triggers as an h3 event handler (Nuxt/Nitro). |
| `@michaelthielemann/kestrel-openapi` | Generates an OpenAPI 3.1 description from a booted Kestrel instance (triggers, pipelines, step descriptions). |
| `@michaelthielemann/kestrel-audit-persistence` | Step audit.record: writes audit_entries via persistence@2. |
| `@michaelthielemann/kestrel-authn-multi` | authn@1 with users and sessions stored via persistence@2; user management steps. |
| `@michaelthielemann/kestrel-authn-single` | authn@1 with one user from config (scrypt hash) and in-memory sessions. |
| `@michaelthielemann/kestrel-authz-roles` | authz@1 with roles and permissions from config. |
| `@michaelthielemann/kestrel-backup-blobstore` | Steps backup.run/restore: backs up a local file (e.g. the SQLite database) to blobstore@1, restoring it on start when missing. |
| `@michaelthielemann/kestrel-blobstore-filesystem` | blobstore@1 on the local filesystem. |
| `@michaelthielemann/kestrel-blobstore-s3` | blobstore@1 on Amazon S3 or any S3-compatible store. |
| `@michaelthielemann/kestrel-bulk-default` | One action on many entries as a stored job: each entry runs in a pipeline derived from the one that serves the single entry, with the current rights of the user who started it, also after a restart. |
| `@michaelthielemann/kestrel-content-default` | content@1: typed documents from a config-declared model, on top of persistence@2; also content-locales@1, which languages of a document were saved. |
| `@michaelthielemann/kestrel-delivery-static` | Steps delivery.publish/unpublish/readStatus/publishAll: renders published documents per locale via renderer@2, stores them in blobstore@1, tracks a publish status and writes sitemap.xml, robots.txt, llms.txt, a search index and the public entries of collections as JSON. |
| `@michaelthielemann/kestrel-events-direct` | Inline event delivery: subscribes event-trigger pipelines to events@1 and runs them within the emitting request. |
| `@michaelthielemann/kestrel-events-inmemory` | events@1 in process. The bus only; add events-direct or events-queue to deliver event-trigger pipelines. |
| `@michaelthielemann/kestrel-events-queue` | Outbox event delivery: emit writes one row per subscribed pipeline and returns, an in-process worker runs them with retry, backoff and dead-letter. |
| `@michaelthielemann/kestrel-images-default` | Steps images.register/generate/sync/resume/prune: image variant size registry, generation on upload, resumable sync; reads media through media@1, provides images@1. |
| `@michaelthielemann/kestrel-inbox-default` | Steps inbox.deliver/list/unread/markRead/remove: short messages for one signed-in user, stored as a type and parameters, read and removed by that user alone. |
| `@michaelthielemann/kestrel-insights` | insights@2: the instance manifest (modules, config schemas, steps, pipelines, triggers) and live per-process statistics: runs, atomic groups, memory, CPU and event loop. |
| `@michaelthielemann/kestrel-links-default` | Steps links.extract/check/report/rebuild: finds external URLs in content, checks them periodically and reports broken links. |
| `@michaelthielemann/kestrel-media-default` | Media uploads: files in blobstore@1, metadata in persistence@2; provides media@1, read access to the ready files, and media-view@1, what visitors see of them. |
| `@michaelthielemann/kestrel-mfa-totp` | A second factor for any authn@1 module: time-based one-time codes (RFC 6238) with recovery codes, stored via persistence@2. |
| `@michaelthielemann/kestrel-migrations-default` | migrations@1: applies content migrations once, per document and stored locale, with a ledger. |
| `@michaelthielemann/kestrel-ops` | Verified backups, restore and replica promotion for a Kestrel instance with SQLite replication and S3-compatible storage. |
| `@michaelthielemann/kestrel-persistence-sqlite` | persistence@2 on Node's built-in node:sqlite. |
| `@michaelthielemann/kestrel-presence-memory` | Steps presence.touch/leave/peek:<type>: who else has a record open, held in memory for 90 seconds after the last touch. |
| `@michaelthielemann/kestrel-ratelimit-memory` | Step ratelimit.check:<bucket>: fixed-window rate limiting per client ip, in memory. |
| `@michaelthielemann/kestrel-redirects-default` | Steps redirects.validate/lookup/export/render: admin-managed redirect rules, honoured in site resolution and exported as redirects.json for an edge proxy. |
| `@michaelthielemann/kestrel-references-default` | Referential integrity for content ref fields: existence on write, delete protection. |
| `@michaelthielemann/kestrel-renderer-plain` | renderer@2 reference: a plain HTML page from a document (title, fields, JSON). For examples and tests. |
| `@michaelthielemann/kestrel-replication-sqlite` | Continuous SQLite replication to blobstore@1 (snapshots + WAL segments), point-in-time restore on a persistent disk, retention. |
| `@michaelthielemann/kestrel-revisions-default` | revisions@1: a full snapshot per save, branching through a parent pointer, restore as a new save, retention with a prune step. |
| `@michaelthielemann/kestrel-sanitize-svg` | Step sanitize.svg: strips scripts, event handlers and external references from uploaded SVG files. |
| `@michaelthielemann/kestrel-site-default` | site@1: path <-> document resolution and internal link rewriting on top of content@1. |
| `@michaelthielemann/kestrel-target-cloudfoundry` | A Cloud Foundry target for kestrel-ops: stops, starts and describes one app through the cf CLI. |
| `@michaelthielemann/kestrel-transfer-default` | Moves content, media and users between Kestrel sites: the transfer file format, uploads in parts, archive safety and staging. |
| `@michaelthielemann/kestrel-upgrade` | The upgrade engine behind `kestrel upgrade`, from one major to the next: check, fix, data and the offline storage migration of a database and blob copy (migrate), an exported sandbox helper and the plugin API host packages register their rules and project loader through. |
| `@michaelthielemann/kestrel-validate-jsonschema` | Step validate.check:<type>.<field>: validates a payload field against a JSON Schema file (ajv); provides validate@1 and completeness@1, which finds empty required places inside a value. |
| `@michaelthielemann/kestrel-workflow-default` | workflow@1: a declarative state machine per collection over a status field, a permission per transition, history and schedules. |
<!-- kestrel-docs:end -->

## Use it

```
pnpm add @michaelthielemann/kestrel @michaelthielemann/kestrel-contracts @michaelthielemann/kestrel-persistence-sqlite
```

Write `kestrel.config.ts` and your pipelines under `pipelines/`, then run `kestrel` — the whole
walkthrough, including a module of your own, is in
[`docs/getting-started.md`](docs/getting-started.md). To embed Kestrel in a host such as
Nuxt/Nitro instead, set `http: null`, import modules and pipelines statically and call
`kestrel.run()`; see [`examples/embedded`](examples/embedded) and
[`examples/h3`](examples/h3).

Releases are tagged, approved and published by a single maintainer account, from the repository's release
workflow with npm provenance. The provenance proves that this workflow built a package from the commit it names
(`npm audit signatures` verifies the attestation for packages npm installed); it does not say whether that commit
can be trusted. A project that wants to check a release keeps its lockfile in version control, installs with
`--frozen-lockfile`, reviews what changed since the last release it trusts before it updates the lockfile, and
lets a release age for a few days before taking it; a project that does not check releases itself takes the
packages through a registry proxy of its own. When no release comes, fork the repository at the last trusted
tag, run `pnpm install --frozen-lockfile` and `pnpm build`, then `pnpm pack` in each package the project needs
(or `node scripts/release.mjs plan --tag v<version> --dir <out>` for all of them), and point the project at the
tarballs through its package manager's `overrides`.

## Develop this repository

Requires Node 22.18 or newer in the 22 line, or 24.11 or newer (`node:sqlite`, and unflagged type stripping for loading `.ts`
config/pipeline files) and pnpm 11 (`corepack enable`).

```
pnpm install
pnpm format:check && pnpm lint && pnpm typecheck && pnpm test
pnpm start            # boots examples/minimal
pnpm build            # emits dist/ (js + d.ts) for every package via tsc -b
pnpm docs:generate    # rewrites the generated README sections and examples/minimal/manifest.json; CI runs docs:check
pnpm storage:check    # compares the collections the modules create with fixtures/storage-shapes.json
pnpm api:check        # compares the export maps, the contract files, the example manifest and openapi.json with the last tag
```

`pnpm api:check` lists what was removed or changed since the newest `v*` tag in the `exports` and
`publishConfig.exports` of every package, in the files at the top of `packages/contracts/src` (compared without
comments and formatting), in `examples/minimal/manifest.json` (versions and descriptions left out) and in
`examples/minimal/openapi.json` (descriptions left out). It fails unless the major version of `packages/core` is
higher than the tag's or, while the core still has the tag's version, `## Unreleased` in `CHANGELOG.md` has a
`### Breaking` entry; once the version is bumped, only a higher major version accepts the changes. A tag on `HEAD`
itself is not the comparison: on the release commit the check compares with the release before it. What was only
added is listed as a note; a minor release may bring it. The check also fails when no release tag is reachable
(`--allow-no-tag` turns that into a note, for a repository that has not been released yet) or when a git command
fails. CI runs it in the `api-surface` job, which checks out the full history with the tags.

Inside the workspace, packages resolve to their TypeScript sources; `publishConfig` switches the
exports to `dist/` on publish. `./scripts/smoke-consumer.sh <hash>` packs everything and boots a
consumer project outside the workspace from the tarballs — see [`RELEASING.md`](RELEASING.md).

Sections between `<!-- kestrel-docs:start -->` and `<!-- kestrel-docs:end -->` — the table above and
one block per package README — are written from the instance manifest by `pnpm docs:generate`.
Never edit them by hand; CI compares them.

`pnpm storage:check` boots the module set of `examples/minimal` and a second set with `events-queue`, `mfa-totp`
and a fixed content model that holds every `content-default` field type once plain, once localized and once
unique, then compares each collection they create (declared fields, columns with type and nullability, unique
indexes, owning package) with `fixtures/storage-shapes.json`; the tables `content-default` derives from the
example's own content model are left out. `pnpm test` runs the same check, and a second test fails when a package
whose source calls `ensureCollection` has no collection in the lock and is not on its named exemption list.

A change to a collection fails unless the lock justifies it. Its `migrated` list names the storage migration that
converts the collection, `{ "collection": "<name>", "migration": "<id>" }`, which must be a migration of the
collection's owning package in its `./storage` export with an `introducedIn` newer than the lock's `version`. Its
`additive` list declares a change that needs none,
`{ "collection": "<name>", "fields": ["<field>"], "note": "<why>" }` for added fields, or without `fields` for a new collection; such an entry is right only when the rows
stored before stay valid without the field and the previous release reads the collection unchanged. A field that
old rows must be filled in for, such as the `slot` of `images-default` in 6.0.0, needs a migration, and so does a
removed field, a type change or a uniqueness change. The check also fails on a `migrated` or `additive` entry that
covers no change, on a `migrated` entry naming an unknown or not newer migration, on a collection whose owning
package is not the one the lock names, and on a workspace version newer than the lock's.
`pnpm storage:check --write` rewrites the lock with the current shapes, the workspace version and empty `migrated`
and `additive` lists, and writes nothing while a change is unjustified or while the workspace is still at the
lock's version and a collection differs from the lock: between two releases the lock keeps describing the published
release, so the `migrated` or `additive` entry that justifies the change stays until the version bump.

Each storage migration is named in `CHANGELOG.md`, in the section of the release its `introducedIn` names
(`## Unreleased` while that section does not exist yet), by a line `Storage migration: <id>`, for example
`- Storage migration: media-default:id-key-layout`; `pnpm test` fails on a migration without that line and on a
line naming no migration.

`pnpm test` also compares how like input fields are declared (`scripts/inputFields.test.ts`): it sends the same values into
every field of the step inputs, the content model and the transfer file, and compares the fields of one kind. It prints
the numbers and writes everything they count to `input-fields-report/report.txt`, which CI keeps for seven days as the
artifact `input-fields-report-node-<version>`. A run without findings does not prove that fields of one kind are treated
alike: what a module does behind the declaration is not seen there, and neither is anything under "Not covered". The test
fails on

- a field without a kind: say in `scripts/inputFields/kinds.ts` what is entered there,
- a difference, a silent change or a limit that is not listed, and a listed one that is out of date: make the fields
  alike, or say in `scripts/inputFields/knownDifferences.ts` what makes them differ today,
- a Zod schema, a check of a value with one, or a step that reads the body and declares no input, that is not listed in
  `scripts/inputFields/places.ts`: name the input of the register that reads it, or why no field comes from it.

What the modules make of a value is compared in `scripts/storedInputs.test.ts`. It starts `examples/minimal`, sends the same
values over HTTP on every way a module gets a typed text on, such as creating, renaming and importing an account, and reads
each one again. The report is `input-fields-report/stored.txt`. The test fails on

- a value that is stored otherwise than in the like fields, or otherwise than it was sent without a correction in the
  answer, unless `scripts/storedInputs/knownDifferences.ts` says what makes it so today,
- a write whose answer gives another value than the next read, or any status but 200 and 400,
- a field somebody types into that has no way: add one in `scripts/storedInputs/`, or say in `apart.ts` there why it needs
  none.

## Conventions

1. Submodules never know each other; contracts are the only shared vocabulary between them.
2. Contracts are domain-neutral: would a shop or a forum need the same interface?
3. Submodules provide steps, not triggers — no submodule owns a route or emits an event itself.
4. Business logic lives in pipelines; one pipeline file shows the complete flow.
5. Errors fail loud at boot, not at runtime.
6. A new package is for a realistic second implementation of the same contract (blobstore, authn,
   events delivery), or to encapsulate a heavy dependency (an S3 SDK, an image library) — not for
   domain logic that fits one implementation and one dependency footprint. That logic is an additional
   step set in an existing module instead; see [`docs/submodule-template.md`](docs/submodule-template.md).
   `pnpm test` fails for a directory under `packages/` that is not listed in `scripts/admittedPackages.ts`.

The reasoning behind each, and the one documented exception to rule 3, is in
[`docs/architecture.md`](docs/architecture.md). Submodules keep no module-level state; everything
lives in the `deps`/config closed over by `setup(config, deps)`. The `defineContract` interfaces and
their contract test suites in `packages/contracts/src/*.ts` are frozen once published; the runtime
helpers alongside them under `packages/contracts/src/helpers/*.ts` may gain exports additively within
a major (see the contracts package's own README). English in code, docs and `CHANGELOG.md`; comments
only as TSDoc on an exported API (including its members) or as a reference to a bug in a dependency, with a link, that
explains a workaround, always describing the current state; tool directives such as `eslint-disable`,
`@ts-expect-error` and license headers are not comments in this sense.

A source file under `packages/` has at most 600 lines (`scripts/fileSize.test.ts`, part of `pnpm test`; tests, READMEs
and JSON do not count). The files that are longer today are listed there, each with its exact line count, so any
change to such a file edits the list in the same commit: growth shows in the diff, a split lowers the entry, and a file
at or below 600 lines leaves the list.

## Documentation

| doc | when to read |
|---|---|
| [`docs/getting-started.md`](docs/getting-started.md) | First contact: install, configure, run, and write your own module. Start here. |
| [`docs/architecture.md`](docs/architecture.md) | The model behind it: contract, module, submodule, step, pipeline, trigger; package layout, boot sequence, the five rules, config vs. context. |
| [`docs/configuration.md`](docs/configuration.md) | Reference for `kestrel.config.ts`: every top-level and `http` key with its default, trigger forms, the `kestrel` command (start, check, explain, manifest, openapi, upgrade). |
| [`docs/pipelines.md`](docs/pipelines.md) | Writing steps and pipelines: the `Context` type, step arguments and `stepFactory()`, errors as values, `reads`/`writes`, payload validation, runner behaviour, naming, event payloads. |
| [`docs/contracts.md`](docs/contracts.md) | Defining a contract, the rules it must follow, worked examples, and the content model as configuration. |
| [`docs/submodule-template.md`](docs/submodule-template.md) | Shipping a submodule as a package: file layout, `module.ts`/`impl.ts` shape, checklist before "done". |
| [`docs/api.md`](docs/api.md) | The HTTP API of the example instance — read before touching a route or a response shape. |
| [`docs/upgrading.md`](docs/upgrading.md) | Moving a project to the next major with `kestrel upgrade`, and from 5.x through the 6.x CLI: what it finds, what it fixes, the data check, converting the stored media of a copy with `migrate`, CI use, and how a host package registers its plugin. |
| [`docs/operations.md`](docs/operations.md) | Running a deployed instance with `kestrel-ops`: verified backups, restore, and the update assistant from `update prepare` through the deploy job, verification, rollback and resume to `cleanup`. |
| [`docs/runbook.md`](docs/runbook.md) | The everyday operations of a deployed instance with exact commands: deploy, check a backup, restore to an earlier point, roll back, break a lock. |
| [`examples/minimal`](examples/minimal) | Every shipped module wired up in one instance; the reference `docs/api.md` describes. |
| [`RELEASING.md`](RELEASING.md) | Version bump, smoke test and publish steps. |
| [`CHANGELOG.md`](CHANGELOG.md) | Every behaviour change visible to a consumer, newest first under `## Unreleased`. |

## License

Apache-2.0 — see [`LICENSE`](LICENSE).

Security vulnerabilities are reported privately, see [`SECURITY.md`](SECURITY.md).

`@michaelthielemann/kestrel-images-default` depends on sharp (Apache-2.0), which installs a prebuilt libvips licensed LGPL-3.0-or-later and containing libraries under further licences; see the Licensing section of [`packages/images-default/README.md`](packages/images-default/README.md).
