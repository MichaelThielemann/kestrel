# authz/roles
`authz@1` and `rights@1` with roles from config: `roles: { admin: ["*"], editor: ["pages.*"] }`. The identity's
roles come from `identity.claims[roleClaim]` (default `roles`, string or string[]), set by the
authn module. Permissions are dotted names; `x.*` grants everything below `x`.
`anonymous: ["pages.read"]` lists what a request without identity may do, and every signed-in
caller may do it too, whatever its roles: `can` answers true when the roles or `anonymous` grant the
permission. `anonymous` takes only read permissions (`pages.read`, `settings.read`, `media.read`);
a wildcard (`*`, `pages.*`) or a permission such as `pages.write` or `media.list` stops boot with
the offending entry named, because a visitor with no account must never gain more than a read.

**Role names.** An account stores a role name without control characters, in Unicode NFC and without white space at the
edges. A name in `roles` that is written differently counts in that form, in `fields` and in `authz.listRoles` too, and the
boot warns with `role-name-corrected`; an account that holds the name as written keeps its permissions. Two names that
become one, a name nothing is left of and a name of more than 200 characters stay as they are written: no account can be
given such a role, and the boot warns with `role-name-unusable`. `authz.validateRoles` compares the corrected names and lists an unknown one as it was sent.

**A role that manages users.** The permission that guards the user pipelines (`users.manage` in `examples/minimal`)
opens them; which accounts its holder may change depends on what the role grants besides. This module provides
`rights@1`, and `authn-multi` and `mfa-totp` ask it before they change an account: nobody changes an account that has
a permission or sees a field they do not, and nobody gives a role, to their own account included, that grants more
than they have. A wildcard counts as it is written, so `pages.*` is covered by `pages.*` and `*`, not by a list of
the permissions below it. A field grant of the caller counts for every resource a pipeline of the other account cuts
or keeps fields of. The rights of `anonymous` everybody has. A role the config does not declare grants its holder nothing, and nobody knows
what it granted before or will grant again, for example while it is being renamed: only a caller with `*` changes an account that holds one, or gives it.

To build a role that looks after accounts, give it the permission of the user pipelines and everything the roles of
those accounts grant:

```ts
roles: {
  admin: ["*"],
  editor: ["pages.*", "media.*"],
  editorManager: ["users.manage", "pages.*", "media.*"], // looks after editors and other editorManagers
  accountClerk: ["users.manage"], // looks after accounts without further rights only
},
```

`authz.listRoles` names the roles the caller may give in `result.grantableRoles`. Somebody has to be able to give
every declared role: keep an account with all of them, in practice one with `*`. The rule compares the rights at the
time of the change. Whoever sets a password knows it, so an account whose password was set by somebody else and
which gets more rights later should change its password first.

**Accounts without a role.** A signed-in account none of whose roles the config defines may sign out
and read its own identity, and is otherwise served like an anonymous visitor: on a public pipeline
(`authn.identifyUser`) it gets what `anonymous` grants, and a pipeline that needs a signed-in caller
refuses it. Step: `authz.requireRole` – `UNAUTHENTICATED` without an identity, `FORBIDDEN` for an
account without a configured role. At `attach()` boot fails for every pipeline in which a step other
than an `authz.*` one declares `security: "required"` (such as `authn.requireUser`) and no
`authz.requireRole` follows it before the first step outside `authn.*`, `authz.*` and `ratelimit.*`,
unless `rolelessPipelines` names it (default `["me", "logout"]`).
`kestrel upgrade`'s `pipelines/require-role` inserts the step.

`authz.requireRole` refuses only an account without a configured role: every account that has one
passes it. A pipeline that needs a signed-in caller therefore also needs an `authz.require:<permission>`
step for what it does. At `attach()` this module reports a boot warning (`module-warning`, check
`missing-permission`, in `kestrel.warnings`) for every pipeline an HTTP trigger runs that has a step
other than an `authz.*` one declaring `security: "required"` and no `authz.require` step. Pipelines
every signed-in account may run, such as changing one's own password, go into
`permissionlessPipelines` (default `["me", "logout"]`; a project that sets it lists those two as
well). The pipeline boots either way. `missingPermissionWarnings` in `./impl` exposes the same rule.

**Write pipelines without sign-in.** At `attach()` boot fails (`attach-failed`) for every pipeline an HTTP
trigger runs, whatever its method, in which a caller without an identity reaches a step that writes: a step whose
`effect` (`StepDescription`) is `write`, or that declares no `effect`, with no step before it that declares
`security: "required"` (other than an `authz.*` one) or runs `authz.require` with a permission `anonymous` lacks.
A leading run of `ratelimit.check` steps does not count as a write, so `ratelimit.check:<bucket>` may come before
`authn.requireUser`. A gate after the writing step does not count, and `authz.fields` is no gate: it only cuts the answer. A pipeline
that only reads passes, whatever its method. Such a pipeline either runs `authn.requireUser` and `authz.requireRole`
before the step that changes data, or `publicWrites` names it (default `[]`): the list of pipelines that are meant
to let a caller without an identity change state, such as a login or setting up a second factor. A pipeline in
`publicWrites` needs a rate limit, in the application or in front of the server. While a module registers
`ratelimit.check` (such as `ratelimit-memory`), boot fails (`attach-failed`) for a pipeline in `publicWrites` that
does not run it before its first step outside `ratelimit.*`: put `ratelimit.check:<bucket>` first, or name the
pipeline in `unlimitedPublicWrites` (default `[]`) when something in front of the server, such as a proxy, limits
it. Without such a module nothing is reported for it. `publicWriteProblems`, `anonymousWrite`,
`publicWriteRateLimitProblems`, `leadingRateLimitChecks` and `rateLimitedUpFront` in `./impl` expose the same rules, and `kestrel upgrade`'s
`pipelines/public-write` lists them.

**Exception lists.** An entry of `publicWrites`, `rolelessPipelines`, `permissionlessPipelines` or
`unlimitedPublicWrites` that names no booted pipeline, such as a misspelt name, and an entry of
`unlimitedPublicWrites` that `publicWrites` does not name, is a boot warning (check `unknown-pipeline`); the
default entries `me` and `logout` are left out. `unknownPipelineWarnings` in `./impl` exposes the rule.
Step: `authz.require:<permission>` – passes without identity if `anonymous` grants it, else
`UNAUTHENTICATED`; `FORBIDDEN` when neither the identity's roles nor `anonymous` grant the permission.
Step: `authz.describePipelineAccess` – writes `result.pipelineAccess`: for every booted pipeline,
`granted` when the caller passes all of its `authz.require:<perm>` steps, `denied` when it fails
one, `unknown` when it has none (another step may still refuse the call). Without an identity the
`anonymous` grants decide, exactly as in `authz.require`. A client can hide what it may not run
without a copy of the role table.
The answer names every booted pipeline and shows what an anonymous caller may run, so the step
belongs behind `authn.requireUser`; do not put it in a route an anonymous caller can reach.
Step: `authz.listRoles` – writes `result.roles`, the configured role names in config order, and
`result.grantableRoles`, those of them the caller may give to an account (see "A role that manages users"). It does
not check a permission itself; gate it with `authz.require:<perm>` ahead of it (`examples/minimal`
requires `users.manage`) so that only a caller who may manage users learns the role table.
A role name a caller was never meant to have (`constructor`, `toString`, `valueOf`,
`hasOwnProperty`, `__proto__`, …) never resolves to an inherited `Object.prototype` value: role
lookups go through a `Map`, not a plain object index.
`authz.describePipelineAccess` needs an attached, booted instance (`kestrel.describe()` from the
`attach` hook); a `testing/runPipeline` unit test that does not boot gets a wiring error from it –
see `module.test.ts` for the `boot()` pattern.

At `attach()`, this module also checks every step across every booted pipeline that declares
`anonymous: "required"` (`StepDescription`) — its output is published where no access check applies,
so every pipeline that runs it must actually let an anonymous caller through. Boot fails, naming the
pipeline, the step and either the permission anonymous callers lack, the authn step (other than
`authz.require` itself) that requires a signed-in caller, or the missing `authz.require` step: a
pipeline running such a step without any `authz.require` fails boot too, since it would publish
whatever `anonymous` grants. This is a check by this module only: `authz@1` carries no anonymous
verdict, so a different `authz@1` provider has to perform the same check itself, or the flag goes
unchecked under it.
Field grants: `anonymousFields: { media: ["id", "path", "variants[].path"] }` says which members of
an answer a caller without an identity keeps, per resource; `fields: { reviewer: { media: ["folder"]
} }` does the same per role (a role `fields` names must be defined in `roles`). Step:
`authz.fields:<resource>?shape=<item|list|array|file>`, last in a pipeline (only steps that write nothing may follow it), cuts `result` to the
caller's set: without an identity, or with one that holds no configured role, the anonymous grant
(403 `FORBIDDEN` when there is none) — such a caller never sees everything; otherwise everything when
one of its configured roles has no grant for the resource, else the union of its roles' grants and
the anonymous one. `shape` says where the items are, and the step's parameter decides it: `item` is
the whole answer (also one with an `items` member), `list` every element of `items` in
`{ items, total }` (`total` stays, every other envelope member goes), `array` every element, `file` a
binary answer whose bytes, type and name stay and whose response headers are cut to the granted
`headers.<name>` (case-insensitive). A path is relative to
one item: `title` keeps the member whole, `provenance.origin` keeps `provenance` holding only
`origin`, `variants[].path` keeps the array `variants` whose elements hold only `path`; a whole grant
wins over a sub-path of the same member, and a map or a free-form value is granted whole. A value
that is not an object (`null`, a string) is kept as it is. The step declares `narrows` with one
answer per audience (`anonymous`, `role:<name>`), so `kestrel openapi` documents each. The cut answer is frozen,
so a step after the cut, and an in-process caller of `kestrel.run`, can read it but not change it. Its arrays and
plain objects are copies, so the provider's own objects stay changeable; the bytes of a file answer are made
non-extensible, and other objects (class instances, `Date`, `Map`) stay unfrozen and shared.

With `?shape=list` the step also checks the request's `sort` (`field` or `-field`; a repeated
parameter is checked value by value). A caller whose answer is cut may sort only by a member its grant
names whole, or by `id`, `createdAt` and `updatedAt`; any other name answers 400 `VALIDATION`, so the
order of a list never shows what the grant withholds. A caller whose roles have no grant for the
resource sorts by anything.

The same holds for a search: a listing step that searched fields beyond the name leaves their names in
`searchedFields` on the context (`media.list` does for `texts=true`), and `authz.fields` with
`?shape=list` answers 400 `VALIDATION` to a caller whose grant does not name every one of them whole,
because a hit would show what the grant withholds. `media.list` with `folder=` or `type=` leaves `folder` or `contentType`
there, and `content.list` with `filter=` leaves the fields a request
filtered on there too, so a filter by a field the grant withholds is refused the same way. The refusal carries
`details.reason` `unreadable-field` and the `details.field`, for a sort as for a search or filter. The step knows no resource
or field name; it only compares the names with the grant.

**A field grant holds for writing too.** A caller whose answers are cut may change only the fields its grant names
whole, and every other field of the entry stays as it is. Two steps do that in every pipeline that writes an entry:

```ts
steps: ["authn.requireUser", "authz.require:pages.write", "authz.keepFields:pages", "content.set:pages", "authz.fields:pages?shape=item"]
```

`authz.keepFields:<resource>` stands behind the permission check and in front of every step that handles the entry. It
puts the names of the fields the caller may change into `keptFields` on the context, and sets nothing for a caller that
sees everything; a caller with neither a configured role nor an anonymous grant gets 403 `FORBIDDEN`. A grant of a part,
such as `provenance.origin`, does not make the field changeable. The steps that write entries honour `keptFields`:

| The caller | What happens |
|---|---|
| does not send a field it does not see | the field keeps its stored value; a required field is judged by that value |
| sends one, `null` included | 400 `VALIDATION`, `details.reason` `kept-field`, with the names that were sent in `details.fields`; nothing is written. A value of the wrong type is refused by the schema of the step before that |
| creates an entry of a type with a required field it does not see | 400 with `kept-required`; the answer names no field, the log does |
| makes or saves a live entry whose hidden required field is empty | the same refusal |
| runs a check that refuses the stored value of a field it does not see | 400 with `kept-invalid`; the answer names no field, the log does |
| applies a working copy or restores a translation that would delete content the site no longer declares in a field it does not see | 400 with `kept-undeclared`, also with `dropUndeclared`; the answer names no field and no number, the log names the field |
| restores a version | the fields it does not see keep the value of today, and `restore.notice` says so with the same words in every restore by such a caller, whether or not a value differs |
| applies a working copy | the copy goes into the entry whole, and `_appliedCopy.notice` says so with the same words every time |
| brings an entry back from the trash | the entry comes back whole |
| runs, plans or takes back a workflow transition | the state field has to be in the grant, otherwise 400 with `kept-field` |

`media.update`, `media.upload`, `media.uploadWithId`, `media.replace`, `images.setFraming`, `authn.createUser` and
`authn.updateUser` refuse a field the caller does not see in the same way, behind `authz.keepFields:<resource>` with the word
the pipelines give to `authz.fields` for media items or accounts.

`authz.fields` ends every pipeline that answers the written entry, behind the steps that write, also where a read such as
`content.get` stands between the write and the answer. A grant that names only
content fields also cuts what the write says about itself, so name `_corrected`, `_incomplete`, `_unoffered`, `_undeclared`, `restore`,
`_appliedCopy` and `updatedAt` in it where the client reads them. `examples/minimal/keptFields.test.ts` shows each kind of pipeline.

The boot refuses a pipeline that lacks one of the two steps when a role with a field grant for the type holds every
permission the pipeline asks for. It warns (`restricted-write`) where that is not certain: only several such roles
together hold the permissions, or the grant names the resource by another word than the type. The two steps may name a
resource of their own, such as `authz.fields:pageCard?shape=item`, when every such role has a grant for it; from a role
without one they keep nothing. The boot also warns when the answer to a restore or to an applied working copy does not
tell such a role what became of the other fields, because the step `revisions.reportRestore` or `revisions.reportCopy`
is missing or the grant leaves `restore` or `_appliedCopy` out. It warns once for a role that may write entries, or
sees a text of files it may write, and whose grant leaves out the `updatedAt` its pipelines ask back as
`expectedUpdatedAt`: each such write answers 400, because the role never reads the value it has to send. Add `updatedAt`
to the grant. A pipeline that only events or a schedule start needs
`authz.keepFields` alone, and only when a step in it sets an identity. A project without `fields` needs neither step.

**Reading.** `authz.fields` cuts an answer that is the entry itself, a list of entries, a media item or an account. A step
that shows an entry in a form of its own needs `authz.keepFields` in front of it instead, and leaves out itself what the
caller does not see:

| Step | What a caller that sees the entry in part receives |
|---|---|
| `revisions.read`, `revisions.readCopy`, `content.listTrash` | the version, the working copy with what it began from, or the deleted entry without those fields, and without `bytes`, the size of the whole |
| `revisions.list`, `revisions.label` | the versions without `bytes`, with `status: null` and `live: false` when it does not see the state field |
| `revisions.saveCopy` | the working copy without those fields and without `bytes`; a copy that is too large is refused without its size |
| `workflow.status` | a transition blocked by a field it does not see says so without naming it; without the state field no state, transition or plan |
| `workflow.history` | an empty page when it does not see the state field |
| `site.readTree`, `site.previewPath` | ids in place of labels it does not see, no address made of a slug or a parent it does not see, and no live state when it does not see the field that decides it |
| `media.upload`, `media.uploadWithId`, `media.replace` | the item without those members where the file was there already and the run ends before `authz.fields` |
| `transfer.appendExport` | no file: the export fails with the reason `withheld-fields` |

The answers of `revisions.read`, `readCopy` and `list`, `content.listTrash`, `workflow.status` and `history` and
`site.previewPath` then carry `notice: { code: "withheld-fields", message }`, the same words whatever is stored.
`examples/minimal/keptReads.test.ts` shows each step.

The boot refuses a pipeline that answers an entry, a media item or an account without the step it needs, by the same rule
as for writing. It warns (`restricted-read`) where that is not certain and where a step shows only a state, a title, an
address or the crops of a picture (`images.generate`, `images.refresh`), which the grant may name.

Some steps show more than a grant allows and no other step cuts them. Where such a role reaches one, the finding is a note
(`note: true`): `kestrel check` prints it and does not fail on it, also not with `--fail-on warning`. `links.report`,
`insights.readStats` and `events.listDead` can repeat a value the role does not see, so theirs is a warning, on which
`--fail-on warning` does fail. To keep the content of
the second column from the role, give the permission of the pipeline only to roles without a field grant for a content type:

| Step | What it shows |
|---|---|
| `links.report`, `references.report`, `references.referrers`, `references.referrersMany` | the names of the fields of entries of every type, with the addresses or entries they refer to |
| `references.guard` | the same names in the refusal of a delete |
| `insights.readStats`, `events.listDead` | the messages of failed runs, which can quote a value |
| `delivery.readStatus`, `delivery.readTypeStatus`, `delivery.servedPaths` | addresses of entries and whether they are live |
| `site.applyRebuild` | the addresses entries of every type would have after a rebuild |

What the steps do not cover: the name of a file, which stands in its public address and which `media.list` with `q=` and
`media.restore` show; the name of the field in a 500 with `value-too-deep` from `site.resolveLinks` and
`site.omitHiddenBlocks`, whose value cannot be read by anyone; a step of your own that writes through the `persistence`
provider; and code that calls the provider itself, such as a migration.

At `attach()` boot fails, one line per problem, when a step that writes anything runs after `authz.fields`; when the
declared output does not fit the shape parameter (`item` fits any object, `list` an object whose
`items` is an array of objects, `array` an array of objects, `file` a pipeline with a `binary`
step; every branch of a union must fit); when `?shape=item` cuts an answer that reads as a list (an
object whose `items` is an array of objects) and the object declares no member besides `items` and
`total`, or a grant names a path only its elements declare — the step would keep whole elements the
grant meant to cut, so boot asks for `?shape=list`; when a pipeline an anonymous caller reaches does
not end with the step (an HTTP trigger, no step besides `authz.require` declaring `security: "required"`, every `authz.require` permission in
`anonymous`, a step writing `result`, and no step up to that one writing `identity` unconditionally,
which exempts a login); when such a pipeline's resource has no anonymous grant; when an answer a step
before the cut ends the run with (`terminalOutput`) is open or carries a member the anonymous grant
or a role's grant (joined with the anonymous one) does not name, in every pipeline ending with the
step; when a grant names a path no pipeline ending with `authz.fields:<resource>` declares
(with the way to write it, e.g. `"variants" is a list, write "variants[].path"`; a file grant names
only `headers.<name>`); and when a grant's resource is cut by no pipeline. `anonymousPipelines`,
`fieldSet`, `answersOf` and `fieldGrantProblems` in `./impl` expose the same rules.

Not included: ownership/resource checks (the `resource` argument is ignored), roles stored in a database.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-authz-roles` – module `authz/roles`: provides `authz@1`, `rights@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `roles` | record | yes | – |
| `roleClaim` | string | no | `"roles"` |
| `anonymous` | array | no | `[]` |
| `anonymousFields` | record | no | `{}` |
| `fields` | record | no | `{}` |
| `rolelessPipelines` | array | no | `["me","logout"]` |
| `publicWrites` | array | no | `[]` |
| `permissionlessPipelines` | array | no | `["me","logout"]` |
| `unlimitedPublicWrites` | array | no | `[]` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `authz.require:<arg>` | Requires permission <arg> | `identity?` | – | – | – | 401 not authenticated; 403 missing permission <arg> | – | no |
| `authz.requireRole` | Requires a signed-in caller holding at least one configured role; an account without one may only run the pipelines rolelessPipelines names | `identity?` | – | – | – | 401 not authenticated; 403 this account has no role | – | no |
| `authz.describePipelineAccess` | Per booted pipeline, whether the caller passes its authz.require steps | `identity?` | `result.pipelineAccess` | – | { pipelineAccess: object, … } | – | – | no |
| `authz.listRoles` | The configured role names, in config order, and in grantableRoles those whose rights the caller has all of, so that it may give them to an account | `identity?` | `result.roles`, `result.grantableRoles` | – | { roles: string[], grantableRoles: string[], … } | – | – | no |
| `authz.fields:<arg>` | Keep only the <arg> fields the caller may see: anonymousFields.<arg> without an identity or a configured role; otherwise everything when one of its roles has no field grant for <arg>, else the union of its roles' grants and the anonymous one | `identity?`, `result?` | `result?` | – | – | 403 no field grant on <arg> for a caller without an identity or a configured role | – | no |
| `authz.keepFields:<arg>` | Name the fields of <arg> the caller may change, those authz.fields:<arg> lets it read whole, so that the write behind this step leaves every other field as it is and refuses a request that sends one; a caller kept to no grant may change every field | `identity?` | `keptFields?` | – | – | 403 no field grant on <arg> for a caller without an identity or a configured role | – | no |
| `authz.validateRoles:<arg>` | Validate the role names at payload.<arg> against the configured roles, each in the form an account stores it in, so white space at its edges and control characters do not count; an absent value passes. authz.validateRoles:roles reads payload.roles, the shape authn.createUser and authn.updateUser accept | `payload.<arg>` | – | object | – | 400 the value is not an array of known role names | – | no |

Used by 111 of 150 pipelines in `examples/minimal`.

<!-- kestrel-docs:end -->

## Reasons

`AUTHZ_REASONS` lists the values that stand in `details.reason`. A value is never renamed, a minor release may add some,
and a client treats one it does not know as `unknown`. A `TRANSIENT` failure of the storage behind the module carries the
storage reason in `details.reason`, which is none of these.

| Reason | Situation |
|---|---|
| `unreadable-field` | a list is sorted, searched or filtered by a field the caller may not read |
| `unknown` | the failure names no reason of this list |
