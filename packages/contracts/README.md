# @michaelthielemann/kestrel-contracts
The standard contracts: `persistence@2`, `authn@1`, `accounts@1`, `authz@1`, `rights@1`, `blobstore@1`, `events@1`, `content@1`,
`content-locales@1`, `site@1`, `renderer@2`, `validate@1`, `completeness@1`, `revisions@1`, `migrations@1`, `insights@2`, `media@1`,
`media-view@1`, `images@1`, `workflow@1`.
Each contract is one file plus one `*.contract.test.ts` suite every implementation must pass,
imported as `@michaelthielemann/kestrel-contracts/<name>.contract.test`. The package's own unit tests
are not part of it.
Every async method answers `Promise<Result<T, E>>` from `@michaelthielemann/kestrel/result`; the
error union of each contract is declared next to it (`PersistenceError`, `ContentError`, …) and
`errors.ts` re-exports the core error model the contract files build on. A `throw` is left for
wiring bugs only.
`testing/fakePersistence` is an in-memory `persistence@2` for tests of modules that need one;
`failNext(code)` makes its next call answer `Err`. It mirrors SQLite's own semantics so a module
behaves the same against both: a REAL renders as `%!.15g` (always a fractional digit, exponential
below 1e-4), `LIKE` folds case for ASCII letters only, and without a declared schema the column type
is inferred from the stored value. `testing/result` holds `expectOk` / `expectErr`
for the suites. `testing/fakeAuthn` is a minimal `authn@1` for the shared step-contract suite
(`authn.steps.contract.test`), which every `authn@1` implementation runs its five shared steps
(`login`, `identifyUser`, `requireUser`, `loadIdentity`, `logout`) against. `testing/fakeMedia` is an
in-memory `media@1` for tests of a consumer: `add`, `addPending` and `markReady` (a file not ready
yet), `remove` (ends a file's readiness), `loseBytes`, the recorded `calls`, and a `beforeCall` hook
that can change the store between a consumer's calls. `testing/fakeBlobstore` is an in-memory
`blobstore@1`: `createFakeBlobstore()` stores a copy of the bytes, sizes them in bytes, lists the keys with a
prefix sorted by key and answers `NOT_FOUND` when `move` has no source, and it passes `blobstoreContractTests`.
`failWith(cause)` lets every following call answer the storage failure of `cause`, such as an error with
`code: "ENOSPC"`, until `recover()`. `blobstoreContractTests(make, makeDenied)` takes a second store that is refused
every request, such as one with a rejected key or a root it may not read: each method must answer `TRANSIENT` with
`retryable: false` and a reason, name no key in the message or the details, and never reject. A store must not answer
"missing" (`Ok(null)`, or `Ok` for `remove`) for a request it refuses: a refused deletion would count as done, and the
file of a withdrawn page would stay online without a trace.
`testing/storeFaults` makes one call to a store fail: `createStoreFaults()` wraps a `persistence@2` and a `blobstore@1`
(`persistence(db)`, `blobstore(blobs)`, or `{ inPlace: true }` for a store a booted application already holds), counts
their calls from `arm({ call, kind })` on and fails the one named. The kinds are `refused` (an error, no effect), `kept` (an
error, and the call took effect), `dead` (the process ends: from this call on nothing answers) and `late` (an error, and the
call takes effect at `land()`). Inside an atomic group run through the store's `scope` the commit counts as a call, and a
failed call of a group that is rolled back has no effect, whatever its kind. An injected failure is always an `Err` with
`TRANSIENT`; what a store throws for a wiring error passes unchanged.
`testing/failureWalk` runs an operation through all of them: `walkFailures({ setUp, operation, repair, problems })` counts
the calls of the operation, repeats it in a world of its own for each call and kind, runs the repair and asks `problems`
what is wrong with the stored state, at once as well when the operation reported success. A `late` call lands once before
the repair, and once between two repairs. An operation that throws is a finding, unless `throws: "reported"` says that this
is how it reports a failure. `findings` are answered, not thrown, `describeFindings` prints them for an assertion, and a walk
that cannot judge throws: the operation fails or leaves a wrong state by itself, makes no call, `only` names none of its
calls, or the call to fail has another store or method in the next world. Calls made after the operation answered are
neither counted nor failed. Neither module imports a test runner.
`testing/fakeWorkflow` is an in-memory `workflow@1` over a given `content@1` and set of definitions, without
conditions: `createFakeWorkflow()` returns the contract plus the `transition` and `runDue` drivers
`workflowContractTests` uses in place of a provider's steps, and it passes that suite.
`testing/fakeCompleteness` is an in-memory `completeness@1`: `createFakeCompleteness(fields, { maxNodes? })` looks into
exactly the given fields, each described as `RequiredPlaces` (`required` members, `texts`, the members that are a text
or `null`, `members` and `entries` below them),
and it passes `completenessContractTests`. A value of more than `maxNodes` values counts as too large to look into. `known`
members and the `kinds` of entries by `type` say what `withoutUndeclared` keeps and `undeclared` does not name; a place without them declares everything.
`testing/inputFields` compares how like input fields treat the same values, at whatever level a test can reach: a schema,
an endpoint, a form. `INPUT_PROBES` are the values (left out, `null`, blanks, HTML, control characters, one over the
limit, a foreign type and more), `DATE_PROBES` two more for a field that takes a date. `probeInputField(field, send)` sends
the field's valid sample and then each probe, and `send` answers `{ refused: true }`, the `{ value }` held afterwards
(`MISSING` for none), with `corrected: true` when the answer told the sender about the correction, or `{ notJudged }`. The
outcome is `refused`, `unchanged`, `corrected: …` for a correction the answer names, `changed: …` for a silent one or
`not judged: …`; a `send` that throws or takes too long is an `InputProbeError`, never a refusal.
`compareInputFields(observations, known, knownLimits)` compares fields of one `kind` with the same `rules` and returns a
finding for each difference, for a silent change even where the whole kind makes it, for each kind whose fields declare
different numbers of characters, and for each `KnownDifference` and `KnownLimits` that is out of date. What these two list
is no finding: they say what differs, where and why it is so today, not which answer is right. A `KnownLimits` names the
fields of every number but one, for which it counts them, so two fields that swap their limits show as well.
A field with `expected(probe)` is compared with the answer that returns, such as the HTML a typed text stands for, instead
of with the other fields, so a change all of them make alike shows as well; for a probe it returns `undefined` for, nothing
changes. A test that sees the value the code under test got adds `arrived: { value, by }` to its answer: what happened
before is `changed on the way in by <by>: …`, and only what the code did with the arrived value counts as its own change.
`inputFieldReport(report)` prints a run, the same bytes for the same input, with every field that has no other to be
compared with; `{ short: true }` leaves the number of entries of each section but the findings. The module imports nothing
of Node or a test runner, so a test in a browser environment can use it.
`helpers/persistence.owned` is not a contract: `ownedPersistence(db, owner, collections)` is a
`persistence@2` view that reaches only the named collections and throws a wiring error naming
`owner` for any other, before the store is asked — for a module whose storage must stay its own.
`helpers/persistence`'s `fieldDefinition`, `helpers/renderer`'s `renderFailed` and
`helpers/migrations`'s `migrationFailed` normalize a schema field and build a contract's own
`KestrelError` respectively — runtime functions next to a frozen contract, not part of it.
`helpers/shape-migrations` runs a module's storage-shape migrations. A module describes its storage
as a `ModuleStorage`: its name, the shape `version` it writes, the oldest stored version it
converts (`convertsFrom`), the modules it depends on, and its `ShapeMigration`s. A migration has an
id `<package>:<name>`, the release it was `introducedIn`, a `kind` (`auto`, `ask`, `cleanup`),
whether it writes blobs, and `detect` (old form present?), `plan` (counts without writing), `apply`
(chunked, each item idempotent, new keys before rows switch, never deletes or overwrites an
authoritative row or blob) and an optional `verify` (default: `detect` finds nothing).
`runShapeMigrations` runs them in dependency order and by `introducedIn`, cleanups last, and writes
the module's row in `kestrel_storage_versions` only after every pending migration has been verified;
a rerun after an abort continues, a second run writes nothing. The row lists the migrations that ran
or found nothing, and a migration it lists never runs again. A run applies the kinds in `kinds`
(default `auto` and `ask`): a cleanup runs only in a run that names `cleanup`, also after the row
reached the release's version, and a pending cleanup does not hold the row back. An `ask` migration
runs only with an answer to each of its questions in `answers`. With `apply: false` it only detects and
plans and writes no version row unless `recordWhenCurrent` is set; `detect` and `plan` still prepare
the collections they read, which adds the release's new fields, so a plan of data an older release
still writes runs on a copy; `plan: false` skips `plan`. The `RunReport` lists each module
(`ModuleRun`: stored and release version, state) and each migration (`MigrationRun`: what `detect`
found, the `plan`, the `outcome`); a pending migration says why it was not applied in `blocked`
(`cleanup` and `not-selected` for a kind the run did not select, `plan-only`, `earlier-pending` for an
earlier pending migration of the module, `dependency-pending` for an unfinished module it depends on,
`blob-writes`, `needs-answer` with the ids of the questions in `unanswered`). Data newer than the module's version, or
older than it converts, is left alone and reported (`update through <major>.x first`). Blobs are
reached through an injected `BlobOps` (`copy`, `head`); `blobOpsOf(blobstore)` builds one from any
`blobstore@1` by reading and writing the bytes, a runner with server-side copies passes its own.
`guardStorage` is the start-up check behind a module's `storageMigrations` setting: `check` refuses
data in an old form with `STORAGE_REFUSED`, naming the migrations and the command that runs them;
`apply` also runs the migrations that write no blobs. A migration that writes blobs, an `ask`
migration with a question and a cleanup never run at start-up; a pending cleanup is no reason to
refuse. The guard plans no migration, so a refusal costs only `detect`. A module that keeps no blobs, such as
`authn-multi`, passes no `blobs` to `guardStorage` or `runShapeMigrations`; a migration that reaches for one then
gets `TRANSIENT`.
`helpers/session` is what an authn module shares with the others for browser sessions:
`requestToken` reads a request's bearer token or session cookie (`__Host-kestrel_token`, or the name
`sessionCookieName(secure)` gives) and says which it was,
`sessionCookie`/`clearedSessionCookie` build the `set-cookie` values (`HttpOnly`, `SameSite=Strict`,
`Path=/`, `Max-Age`, `Secure` unless turned off), and `crossOriginRefusal` answers why a
state-changing HTTP request authenticated by the cookie may not act — it must show
`Sec-Fetch-Site: same-origin` or an `Origin` matching its `Host`. `sessionSteps` builds the four
session steps every authn module registers the same way (`identifyUser`, `requireUser`, `loadIdentity`,
`logout`) on an `Authn`, and `sessionStepDescriptions` holds their `describe` entries.
`helpers/session-headers` holds the names of the request headers those steps read (`BACKGROUND_HEADER`,
`ACCOUNT_HEADER`), `OTHER_ACCOUNT_REASON` and `accountHeaderValue`; the file has no imports, so a browser client takes
them from there, and `helpers/session` re-exports them.
`helpers/account-rights` refuses a change of an account whose rights the caller does not have: a step that changes something of an account
calls `refusedAccountChange(ctx, accounts, id, module)` with the `accounts@1` provider right before it writes, after anything that takes time, and fails with what it
answers. `accountBeyondRights` and `roleBeyondRights` are the refusals, `AccountRightsReason` their `details.reason`, and
`actsForCaller` tells a run for a caller from the site's own work.
`helpers/password` holds the scrypt password hashes the authn modules share: `hashPassword` and
`hashPasswordAsync` write `scrypt2$<N>$<r>$<p>$<salt>$<hash>` or, with `{ format: "scrypt" }`, the three-part
`scrypt$<salt>$<hash>`; `checkPasswordHash` reads either without throwing and says why a hash checks no password,
a three-part one with further parts included; `verifyPassword` and `verifyPasswordAsync` answer `false` for such a hash.
`helpers/instance-lock`, `helpers/process-lock` and `helpers/restore-sidecar` hold what the SQLite storage modules
(`persistence-sqlite`, `replication-sqlite`, `backup-blobstore`) share on a database file. `acquireInstanceLock(file,
{ module, optOut })` takes the lock that keeps a second process off the file: an exclusive SQLite transaction on
`<file>.instance-lock` (see `instanceLockFile` of `@michaelthielemann/kestrel/instanceLock`) that the operating system
holds for the process, with the holder's host, PID and start time beside it in `<file>.instance-lock.info`. It answers
an `InstanceLock` whose `health()` reports a deleted or replaced lock file as `restartRequired`, refuses with
`instance-locked` naming the holder, and refuses while a `<file>.instance` heartbeat file of Kestrel 6 is younger than
its TTL or cannot be read, and a lock file it cannot write, which would keep nobody off. Only a file that does not exist counts as missing: while the lock is held, a lock file or
holder record that cannot be read leaves it held, with a `note` in `health()`. Holders in one process share the lock through a process-wide map under `Symbol.for("kestrel.instanceLocks")`
that every copy of the helper shares. `lockDatabaseFile(file, module, allowConcurrentProcesses)` takes it for a module
and answers a `ProcessLock`; modules that name the same file in one process must agree on `allowConcurrentProcesses`,
which they do through a second process-wide map under `Symbol.for("kestrel.instanceLocks.claims")`. `withLockHealth`
adds the lock's state to a module's own health. `requireLocalStartDatabase(file, module)` of `helpers/local-start`
refuses a local start without the database file with `local-start-without-database`, for a module that would restore it
in an ordinary start. `testing/foreignLock` (`holdForeignLock(file)`, `endForeignLocks()`) starts a second process that holds the lock on a
file, for tests of code that has to refuse beside one or to survive its loss. `openDatabaseFile(path)` of
`helpers/database-file` is how a process with a SQLite connection on a database reads that file or its `-shm` itself:
closing a descriptor of its own would drop the connection's locks. Its `databaseLossState(file)` is the record the
modules on one database share once its files are lost, and `withoutRestartWhileUnsaved` keeps their health from asking
for a restart while writes are unsaved, which `isDatabaseSaved` answers. `applyPreparedRestore(file, prepared, options)`
of `helpers/prepared-restore` checks a prepared restore at a start and puts it in place of the database, keeping the
replaced one; while the record above shows that this process has the database open it answers `deferred` and moves
nothing. `applyPreparedRestores(file, module, bootStartedAt)` is what `replication-sqlite` and `backup-blobstore` call:
it also applies what the other module staged for this file, which `markPreparedRestore` records for a restore of
`replication-sqlite`. `recordBackupStart` and `takeBackupStart` tell `replication-sqlite` that `backup-blobstore` was
set up before it. `restoreSidecar(file)` names the sidecar `<file>.restored-at` that a restoring module writes
next to the file: `{ "restoredAtBootStartedAt": <epoch ms>, "reported"?: true, "placed"?: { "generation", "nonce",
"origin" } }`, with `reported` when the restored file can be older than what was derived from the database before it
and `placed` for a reported restore from a generation that no `applied.json` acknowledges yet. `markRestoredThisBoot`
writes it atomically and durably; `readRestoreSidecar`, `restoredThisBoot` and `reportedRestoreAt` read it; `fileBirthMs`
and `freshnessOf` tell whether a file was created during the current boot: `fileBirthMs` takes an optional reader of
`FileTimes` (birth and change time in nanoseconds) and answers `0` where the file system reports no birth time,
`freshnessOf` answers a `Freshness` (`"fresh"`, `"old"` or `"unknown"`). `RestoreSidecarContent` is the shape of the
sidecar and `PlacedSidecar` the shape of its `placed` field.
`links` declares the frozen `content@1` underpinning shared by the modules that read internal
references: `INTERNAL_REF`, `InternalRef` and `LinkTarget`. `helpers/links`'s `collectInternalRefs`
walks a value for every `INTERNAL_REF` match, the runtime counterpart of that same declaration.
`helpers/mediaType` is not a contract either: `parseMediaType` accepts a declared content type only when it
is exactly one media type (RFC 9110 tokens, optional `;` parameters, no comma); `mediaTypeEssence`
answers its lower-cased `type/subtype`, and `canonicalMediaType` the form it is stored in — that
essence, plus the charset of a `text/*` type when it is a token. `publicFormOf` answers the
`Content-Type` and extension every module publishes a stored type with — a type from
`EXTENSION_BY_TYPE`, none of which a browser runs as a document, or `application/octet-stream` and
`bin` for anything else, including an SVG that did not pass `sanitize.svg`. The list only ever grows,
since a published name keeps its extension. `mediaTypeMatches` and `mediaTypeAllowed` are the
`allowedTypes`/`deniedTypes` pattern rule: `*` and `*/*` match every type, `type/*` a top-level type,
`type/*+suffix` every subtype of a top-level type that ends in `+suffix` (with `*` as the type, of
every top-level type), any other pattern one type, with case and parameters ignored on both sides.
`isMediaTypePattern` tells whether a pattern has one of these forms; with a `*` anywhere else, such as
`*/png` or `video/*mp4`, it matches no type whose name has no `*`.
`media@1`'s `MediaFilter` uses the same rule.
`sniffMediaType` names the type a file's leading bytes identify (PNG, JPEG, GIF, WebP, AVIF, HEIC/HEIF,
TIFF, BMP, ICO, JPEG XL, PDF, SVG, other XML, HTML) or `null`; `verifiedMediaType` answers the type an
upload is treated as — the identified type when a declared image type or PDF has bytes of another
type, the declared value otherwise — and `contentMatchesMediaType` whether the bytes are the declared
type.
`helpers/completeness` says what an empty required place is, for a server and a browser alike: `isEmptyValue` holds for
a missing value, `null`, `""` and `[]`, never for `false`, `0` or blank text, and `isEmptyMember(object, name)` for a
member that is one of these or that the object only inherits. `documentGaps({ type, fields, completeness? },
document, limit?)` answers the required fields of a document that hold nothing and the empty places a `completeness@1`
provider finds inside the others, as `{ paths, total }` with JSON Pointers from the document down, at most `limit`
(`GAP_LIMIT`, 50) by path. It asks the provider only for fields the provider lists, and judges the document as it is
given: read it without a fallback to another language. `incompleteIn(rules, documents, limit?)` judges a document in
several languages, `{ locale?, document, only? }` each, where `only` names the fields to judge, and answers `null` or
the `details` of the refusal: `{ locale?, gaps: [{ locale?, paths, total }], total }` with one entry per language that
has gaps and the limit over all of them. `incompleteCause` says that in words for the message of a failure, `incompleteHint` what to do. A provider
throws `MarkupRefused` for a text in HTML that the rule of a field cannot read; both pass it on with the place in the document, and
`incompleteIn` with the language, for `unjudgedFailure` of `helpers/markup`. The file has no runtime imports.
`helpers/value-rules` holds the built-in rules on a string value, for a server and a browser alike: `VALUE_RULES`
(`noEmptyContent`, `email`, `url`), `brokenValueRules(value, rules, kind, matches?)` with `kind` `"text"` or `"html"`, which
names the broken rules in the order of `rules`, none for an empty value. A rule is a name or `{ pattern }`; a pattern rule
is judged by the `PatternMatcher` `matches` and not at all without it, so the file needs no engine.
`valueRuleSentence(name)` and `patternRuleSentence(place)` are the fixed English sentences of a broken rule, and
`valueRuleOfSentence` leads back. `testing/valueRuleCases` (`VALUE_RULE_CASES`, `PATTERN_RULE_CASES`) lists values
with the rule's answer, to run another check of the same rules against. What each rule allows is in the README of
`validate-jsonschema`.
`helpers/field-bounds` judges two bounds of a field as `validate-jsonschema` does, for a server and a browser alike.
`textLength(text)` counts the characters of a text as `minLength` and `maxLength` count them, an emoji as one, where
`text.length` says two. `withinDecimals(value, decimals)` holds for a number with at most `decimals` decimal places, the
check of the keyword `x-kestrel-decimals`, and `isDecimals(value)` for what that keyword takes, a whole number from 0 to
`MAX_DECIMALS` (100). `decimalsSentence(decimals)` is the fixed English sentence of a refused number, and
`decimalsOfSentence` leads back to `decimals`. The file has no runtime imports.
`helpers/length-limits` holds the greatest length per kind of value, `LENGTH_LIMITS`, for a server and a browser alike; see
[Length limits](../../docs/api.md#length-limits). `isLongerThan(text, limit)` counts as `textLength` does. A step that
corrects a text first declares it with `textOfAtMost(limit)`, which names the limit in the keyword `x-kestrel-max-length`
that no validator judges, corrects it and answers `tooLong(where, field, text, limit)` when the corrected one is longer.
`helpers/json-depth` bounds how many lists and objects may stand inside each other in a `json` field, `JSON_DEPTH_LIMIT`
(512). `nestsTooDeep(value)` tells whether a value has more, and `depthRefusal(where, type, data)` is the refusal of a write
that carries one, with the reason `value-too-deep`; both are fast at any depth. A step that walks a stored value by recursion
catches the `RangeError` of a deeper one and answers with `unreadableDepth(where, type, entry, thrown)`, which names the entry
and the field; `visitValues(value, visit)` walks one of any depth.
`helpers/declared` cuts a document down to what the site still declares: `declaredCut(completeness, type)` answers for a
document `{ document, unread }`, with every field the `completeness@1` provider looks into without its undeclared parts, and
in `unread` the fields that were too large for that, which hold `null`. A document with one must not be given out as if it
were whole: `unreadSentence(entry, unread, afterwards?)` says why it is missing, and `unreadReport(logger, where, afterwards?)`
logs that once for a state of an entry with the reason `VALUE_TOO_LARGE`; `afterwards` names a step that has to follow the
fix. `DROP_UNDECLARED_STEP` names the step `content.dropUndeclared`, `DROP_UNDECLARED` the query parameter that agrees to
delete such parts. For a restore, which writes such parts back, it declares the context key `undeclaredRestore`, where the
steps that judge the fields note them, and `undeclaredRestored` makes the member `_undeclared` of the answer from it.
`helpers/undeclared-loss` says what a write deletes of them: `undeclaredLoss(completeness, type, stored, written)` compares the
stored entry with the fields that are written and answers `{ places, total, unhidden }` with the first 20 parts, or `null`.
`helpers/trash-restore` is what the steps of a restore share about the parts of an entry that cannot come back: the context key
`restoreOmissions`, to which a step that finds one adds it, `OMIT_FIELDS`, the query parameter that agrees to leave them out,
`agreesToOmit`, which compares it with them, `withoutOmissions`, the values without them, and `OMISSION_REASONS`. It also has
the form of `_replaced` (`REPLACED_CHOICES`), the choices that came back as another one.
`helpers/blocks` is not a contract either: `HIDDEN_BLOCK_KEY` names the node key `hidden` of the page builder's block
tree and `HIDDEN_BLOCK_SCHEMA` its schema `{ "const": true }`; `isHiddenBlock` holds only for an own `hidden` that is
exactly `true`; `omitHiddenBlocks` answers a tree without its hidden nodes and their subtrees, at any depth of `slots`,
leaving a slot whose children were all hidden as an empty array, and `omitHiddenBlocksIn` does the same for the named
array fields of a document. Neither changes its input. `countHiddenBlocks` counts the blocks `omitHiddenBlocks` leaves
out, a hidden block once and not the hidden blocks inside it, and `hiddenBlockCounts` does so per named field of a
document. `blockFieldProblem(model, type, field)` names why a field cannot
hold a block tree (no such type or field, or not `json`), or answers `null`. `OMIT_HIDDEN_BLOCKS_STEP` names the step
`site.omitHiddenBlocks`, and `hiddenBlockArgument(arg)` reads its argument `<type>?field=<name>[,<name>…]` into the type
and the fields or names what is wrong with it. The file has no runtime imports.
`helpers/html-allowlist` is not a contract either: it holds the one allowlist for HTML that is shown to
visitors — `HTML_ALLOWED_TAGS`, `HTML_ALLOWED_ATTRIBUTES`, the URL schemes, `HTML_ID_PATTERN` — and the rules every
sanitizer applies to an element on top of it, so that a server, a server-rendered page and a browser keep the same
markup. `normalizeHtmlAttributes(tag, attribs)` drops an `id` outside the pattern, drops an `href` or `src` that
`isAllowedHtmlUrl` refuses (`data:` only in `img` `src`, no `//host` or backslash form, a scheme read as a
browser reads it, so `java<tab>script:` is `javascript`), writes the white space in front of the first colon of an address without a
scheme as a percent code where a sanitizer that skips it would find one (`Prices%202024: List.pdf`), drops the `start` of an `ol` that is no whole number of at most nine digits and a `type` of it other than `1`, `a`, `A`, `i` or `I`, and gives a link whose `target` is anything but `_self`
(any case) `rel="noopener noreferrer"` with `opener` removed. The file has no imports, so a browser bundle can load
it; `validate-jsonschema` builds its `sanitize-html` options from it.
`helpers/content-locale` is not a contract either: `satisfiesFilter`, `publishedLocale` and
`narrowListTranslations` implement one rule on top of `content@1` — a locale that fails a filter is
never a fallback source and never counted in `_translations` — for every module that builds a
public view of content (`site-default`'s `resolve`/`resolveLinks`, `delivery-static`'s
`delivery.publish` and index exports, `content-default`'s own `get`/`list` steps). `satisfiesFilter`
decides membership through `content.list` itself, so a `Condition` entry (`{ in: [...] }`,
`{ ne: ... }`, …) is evaluated with the store's own semantics — never reimplemented, and never
turns into a false negative or a thrown error at request time — including when `filter` names a
field the type does not declare, which is simply unserved rather than an error. Correctness costs
reads: `publishedLocale` decides every locale's filter membership fresh, on the store, and never
caches or reuses one call's result for another (`site-default`'s README states the count this comes
to for `resolve`).
`localeColumnKey` and `localizedColumn` name the column of a localized field: `localizedColumn("title", "de-CH")` is
`title__de_CH`, the one place that maps a locale code to a column name, for `content-default` and the stored-data
checks of `upgrade`.
Consumers may define their own contracts with `defineContract` from the core; the core treats
them exactly like these.

## Frozen contracts vs. helpers
Frozen means a `defineContract` interface and its own types — they do not change once released, and a
change request goes to a human, never straight into the file. Concretely, this package's frozen
surface is: every contract listed above; `query`'s shared vocabulary (`Condition`, `Filter`,
`FindOptions`, `Page`); `links`'s `content@1` underpinning (`INTERNAL_REF`, `InternalRef`,
`LinkTarget`); `verifiedUser`'s, `knownDevice`'s, `transferContext`'s, `importGaps`'s, `detachedTranslations`'s, `keptFields`'s and `deliveredPaths`'s `Context` augmentations; `authn.steps`'s step-set declaration
(`AUTHN_STEPS`); `events.steps`'s step-set declaration and payload/status shapes
(`EVENT_DELIVERY_STEPS`, `EventIdentity`, `EventEnvelope`, `DeliveryStatus`, `DELIVERY_STATUS_SCHEMA`,
`RELAY_SCHEMA`, `RelayEntry`, `RelayReport`); and `stepSet`'s `StepSet` type, the shape of every
step-set declaration above, frozen with them though it declares no data of its own.

`surface.json` (in the repository, not published) pins that surface mechanically: for every top-level file of
`src` except `errors.ts` it holds a hash of the declarations the file emits without comments, and for every shared
suite a hash of the module it emits without comments, with the version since which the file is tracked (`addedIn`)
and the TypeScript version the hashes come from. `pnpm test` fails when a hash differs, naming the file and the
version it is frozen since; a change to a comment or to whitespace does not alter a hash.

A frozen contract file never changes in place, in no release: a different shape is a new contract file next to the
old one (`persistence2.ts` for `persistence@2`), and a request to change a frozen contract goes to the owner. A major
release may remove the old file: 7.0 removes `persistence.ts` and ships `persistence2.ts` in its place.
`pnpm contracts:freeze` therefore refuses a changed released declaration file. What it records:

- A file new to the surface is recorded as `Unreleased` and may be rehashed until the release.
- A released file that is removed, which only a major release does, is recorded as `changedIn: "Unreleased"`.
- A released shared suite that changed is recorded the same way, since a suite tightens a contract's meaning only in
  a major release. `pnpm contracts:freeze --unchanged "<why the meaning is the same>"` records a restructuring that
  asserts the same instead, keeps the reason in the entry until the release and needs no `### Breaking` entry.

`pnpm test` requires, for every `changedIn: "Unreleased"` entry, a `### Breaking` entry under `## Unreleased` in
`CHANGELOG.md` that names the contract. After a version bump, `pnpm contracts:freeze --release` replaces every
`Unreleased` marker with the version.

A TypeScript update can print the same declarations differently. When the recorded compiler version differs from the
installed one and a hash is off, `pnpm contracts:freeze --toolchain` rehashes every entry and the recorded version
without touching a marker; it refuses to run when the versions match or when files were added or removed, so run it
on its own, before any other change to the contracts.

Everything under `@michaelthielemann/kestrel-contracts/helpers/<name>` is a runtime helper, not a
contract: it may gain new exports within a major (additive only), but never breaks one. The helpers
are `helpers/stepSet` (`defineStepSet`, `stepSets` — the builder functions behind a step set, as
opposed to the frozen `StepSet` type they return), `helpers/steps` (`STEP_SETS`, the declared step
sets a reader consults for the portability marking), `helpers/events.envelope` (`eventEnvelope`,
`eventOrigin`, `failedRunData`, `failedRunLine`, `parseEmitSpec`, `withEventIdentity`, `relaySummary`, `mergeRelayReport` — runtime logic built on the
frozen shapes in `events.steps`),
`helpers/fixed-word` (`fixedWord` — keeps a `code` or a `details.reason` only when it is shaped like one, for a
record that stores it),
`helpers/events.recovery` (`announceRecoveries`, `pendingRecoveryEvent`, `dropRecoveryEvents`, `RECOVERY_EVENT_FIELDS` — the event a
lockout recovery raises), `helpers/persistence.owned` (`ownedPersistence`),
`helpers/content-locale` (`satisfiesFilter`, `publishedLocale`, `narrowListTranslations`, `localeColumnKey`, `localizedColumn`),
`helpers/html-allowlist` (`HTML_ALLOWED_TAGS`, `HTML_ALLOWED_ATTRIBUTES`, `HTML_ALLOWED_SCHEMES`, `HTML_IMG_SCHEMES`,
`HTML_ID_PATTERN`, `isAllowedHtmlUrl`, `normalizeHtmlAttributes`),
`helpers/session` (`SESSION_COOKIE`, `SECURE_SESSION_COOKIE`, `sessionCookieName`, `requestToken`, `sessionCookie`,
`clearedSessionCookie`, `crossOriginRefusal`, `sessionSteps`, `sessionStepDescriptions`, `BACKGROUND_HEADER`,
`isBackgroundRequest`, `ACCOUNT_HEADER`, `accountHeaderValue`, `OTHER_ACCOUNT_REASON`),
`helpers/session-headers` (`BACKGROUND_HEADER`, `ACCOUNT_HEADER`, `accountHeaderValue`, `OTHER_ACCOUNT_REASON`),
`helpers/transfer` (`GENERATED_ID`, `isGeneratedId` — the lower-case UUID form every module generates its ids in,
the only form a step that takes an id from outside accepts — and `actorSteps`, `actorStepDescriptions`,
the `authn.identifyActor` step an authn module builds on its own user lookup),
`helpers/recipient` (`recipientSteps`, `recipientStepDescriptions`, `RecipientRefusal` — the `authn.checkRecipient` step
an authn module builds on the same lookup and on its optional `authz@1` provider: it ends an event run that would notify
an account that is gone, deactivated or without a permission),
`helpers/password` (`hashPassword`, `hashPasswordAsync`, `checkPasswordHash`, `malformedHashError`, `deriveKey`,
`verifyParsedPassword`, `verifyPassword`, `verifyPasswordAsync`, `weakerThan`, `SCRYPT_PARAMS`, `SCRYPT2_PARAMS`,
`MAX_SCRYPT_MEMORY`),
`helpers/content-schema` (`documentSchema`, `fieldSchema`, `contentFieldDefinition` — a content field given as `"text"` or as
`{ type, … }` in its object form, `SLUG_MAX_LENGTH` — the most characters of a `slug` value, `isTextField`, `decisiveFields` — the localized fields that
decide whether a document exists in a language as long as nothing was saved in it, `keptEmptyTexts` — the texts whose empty value is kept instead of becoming
`null`, those of a language other than the default one and those of the fields a condition reads, the fourth argument), `helpers/user-names` (`canonicalName`, `foldName`, `foldedNameClashes`,
`storedNames` — an account name trimmed and in Unicode NFC, the same also in lower case, the groups of accounts whose
names fold alike, and the names an account of a configured name can be stored under), `helpers/guards` (`isRecord` — a plain object, never an array or `null` — and
`deepEqual`, structural equality of JSON-like values only: a `Date` or `Map` compares as a plain record; its third argument
may call two different values alike, as `areBothEmptyText` does for `""` and `null`). `core`,
`openapi`, `cli`, `upgrade` and `images-default/framing` keep their own `isRecord`: the first four cannot or must not
depend on this package at runtime (`upgrade` has to run against a project still on an older `contracts`), and
`framing` is a dependency-free browser subpath. `helpers/step-argument` (`parseStepArgument` — splits a
factory step's argument `target?key=value` into `target`, the converted `fixed` values the content and site steps
filter on, and the `raw` strings; a key given twice keeps its last entry), `helpers/json-schema` (`resolveSchema`,
`isSchemaNode`, `jsonTypeOf`, `declaresType`, `typeTag` — what a single node of a JSON Schema says), `helpers/schema-walk`
(`schemaWalk`, `WALK_KEYWORDS`, `unreadMarksText` — which schemas judge each string of a value, also of a stored one that no
longer fits, which members tell the branches of a union apart and which keywords decide it, for the sanitizer and the empty
texts of `validate-jsonschema` and the index of `references-default`, and the marks that stand where neither looks; and which parts of a
stored value its schema does not declare any more, a block whose `type` is gone or a member no schema for its place knows
(`undeclared`), with the value without them, for giving it out (`withoutUndeclared`) or for a check that has to name places
of the stored value (`declaredRest`); a value that only breaks an `enum` or a bound is
declared), `helpers/schema-marks` (`HTML_MARK`,
`REFERENCE_MARKS`, `FILLED_MARKS` — the keywords such a walk looks for and what follows where one is not read), `helpers/links` (`collectInternalRefs`),
`helpers/deleteRefusals` (`DeleteRefusal`, `DELETE_REFUSAL_SCHEMA`, `DELETE_REFUSAL_IDS`, `BREAK_REFERENCES`,
`BREAK_ADDRESSES`, `REFERENCED`, `ADDRESSES_LOST`, `consentCount`, `consentSchema`, `TranslationRefusals`,
`TRANSLATION_REFUSALS_SCHEMA`, `translationOf`, `deletePipelineSteps`, `missingTranslationAnswers`,
`unstartedTranslationAnswers` — the shape of a referrer answer's `refusals` and `translation`, the lookup of which
steps a delete pipeline runs, the query parameters by which a delete agrees to what it leaves behind, and the warnings for an answer that is not wired completely),
`helpers/storage-reason` (`storageReasonOf`, `storageFailure`, `storageErrorText`, `wroteNothing`, `STORAGE_REASONS`,
`StorageReason` — the cause of a file system, S3 or SQLite error as one of fourteen words, the failure a store answers for
it, its message with the cause where Node has no name for the error, and whether a failed write left nothing behind for
certain), `helpers/directory` (`createDirectory`, `createDirectorySync` — a folder with every missing one above it, where
an error names the cause that `mkdir` with `recursive` reports as a missing folder),
`helpers/entry-failure` (`createEntryLoop`, `countWrites`, `causedOutsideEntry` — a loop over entries that goes on past one
entry the store refuses and halts at its place when the store refuses every entry),
`helpers/jobs.steps` (`moveJob`, `advanceInSteps`, `stepOf`, `WAITS`, `RESTS`), `helpers/jobs.advancing`
(`createAdvancing`, `failureLine`), `helpers/jobs.hold` (`whileHeld`), `helpers/jobs.entries` (`createEntryRuns`,
`isSuperseded`) and `helpers/jobs.pipelines` (`stepNameOf`, `stepTargetOf`, `mapSteps`, `moduleOfSteps`,
`requestBoundSteps`, `manifestPipelines`, `compareWithBooted`, `IDENTIFYING_STEPS`) — the parts of a module that works
through the entries of stored jobs, each entry in a run of its own: one pass over the jobs at a time, a job held
by one process, an entry raised, claimed, ended and released, and pipelines derived from booted ones and compared with
what the server boots. They write through `persistence@2` and know the collections only by the names they are given; the
module says how many jobs a pass takes in turn and whether it reaches the others too, which entries count as lost, whether
a refused one starts again, and what an entry's change writes besides, such as a time —,
`helpers/content-writes` (`isContentWrite`, `contentChangeOf`, `missingWriteCompanions`, `splitWriteCompanions` — which steps of a booted
manifest change a document, and the pipelines that lack a module's companion step for it or run it in no common atomic group),
`helpers/identifiers` (`correctName`, `correctRedirectAddress`, `correctFolder`, `CORRECTION_CHANGES` — a user or role name, a
redirect address and a folder name in the form they are stored in, with what was changed),
`helpers/corrections` (`noteCorrections`, `withCorrections`, `pointerTo`, `keysOf`, `NOTES_CORRECTIONS`, `CORRECTED_OUTPUT`,
`correctedOutput`, `withoutCorrections`, `boundedPointer`, `Place`, `PATH_LIMIT`, `WRITTEN_LIMIT`, `CORRECTIONS_LIMIT`, `firstInBody`, `unmergedCorrections` — how a write says in `_corrected` which
values it corrected, and the pipelines that do not say it), `helpers/kept-fields` (`isKept`, `refusedSentFields`,
`heldFields`, `withoutKept`, `keptFailure`, `refusedKept`, `withoutKeptCorrections`, `partedGaps`, `KEPT_REASONS` — how a step that
writes an entry leaves the fields named by `keptFields` on the context as they are, and names none in an answer),
`helpers/corrections.texts` (`correctText`, `correctTexts`, `storableTexts`, `correctSentTexts` — a text somebody typed,
alone, in a value of any depth or in the body of a request, without the two characters no text column holds),
`helpers/markup` (`tallyMarkup`, `cutOffElement`, `markupLoss`, `mergedMarkupLoss`, `MARKUP_LIMIT`, `MARKUP_NAME_LENGTH` — what a
sanitizer took out of a text, by the names of the elements and attributes and their number; `nestingGuard`, `cleaningGuard`,
`countFormatting`, `MARKUP_DEPTH_LIMIT`, `MARKUP_FRAME_LIMIT`, `MARKUP_FORMATTING_LIMIT`, `MarkupRefused`, `markupFailure`, `MARKUP_REASONS`, `MARKUP_FIXES`, `unjudgedFailure` — how deep elements may nest, how much may stand in `<iframe>` elements, and around how many blocks formatting may stay open, before reading a text is stopped),
`helpers/text-characters` (`controlCharactersIn`, `withoutControlCharacters`, `unstorableCharactersIn`,
`withoutUnstorableCharacters`, `maskUnstorableCharacters`, `removedCharacters`, `REMOVED_LIMIT` — the control characters of a
text and the two among them no text column holds, with their positions),
`helpers/persistence.masked` (`maskedPersistence` — the store of a module that writes what a machine made, such as a path or
the text of an error: the two characters are written in visible form, as `\u0000`),
`helpers/live-when` (`isScalar`, `isStatable`, `stated`, `requirement` — a `liveWhen` condition compared with the value
one step argument names),
`helpers/private-file` (`createPrivateDirectory`, `createPrivateFile`, `recreatePrivateFile`, `shareWithGroup`, `discardFile`,
`copyPrivateFile`, `databaseFilePath`, `createDatabaseFile` — files and folders created for their owner only, and for the
group too where the folder around them lets it write),
`helpers/background-work` (`createPacer`, `runPaced`, `runAtOnce`, `eachEntryPage`, `eachRowPage`, `createEntryTurns`, `dropRowsOfMissing`,
`createBesideWork`, `progressText`, `RETRY_AFTER_SECONDS`, `Building`, `Pace` — a walk over every entry beside the server: it gives
requests their turn every 10 ms, reads all entries or those of a `filter` page by page in `id` order, lets a save win over what
it read earlier, goes on after a start that waited one second, and is tried again after a failure),
`helpers/entry-rows` (`replaceRows`, `isShared`, `EntryRows`, `Store`, `Written` — replaces the rows of one entry in an index
derived from the content, also while another process on the same store writes the rows of that entry),
`helpers/wal-database` (`openWalDatabase` — opens an SQLite file in WAL mode and waits for another process that holds it;
after that time it throws `database-locked`),
`helpers/paging` (`eachPage` — visits the rows of a collection page by page in `id` order, with an optional
first `id` and an early end when the visitor answers `"stop"`; a page's error and the visitor's come back unchanged),
`helpers/mediaType` (`parseMediaType`, `mediaTypeEssence`, `canonicalMediaType`, `publicFormOf`,
`mediaTypeMatches`, `mediaTypeAllowed`, `isMediaTypePattern`, `sniffMediaType`, `verifiedMediaType`, `contentMatchesMediaType`,
`EXTENSION_BY_TYPE`, `NEUTRAL_TYPE`, `NEUTRAL_EXTENSION`),
`helpers/completeness` (`isEmptyValue`, `isEmptyMember`, `documentGaps`, `incompleteIn`, `incompleteCause`, `incompleteHint`, `GAP_LIMIT`,
`GapRules`, `LocaleGaps`, `Incomplete` — the empty required places of a document, with no runtime imports),
`helpers/empty-text-conditions` (`tellsEmptyTextFromNull` — whether a condition answers differently for `""` than for `null`,
`alikeForEmptyAndNull` — how to state it so that it does not,
`emptyTextConditions` — the text fields a declared condition reads that way, `conditionsOfManifest` — where a booted instance
declares them),
`helpers/value-rules` (`VALUE_RULES`, `ValueRuleName`, `PatternRule`, `ValueRule`, `ValueKind`, `PatternMatcher`,
`brokenValueRules`, `valueRuleSentence`, `patternRuleSentence`, `valueRuleOfSentence` — the rules on a string value),
`helpers/field-bounds` (`textLength`, `withinDecimals`, `isDecimals`, `MAX_DECIMALS`, `decimalsSentence`,
`decimalsOfSentence` — the length of a text and the decimal places of a number, with no runtime imports),
`helpers/length-limits` (`LENGTH_LIMITS`, `SIGN_IN_NAME_MAX_LENGTH`, `MAX_LENGTH_KEYWORD`, `textOfAtMost`, `isLongerThan`,
`fileNameOf`, `tooLongSentence`, `tooLong` — the greatest length of each kind of value and the refusal of a longer one),
`helpers/blocks` (`HIDDEN_BLOCK_KEY`, `HIDDEN_BLOCK_SCHEMA`, `isHiddenBlock`, `omitHiddenBlocks`, `omitHiddenBlocksIn`, `countHiddenBlocks`, `hiddenBlockCounts`, `blockFieldProblem`, `OMIT_HIDDEN_BLOCKS_STEP`, `hiddenBlockArgument` —
the rule for block-tree nodes marked `hidden: true`, with no runtime imports),
`helpers/persistence` (`fieldDefinition`), `helpers/renderer` (`renderFailed`),
`helpers/migrations` (`migrationFailed`) and `helpers/shape-migrations` (`runShapeMigrations`,
`guardStorage`, `refusalOf`, `blobOpsOf`, `blobSha256`, `answerOf`, `orderStorages`,
`orderMigrations`, `compareVersions`, `readStorageVersions`, `storageVersionOf`, `sha256Of`,
`storageMigrationFailed`, `STORAGE_VERSIONS`, `STORAGE_VERSIONS_SCHEMA`, `OFFLINE_COMMAND`,
`UPDATE_COMMAND`).

`errors` re-exports `@michaelthielemann/kestrel/errors` and `@michaelthielemann/kestrel/result` and
stays at its top-level path. `testing/*` (`fakePersistence`, `fakeAuthn`, `fakeMedia`, `fakeBlobstore`, `fakeWorkflow`, `result`) are
test doubles and assertion helpers for the contract suites, `testing/valueRuleCases` is a table of cases and
`testing/inputFields` compares input fields, `testing/storeFaults` and `testing/failureWalk` make the calls of an operation fail one by one — none of them frozen or a `helpers/*` runtime helper.
