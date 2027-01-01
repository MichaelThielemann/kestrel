# Releasing

All packages share one version and are published together from the workspace.

1. Resolve the lockfile from scratch with
   `rm -rf node_modules packages/*/node_modules examples/*/node_modules pnpm-lock.yaml && pnpm install`, then
   run `pnpm audit` and `pnpm audit --prod`. Both report no advisory beyond the ids listed under
   `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml`; that key exists only once an exception has been approved. An
   install on top of the existing lockfile keeps every version it already pins, advisories included, as long as that
   version still satisfies its range and the overrides, and an installed `node_modules` does the same without a
   lockfile. The new lockfile goes into the release commit.
2. `pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm api:check && pnpm test:s3 && pnpm test:walks` (`test:s3` builds the pinned MinIO release from source on
   first use, starts it in Podman or, with `KESTREL_S3_CONTAINER_RUNTIME=docker`, Docker, and runs the S3 suites that `pnpm test`
   skips; `test:walks` runs the `*.slow.test.ts` files, which fail each call to a store once while pages are delivered, a
   bulk job runs and a file is imported, and takes ten minutes, on a busy machine up to thirty)
3. `./scripts/smoke-consumer.sh` – installs the packed tarballs into a throwaway project outside the
   workspace and boots it. This is the only check that sees the published shape (`publishConfig`,
   `files`, peer dependencies). The install runs without install scripts and resolves third-party
   dependencies as the registry stood three days earlier (`SMOKE_BEFORE=<ISO date>` moves that point),
   so a version published minutes ago never runs on the machine that later tags the release.
4. `pnpm zap` (or `node scripts/zap-scan.mjs --out <dir>`) scans the reference instance (`examples/minimal`, booted with
   `NODE_ENV=production`) with OWASP ZAP: its API and rendered site without a session, and the API signed in as the seeded
   administrator, from the OpenAPI document the instance generates. The ZAP image is pinned by digest and run with
   Podman or Docker on host networking; only `127.0.0.1` is scanned. Add `--active` for a scan that also attacks; the
   administrator's scan first sends one valid request to the routes that write (JSON bodies and a multipart upload with the
   ids of seeded records), so that `--active` attacks their fields and not only the pages. `summary.json` lists per scan
   what the API answered (`answers`) and which attack rules ran to their end (`rules`): a scan that was mostly answered
   401, 403 or 429, or whose rules were cut short, proves little. `--active --minutes 15` lets every rule finish.
   The directory gets `summary.json` with every alert, plus the full JSON and HTML report of each scan. Every alert of risk
   Low or higher is fixed or recorded, with its reason, as an accepted risk before the release; none is silenced to get
   a clean run. Run it again whenever anything but documentation, changelog and version numbers changed since the last
   scan. `pnpm test:uploads` (`node scripts/upload-abuse.mjs`) uploads hostile files to the same instance as an
   administrator, as an account without media rights, without a session and with the cookie alone, and fails when one
   could run script on the site's origin, when a request without the right to upload stores a file, on a 5xx answer, or
   when the server dies or keeps the memory.
5. Bump the version in every `packages/*/package.json` (same number everywhere) and
   `packages/core/src/version.ts` (the workspace test fails when they differ), add an entry to
   `CHANGELOG.md` and run `pnpm docs:generate` (the committed manifest carries the versions) and
   `pnpm storage:check --write` after the bump (the storage-shape lock carries the version; `pnpm test` fails while it
   names an older one; `--write` refuses to change a collection while the version still equals the lock's).
   Run `pnpm contracts:freeze --release`, which stamps the `Unreleased` markers in
   `packages/contracts/surface.json` with the version (`pnpm test` fails while one is left after the
   `## Unreleased` section of `CHANGELOG.md` was emptied for the release). A major release that removes a frozen
   contract file or tightens a shared suite is recorded first with `pnpm contracts:freeze` and listed under
   `### Breaking`; see the contracts package's README. After the bump, `pnpm api:check` (and the `api-surface` job
   on the release commit) compares with the release before it and accepts incompatible changes only with a higher
   major version; the `### Breaking` entry counts only before the bump.
6. Commit, tag `v<version>`, push the commit and the tag.
7. The `release` workflow runs on the tag in three jobs:
   - `gate` (read-only token and `actions: read`, no id token) waits with `node scripts/wait-for-ci.mjs` until every
     `ci` workflow run of the tagged commit (pushes and manual runs; pull request runs do not count) has finished
     and fails when one did not succeed, when none appears within ten minutes or when one is still running after
     ninety. The commit and the tag usually arrive together, so the `ci` run starts a few seconds after the release
     run. A flaky job is re-run with `gh run rerun <id> --failed`, and the failed `release` run after it with
     `gh run rerun <id>`. `ci` also starts on pushes to `v[0-9]*` and `hotfix/**` branches and with `gh workflow run
     ci.yml --ref <branch>`, so a commit that is not on `main` can get a run before it is tagged.
     A hotfix branch cut from a release before the `gate` job carries neither the triggers nor the job: cherry-pick
     the commits that add them onto that line before its first release.
   - `build` (read-only token, no id token, after `gate`) checks out without keeping the token, installs, verifies
     that the tag matches the workspace version, repeats lint, typecheck, tests, docs check and build,
     and packs every package with `node scripts/release.mjs plan`. The plan refuses a tag unless every
     publishable package carries its version. The tarballs, `release.json` (name, version, file,
     integrity) and `SHA512SUMS` go up as the `release-artifacts` artifact. No dependency cache is
     restored anywhere in the release.
   - `publish` needs `build` and runs in the GitHub environment `release`, the only place with
     `id-token: write`. It installs nothing: it downloads the artifact, checks every tarball against
     its checksums and the tag, and `node scripts/release.mjs publish` runs `pnpm publish <tarball>
     --provenance --tag <dist-tag>` for each one. The registry is asked about every package first: a version that
     is already on the registry with different content stops the job before anything is published;
     one whose registry integrity equals the artifact's is left alone, so re-running a failed
     `publish` job finishes the release. A package that is not on the registry at all stops the job as well, with
     its name, because it cannot have a trusted publisher yet; the placeholder described below comes first. The same checks
     run in a dry run. The dist-tag is `latest`, or `next` for a version with a prerelease part. A
     version below the published `latest` never moves `latest`: one of an older major goes under `release-<major>.x`, and
     one of the same major as `latest` stops the job before anything is published. The job also stops when the version would move `next` or `release-<major>.x` backwards. npm may set `latest` on a package's very
     first publish whatever `--tag` says; the first release of a new package is the one to watch for that.

   Trusted publishing (OIDC, no token): every package needs a trusted publisher on npmjs.com for this
   repository, the workflow file `release.yml` and the environment `release`. The environment has
   required reviewers and admits only `v*` tags, so a release waits for approval before anything is
   published. A package that does not exist on npm yet cannot have a trusted publisher, and the
   release refuses a version that is already on npm with other content, so a new package is never
   published at its release version from a terminal. Before the tag, publish a `0.0.0` placeholder of
   it by hand and trust the workflow, then let the tag publish the real version with provenance:

   ```
   mkdir -p /tmp/placeholder && cd /tmp/placeholder
   printf '%s\n' '{"name":"<name>","version":"0.0.0","description":"Placeholder; the first release is <version>"}' > package.json
   printf '%s\n' 'Placeholder; the first release is <version>.' > README.md
   npm publish --access public
   npm trust github <name> --repo MichaelThielemann/kestrel --file release.yml --env release --allow-publish --yes
   ```

   The checksums in the artifact protect the hand-over from `build` to `publish`, not the build
   itself: what `build` packs is what gets published, so the approval of the `release` environment is
   the point to look at the run before anything reaches npm.
   A local dry run of the whole set is `node scripts/release.mjs plan --tag v<version> --dir /tmp/release`
   followed by `node scripts/release.mjs publish --tag v<version> --dir /tmp/release --dry-run`; the dry run names the dist-tag of every package.

`workspace:*` ranges are rewritten to the real version by pnpm on pack; `publishConfig` switches
`exports` and `bin` from the TypeScript sources to `dist/`. pnpm itself is pinned, with its hash, by
`packageManager` in `package.json`; the workflows take it from there.
