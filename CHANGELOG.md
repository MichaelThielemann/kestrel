# Changelog

Every entry under `### Breaking` of the 6.0.0 section and later ends with `Upgrade rule:` and the ids of the rules
in the [rule reference](docs/upgrading.md#rule-reference) of `kestrel upgrade` that recognise the change, or with
`Upgrade rule: none, by hand` when no rule does and the entry itself describes what to change. The ids of the 7.0.0
section and later are checked against the rule reference.

## Unreleased

### Security

- `validate-jsonschema`: a value that breaks its schema in very many places stopped the server: the check took time with
  the square of the number of places, seconds for a value within the default `maxNodes` and minutes for one of a few
  MiB with a higher limit. Whoever may save such a field, or import it, could send one. The check now takes time with the
  size of the value, and accepts and refuses the same values. A long name in a value, which a schema with free keys
  allows, made the answer and the time grow further. A refusal lists at most 100 problems and 100 unknown properties,
  names those at the root of the value first, lists the empty required places under a long name in time, cuts long names in the middle and gives the number of problems in the
  message and as `details.problemsTotal`. A value could also stop the process, by using up its memory: 57 KB were enough where
  the schema asks 100 members of every entry of a list, or 15 branches of an `anyOf` refuse each, and 1 MiB with long names.
  A check now holds the first 20,000 problems and counts the rest, `gaps` holds the empty required places by the object
  that lacks them, and the paths to all values of one field may be 8,000,000 characters long together (more where
  `maxNodes` is raised). Affected: up to 6.1.0.
- `validate-jsonschema`: `validate.sanitize` cleans HTML at every place a schema marks with `format: "html"`. In 5.0.0 to
  6.1.0 it stored HTML as it was sent, a script or an event attribute included, where the mark stands in `allOf`,
  `prefixItems` or `patternProperties`, in a branch of `oneOf` or `anyOf` behind another branch for the same type, in a
  branch told by a `const` under `properties.type` when the value has no `type`, beside a union, or behind a `$ref` to
  `#`, to an `$anchor` or beside `properties`, and where it stands in `additionalProperties`, for a member with a name
  every object has, such as `constructor`. Whoever may write such a field could store a script that runs for everyone who
  opens a page that shows it. Projects with a schema of one of these forms are concerned. A place the sanitizer does not
  read, such as `then`, stops the start. `kestrel upgrade data` lists stored HTML that cleaning would change
  (`data/unclean-html`). See `docs/upgrading.md` § HTML and references in composed schemas.
- `validate-jsonschema`: a pipeline that stores a field with `format: "html"` in its schema and does not run
  `validate.sanitize` for it stored the HTML as it was sent, a script included, and neither the boot nor `kestrel check` said
  so. One that cleans and never runs `validate.check` did the same with HTML in a value of another shape, such as a list where
  the schema has a text. This holds for 5.0.0 to 6.1.0. Projects with such a pipeline are concerned; `kestrel upgrade check` names them
  (`validate/raw-html`), and `kestrel upgrade data` what they have stored (`data/unclean-html`). See `docs/upgrading.md`
  § Pipelines that store HTML without cleaning it.
- `sanitize-svg`: an SVG upload whose `<style>` element or `style` attribute holds more than 100,000 rules, declarations and
  comments is refused with 400 and `details.reason` `style-too-complex`. In 6.1.0 a file of 2 MiB made of opening braces kept the server
  busy for about 6 seconds and took up to 2 GB of memory, enough to end the process in a small container. Whoever may upload an
  SVG could do that.
- `sanitize-svg`: an SVG upload is refused with 413 and `details.reason` `copied-styles-too-large` when its class rules take more than
  `maxBytes` once they are copied to the elements. In 6.1.0 a file of 512 KiB grew to almost 300 MB that way, and the check of the size
  saw only the small file. Whoever may upload an SVG could use up the memory of the server.
- `validate-jsonschema`, `sanitize-svg`: a text in HTML and an SVG file with more than 512 elements inside each other are refused with
  400 and `details.reason` `markup-too-deep`. In 5.0.0 to 6.1.0 the time to read them grew with the square of the depth: 1 MiB of
  `<b>` in a field with `format: "html"` kept the server busy for about 20 seconds, 512 KiB of `<g>` in an SVG upload as long, and no
  other request was answered meanwhile. Whoever may write such a field or upload an SVG could stop the server that way. The
  refusal takes a few milliseconds. See `docs/api.md` § Nesting limit.
- `validate-jsonschema`: a field whose texts in HTML have more than 1,000 `<iframe>` elements and pieces of text directly in them is refused with
  400 and `details.reason` `frames-too-complex`. Cleaning takes such an element out and cleans each piece of text in it on its own;
  inside `<svg>` every `<` is one. In 5.0.0 to 6.1.0 1 MiB of them kept the server busy for about 7 seconds. `sanitize-svg` drops the text in
  an `<iframe>` of an SVG file, where 2 MiB took about 16 seconds.
- `validate-jsonschema`: a field whose texts in HTML have formatting, such as `<b>` or a link, open around so many blocks that a browser
  would build more than 20,000 elements for it is refused with 400 and `details.reason` `formatting-too-complex`. In 5.0.0 to 6.1.0
  whoever may write such a field could store 72 KiB that a browser turns into 4 million elements, which stopped the tab of each
  visitor of the page for about half a minute. See `docs/api.md` § Nesting limit.
- `core`, `h3`: a request path with many slashes no longer keeps the server busy. In 5.0.0 to 6.1.0 16,000 of them, about as many as Node
  takes in a request line, took 150 ms to match with the routes, and every client may send such a request.
- `core`: a URL with a password and no user name, such as `redis://:password@host`, is withheld as one with both is. In 5.6.0 to 6.1.0
  the manifest showed it, unless the name of the setting said that it is a secret, and the error of an invalid config could name it.
- `links-default`: a long run of punctuation in a stored text no longer keeps the server busy. In 5.0.0 to 6.1.0 64 KiB of dots behind
  an address took the link check about 4 seconds, and four times that at twice the length; whoever may write a text could store
  one. The same held in 6.0.0 to 6.1.0 for a host name with many dots.
- `sanitize-svg`: an upload of several SVG files lets other requests in between two files. Before, up to 10 MiB of them were read
  in one go.
- `delivery-static`: the search index and llms-full.txt read a page in the time its length takes, however deep its elements stand
  inside each other. In 5.0.0 to 6.1.0 256 KiB of paragraphs inside 500 `<div>` kept the server busy for several seconds at each
  export of llms-full.txt, and 64 KiB of them inside 240 lists for about 40 seconds. The module reads HTML and writes Markdown on
  its own; it depends on `htmlparser2`, which `sanitize-html` brings along anyway, and no longer on `turndown`.
- `delivery-static`: llms-full.txt lists a page without its text when its lists, quotes or formatted texts nest so deep that the
  indents of its Markdown would have more than 1,000,000 characters. A sentence in the file says so in place of the text, each export
  logs a warning with the page, the cause and the fix, and `withoutText` in `exports.llmsFull` of `delivery.readStaleStatus` and in
  `delivery.readTypeStatus` counts and names these pages. The characters are counted and nothing is timed, so the same content
  gives the same file. Sites with `llms.full: true` are concerned.
- `delivery-static`: the Markdown in llms-full.txt changes in these places only. An element that is left out, such as a `<button>`,
  leaves no second space and no empty list item. Code in a line holds its text alone; markup inside it stood there as `**` and
  `[…](…)`. A `<br>` in a block of code is a line break. A list whose `start` is no whole number counts from 1, not from `NaN`.
  U+2028 and U+2029 start no new line of a quote. What stands between two `<main>` elements is left out, and a `</main>` in a script
  does not end one.
- `delivery-static`: a page whose tags are not closed in the order they were opened can lose text in llms-full.txt and in the search
  index. An end tag closes everything that was opened inside its element, a `<main>` as well, and what follows is no longer part of
  that `<main>`: `<b><main>a</b>b</main>` loses "b" in both, and `<div><main>a</div>b` now loses it in llms-full.txt too, as it did
  in the search index. A formatting element closed that way is not begun again after it, so its marks are missing in the Markdown,
  and in the text of the search index a space can stand where two parts were joined, as in `<b><p>a</b>b</p>`. Only HTML that a
  template of the site writes unclosed is concerned; the HTML of a field is closed in order when it is cleaned. Close the elements of the
  template in the order they were opened.
- `sanitize-svg` and `validate-jsonschema` require `sanitize-html` ^2.19.0 (was ^2.18.1), which fixes a published advisory on
  `<noscript>` inside an element that cleaning takes out. For such a text or file more is taken out than before. An SVG file loses
  what stands in `<Style>`, `<SCRIPT>`, `<Iframe>`, `<Textarea>`, `<Option>`, `<XMP>` and `<foreignobject>` in any spelling, as it
  did in the usual one; before, only the elements went and their text stayed. That version drops the rest of a text with more than 1,000 elements inside each other without an error.
  Here such a text is refused at 512 and never stored shortened.

- `authz-roles`: a role with a field grant (`fields`) received every field of an entry it wrote, also those its grant leaves
  out, and could change them. In 6.0.0 to 6.1.0 `authz.fields` cut what a pipeline answers only where it stood, and neither the
  boot nor `kestrel check` said that a write pipeline lacked it. Projects that name a content type under `fields` for a role that
  writes it are concerned. The boot now refuses such a pipeline, and a refusal of a write names no field the role does not
  receive. With one of these releases, end every pipeline that writes such a type with `authz.fields:<type>?shape=item`; what
  the role sends is not limited by that. It could also change the texts, the folder, the provenance and the framing of a media
  item and the name and the roles of an account where its grant leaves them out, and create an account with any role. See
  `docs/upgrading.md` § A field grant holds for writing too.
- `authz-roles`, `revisions-default`, `workflow-default`, `site-default`, `transfer-default`: a role with a field grant could
  read fields its grant leaves out. In 6.0.0 to 6.1.0 nothing said that a pipeline which answers an entry, a list, a media item
  or an account lacks `authz.fields`. `revisions.read` answered a version whole and `revisions.list` the state of each,
  `site.readTree` and `site.previewPath` the titles and addresses of other entries, and in 6.1.0 `workflow.status` and
  `workflow.history` a state the role does not see; no step could cut these answers. `bytes` of a version told how
  much the hidden fields hold, and `media.list` with `folder=` or `type=` which items lie in a folder or are of a type the role
  does not see. In 6.1.0 an export of a role left out what
  `authz.fields` cut, but ended as complete, and it held everything where the read pipeline lacked the step. Projects that name
  a resource under `fields` for a role are concerned. The boot now refuses such a pipeline, and these steps leave the fields
  out. With one of these releases, end every pipeline that reads such an entry with `authz.fields:<resource>`, and give the
  permission for versions, the page tree, path previews, workflow states and exports only to roles that see every field. See
  `docs/upgrading.md` § A field grant holds for reading in every pipeline.
- `authn-multi`, `mfa-totp`: an account that may manage users could take over any other one. In 5.0.0 to 6.1.0
  `authn.setPassword` and `authn.deactivateUser`, since they exist also `authn.updateUser` and `authn.deleteUser`, and since 6.0.0
  `authn.endSessions` and `mfa.reset` changed every account whatever its rights. `authn.createUser`, `authn.updateUser` and in 6.1.0
  `authn.importUser` gave any role, `*` roles included, `authn.updateUser` to the caller's own account too. Whoever may run such a pipeline without being an administrator could set an administrator's password, sign in with
  it and end with all rights. The READMEs said that `users.manage` is full access; a pipeline guarded by another permission had the
  same effect and nothing said so. Projects that give the permission of a user pipeline to a role without all rights are concerned.
  These steps now refuse an account or a role with a right the caller lacks. With one of these releases, give the permissions of
  the user pipelines only to roles with `*`. See `docs/upgrading.md` § Accounts with more rights.
- `transfer-default`, `authn-multi`: an import gave an account back what somebody took away after its check. With
  `conflictMode` `overwrite` the import of 6.1.0 wrote the roles and the active flag of the file over an account that
  was deactivated, had lost a role or was created again under its name between the check and the run, also between the
  entry of the account and that of its active flag, and when `transfer.retry` ran days later. Whoever may start
  imports could check a file, wait and confirm. An import now changes an account only in the state its check compared, or in
  the one it left itself; the write compares it, also against another process on the same database. Any other account keeps
  what is stored, and both entries are skipped as `changed-since-check`. When two entries of a file match one account, the first
  one written changes it and the other one is skipped as `same-account`. A job checked before the update has no such state:
  its entries that would change an account are skipped as `version-not-noted`, so check the file again. With 6.1.0, confirm an
  import that overwrites accounts right after its check, and compare the accounts afterwards.
- `authn-multi`: a user who changed the password at the moment an administrator set another one could keep the account.
  `authn.changePassword` wrote its password without looking whether the one it had checked was still stored, so it replaced the
  one of the administrator. A login with the old password that was on its way opened a session that stayed, also through a
  deactivation once the account was active again. In 6.0.0 to 6.1.0 the time both take to check and hash a password, a
  tenth of a second and more, was open for that, before 6.0.0 only where several servers share one database. The password of the
  administrator now stays: the user is answered as for a wrong current password, or 401 for an account that is deactivated
  or deleted meanwhile, and such a login is refused and leaves no session. A login that overlaps a change of the roles answers the
  new ones, so that `mfa.check` asks an account that has just got more rights for its second factor. In a run without a
  caller, such as a reset with a mailed link that a site built, `authn.setPassword` refuses with 409 `CONFLICT` when the password
  changed meanwhile. With one of these releases, set the password of an account you want to lock out a second time after a few
  seconds.
- `mfa-totp`: `mfa.startSetup` replaced a second factor that was confirmed between its read and its write, and the new secret
  counted as confirmed. In 6.0.0 to 6.1.0 whoever knew the password could take over the second factor that way, or have their own
  secret confirmed by the code of the owner. The two requests had to meet within about a millisecond; that is likelier where several
  servers share one database. `mfa.reset` removed the factor and stored the enrollment code in two steps; a setup between them
  needed no code, and the reset failed with 409. A setup is now judged again when the factor changes under it, and a reset is
  one write, so that one that fails, also through `kestrel user reset-mfa`, leaves the factor as it was. With one of these
  releases, reset the factor of an account whose own codes are suddenly refused.
- `mfa-totp`: somebody who signed in with the old second factor between `authn.endSessions` and `mfa.reset` kept the session
  after the reset. In 6.0.0 to 6.1.0 the README gave this order, so whoever had the password and the lost device could stay
  signed in; the time between the two steps is about a millisecond. `mfa.reset` now ends the sessions of the account itself once
  the factor is gone, and `kestrel user reset-mfa` leaves none either. `authn.endSessions` in front of it does no harm and is not needed; a
  pipeline without it left every session open and now ends them. When they cannot be ended the reset answers 503 without an
  enrollment code: run it again. With an authn module without `endSessions` they stay open, and `kestrel check` names the
  pipeline (`sessions-not-ended`). A pipeline that runs `mfa.forget` for an account that stays needs `authn.endSessions` after
  it, not in front of it. With one of these releases, end the sessions of the account once more after the reset.

### Breaking

- `media-default`: while a request deletes an item, others that touch it answer 503 `TRANSIENT` with `details.reason`
  `delete-in-progress`: a second delete of it, `media.uploadWithId` under its id, `media.update` of it, which answered 404, and
  `media.renameFolder` and `media.removeFolder` for a folder it lies in. They took part in the delete before, which could remove
  the file of an item imported under the same id. `media.purge` lists such an item
  under `failed` with `reason: "delete-in-progress"`, deletes the others, and answers 503 when it deleted none. A client repeats the request. A delete that a crash interrupted is
  finished at the next start, as before, or by the next such request once `uploadStaleAfterMs` has passed.
  Upgrade rule: none, by hand
- `kestrel-upgrade` parses with `@babel/parser` 8. `kestrel-upgrade` and `kestrel-cli` run on Node 22.18 or newer in the
  22 line and on Node 24.11 or newer (`^22.18.0 || >=24.11.0`), no longer on Node 23 or 24.0 to 24.10. In an upgrade
  rule of your own that reads the tree of `parseTs`, `walk` or `findAll`, a dynamic `import()` is an
  `ImportExpression` with the specifier in `source`, no longer a `CallExpression` whose callee is `Import`.
  Upgrade rule: none, by hand
- `references-default`: the refusal of `references.guard` and `guardAll` and the answers of `referrers` and `referrersMany` name only the
  documents the caller may read. `total` is the number of all of them and `hidden` of those left out; `details.reason` of the refusal is `referenced`.
  See `docs/upgrading.md` § Deleting what is used.
  Upgrade rule: none, by hand
- `references-default`: a file in the trash counts as missing. `references.report` lists the places that use it, and a save that
  newly refers to it is refused. A pipeline that trashes, restores or purges files needs `references.recheck:<target>` after that step, behind the
  `images.*` step that hides or deletes the pictures, so that they are no longer public should it fail; without it `references.report` shows
  the change after the next `references.scan`, and `kestrel check` names the pipeline (`media-change-without-reference-recheck`).
  Upgrade rule: none, by hand
- `references-default`: a run that purges what expired deletes used files as well, unless `references.dropReferenced` stands in front of
  `media.purge`; the pipelines of the reference instance leave that step out, so `trashRetentionDays` holds for everything in the trash.
  `kestrel upgrade data` lists the used files whose time is already over.
  Upgrade rule: `data/expired-used-files`
- `references-default`: `references.dropReferenced:<type>` for a content type reads the selection of the trash in `result.entries` and
  leaves entries whose document something refers to out of it. An entry of `result.skipped` with the reason `referenced` has `total`.
  Upgrade rule: none, by hand
- `transfer-default`: an entry whose `ref` field points at nothing is not `invalid` any more. The check names the places in
  `problems.missing`, and the entry is skipped with `broken-reference`, and one that refers to it with `missing-target`, unless the import runs with
  `includeBroken`: then it is stored with the reference. `blocking` does not count it.
  Upgrade rule: none, by hand
- `site-default`: an address refusal of a delete has `details.reason` `addressesLost` with `total`, and its message names at most five documents.
  `readTree` answers `missingAbove`, and a page whose parent is not stored can be saved.
  Upgrade rule: none, by hand
- `authn-multi`, `mfa-totp`, `authz-roles`: **nobody changes an account that has a right they lack, and nobody gives a role that grants more than
  they have.** Setting a password, renaming, changing roles, activating, deactivating, deleting, ending the sessions and resetting the second factor of such an account
  answer 403 with `details.reason` `account-beyond-rights`; creating an account with such a role, giving it, also to the
  caller's own account, and importing one answer 403 with `role-beyond-rights` and `details.roles`. A caller's own name, password, sessions and second factor stay theirs to
  change. A sign-up without an identity that lets the request name roles gives only what `anonymous` may do: use
  `authn.createUserWithRoles`. A reset with a mailed link, whose own step checks a token before `authn.setPassword`, is a request
  without an identity as well: that step hands on `trigger: { kind: "event", … }`, see "A reset with a mailed link" in the `authn-multi`
  README. The caller has the rights of its stored account at the time of the write; one that is no active account any more, and an `identity` a step of the site writes for a service without an account, gets 401. An account with a role the
  config does not declare is left to callers with `*`. With an `authz@1` module that does not provide the new `rights@1`, only accounts with `adminPermission`
  change others and give roles. A role that is to look after accounts needs the rights of these accounts. See
  `docs/upgrading.md` § Accounts with more rights.
  Upgrade rule: `authn/account-rights`
- `authn-multi`: deactivating, deleting or taking roles from the last active account that can give a declared role answers 409
  `LAST_GRANTOR` with `details.roles`, beside `LAST_ADMIN`. Give another account the rights of these roles first. See `docs/upgrading.md`
  § Accounts with more rights.
  Upgrade rule: none, by hand
- `validate-jsonschema`: the JSON Pointers to all values of one field may be 8,000,000 characters long together, more in
  proportion where `maxNodes` is raised. A longer one, which takes long member names, counts like a value over
  `maxNodes`: `validate.check` refuses it, `gaps` answers one gap and `completeness@1` does not look into it.
  `validate.sanitize` now refuses with 400 a value over this sum, `maxDepth` or `maxNodes`; before, it cleaned it.
  `check()` of `validate@1` reads at most 20,000 problems and 4,000,000 characters of them, and ends a list it did not
  read to the end with one problem that says how many there are at least.
  Upgrade rule: none, by hand
- `validate-jsonschema`: a refusal of `validate.check` lists at most 100 entries in `details.problems` and
  `details.unknownProperties`, and cuts long names and messages in them in the middle. Before, it named every one in
  full. A client that takes `details.problems` for the whole list reads `details.problemsTotal`, which is set where there
  are more, and `details.problemsTotalIsAtLeast`, set where that number is only a lower bound.
  Upgrade rule: none, by hand
- `validate-jsonschema`: `validate.sanitize` and `validate.sanitizeHtml` refuse a text with more than 512 elements inside each other
  with 400 and `details.reason` `markup-too-deep`, and so does `validate.check` where a rule reads the text. Elements that cleaning
  takes out count as well. With more than 1,000 `<iframe>` elements and pieces of text directly in them in one field the reason is `frames-too-complex`,
  and `formatting-too-complex` where formatting stays open around so many blocks that a browser would build more than 20,000 elements for it.
  The API answers with stored texts as before, but a site that reads its texts to these limits shows the page without them; a write, a restore and an import with one are refused.
  Where a rule of the field reads the text, so is putting such an entry live: `content.complete` answers the same reason with the language, and a transition of `workflow-default` is blocked with it as `code`.
  See `docs/upgrading.md` § HTML and SVG that nest deep.
  Upgrade rule: `data/deep-html`
- `sanitize-svg`: `sanitize.svg` refuses a file with more than 512 elements inside each other (`markup-too-deep`), with more than
  100,000 rules, declarations and comments in one style (`style-too-complex`), both with 400, and one whose styles take more than `maxBytes`
  once they are copied to the elements (`copied-styles-too-large`, 413). See `docs/upgrading.md` § HTML and SVG that nest deep.
  Upgrade rule: none, by hand
- `validate-jsonschema`: where a schema says `"x-kestrel-address": "url" | "email" | "tel" | "hash"`, `validate.check`
  stores the address of a link without control characters, without white space at its edges and, for an anchor, without
  the `#` in front, and answers it in `_corrected`, so the stored value can differ from the sent one. An empty address is
  left out of the link instead of being refused by a `pattern`, and a link of which only `type` stays is stored as
  `null`. In a bulk job, `bulk.job` names these corrections per entry in `corrected`, without the values, and a step that
  corrects the payload behind `bulk.recordCorrectedWrite` gets the boot warning `corrections-not-reported`. An e-mail address is stored as typed: one with an umlaut domain stays so and is not turned into Punycode, which
  is the job of whatever builds the `mailto:` link. A pipeline of your own that runs the step on such a field and does not
  answer `_corrected` gets the boot warning `corrections-not-answered`. A schema without the mark is judged as before.
  Upgrade rule: none, by hand
- `validate-jsonschema`: `validate.sanitize` and `validate.sanitizeHtml` store the `href` of a link in a text without
  control characters and without white space at its edges, drop one that nothing is left of, and name the text in
  `_corrected`, so the stored HTML can differ from the sent one. A text stored before keeps its form until it is saved
  again. Write `?origin=trash` behind the step in a restore from the trash, which then keeps what the trash holds,
  also in a block or field the schema does not declare any more; the boot warns about one without it
  (`stored-addresses-corrected`).
  Upgrade rule: none, by hand
- `validate-jsonschema`: the boot refuses a schema with `format: "html"` at a place `validate.sanitize` does not read
  (`if`, `then`, `else`, `not`, `contains`, `dependentSchemas`, `propertyNames`, `unevaluatedProperties`, `unevaluatedItems`
  and every keyword the module does not know), or with a `$ref` in it that is not by JSON Pointer or `$anchor`, or that
  stands in a part with an `$id` whose name is a keyword such as `enum`. State the mark beside the condition. See `docs/upgrading.md` § HTML and references in composed schemas.
  Upgrade rule: `validate/schema-mark`, `data/unclean-html`
- `references-default`: setup refuses the same places for `x-kestrel-ref` and `x-kestrel-accept`, and a pattern of
  `patternProperties` that is no RE2 syntax. An id there was missing from the index, so its target could be deleted. See
  `docs/upgrading.md` § HTML and references in composed schemas.
  Upgrade rule: `validate/schema-mark`
- `validate-jsonschema`: the boot refuses a pipeline that stores a field with `format: "html"` in its schema and does not
  check and clean it before. Add the steps the message names, `validate.sanitize:<type>.<field>` and
  `validate.check:<type>.<field>`, where it says, or state the field with a reason in the new
  `rawHtml` config when the HTML comes from a system you trust; its output is then the job of the site. See
  `docs/upgrading.md` § Pipelines that store HTML without cleaning it.
  Upgrade rule: `validate/raw-html`, `data/unclean-html`
- `validate-jsonschema`: `pattern` and `patternProperties` of the schemas in its config are run by re2js, the RE2 syntax,
  where JavaScript's `RegExp` ran them. A pattern with a lookahead, a lookbehind, a back reference, `\u…` or more than
  1000 repetitions stops the boot, and `\s`, `\S` and `.` differ. See `docs/upgrading.md` § Patterns of your own schemas.
  Upgrade rule: `validate/schema-pattern`
- `persistence-sqlite`, `replication-sqlite`, `backup-blobstore`, `contracts`, `ops`: a new database file and every new
  copy of it (snapshot, prepared or rebuilt restore, the restore `kestrel-ops` places on a local target) is created for
  its owner only, `0600`, where the user mask decided before. Where the directory lets its group write, the group reads
  and writes it too. Existing files and directories stay as they are. A process or a program of another user that
  reads them has to run as the user of the service or share a group that may write the directory. See
  `docs/upgrading.md` § Database files are created for their owner only.
  Upgrade rule: none, by hand
- `core`, `ops`: a host that calls `boot()` itself passes `localStart: localStartRequested()` to it and calls
  `writeBootReport(kestrel)` after it. `kestrel update prepare` and `update deploy` now start every release on a copy of
  the data, and refuse one whose report does not say that the start is a local one: without the option that start runs
  cron pipelines and the queue, and writes to the blob store its configuration names. `kestrel start` and the server of a
  host package do it already. See `docs/upgrading.md` § A host that calls `boot()` itself passes `localStart`, also for what to do when a copy has written
  to the store of the deployed app.
  Upgrade rule: none, by hand
- `workflow-default`: every transition into the live state is refused with `409` and the code `incomplete` while a
  required place of the document is empty, also `approve` of the template `review` and a transition whose `when` does not
  name `"complete"`. `""` and `[]` count as empty, where only a missing value and `null` did. With a `completeness@1`
  provider the places inside a field count too. When the status field is not localized, every locale with a translation is
  judged beside the default locale. `"complete"` is judged after the other conditions, and never on a document that is
  live, so taking one offline is never refused. The `details` of the block are `{ locale, gaps: [{ locale, paths, total }],
  total }`, where they were `{ locale }`; without locales in the content model `locale` is missing, where it was `*`. See
  `docs/upgrading.md` § Required fields when a document goes live.
  Upgrade rule: none, by hand
- `transfer-default`: the derived import and check pipelines have other steps, so a project that writes them out by hand
  does not boot until its lists match. Every check pipeline ends in `transfer.recordCheck` with the names of what its steps
  write (`transfer.recordCheck:importCheck,foundRefs`), `content.planImport` takes `origin=new` for a create and
  `completeWhen=true` where the save pipeline runs neither `workflow.guard` nor `content.complete`, and an import creates
  with `content.createWithId:<type>?origin=import`, and writes a single with `content.set:<type>?origin=import`. `transfer.recordWrite` follows every `content.createWithId`,
  `content.update` and `content.set` of an import pipeline. `media.importTexts` takes the place of `media.update` and
  `images.importFraming` that of `images.setFraming`, and `media.expectTexts` and `images.expectFraming` are left out.
  `authn.updateImportedUser`, `authn.activateImportedUser` and `authn.deactivateImportedUser` take the place of `authn.updateUser`,
  `authn.activateUser` and `authn.deactivateUser`, each in an atomic group with `transfer.recordAccount` behind it. A project that calls `deriveTransferPipelines` changes nothing here;
  one that does not calls it, or copies the derived list out of the boot message. See `docs/upgrading.md` § Import
  pipelines written by hand.
  Upgrade rule: none, by hand
- `transfer-default`: a route that changes a stored account is refused, also by `deriveTransferPipelines`, unless its save pipeline runs the
  step of its `kind`: `authn.updateUser` for `updateUser`, `authn.activateUser` for `activateUser`, `authn.deactivateUser` for
  `deactivateUser`. A project whose save pipeline changes the account with a step of its own started with 6.1.0 and no longer
  starts. Run the `authn.*` step in that save pipeline, or remove the route. See `docs/upgrading.md` § Imports that change
  accounts with a step of the project.
  Upgrade rule: none, by hand
- `site-default`: after a change of the routes, `prefixPrimary`, `reservedPaths` or a `liveWhen`, the server answers before the new paths are
  complete, and until then saves and deletes of routed entries, their import and restore, and changes of the mounts are refused with
  `TRANSIENT` (503, `Retry-After: 5`, `details.reason` `site-paths-building`), where the start finished them first. A client shows
  that as a wait and sends the save again; a script that boots, saves and stops waits until `kestrel.health()` lists no `progress` of
  `site/default`. See `docs/upgrading.md` § site-default: new paths are computed while the server answers.
  Upgrade rule: none, by hand
- `site-default`: `site.planRebuild` stores more than 1,000 changed paths itself, in small groups before the group of `site.applyRebuild`,
  and saves of routed entries are refused with `site-paths-building` meanwhile, where that group stored all of them and every request
  waited. The group refuses with `rebuild-outdated` and stores nothing when more than 500 entries were saved since the plan. A
  pipeline that runs both steps stays as it is; one that only plans, to look at the result, may write now.
  Upgrade rule: none, by hand
- `site-default`: of several processes on one database with different routes, as during an update without a stop, only those with the routes
  of the stored paths store any. The others refuse a save or a delete of an entry with an address, a change of the mounts and a
  rebuild with `TRANSIENT` (503, `details.reason` `site-routes-differ`, `Retry-After: 60`), where 6.x stored an address by the
  wrong routes. Entries without an address are saved as before. A client names the cause and keeps the input. See
  `docs/operations.md` § The path index after a change of the routes.
  Upgrade rule: none, by hand
- `blobstore-filesystem`, `blobstore-s3`: a permanent error of the storage, such as a full disk, a folder without write
  permission, a refused key or a missing bucket, is answered as `TRANSIENT` with `retryable: false`, so a request gets 503
  with the cause in `details.reason` and without `Retry-After`, where the store threw and the request got 500 `INTERNAL`.
  The fourteen reasons are listed in `docs/contracts.md` § Storage reasons, and `docs/operations.md` says how interrupted
  work goes on after the fix. A bug in the provider still throws. Code that calls a store repeats a call only when
  `retryable` is `true`. A `blobstore@1` of your own answers a failed IO call with `storageFailure(what, cause, { call })`
  of `@michaelthielemann/kestrel-contracts/helpers/storage-reason`, or sets `details.reason` and `retryable` itself.
  Upgrade rule: none, by hand
- `blobstore-filesystem`, `blobstore-s3`: the message of a failure is `could not write the file: <reason>` and names no
  key, where it could name one, also when `move` finds no source. The key is in the `cause` chain, so the log line has it.
  Upgrade rule: none, by hand
- `blobstore-s3`: the export `isTransient` of `@michaelthielemann/kestrel-blobstore-s3/impl` is gone. Read `retryable` of
  the failure, or `STORAGE_REASONS[storageReasonOf(cause)].retryable` of
  `@michaelthielemann/kestrel-contracts/helpers/storage-reason` for an error of the SDK.
  Upgrade rule: none, by hand
- `replication-sqlite`: `restoreFromBlobs` answers a full disk with `retryable: false`, where it was `true`, and with the
  text `could not write the restored image of generation <generation> (<bytes> bytes): no space left`, which names no
  directory. `details` has `reason: "storage-full"` beside `diskFull` and `bytes`; `details.directory` is gone, the caller
  knows it from `outFile`.
  Upgrade rule: none, by hand
- `contracts`: `blobstoreContractTests` takes a second argument, a function that makes a store whose storage refuses every
  call; the suite checks that it answers `Err`, never rejects and names no key in the message or the `details`.
  Upgrade rule: none, by hand
- `images-default`: the sync job and the repair pass stop when the store refuses a picture for now, or two pictures in a
  row for good. They keep their place, and no size loses an attempt, where a refused picture lost one. When the store
  refuses a single picture, that one counts as failed, and they go on. `images.resume` answers the failure that stopped them, where it only
  logged it, after it resumed a stalled job. A job names the cause in the new field `reason`, a column added at start-up.
  Upgrade rule: none, by hand
- `images-default`, `media-default`: `images.syncPublic` and `media.syncPublic` go on past a single item the store refuses
  for good, log it and count it under `missing`, where they stopped at it. They still stop when the store refuses two items
  in a row, or can answer later. A pipeline that has to notice a refused copy reads `missing`.
  Upgrade rule: none, by hand
- `transfer-default`: an entry or an export is repeated when its run failed with `retryable: true`, where the status 503
  decided. An entry a store refuses for good is `failed` after one attempt, and `transfer.retry` repeats it with the others;
  one that ended in `RATE_LIMITED` is now repeated.
  Upgrade rule: none, by hand
- `transfer-default`: `transfer.createUpload` answers with the caller's open upload of the same size and SHA-256, where it
  opened another one, and keeps it for another `uploadTtlSeconds`. A client sends the next part with the number `parts`
  of the answer, from byte `received`; one that always begins with part 0 gets 409 `order` when an earlier upload of the
  same file broke off, as `kestrel transfer import` of 6.x does. Use the command of the server's version.
  Upgrade rule: none, by hand
- `transfer-default`: a reason that stood for several causes keeps the one its name states, and the others have a value of
  their own. A client that reads one of these four values adds the new ones. Jobs and entries stored by a 6.x server keep
  the value they have.

  | Where | 6.x | 7.0 |
  |---|---|---|
  | `details.reason` of a refused request | `limit` | `limit`: a file or its upload is over the limit `details.limit` names |
  | | | `too-many-uploads`: the user has `maxOpenUploads` uploads open |
  | | | `export-running`: another export of the user is still running |
  | `failure.reason` of a job, `reason` of `transfer.failed` | `attempts` | `attempts`: `maxAttempts` runs, none of which left a cause |
  | | | `read`: a run left a cause, which `failure.message` and, when the run named a reason, `failure.cause` carry |
  | `reason` of an entry after the check | `no-outcome`, `attempts` | `no-outcome`: the last run left no outcome; `attempts`: no run left a cause |
  | | | `check-failed`: the last run reported a failure, which `failure` carries |
  | `failure.reason` of an entry that failed because its runs left no outcome | none | `no-outcome`: whether the entry was written is not known |
  | | | `links-no-outcome`: the entry was written, and whether its cut references were filled in is not known; `transfer.retry` fills them in |
  | `reason` of an entry with the outcome `deferred` | `relink-not-run` | `relink-not-run`: the job was cancelled before its references were filled in |
  | | | `target-not-imported`: the import did not write the entry it refers to; `transfer.retry` fills it in |

  Upgrade rule: none, by hand
- `delivery-static`: the failure of `delivery.exportIndexes`, `delivery.exportLlmsFull`, `delivery.exportSearchIndex` and
  `delivery.exportData` ends in the cause, where it was `… – try again (<cause>)`, and keeps `retryable` and
  `details.reason` of that cause.
  Upgrade rule: none, by hand
- `persistence-sqlite`: the health text of a storage fault names the reason, `storage fault storage-full: …`, where it was
  `storage fault FULL: …`; `IOERR` is `storage-io-failed`, `CORRUPT` and `NOTADB` are `storage-damaged`,
  `READONLY` is `storage-read-only`. The text of the cause follows the reason, `no space left`, where the text of SQLite did.
  Upgrade rule: none, by hand
- `persistence-sqlite`: an atomic group that the storage keeps from beginning or committing answers 503 `TRANSIENT` with
  `retryable: false` and the cause in `details.reason`, where it was 500 `INTERNAL` with the text of SQLite. A `createMany`
  outside a group answers the same for its commit, where `retryable` was `true`. The messages of a group that ran too long
  and of a call that waited too long name the limit, and no message carries the text of SQLite any more.
  Upgrade rule: none, by hand
- `ops`: `status` reports the protection of the replica as `unknown` when the store rejects the key itself
  (`InvalidAccessKeyId`, `SignatureDoesNotMatch`), where every 403 counted as `yes`.
  Upgrade rule: none, by hand
- `core`: the log line of a failed step has other texts and keys, so a collector's filter or alarm on them needs a look.
  `message` is `pipeline "<name>" step "<step>" threw <ErrorName>` or `… failed with <CODE>`, where it was the thrown
  text itself or `… failed with a cause`. The text stands under `error`, the causes as one text under `cause`, where
  that was an object, and `reason` and `hint` are new. Every failure of status 500 or above has this line, also one
  without a cause. Of a cause or a thrown value that is no `Error`, the text holds its type, `message` and `code`, where
  the whole object was printed; texts and stacks have a bounded length. The keys are listed in `docs/operations.md`
  § Log lines.
  Upgrade rule: none, by hand
- `core`: a step that fails inside an atomic group logs one line ending in `; its atomic group is to be rolled back`;
  the second line `atomic group rolled back` is gone, except for a rollback without a recorded cause, which is an
  `error`. `atomic group could not begin` is an `error` from status 500, where it was always a `warn`. In
  `atomic group failed to roll back`, `code` is that of the rollback, where it was that of the failed step, `error` its
  text, which stood under `stack`, and `stack` the stacks of its causes.
  Upgrade rule: none, by hand
- `core`: `consoleLogger` keeps `time`, `level` and `message` of the line. Data under one of these names stands under
  `data.time`, `data.level` or `data.message`, where it replaced the line's own. An `Error` in the data prints with name,
  message, stack, causes and, where it has them, `code`, `errno`, `syscall`, `path`, `$metadata.httpStatusCode` and
  `$metadata.requestId`. It printed its own enumerable members only, so `{}` for most errors; every other one of them,
  such as `address` or `$response`, is no longer printed, nor is what a `toJSON` of the error answers. A `KestrelError`
  in the data, or as the data beside the ids of a run, prints as its `errorData`, without `status`, `retryable` and its
  other `details`. A `BigInt` prints as its digits, a `Buffer` as `<n> bytes`, where it was the list of them, a circle
  as `[circular]` and a member that throws as `unreadable value`, where the call threw. A line holds about 64 000
  characters, 16 000 of them for the message; what is left out is marked `[cut]` or with the number of missing
  characters, and the ids of the run and the keys of `errorData` stay before anything else. A `Logger` of your own does
  none of this by itself.
  Upgrade rule: none, by hand
- `core`: a cron run that failed with status 500 or above has the line of its failed step only; the line
  `cron "…" pipeline "…" ended with <status>` is written for a refused run, status 400 to 499.
  Upgrade rule: none, by hand
- `core`: in the lines `cron "…" pipeline "…" threw` and `<module>: health() threw`, `error` is the text of the thrown
  error, where it was its stack; that one stands under `stack`. The line of an observer that throws is
  `run observer <method> threw <ErrorName>`, where it was `run observer <method> threw`, and carries the ids of the run.
  Upgrade rule: none, by hand
- `core`: `reason` of the `http` line of a refused client is `<ip> is not in http.allow`,
  `client address unknown, so not in http.allow` or `header <name> missing`, where it was `client not allowed` or
  `missing trusted client header`. The line `http handler failed` has the text under `error` and the stack under
  `stack`, with the ids, method, path and pipeline.
  Upgrade rule: none, by hand
- `core`: a crash outside every step answers 500 with `cause unknown; search the server log for <runId>` instead of
  `internal error`, a body that did not arrive 408 with `request body not received within the server timeout` instead of
  `request timeout`. The codes are the same.
  Upgrade rule: none, by hand
- `core`: a body that could not be read for a reason the server does not know answers 400 with
  `the request body could not be read` instead of the text of that error, which the `reason` of the `http` line has.
  Upgrade rule: none, by hand
- `core`: `start()` rejects with a `KestrelBootError` of the code `listen-failed` when it cannot listen, where it was
  Node's error; that one is its `cause`, with `EADDRINUSE` and the like in `cause.code`.
  Upgrade rule: none, by hand
- `core`: `failure("TRANSIENT", …, { cause })` around a `TRANSIENT` failure, or around an `Error` with one behind it,
  takes its `retryable` and its `details.reason`, where it was always `retryable: true`. Code that decides whether to
  repeat a call reads `retryable`, not the code.
  Upgrade rule: none, by hand
- `core`: the health note of a module whose `health()` throws is
  `health() threw <ErrorName>; the server log has the error`, where it was `health() threw`.
  Upgrade rule: none, by hand
- `cli`: `boot failed` carries `code`. An unexpected boot error, `shutdown failed`, `unhandledRejection` and
  `uncaughtException` have the text under `error` and the stack under `stack`, where the stack stood under `error` or the
  text under `reason`. The line of a missed shutdown deadline starts with
  `shutdown deadline hit with runs or connections still open` and names the setting in `hint`.
  Upgrade rule: none, by hand
- `events-direct`: `event "…" pipeline "…" ended with <status>` is written for a refused event run, status 400 to 499;
  one that failed with 500 or above has the line of its failed step. The data has `pipeline`, `step` and `reason`, no
  longer `retryable` nor `error`, whose text may repeat what the caller sent, and `parentRunId` only when there is one.
  A pipeline that throws is
  `event "…" pipeline "…" threw <ErrorName>`. `events.emit` then answers `a handler of "<event>" failed; the server log
  has the error`, and `error` in `_events` is `<pipeline>: unexpected <ErrorName>`, where both could repeat the text of
  the thrown error.
  Upgrade rule: none, by hand
- `events-queue`: a line about a stored event has `event`, `pipeline`, `parentRunId` and `requestId` beside `id`, and one
  about a failed event run its `runId`, `step`, `code` and `reason`; `error` is left out for a refused run, status 400 to
  499, and stays with the row. A database call that fails has its text under
  `error` and the cause under `cause`; `worker tick failed` and `lane tick failed` say under `error` what the tick was
  doing, where it was the text of the database.
  Upgrade rule: none, by hand
- `persistence-sqlite`: after a failed rollback, `details.reason` of every call is `store-unusable`, where it was a
  sentence; the message says that the store refuses every call until the process restarts.
  Upgrade rule: none, by hand
- `audit-persistence`: the lines of a security entry that was not stored and of entries that could not be counted are
  `audit/persistence: the security entry <event> was not recorded` and
  `audit/persistence: could not count the entries older than 90 days; the retention warning is skipped`, with the error,
  its causes and, for the entry, `runId` and `requestId`, where they had other texts and the code only.
  Upgrade rule: none, by hand
- `replication-sqlite`, `backup-blobstore`: with both on one database file, the module set up first also applies
  what the other one staged for that file, even when that module has been removed from the config since; 6.1.0 left
  such a file alone. It logs a warning and shows a health note naming the `<file>.previous-<time>` that keeps the
  replaced database. Before the update, delete a `<file>.restore-pending` and `<file>.restore-marker` you no longer
  want applied.
  Upgrade rule: none, by hand
- `backup-blobstore`: `backup.restore` answers `appliedOnRestart` as a boolean, where it was always `true`: it is
  `false` while a restore of `replication.prepareRestore` waits for the same database file, which the next start
  applies instead. A client that validates the answer against the former schema, or relies on the next start
  applying the backup, reads the field.
  Upgrade rule: none, by hand
- `backup-blobstore`, `replication-sqlite`: with a restore of both prepared for one database file, the one of
  `replication-sqlite` is applied in either order of the modules and the file of `backup-blobstore` is kept as
  `<file>.restore-superseded-<time>`, where 6.1.0 applied whichever module was set up last over the other. Prepare
  only the restore you want.
  Upgrade rule: none, by hand
- `backup-blobstore`, `replication-sqlite`: the `./impl` entries no longer export `applyPendingRestore()`.
  `applyModuleRestore(file, "backup" | "replication")` of
  `@michaelthielemann/kestrel-contracts/helpers/prepared-restore` applies the same restore and answers an outcome
  object, where the former answered whether, or with `backup` which key and size, it was applied.
  Upgrade rule: none, by hand
- `core`: `BootInput.modules` of `boot()` and `checkBoot()` is a record keyed by the `use` of the `config.modules` entry
  that names the module, such as `{ "@michaelthielemann/kestrel-persistence-sqlite": persistenceSqlite }`, not a list
  paired with `config.modules` by position; a list fails the boot once with `module-not-loaded`, saying so. `config.modules` alone decides what runs: a `use` without a key stops the
  boot with `module-not-loaded`, naming it, and a key no entry lists is ignored. `loadModules()` returns the record, so
  a host that passes its result straight to `boot()` is unaffected; one that built the list itself, mapped over the
  loaded modules or indexed them by position keys them by `use` instead. `StepCatalogue` takes the record as well as a
  list. The boot error codes `module-count` and `module-entry-mismatch` are gone: the order of the modules no longer
  matters, so neither can occur.
  Upgrade rule: none, by hand
- `upgrade`: `PLUGIN_API_VERSION` is `9` and `PLUGIN_API_MIN` is `9`: `modules` of `LoadedProject.input`, a `BootInput`,
  is the record keyed by `use`, and `sandboxBootInput()` takes and returns it. A host package declares
  `"pluginApi": 9` or higher and builds its input that way; a host that declares less is reported as outdated and
  not run.
  Upgrade rule: none, by hand
- `content-default`: the type name `content_trash` is reserved, because the persistence collection that holds the
  trash takes it. A content model that has a type of that name fails the config check; rename the type, and move its
  stored documents to the new collection, before the update.
  Upgrade rule: none, by hand
- `ops`: `update.localBoot` is required for `kestrel update prepare` and `kestrel update deploy`: without it both refuse
  with exit 2 naming the setting, where it was needed only for pending content migrations. Both start the release
  through it on a throw-away copy of the stored data and refuse what a module marks as stopping a deploy, such as a
  content field the model stored and the config no longer declares. A CI deploy with `--yes` can now end at the gate
  (exit 1), or after the stop roll back (exit 3), where it went through before: `--yes` never answers the question
  `database-check`. Name the finding in the `--answers` file (`{ "database-check": "accept" }`) at `update prepare`,
  whose receipt the deploy takes over, or acknowledge it in the config (`renames` or `dropped` of `content/default`).
  Set `update.localBoot` as shown in the operations guide.
  Upgrade rule: none, by hand
- `content-default`: the type name `content_model` is reserved, because the persistence collection that records the
  content model takes it. A content model that has a type of that name fails the config check; rename the type, and
  move its stored documents to the new collection, before the update.
  Upgrade rule: none, by hand
- `content-default`: `content.set` with `?expectedUpdatedAt=0`, and `GuardedWrites.set` with `expectedUpdatedAt: 0`,
  on a single type that was never stored creates the document; once one is stored it answers `CONFLICT` with
  `details: { reason: "stale", updatedAt }`, the stored value. Before, `0` like every other value answered the stale
  `CONFLICT` with `updatedAt: null` for a never-stored single. A client that sent `0` to find out whether a single
  exists reads it with `content.get` instead.
  Upgrade rule: none, by hand
- `examples/minimal`: `deletePageTranslation` requires `pages.delete` and `deleteNewsTranslation` requires
  `news.delete` instead of the `write` permission, as `deletePage` and `deleteNews` do: removing a translation
  discards stored content for good. A project keeps its own pipeline files, so it changes only when it copies the
  new pipeline from the example. A role in a setup copied from the example that holds `pages.write` or
  `news.write` but not the matching `delete` permission can no longer remove a translation; the example's `editor`
  role holds `pages.*` and `news.delete` and the `admin` role `*`, so both keep the calls. Add the `delete` permission
  to every role that may remove translations, or change the step of the pipeline back.
  Upgrade rule: none, by hand
- `delivery-static`: the first `delivery.resumeStale` after the update unpublishes every output whose type is not in
  `types` or whose locale is not in the content model's `locales`, also those removed in an earlier version. The
  tombstone sweep removes their files a `claimTtlSeconds` later, except at a path a delivered output serves by then,
  and the pass logs a warning with the count per type and locale and lists them in the `undelivered` member of its
  result and of `delivery.readStaleStatus`. It waits, as for a type or locale removed later, while delivered outputs
  are marked or rendering or a published document has no output yet, runs once per database and leaves the check
  for removed types and locales unchanged afterwards. Before, an output of a type or locale removed before the first
  recorded set stayed online until it was removed by hand. Before the update, list the types and locales of the
  status rows that are not `deleted` with `kestrel upgrade data` and add back a type or locale whose outputs must
  stay online.
  Upgrade rule: `data/undelivered-outputs`
- `delivery-static`: **a page shows only the values of its own language.** `fallback` is `false` by default, where it was
  `true`: a field that was never entered in a translation stays empty on its page, in `sitemap.xml`, `llms.txt`,
  `llms-full.txt` and the search files, where 6.x showed the value of the published default language. **A translation without
  SEO details of its own under a default language with `noindex: true` was hidden from search engines with it and is open to
  them now:** set `noindex` in the translation before the update. `kestrel upgrade data` names these translations
  (`data/inherited-noindex`) and the ones with other fields only the default language fills (`data/inherited-values`). To keep
  the values of 6.x, set `fallback: true`, and leave `fallback=true` in `site.resolve`, whose default has always been off; for
  pages of one language alone, take it out of that step, so that the live answer and the static files stay the same. The
  pages follow when they are rendered next: render every page once after the update. `examples/minimal` and
  `examples/embedded` resolve without it. `fallback` of a data file is not concerned. See `docs/upgrading.md` § delivery-static: a
  page shows only the values of its own language.
  Upgrade rule: `delivery/page-fallback`, `data/inherited-noindex`, `data/inherited-values`
- `events-queue`, `persistence-sqlite`: `exclusiveStore: true` together with `allowConcurrentProcesses: true` on the
  `persistence-sqlite` module fails the boot, naming both settings. Before, every start counted the running rows of
  another process as failed attempts. `persistence-sqlite` reports the choice as `exclusive` on its instance, outside
  the persistence contract; a persistence module that does not report it is treated as before. Set `exclusiveStore`
  to `false` where other processes share the database file.
  Upgrade rule: none, by hand
- `core`, `h3`: `http.maxJsonBodyBytes` defaults to 1 MiB (1048576). Every request body that is not
  `multipart/form-data` above it answers 413 before the pipeline runs, on every route, also on a route whose pipeline
  reads files; multipart keeps `maxBodyBytes`, and the limit never exceeds `maxBodyBytes`. Before, such a body was
  limited by `maxBodyBytes` (10 MiB). To restore that, set `http.maxJsonBodyBytes` to the value of `maxBodyBytes`, or
  pass `maxJsonBodyBytes` to `createKestrelHandler` in the same way. A document larger than the limit can no longer be
  saved through a JSON route; `kestrel upgrade data` lists the stored documents above the limit.
  Upgrade rule: `data/json-body-limit`
- `h3`: a streamed request body that is not `multipart/form-data` must arrive in full within 30 s, or the handler
  answers 408 `request body not received within the server timeout` without running the pipeline. The new option
  `jsonBodyReadTimeoutMs` sets that deadline and never exceeds `bodyReadTimeoutMs` when that is set; `bodyReadTimeoutMs`
  keeps its meaning (every body) and stays without a default, so a multipart upload still waits as long as the host lets
  the request run. Before, no body had a deadline in the adapter. To restore that, pass a very large
  `jsonBodyReadTimeoutMs`.
  Upgrade rule: none, by hand
- `core`: the `read` callback of `handleHttp` receives a second argument, whether the body is `multipart/form-data`.
  A caller of `handleHttp` that reads with its own deadline can use it; one that ignores it is unaffected, and a
  caller that passes no `maxJsonBodyBytes` now gets the 1 MiB limit above.
  Upgrade rule: none, by hand
- `core`, `h3`: the request bodies a server holds at the same time are limited, by default to eight times
  `maxBodyBytes` for uploads and four times `maxJsonBodyBytes` for JSON bodies and the text fields of uploads, together
  84 MiB with the default limits. The two parts are separate, because parsed JSON takes many times the memory of its bytes,
  so signing in and saving go on while uploads use up their part. A body counts with the bytes that arrived until its run
  has ended. A request whose body does not fit answers 503 `TRANSIENT` with `retryable: true`, `Retry-After: 5`,
  `details.reason` `body-budget` and `details.pot` `files` or `json`, and runs no pipeline, where any number of
  bodies was held until the process ran out of memory. `http.maxBufferedBodyBytes`, or `maxBufferedBodyBytes` of
  `createKestrelHandler`, sets another limit for the part of the uploads; a client that sends more than eight uploads of the
  largest size at once waits the `Retry-After` and sends the request again. See `docs/upgrading.md` § Request body limits.
  Upgrade rule: none, by hand
- `core`, `h3`: the text fields of one `multipart/form-data` body are limited to `maxJsonBodyBytes` together; more answers
  413, where only `maxBodyBytes` limited them. Send a longer text as a file part, or raise `maxJsonBodyBytes`.
  Upgrade rule: none, by hand
- `core`, `h3`: a body that is neither JSON nor `multipart/form-data` answers 415 without being read, also when it holds
  nothing but white space, which used to count as an empty body.
  Upgrade rule: none, by hand
- `core`: the core server answers 408 to a body that has not arrived in full `http.timeouts.requestMs` after the headers.
  Node checks its request timeout every 30 s only, so a body that stalled was held for up to twice the default. With
  `requestMs: 0` a body has 30 s, where it had no end; write the time the slowest upload needs instead.
  Upgrade rule: none, by hand
- `kestrel.run()` once `stop()` has drained and begins tearing modules down answers with status `503`, code `TRANSIENT`, `retryable: true` and a new
  `runId`, and runs no step; it used to log a warning and run the pipeline against modules that were already torn down.
  An unknown pipeline name still throws, and a run that starts while `stop()` is still draining is accepted as before.
  A host that calls `run()` after `stop()` must stop doing so or handle the `503`.
  Upgrade rule: none, by hand
- A cron expression outside the documented syntax stops the boot with `invalid-trigger` instead of logging a warning
  and being read differently: numbers are decimal digits only, a range is `a-b` with a number on both sides, and an
  entry has at most one `/step`. `-30 3 * * *` was read as `0-30`, `1-2-3` and `0x1` as something else; write the
  intended range, for example `0-30 3 * * *`. Every expression that booted without a warning boots unchanged.
  Upgrade rule: `cron/syntax`
- A `:param` route segment no longer matches a segment that decodes to `.` or `..`, or one holding `\` or NUL, and a
  `*rest` segment no longer matches one holding `\` or NUL; the request answers `404` on the core server and in the
  h3 adapter, as a percent-encoded `/` already did. A route that captured such a value to use it as a file name or
  key must validate it itself before this change matters; no valid configuration changes.
  Upgrade rule: none, by hand
- `core`: the step schema validator — `validateSchema` in `@michaelthielemann/kestrel/schema` and the runner's
  checks of `input` and `query` — evaluates `maxItems`, `maxProperties`, `exclusiveMinimum`, `exclusiveMaximum` and a
  schema-valued `additionalProperties`, which it accepted before without evaluating them. A request whose body or
  query breaks such a limit answers `400` (`VALIDATION`, the path and the limit in `details.problems`) before the
  step runs. Under `boot({ validateOutput: true })` and in `testing/runPipeline`, a step whose result breaks one of
  these limits in its `output`, `extendsOutput`, `extendsItems` or `terminalOutput` fails the run; without
  `validateOutput` results are not checked. Check the limits your own modules declare against the values they
  receive and return; a limit meant only as documentation belongs in `description`.

  Upgrade rule: none, by hand
- `core`: a step whose `input`, `query`, `output`, `extendsOutput`, `extendsItems` or `terminalOutput` carries a
  schema keyword the validator does not evaluate (`allOf`, `not`, `$ref`, `$id`, `uniqueItems`, `patternProperties`,
  …), or a supported keyword with a value it cannot evaluate (`exclusiveMinimum: true`, `maxItems: "10"`, an unknown
  `type`, a `pattern` that is no regular expression, …), fails `boot()` with the boot error
  `unsupported-schema-keyword` instead of the boot warning of the same code; such a value was ignored before. The
  type `UnsupportedSchemaKeywordWarning` is gone from the exports and from `BootWarning`. The error names the module,
  the step and the JSON path of the keyword, such as `$.input.allOf`; `kestrel check` lists every one. Remove the
  keyword or fix its value, or express it with the supported ones (an `allOf` of object schemas becomes one schema
  with the merged `properties` and `required`) and check the rest in the step itself. `$comment` and `deprecated`
  are accepted as annotations everywhere, `readOnly` in `output`, `extendsOutput`, `extendsItems` and
  `terminalOutput`, and `$schema` at the root of a declaration with the 2020-12, 2019-09 or draft-07 dialect URI;
  under the 2020-12 dialect an array-form `items` is refused, since 2020-12 spells a tuple `prefixItems`.

  Upgrade rule: `boot/<code>`
- `core`: `writeOnly` in a step's `output`, `extendsOutput`, `extendsItems` or `terminalOutput`, and `readOnly` in its
  `input` or `query`, fail `boot()` with `unsupported-schema-keyword`; 6.x accepted `writeOnly` there. An answer does
  not carry a value only a request may send, and a request does not send one only an answer carries: take the
  property out of that schema.

  Upgrade rule: `boot/<code>`
- `core`: `findUnsupportedKeywords` and `UnsupportedKeyword` are gone from `@michaelthielemann/kestrel/schema`.
  Use `findSchemaKeywordProblems(schema, side)` and `SchemaKeywordProblem`; `side` (`"input"` or `"output"`) says whether the schema
  describes a request (`input`, `query`) or an answer, because `readOnly` and `writeOnly` are accepted on one side
  only. It also reports a supported keyword whose value cannot be evaluated.
  Upgrade rule: none, by hand
- `media-default`: `unstrippableImages` defaults to `"reject"`. While `stripImageMetadata` is on, `media.upload`
  refuses an AVIF, HEIC, HEIF, TIFF or JPEG XL image, and a JPEG, PNG, WebP or GIF that cannot be read to its end,
  with `UNSUPPORTED` (415) instead of storing it with its metadata. To keep storing such files as they are sent, set
  `unstrippableImages: "store"`. Items stored earlier are not touched; the new warning under Added names the stored originals that still carry metadata.
  Upgrade rule: none, by hand
- `images-default`: `limitInputPixels` defaults to `52000000` (52 megapixels, which covers 8K in the usual photo ratios and camera and phone files of the 50-megapixel class) instead of the image library's own limit
  of `268402689`. An original with more pixels is not decoded: new uploads of that size get variants that are `failed`
  with `cannot decode`, and so does an existing one the next time it is planned again (a new size, a changed spec,
  format or framing). To keep the earlier limit, set `limitInputPixels: 268402689`.
  Upgrade rule: none, by hand
- `images-default`: `images.prune` (`POST /admin/images/prune`) always deletes the paths of a pruned size: the variant
  row, the private blob, the public copy and every retired path of the size. They answer `404` and no longer the
  original's bytes. The input field `removePaths` is gone; a request that names it answers `400`, so a client that
  sent `removePaths: true` must drop the field. Pages published earlier that link a pruned path show a broken image
  until they are published again. The new collection `images_pruned` keeps a record of each removed path, which serves nothing, so a size registered again at it still gets a `?v=` on its first render.
  Upgrade rule: none, by hand
- `site-default`: **the boot check of the `site.*` read steps reads a key given twice at its last entry.** The steps
  filter on the last entry of a key that the argument names more than once, and the check of `site.resolve`,
  `site.resolveLinks`, `site.route`, `site.attachPaths`, `site.previewPath` and `site.readTree` now compares that same
  entry, also for `home` and `slugField`. `site.resolve:pages?status=published&status=draft` without
  `authn.requireUser` before it served drafts at run time and passed the `liveWhen` check; it no longer boots, while
  `status=draft&status=published` does. A config that stops booting names the key twice: drop the entry that is not
  the one the route's `liveWhen` names. A `home` slug that looks like a number is compared as written.

  Upgrade rule: `boot/<code>`
- `content-default`: **a step argument the content model does not know fails the boot with `step-argument`.** Each of
  `content.validate`, `create`, `createWithId`, `planImport`, `set`, `get`, `list`, `update`, `remove` and
  `removeTranslation` names an unknown type, and `get` and `list` also an unknown filter field (other than `fallback`
  and the system fields `id`, `createdAt`, `updatedAt`) or, for an `enum` field, a value outside its `options`; 6.x
  logged one warning and built the step, which then failed or found nothing at every call. `kestrel check` reports it
  with the pipeline and the step. Correct the type, field or value in the step argument, or declare it in the model.
  An option that looks like a number, `fallback` and the system fields stay valid.

  Upgrade rule: `boot/<code>`
- `content-default`: **a locale code outside letters, digits, `_` and `-` fails the boot, also when no field is
  localized.** `locales` and `defaultLocale` are checked in the config schema and again in `validateModel`; 6.x
  booted a model without a localized field with a warning. Rename the code, for example `de.CH` to `de-CH`, before
  updating; with a localized field this was already refused. Two codes that share a column (`de-CH` and `de_CH`) are
  still refused only when a field is localized.

  Upgrade rule: `boot/<code>`, `config/locale-code`
- `content-default`: **the field names `sortable` and `filter` are reserved.** `validateModel` refuses a type that
  declares one, as it does for a name that starts with `_`, because `sortable` is a step argument of `content.list`
  and `filter` is reserved for one, and neither is a fixed filter. 6.x kept `?sortable=x` a fixed filter on a type with such a field and warned.
  Rename the field in the model and move the stored values to the new column or key by hand.

  Upgrade rule: `boot/<code>`, `model/reserved-field-name`, `data/reserved-field-stored`
- `content-default`: **an empty text is stored as `null`**, in `text` and `richtext` fields, required or not, and inside a
  JSON field where its schema lets a text be `null`. The answer of a write shows it. The first start converts the stored texts
  once, beside the running server, and changes no `updatedAt`; take a backup before it. `""` stays where `null` means
  something else. In a further language, one other than the default language, an emptied localized text stays `""` and shows
  nothing, as in 6.x; a read with a fallback fills `null` there. A field whose `""` a declared condition tells
  from `null` stays as well, such as `liveWhen: { section: { ne: "intern" } }`; `kestrel check` names it (`empty-text-condition`). White space, `[]` and a JSON
  field without a schema stay as well. Code that reads a text takes `text ?? ""`. A filter for `""` becomes one for `null`,
  and one with `ne` in code of your own no longer finds these documents: declare it as `liveWhen` or name the values with
  `in`. A `unique` field takes several documents without a text. A component that passes on an emptied text as `alt` sets `""`
  itself where the image is decorative. When `defaultLocale` changes later, a text emptied in the former default language
  shows the text of the new one where a read has a fallback; `kestrel check --db` and `kestrel update prepare` name it
  (`empty-text-default-language-changed`). A schema of your own declares `["string", "null"]` where an emptied text is to
  become `null`. **The way back to 6.x takes the backup**: on the converted database 6.x takes an entry whose title in the
  default language was empty for missing there. `kestrel update rollback` brings back the state of the cutover and is not
  affected. See `docs/upgrading.md` § An emptied text is stored as `null`.

  Upgrade rule: `data/empty-texts`
- `content-default`: **`_translations` says that a document exists in a language, not that its required texts are filled.**
  A language is there once it was saved and its required localized fields that are no texts hold a value; in a type that
  requires no localized field, once it was saved. So a language stays when its last text is emptied, and one first saved
  with nothing but empty texts is there. The entries of 6.x answer as before, except for a language that was only begun
  through the API, without its required text: it counts as present from the next save in it on, also when an import is that
  save, and is judged when the document goes live. A content migration is no such save. `content.removeTranslation` removes a
  begun language, where it answered `404`. `completeWhen` refuses to take a document live also where a required text of the
  default language was emptied; one that stands live that way takes every other change, and is refused only what empties a
  required field. Code that reads
  `_translations` to learn whether a title is there reads the title, and code that calls `translatedLocales()` on rows of
  its own declares the column `stampColumn(CHANGED, locale)`. See `docs/upgrading.md` § When a document exists in a language.

  Upgrade rule: none, by hand
- `content-default`, `transfer-default`, `migrations-default`: `null` in a required `text` or `richtext` field is accepted
  wherever `""` is, on create, update and `set`, in an import and in a content migration, also with
  `rejectNullRequired: true`, where it answered `400`. A required text that is left out is refused as before, and an
  empty one in live content too. The input schemas of `content.create`, `content.update` and `content.set` in the
  manifest and in OpenAPI list `null` for these fields. A project that relied on the refusal for drafts checks the text
  in a step of its own.

  Upgrade rule: none, by hand
- `content-default`: **`rejectNullRequired` is `true` by default.** An update that sets a required field that is neither
  localized nor a text to an explicit `null` answers `400` `VALIDATION` (`content.update`, with `details.problems`) instead of
  clearing the field, and the input schema of `content.update` in the manifest and in OpenAPI no longer lists `null`
  for those fields. A client that clears a required field by sending `null` has to send a value, or the project sets
  `rejectNullRequired: false` in the module's config to keep the old behaviour. `content@1` is unchanged and
  `createContentDefault` still takes the option with `false` as its default.

  Upgrade rule: none, by hand
- `content-default`: **a `date` value a direct call of the content module writes as a string is accepted only as a
  plain date or an ISO date-time with an offset.** `2024-05-01`, which is read as midnight UTC, and `2024-05-01T10:00:00Z` or `2024-05-01T12:00:00+02:00`
  (seconds and fractions optional, `Z` or `±hh:mm` required) are accepted, as are milliseconds. Every other string,
  such as `2024-05-01T10:00`, `2024-05-01 10:00:00`, `2024/05/01 10:00`, `May 1, 2024` or `Wed May 01 2024`, answers
  `400` `VALIDATION` with `expected an ISO date with offset or milliseconds`; 6.x read it in the time zone of the
  server. A caller that writes such a value sends the ISO form with the offset it means, or milliseconds.

  Upgrade rule: none, by hand

- `site-default`: **`requireTranslatedFields` is `true` by default on every route.** A save that leaves a locale other
  than the default locale live with a slug of its own while its required localized fields, the title among them, are
  still empty is refused with `VALIDATION` on the slug field; that includes publishing the default locale of a page
  whose status is shared by all locales while another locale holds only a slug. The check adds one `content.get` per checked locale to such a save. Rows stored in that
  state before keep working, and the default locale is never checked. Add the missing fields or remove the slug in
  that locale, or set `requireTranslatedFields: false` on the route in the module's config to keep the previous
  behaviour. A restore pipeline from the trash that a project wrote itself is refused in the same way, for a published
  document whose languages share slug and state every time, and what is not restored is deleted when its time in the trash
  is over. Boot warns about such a pipeline (`restore-without-address`) and names the arguments to add; see
  `docs/upgrading.md` § Restoring published documents from the trash. The `site@1` contract
  suite seeds exactly such a save, so an implementation tested against it runs the suite with the check off, as
  `site-default` does.

  Upgrade rule: none, by hand
- `kestrel upgrade` upgrades from 6.x only. On a project below 6 (the installed `@michaelthielemann/kestrel`, the
  range its `package.json` declares when nothing is installed, or `--from`) `check`, `fix`, `data` and `migrate`
  exit with `2` and name `npx @michaelthielemann/kestrel-cli@6 upgrade`, which takes the project to 6.x first. The
  rules for the jump from 5.8 to 6.0 are gone, among them `steps/removed`, `zod/record-key`, `zod/object-default`,
  `deps/zod-range`, `model/underscore-field`, `pipelines/verified-user`, `pipelines/field-step`,
  `delivery/export-llms`, `delivery/site-url`, `delivery/index-triggers`, `imports/removed-export`,
  `imports/contract-helpers`, `types/breaking-signatures`, `responses/breaking-step-shapes`,
  `runtime/anonymous-media-list` and `events/images-variants-changed`; each checked a 6.0
  change that a project on 6.x already has, or that boot on 6.x reports by itself. The rules that report what a 6.x
  project can still get wrong stay. An answers file kept from a run of the 6.x CLI can hold ids of the removed
  rules' questions; they are now ignored with a warning instead of a note. Upgrade a 5.x project with the 6.x CLI
  and `docs/upgrading.md` at the `v6.1.0` tag, then with this one.

  Upgrade rule: none, by hand
- `ops`: kestrel-ops serves only apps that run a release from 6 on. When the running versions (or, for backups and
  restores, the versions the target reports) name an earlier replication runtime, `update prepare`, the deploy's gate,
  `update rollback`, `backup create --freeze`, `restore --backup` and `restore --at` end with exit 1 before the app
  stops and name `npx @michaelthielemann/kestrel-cli@6`. Finish an update that started below 6, including
  `kestrel update cleanup`, with the 6.x CLI before switching to 7.

  Upgrade rule: none, by hand
- `ops`: a replica generation without `sealed.json` reads `unsealed` whatever runtime the target reports; the states
  `unsupported` and `unknown` are only read from older backups, which still restore. A seal without `kestrelVersion`,
  as 6.0 writes it, counts as major 6 for the cutover backup's `major`; the deploy no longer derives that major from
  the pending storage migrations.

  Upgrade rule: none, by hand
- `ops`: `update rollback` proves that the previous release restored the cutover state only through its
  `applied.json`; the marker row and the table `kestrel_ops_provenance` are gone.

  Upgrade rule: none, by hand
- `ops`: removed from the API of `@michaelthielemann/kestrel-ops`: `SEALING_MAJOR`, `RunOptions.generationWaitMs`,
  `RestoreResult.ownGeneration`, `RestoreAtResult.ownGeneration` (also from the `kestrel-ops/restore@1` JSON of
  `restore`), `wroteSinceStart`, whose place `automaticRollbackHold` takes, the `storedMajor` parameter of
  `UpdateSteps.waitForSeal`, which no longer reads the target's versions, and the `guarded` parameter of
  `concludeVerify`, which checks after every failed verification what the new release wrote. `restore` no longer waits for or checks the order of the app's own first generation. Scripts that read
  `ownGeneration`, pass `generationWaitMs` or `guarded`, or import `SEALING_MAJOR` drop them.

  Upgrade rule: none, by hand
- `audit-persistence`: **`retentionDays` defaults to 90 days.** Without the key, `audit.prune` removes every entry
  older than 90 days; before, it answered `400` because no period was configured. While `retentionDays` is not set
  and entries older than 90 days exist and a booted pipeline runs `audit.prune`, the module reports the boot warning
  `retention` with their count and that `audit.prune` removes them at its next run; it ends once none is older, and
  without a pipeline that runs `audit.prune` nothing is announced. A project that runs `audit.prune` from a cron trigger and has not
  set `retentionDays` therefore starts deleting entries older than 90 days with the first run after the update. To keep
  them longer, set `retentionDays` to the period your policy names before you update; a project that wires no prune
  trigger keeps every entry as before. `kestrel upgrade` asks for the number of days and writes it into the entry.

  Upgrade rule: `audit/retention-days`
- `kestrel-upgrade`, `kestrel-ops`: **`OpsFacts` and `HostFacts` no longer have `readyPath`, `exportChecks` and
  `migrationSwitches`.** The members were deprecated since 6.1.0 and no update step reads them. A host plugin whose
  `ops` hook returns one of them no longer type-checks; remove the member. `kestrel update` leaves such a member out of
  `bundle.json`, so a plugin built against 6.x keeps running, and `update.localBoot.readyPath` of the environment file
  stays the readiness path of a local start.

  Upgrade rule: none, by hand
- `kestrel-ops`: **a restore stops when a key the stored data depends on differs from the backup's.** `kestrel backup
  create` records salted fingerprints of the app's secret environment variables in the backup manifest (`secrets`) on
  a target that reads the app's configuration, such as Cloud Foundry; `kestrel restore --backup` compares them with the
  running configuration before it stops the app. A differing or missing variable the host names in the new
  `storedDataSecretEnvNames` of its `ops` hook (the keys that seal second factors and known devices) ends the restore
  with exit 1 unless the answer `secrets-changed` accepts it, which `--yes` never gives; a script that restores with
  differing keys has to supply it in its answers file, after putting the earlier value back unless the lock-out of
  every account's second factors is intended. Any other differing variable is a warning. A backup without
  fingerprints, and a target that cannot compare them (`UpdateTarget.compareSecrets`), are reported as not checkable.
  `update rollback` reports a secret it cannot put back as an error when the host names it. `backup create --json`
  lists the names in `manifest.secretNames` and leaves the salt and the fingerprints out. `kestrel backup create` and
  `kestrel restore --backup` load the project's host plugin to get that list. When it is refused or fails, `backup
  create` ends with exit 2; one built for another kestrel it names and goes on. `restore --backup` goes on in each of
  these cases, names the reason and needs the answer `secrets-changed` for every differing variable, because it is then
  unknown which of them the stored data depends on. So a broken plugin never blocks the way back.

  Upgrade rule: none, by hand
- `kestrel-ops`: **a prefix in `kestrel.environments.json` that contradicts the modules of the project ends the command
  with exit 2.** When the host plugin names the areas of the blob store (`blobAreas`, see Added) and `app.replicaPrefix`,
  `app.mediaPrefix` or `app.deliveryPrefix` names another place, every command that writes, except those that continue an
  update run, stops before it changes anything; the message names both prefixes and the module, the hint the line to
  remove. `status` reports it as a problem with exit 1. An entry that names the same place, and every entry of a project
  whose plugin names no areas, works as before.

  Upgrade rule: none, by hand
- `kestrel-ops`: `precopy(ctx)` takes no list of prefixes any more, and `OpsContext.env` is an `OpsEnvironment`, which holds
  the resolved places of the files; `resolveEnvironment()` makes it from an entry of `kestrel.environments.json`.
  `RestoreResult`, `RollbackResult`, `StatusReport` and the `checked` part of a verification have a new member `stored`.

  Upgrade rule: none, by hand

- `replication-sqlite`, `backup-blobstore`: a restore refuses a snapshot, WAL segment or backup that has no checksum
  next to it, as releases before 6.1 wrote them, with `CONFLICT` (`details.missing: true`) instead of restoring it
  with a warning in the log. This covers the rebuild of a missing file at the start (a boot error that writes no
  file), `replication.prepareRestore` and `backup.restore`. A project deployed with `kestrel-ops` needs nothing
  first: the update rebuilds the 6.0 replica and promotes a generation with a checksum. Without `kestrel-ops`, a
  project whose database file survives the start calls `replication.snapshot` and `backup.run` once after the
  switch; one on a disk that is empty at every start moves to 6.1 first and calls both there, since 7.0 on an empty
  disk otherwise fails to boot. A point in time before the switch is restored with `kestrel restore --at` of
  `kestrel-ops`. `restoreFromBlobs` of `kestrel-replication-sqlite/impl` takes `{ acceptMissingChecksums: true }` as a
  new last argument to restore such a replica and name its objects in `unverified`, still checking every checksum
  that exists; `kestrel-ops` passes it for a generation whose `sealed.json` names no Kestrel version. The results of
  `prepareRestore` and `restoreWhenMissing` of `kestrel-backup-blobstore/impl` no longer carry `verified`.
  `kestrel upgrade check` reports a project that lists either module and comes from before 6.1.

  Upgrade rule: `storage/restore-checksum`
- `replication-sqlite`: the rebuild of a missing file at the start refuses a generation whose snapshot is stamped
  more than five minutes after the machine's time, before it writes anything, instead of restoring it and
  reporting the boot warning `generation-ahead`, which is gone. The boot error names the generation and says to
  check the machine's clock, or, when the clock is right, to move the generation out of `<prefix>gen/`; an app on
  an empty disk keeps failing to start until one of the two is done.

  Upgrade rule: none, by hand
- `persistence-sqlite`: `ensureCollection` answers `CONFLICT` (`details.columns`) for a field declared as a number
  or boolean whose existing column is stored as text, or the other way round, before it changes the table, where it
  logged a warning and answered `ok`; the module that declares the field fails to boot. A different type of the same
  kind, such as `INTEGER` for `REAL`, a column without a type and an orphaned column with values stay warnings.
  Look for the warning `is declared as … but stored as …` in the log of the running 6.x instance and, for each field
  it names, declare the field with its stored type again or rename it in two phases. `createPersistenceSqlite` takes
  `incompatibleColumns: "warn"` for a tool that reads a copy with partial schemas; `kestrel upgrade data` and
  `migrate` pass it. `kestrel upgrade data` lists each such field of the content model before the update.

  Upgrade rule: `data/column-type`
- `persistence-sqlite`: `reportStorageFaults` defaults to `true`: after a call failed with a full disk, an I/O error, a
  corrupt or foreign database file or a read-only database, `health()` reports `ok: false` until the process restarts,
  so a readiness probe takes the instance out of rotation where it stayed ready. A platform that restarts on a failed
  readiness check restarts again and again on a full disk; let it restart only on `restartRequired`, or set
  `reportStorageFaults: false` to keep the old behaviour. The statement that failed still answers `500` (`INTERNAL`),
  while a group that cannot begin or commit answers 503 as described above, and nothing asks for the restart once the
  disk has room again: restart the instance yourself.

  Upgrade rule: none, by hand
- `core`: `StepDescription` has the field `effect` (`"none"`, `"read"` or `"write"`): what a step does outside the
  run's context. Every step of every kestrel module declares it. A step without it counts as `write` wherever a
  reader needs to know, which today is `authz-roles` (below); boot fails with the new code `invalid-effect` for any
  other value. Add `effect` to every `describe()` entry of your own modules: `"none"` for a step that touches
  nothing beyond the context, `"read"` for one that reads stored state, `"write"` for one that changes state or makes
  something else change it (emits an event, starts work, counts a request towards a limit). A module from another
  author gets `effect` from that author, in a release of the module; no config setting overrides a step's effect.
  Upgrade rule: `steps/effect`
- `authz-roles`: **a pipeline in which a caller without an identity reaches a step that writes fails boot**
  (`attach-failed`, module `authz/roles`), naming the pipeline, its routes and the step. It was the boot warning
  `public-write`. The check covers every pipeline an HTTP trigger runs, `GET` included, and every step whose `effect`
  is `write` or missing; it passes when a step that requires a signed-in caller, or an `authz.require` with a
  permission `anonymous` lacks, comes before the first such step, or when `publicWrites` names the pipeline. A gate
  after the write step no longer counts, a leading run of `ratelimit.check` steps, such as `ratelimit.check:<bucket>`
  in front of `authn.requireUser`, is not counted as a write, and a `POST` pipeline that only reads, such as a search, needs no entry in
  `publicWrites` any more. Put `authn.requireUser` and `authz.requireRole` before the step, or add the pipeline to
  `publicWrites` when it is meant to be reachable without signing in, such as a login (with `mfa-totp`, its setup
  pipeline as well). In `./impl`, `publicWriteProblems`, `anonymousWrite` and `leadingRateLimitChecks` hold the rule.
  Upgrade rule: `pipelines/public-write`
- `authz-roles`: **while a module registers `ratelimit.check`, a pipeline in `publicWrites` that does not run it
  before its first step outside `ratelimit.*` fails boot** (`attach-failed`, module `authz/roles`); it was the boot
  warning `public-write-rate-limit`. Put `ratelimit.check:<bucket>` first, or name the pipeline in the new config list
  `unlimitedPublicWrites` when something in front of the server limits it. Without such a module nothing is reported.
  `publicWriteWarnings` is gone from `./impl`; `publicWriteRateLimitProblems` holds the rule and
  `rateLimitedUpFront` the test for a leading `ratelimit.check`, and `GateWarning.check` no longer has the value
  `public-write-rate-limit`.
  Upgrade rule: `pipelines/public-write`
- `mfa-totp`: a pipeline that runs `authn.login` without `mfa.check` as the very next step fails boot
  (`attach-failed`, module `mfa/totp`); it was a logged warning. Put `mfa.check` directly after `authn.login`.
  Upgrade rule: `pipelines/mfa-check`
- `authn-single`, `authn-multi`: a three-part `scrypt$` hash that checks no password in `passwordHash` or, while
  there is no user yet, in `bootstrap.passwordHash` fails the start (`setup-failed`), naming the reason but not the
  hash; it was a warning, and `authn-multi` skipped the bootstrap user. `createAuthnSingle` takes no logger any more.
  Write a new hash with `hashPassword()`.
  Upgrade rule: `authn/password-hash`
- `contracts`: `helpers/password` reads a three-part `scrypt$` hash with further parts (`scrypt$<salt>$<hash>$…`) as
  one that checks no password; it was read from its first three parts. In a config value it fails the start of
  `authn-single` and `authn-multi`; an account whose stored hash has further parts signs in no more and logs a
  warning, and another admin gives it a new password with `authn.setPassword` (see `authn-multi`'s README).
  `kestrel upgrade data` lists such accounts by user name and id.
  Upgrade rule: `authn/password-hash`, `data/password-hash`
- `contracts`, `authn-multi`: `hashPassword` and `hashPasswordAsync` write `scrypt2$<N>$<r>$<p>$<salt>$<hash>` by
  default, and `authn-multi`'s `hashFormat` defaults to `"scrypt2"`, so it writes `scrypt2` for new users and password
  changes and rehashes a three-part hash at the next successful login or password confirmation. kestrel before 6.1.0
  refuses `scrypt2` hashes: after a rollback below 6.1.0 those accounts cannot sign in until their password is set
  again. Pass `{ format: "scrypt" }` or set `hashFormat: "scrypt"` to keep the three-part format.
  Upgrade rule: `authn/hash-format`
- `contracts`: the test double `@michaelthielemann/kestrel-contracts/testing/fakeRevisions` (`createFakeRevisions`,
  `FakeRevisionsOptions`) is gone. It is not a frozen contract type and the package README never listed it. A test that
  needs a `revisions@1` uses `createRevisionsDefault` from `@michaelthielemann/kestrel-revisions-default/impl` over
  `createFakePersistence`, or a small object that implements the methods the test calls.
  Upgrade rule: none, by hand
- `authn-multi`: `createUser` and `updateUser` (and the pipeline steps `authn.createUser` and `authn.updateUser`) answer
  `CONFLICT` (409) for a name whose form trimmed, in Unicode NFC and in lower case belongs to another account, so
  `Max` can no longer be created beside `max`, and a rename cannot take such a name; an account may still change the
  letter case of its own name. They accepted such a name before, which left two accounts that `login` could tell apart
  only by the exact spelling. A host or script that creates accounts whose names differ only by letter case must give
  them distinct names.
  Upgrade rule: none, by hand
- `authn-multi`: each account stores its name trimmed, in Unicode NFC and in lower case in the new unique column
  `usernameKey` of `authn_users`, so two parallel `createUser` calls for `max` and `Max` can no longer both succeed.
  The storage migration `authn-multi:username-key` fills the column; the module takes `storageMigrations: "check" |
  "apply"` (default `check`), so it refuses to start on accounts stored without the column until `kestrel upgrade
  migrate`, `kestrel update` or `storageMigrations: "apply"` has run it. The migration refuses while two stored names
  fold alike and names the accounts; 6.x kept such accounts side by side. `importUser` refuses, and `planImport`
  matches, a name that folds like a stored one; both compared the name as stored before. Before the update, rename or
  delete all but one account of each group on the running release; `kestrel upgrade data` lists them.
  Storage migration: authn-multi:username-key
  Upgrade rule: `data/username-fold`
- `backup-blobstore`: `source` is required. A module entry without it fails `boot()` with `invalid-module-config`; 6.x
  uploaded `file` itself and logged one warning at setup, which is gone. Next to a running `persistence-sqlite` the
  `-wal` file is not part of that upload, so the copy can lose transactions or be unusable: write a snapshot with
  `persistence.snapshot:<path>` before `backup.run` and set `source` to `<path>`. `backup()` of `kestrel-backup-blobstore/impl`
  answers `INTERNAL` (500, not retryable) and uploads nothing when `source` is missing or names `file` and `<file>-wal`
  holds data; its error type is now `BlobstoreError | KestrelError<"INTERNAL">`, so does `backup.run`, which declares
  the 500.
  Upgrade rule: `boot/<code>`
- `replication-sqlite`: a start that rebuilds a missing database file refuses to start when the newest generation
  has no `sealed.json` and its WAL segments have a gap that stays after ten listings; 6.x applied the segments after
  the gap. The error names the `kestrel restore --at <time>` command that restores the newest complete state (see
  Fixed).
  Upgrade rule: none, by hand
- `authz-roles`, `revisions-default`, `events-direct`, `events-queue`, `mfa-totp`, `authn-multi`: **steps that read
  the identity or the token declare it in `describe().reads`**: `identity?` for `authz.require`, `revisions.record`,
  `events.emit`, `mfa.startSetup`, `authn.deactivateUser` and `authn.endSessions`, `token?` for
  `authn.changePassword`. A pipeline that runs one of them before the step that writes the key, such as
  `authz.require:pages.write` before `authn.identifyUser`, fails boot with `optional-read-order`; it booted before,
  and `authz.require` answered `401`, `revisions.record` recorded the revision without an author, `events.emit` sent
  the event without an identity, and `authn.deactivateUser` and `authn.endSessions` skipped the check that refuses
  the caller's own account. Move the step that writes the key in front. A project in which no registered step writes
  `identity` and a pipeline runs one of these steps gets the boot warning `unwritten-optional-read`, which
  `kestrel check --fail-on warning` turns into a failure.
  Upgrade rule: `pipelines/identity-read-order`
- `authn-multi`, `mfa-totp`, `images-default`, `authz-roles`, `transfer-default`, `references-default`: further steps declare
  `identity?`, because they compare the rights of the caller or cut what it sees: `authn.createUser`, `importUser`, `planImport`,
  `listUsers`, `getUser`, `updateUser` and `activateUser`, `mfa.forget`, `images.attach`, `authz.listRoles`, `transfer.report`
  and, with `reportVerb`, `references.guard`, `guardAll`, `referrers` and `referrersMany`. The order above holds for them too: a
  sign-up that runs `authn.createUser` before `authn.login`, which writes the identity, booted in 6.x and fails the boot with
  `optional-read-order`. Run `authn.createUserWithRoles:<role>` in its place, or sign the user in with a request of its own.
  Upgrade rule: `pipelines/identity-read-order`
- `core`, `contracts`, `persistence-sqlite`, `replication-sqlite`, `backup-blobstore`: the instance lock on a SQLite
  database file is held by the operating system instead of a heartbeat file. It is an exclusive SQLite transaction on
  `<file>.instance-lock`, with the holder's host, PID and start time in `<file>.instance-lock.info`; both files go with
  the last release, and a killed process leaves nothing to wait for, so the next start takes the lock at once. Before,
  `<file>.instance` carried a heartbeat and a start after an unclean stop in another PID namespace or after a restart
  of the machine waited for its TTL of 60 s. The lock needs a local disk. A check every 5 s finds a deleted or replaced lock
  file, and a holder record that is missing or names another instance, and `health()` then reports `restartRequired`.
  Only a file that does not exist is missing: a lock file or record that cannot be read leaves the lock held, and
  `health()` carries a `note` with the cause and the fix. A 7.0 process refuses to start with
  `instance-locked` while a `<file>.instance` of Kestrel 6 whose last heartbeat is younger than its TTL lies next to the
  database, because a 6.x process does not see the new lock; stop it first. It refuses as well when that file cannot
  be read, for example because it belongs to another user, and when the lock file cannot be written, because such a
  lock keeps nobody off. `acquireInstanceLock` moves from
  `@michaelthielemann/kestrel/instanceLock` to `@michaelthielemann/kestrel-contracts/helpers/instance-lock`
  and takes no `ttlMs` and no `heartbeatMs`; `@michaelthielemann/kestrel/instanceLock` keeps `instanceLockFile`, which
  now names `<file>.instance-lock`, the types `InstanceLock` and `InstanceLockOptions` and the new `heartbeatLockFile`.
  Worker threads no longer share a lock with the main thread: the second one is refused. The replication note code
  `lock-heartbeat-failed` is `lock-check-failed`. Copy and backup scripts that leave `<file>.instance` out leave
  out `<file>.instance-lock` and `<file>.instance-lock.info` as well; the scratch copy of `kestrel check` and
  `kestrel upgrade migrate` already do.
  Upgrade rule: none, by hand
- `replication-sqlite`: **`siteId` is required.** The config key names the site a replica belongs to, as any string,
  and has no default and no derivation from the site address or the blobstore's credentials. The start compares it
  with `<prefix>replica.json` before it restores or writes anything and fails with a boot error when the file names
  another site; a replica without the file, which includes every replica written before, is taken over, and the start
  writes the file. Before, the key was optional and a start without it neither read nor wrote the file. Give every
  environment its own value from its first start on, read from a setting that is not part of the blobstore's
  credentials. A config without `siteId` fails the boot with `invalid-module-config`.
  Upgrade rule: `replication/site-id`
- `contracts`, `persistence-sqlite` and every module that stores data: **`persistence@2` replaces `persistence@1`**. The
  contract file is `@michaelthielemann/kestrel-contracts/persistence2` (its suite `persistence2.contract.test`); the
  export is still `PERSISTENCE`. `persistence@1`, its file `persistence` and its suite are gone, so an import of
  `@michaelthielemann/kestrel-contracts/persistence` or of `persistence.contract.test` becomes `persistence2` and
  `persistence-sqlite` provides `persistence@2` only. Two things change for a caller. `findMany` counts only with
  `withTotal: true`: without it the page has no `total` and the provider runs no count, where `persistence@1`
  counted unless `withTotal: false` was passed; the compiler lists every read of `total`, and the calls that passed
  `withTotal: false` drop the option. A provider of your own also has `undeclaredFields`, `readUndeclared`, `takenUndeclared` and `writeUndeclared`
  for the values it still stores in fields outside a schema; one that stores none answers no names. `ensureCollection(name, schema, { indexes })` takes the secondary indexes of
  the collection as lists of field names; a call that passes `indexes` names the complete set for the fields of its
  `schema` (`indexes: []` drops the last one), and a call without it leaves every index as it is. A module that
  requires or optionally uses `persistence@1` fails the boot with a missing provider whose message names the
  `persistence@2` provider; rebuild it against `kestrel-contracts` 7. The stored data is unchanged and the new
  indexes are built once, at the first start. Going back to 6.x needs no conversion. `FindManyOptions` with the new
  `withTotal` meaning is exported from `persistence2`; the one in `query` is frozen and keeps the `persistence@1`
  meaning, so a type import of it from `query` for a `persistence@2` call becomes an import from `persistence2`.
  Upgrade rule: `contracts/persistence-v2`
- `core`: a module that requires or optionally uses a contract of one major while an active module provides another
  major of the same contract fails the boot with a message that names both and says which of the two modules to
  change; an optional contract no module provides in any major stays silent.
  Upgrade rule: none, by hand
- `workflow-default`: `workflow.apply` refuses a comment for a transition that takes none (`comment: "none"`, the
  default) with 400 and `details.reason` `comment-not-taken`, white space alone included. In 6.x the transition ran, the
  answer was 200 and the comment was lost. An empty comment, `null` and none at all are fine. Leave the comment out, or
  set `comment` to `"optional"` for the transition. The description of each route says whether its transition takes one.
  A pipeline that runs one transition that takes a comment and one that takes none on the same body refuses the comment as a
  whole: the boot warns of it (`comment-taken-by-some`) and refuses to start when the first one needs a comment.
  Upgrade rule: none, by hand
- `workflow-default`: a transition that is `schedulable` and has `comment: "required"` is refused when the
  definitions are expanded, so a configuration with that combination, which booted before and ended every plan as
  missed, fails the start. Set `comment` to `"optional"` or `"none"` on such a transition, or set `schedulable` to
  `false`.
  Upgrade rule: none, by hand
- `authn-single`: the module takes `authz@1` as an optional dependency, as `authn-multi` does, so an `authz@1` module of
  your own that requires or optionally uses `authn@1` fails the boot as a dependency cycle. Take `authn@1` out of that
  module: `can(identity, permission)` gets the signed-in identity with its claims.
  Upgrade rule: `boot/<code>`

- `contracts`, `renderer-plain`, `delivery-static`: **`renderer@2` replaces `renderer@1`**. The contract is
  `@michaelthielemann/kestrel-contracts/renderer2`; `render()` answers `{ kind: "rendered", ... }` or
  `{ kind: "withheld" }` with the reason `redirected` (and its `target`) or `gone`. A renderer of the project or of
  another author needs a release of its own.
  Upgrade rule: `contracts/renderer-v2`
- `contracts`, `insights`: **`insights@2` replaces `insights@1`**. The contract is
  `@michaelthielemann/kestrel-contracts/insights2`, its suite `insights2.contract.test`; the export is still `INSIGHTS`.
  An entry of `recentFailures` may have `requestId`, the request the run goes back to, and `reason`, the
  `details.reason` of the failure. A module that imports `@michaelthielemann/kestrel-contracts/insights` fails to load
  with `Cannot find module` (`ERR_MODULE_NOT_FOUND`); one that brings an older copy of the contracts package loads and
  fails the boot with a missing provider, whether it requires `insights@1` or uses it optionally. Change the import.
  `code` of an entry is absent when it is not shaped like a code, as `reason` is. `stats().ratelimit`, which was always
  empty, and the type `RateLimitStats` are gone: remove what reads them. A pipeline and a step have `maxMs`, the longest
  duration since the start, and `stats().groups` says for every atomic group how often it ran, how it ended, how long it
  held the store and how long it waited for it. The contract has the new method `load()`. A module that provides the
  contract fills all of these members and answers `load()`; one that still provides `insights@1` has no reader.
  Upgrade rule: `contracts/insights-v2`
- `delivery-static`: a withheld page has the new state `withheld` instead of `error`; `PublishStatus`,
  `delivery.readStaleStatus` and `delivery.publishAll` have new `withheld` members. It is not retried and leaves
  `sitemap.xml`, `llms.txt` and `llms-full.txt`. The files of a gone address are removed. The files of a redirected
  address are kept, so without the new setting `redirectedFiles: "remove"` nothing changes at the address on a static
  host.
  Upgrade rule: none, by hand
- `delivery-static`: the publish status of a page that is offline can carry an `error` and the address that is still
  online in `path`, with the state `error` or, before the blob store has answered, `live`; a `live` page can carry an
  `error` about a file that should be gone. Code that reads `error` only for the state `error`, or takes every page that
  is not published for `draft`, needs the new cases. `delivery.unpublish` no longer fails when the blob store refuses a
  deletion, so a pipeline that relied on the failure reads the status instead. An error text a 6.x release stored is no
  longer shown, since it can name the keys and accounts of the blob store; `delivery.retryStale` records the cause anew.
  Upgrade rule: none, by hand
- `references-default`: `references.referrers:<target>` answers `{ referrers }` instead of the list, and
  `references.referrersMany:<target>` `{ referrers: { [id]: Referrer[] } }` instead of the map; with `?deletedBy=`
  both add `refusals`. In every `Referrer` `fields`, a list, replaces `field`, in these answers, in
  `details.referrers` of the `CONFLICT` (409) of `references.guard`, and in `referrers()` and `referrersLive()`. A
  client of `GET /admin/references/to/...` or of the 409 reads `referrers` and `fields`.
  Upgrade rule: none, by hand
- `references-default`: while `migrations-default` runs with `mode: "off"` and a migration is not applied, every delete a
  reference can forbid, usage lists, the report of missing targets and `references.scan` are refused with 503 and
  `details.reason` `reference-index-migration-pending` until somebody applies it. Up to 6.1.0 they answered without the
  references such a migration moves. See `docs/upgrading.md` § references-default: a migration that is not applied refuses
  deletes.
  Upgrade rule: none, by hand
- `references-default`: until the reference index is complete, after a start that builds it and after a call of
  `references.rebuild`, the steps `references.guard`, `guardAll`, `dropReferenced`, `referrers`, `referrersMany`, `report` and
  `scan` refuse with `TRANSIENT` (503, `Retry-After`, `details.reason` `reference-index-building` with `done` and `total`), since
  half an index would let a delete through that a reference forbids. In 6.x the server answered nothing meanwhile. Show it as a
  wait, never as "not used", and run `references.rebuild` before a scan right after the boot. Stop every 6.x process on the
  database before 7.0 starts. See `docs/upgrading.md` § references-default: the index is built while the server answers.
  Upgrade rule: none, by hand
- `site-default`: `site.indexPath` refuses three saves it accepted before: giving a page that has subpages the home
  slug (slug field, `reason: "homeHasSubpages"` with `count`), giving a page that holds a mounted collection the
  home slug (slug field, `reason: "homeHoldsMount"` with `collection`), and moving a page so that pages below it end
  up deeper than `maxDepth` (parent field, `reason: "tooDeep"` with `maxDepth` and `count`, the pages below that
  would be too deep; a `tooDeep` for the saved page alone carries `count: 0`). Existing trees stay as they are.
  Upgrade rule: none, by hand
- `replication-sqlite`: `lastSyncAt` goes on while the write-ahead log cannot be written back into the database file, for
  example on a full disk: `replication.sync` succeeds when it shipped every change, with `checkpointed: false`, where it
  failed. An alert that waits for `lastSyncAt` to stop, or for failed syncs, no longer notices a full disk of the
  database: read `notes` of `replication.readStatus` as well and look for the code `write-back-failed`.
  Upgrade rule: none, by hand
- `replication-sqlite`: `replication.snapshot`, and a sync that has no generation yet, answer 503 `TRANSIENT` with the
  cause in `details.reason` when the database files cannot be read or written, where the step threw and the request got 500.
  Upgrade rule: none, by hand
- `backup-blobstore`: `backup.run` answers 503 `TRANSIENT` with `retryable: false` and the cause in `details.reason` when
  the disk refuses to read the file to back up, where it was 500 `INTERNAL`, and `backup.restore` when the disk refuses to
  take the backup, where the step threw. A file that is not there stays 500, with `details.reason: "source-missing"`. The
  answers name no path, and `details` has no `file` and `code` any more: the file, the error of the system and the fix are
  in the log line. A start that cannot restore names the fix in its boot error.
  Upgrade rule: none, by hand
- `ops`, `target-cloudfoundry`, `cli`, `upgrade`: the texts of errors and warnings changed, so a pipeline that searches
  the terminal output, or the `message` of `kestrel-ops/error@1`, for a text needs a look. The fix stands on a line
  `hint: …` below the message, on stderr only, where many messages ended in it. A text in `problems` and `warnings` of
  a `--json` document can hold line breaks. The exit codes, the schemas and the fields of every `--json` document and of
  the journal are the same.
  Upgrade rule: none, by hand
- `core`: a step declaration with a `pattern` needs a `maxLength` at the same node, or `boot()` and `kestrel check` fail
  with `unsupported-schema-keyword`; add `maxLength` there (with zod: `.max(n)`). A value outside `minLength` or
  `maxLength` is no longer matched against the pattern, so only the length problem is reported. See `docs/upgrading.md`
  § Patterns in step declarations.
  Upgrade rule: none, by hand
- `content-default`, `contracts`: a value of a `slug` field has at most 255 characters
  (`SLUG_MAX_LENGTH` of `contracts/helpers/content-schema`); a write that carries a longer one answers `400`, and a
  trash entry with such a slug cannot be restored. See `docs/upgrading.md` § Slugs have at most 255 characters.
  Upgrade rule: `data/slug-length`
- `authn-multi`, `authz-roles`, `redirects-default`, `media-default`, `content-default`: a user name, a role name, the
  `from` and `to` of a redirect and a folder name are stored without control characters and without white space at the
  edges. User and role names are stored in Unicode NFC, an address inside the site with a slash at the start, a `from`
  without slashes at the end and a folder name without empty parts. The answer of the write names what was changed in
  `_corrected: { corrections: [{ path, written?, changes, removed?, markup? }], total }`, the first 50 one by one, with a
  `path` that is exact up to 1024 characters and cut in the middle beyond them. 6.x stored a
  control character in a user name and a redirect as it was sent, and answered `400` for `"editor "`, for a control
  character in a role name, a redirect or a folder name and for a space at the edge of a folder part. A `from` or `to` of
  slashes and white space only, such as `/ /`, answers `400` with the reason `only-slashes`. A client that refuses unknown
  members of an answer has to allow `_corrected`, and a pipeline that ends such a write with `authz.fields` has to grant
  it. Stored values stay as they are. See `docs/upgrading.md` § Names and addresses are corrected on a write.
  Upgrade rule: none, by hand
- `content-default`, `media-default`, `revisions-default`, `workflow-default`, `bulk-default`, `persistence-sqlite`: a text
  is stored as typed. The texts of a medium and the `tool` and `model` of a text origin accept every control character, where
  6.x answered some with `400`; the name of a version and the comment of a workflow step keep white space at the edges. U+0000 and a
  surrogate without its partner are removed from every text, in a text field and inside a JSON field, and the answer names
  them in `_corrected`. Stored values stay as they are, but a text with U+0000 in a text column reads as ended there: enter
  it again by hand from the list of `kestrel upgrade data` before its entry is saved. See `docs/upgrading.md` § Texts are
  stored as typed, and U+0000 is removed.
  Upgrade rule: `data/unstorable-characters`
- `persistence-sqlite`: a write with U+0000 or a surrogate without its partner in the `id` or a `string` field is refused
  before the first row, with `TRANSIENT`, `retryable: false` and `details.reason` `text-not-storable`, where the text was
  stored and read back changed. A module of your own corrects such a text with `helpers/corrections.texts` or masks it with
  `helpers/persistence.masked` of the contracts package. A `json` field holds both characters.
  Upgrade rule: none, by hand
- `core`, `h3`: a JSON body, a field of a multipart form or the header of a part that is not UTF-8 answers `400` with the
  place of the first wrong byte, where each such byte was stored as U+FFFD.
  Upgrade rule: none, by hand
- `media-default`: a `provenance` with a `tool` or `model` that is no text or an `at` that is no number, `null` included,
  answers `400` and names the member, where it was left out without a word.
  Upgrade rule: none, by hand
- `authn-multi`, `authz-roles`, `transfer-default`: the name of an account and of a role an account is given have at most
  200 characters on every way. `authn.createUser`, `authn.updateUser`, `authn.importUser` and `authn.planImport` answer
  `400` with `details.reason` `too-long` for a longer one, and a longer name in `bootstrap` stops the boot while there is no
  account; only a transfer file was refused before. An account that is stored with a longer name or role keeps it and signs
  in with up to 320 characters as before. A role of the configuration with a longer name can be given to no account and
  gets the boot warning `role-name-unusable`. See `docs/upgrading.md` § One length limit per kind of value.
  Upgrade rule: `data/name-length`
- `media-default`: a new folder has at most 1024 characters, the name of a file at a rename 255, the AI tool and model in
  `provenance` 200 each, on every way that writes one. A longer value answers `400` with `details.reason` `too-long`,
  `field` and `limit`, where only a transfer file was refused. The rename of a folder is refused before anything moves when
  a folder inside it would get too long. A folder that exists is taken at any length. See `docs/upgrading.md` § One length
  limit per kind of value.
  Upgrade rule: `data/media-length`
- `media-default`: an `alt`, `title` or `description` with more than 2000 characters is refused with `details.reason`
  `too-long`, `field` and `limit` like every other long value, and the message is `media/default: alt has 2005 characters,
  more than the 2000 allowed` instead of `media/default: alt must be plain text (max 2000 chars)`. The number has not
  changed; an emoji counts as one character, where it counted as two.
  Upgrade rule: none, by hand
- `transfer-default`: only the user who started an export can read its report. `transfer.report` and
  `transfer.readReport:export` answer anyone else `403` with `details.reason` `creator`, as the download does, because the
  report now names the accounts, files and entries an export failed at. The job itself and the report of an import stay
  open to every caller the route's permission admits.
  Upgrade rule: none, by hand
- `media-default`: `media.upload`, `media.uploadWithId` and `media.update` name in `_corrected` a file name that is stored in
  another form than it was sent, with one or more of the changes `address-form`, `control-characters` and, when a part of
  it was lost, `shortened`; before, only the stored `filename` told. Most uploads have one. An upload points at the file
  with `/files/<n>/filename`.
  Upgrade rule: none, by hand
- `authn-multi`, `authn-single`, `mfa-totp`: a one-time code has at most 64 characters at a sign-in as well, where only the
  `enrollmentCode` had that limit; a longer one answers `400`. `site.previewPath` refuses a slug of more than 255 characters
  like every write of one.
  Upgrade rule: none, by hand
- `authn-single`: a configured `username` of more than 320 characters stops the start, where the server started and refused
  every sign-in with it.
  Upgrade rule: none, by hand
- `authn-multi`: `minPasswordLength` counts characters, an emoji as one, where it counted it as two or more. A new password
  that reached the length only that way is refused; a stored one keeps signing in.
  Upgrade rule: none, by hand
- `redirects-default`: with the new setting `waitForDelivery: true`, which is off by default, a pipeline of your own with
  `redirects.export`, `redirects.skipCurrent`, `redirects.render` or `redirects.listAuto` needs `delivery.deliveredPaths` in
  front of it, or the boot stops and names the pipeline. Without the setting nothing changes, and a site that delivers static files boots with the
  warning `redirects-before-delivery`. See `docs/upgrading.md` § redirects-default: a redirect waits for its page.
  Upgrade rule: `redirects/before-delivery`
- `redirects-default`: an automatic redirect carries `maxAge`, 3600 seconds, in `redirects.json`, `redirects.render`
  and the answer of `redirects.lookup`, so that a host can send `Cache-Control: private, max-age` and a browser does not
  keep the 301 for good. Editor rules carry none. A host of your own has to send the header, as `examples/nginx-njs`
  does, and a client that refuses unknown fields has to accept `maxAge`; or set the new option `autoMaxAge` to `false`
  to leave it out, `0` keeps nothing.
  Upgrade rule: none, by hand
- `delivery-static`: the files of a page that moved stay at the old path, and public, for 120 seconds after it is
  delivered at the new one, so that a host that has not fetched `redirects.json` yet does not answer 404 there. A
  withdrawal and a deletion remove them at once. A site that needs the old text gone with the move sets the new option
  `movedFilesSeconds: 0`; a front server that fetches the list less often than every 120 seconds raises it.
  Upgrade rule: none, by hand
- `media-default`: a file name keeps the letters, marks and digits of every script, so `фото.jpg` is stored as it is and
  no longer as `jpg`. As before, `ä`, `ö`, `ü`, `ß`, `æ`, `œ`, `ø` and `ł` are spelled out and the accents of other Latin
  letters are dropped where a letter is made of a base letter and accents; any other Latin letter, such as `đ`, `ı` or `ﬁ`,
  now stays as it is instead of becoming `-`. The `path` of an item holds such a name percent-encoded, a
  name is cut at 200 bytes between two characters, and `media.uploadWithId` and `media.planImport` take `body.filename`,
  the name of the item. A host or a check of yours that expects ASCII names has to accept these. Names already stored do
  not change.
  Upgrade rule: none, by hand
- `authz-roles`: **a field grant holds for writing too.** A role `fields` names for a content type changes only the fields
  its grant names whole. The boot refuses a pipeline that writes the type and that such a role reaches, unless
  `authz.keepFields:<type>` stands in front of the first step that handles the entry and `authz.fields:<type>?shape=item` at
  the end, and `kestrel check` lists the ones it cannot be sure of (`restricted-write`). Behind the new step a request that
  sends a field the role does not see, `null` included, answers 400 with `details.reason` `kept-field`; creating an entry of
  a type with a required field it does not see answers 400 with `kept-required`, and so does a save or a transition that
  leaves such a field empty in a live entry. A role that runs or plans transitions of `workflow-default` needs the state
  field in its grant. `persistence.createOne` and `persistence.updateOne` refuse such a field as well, and so do `media.update`,
  `media.upload`, `media.uploadWithId`, `media.replace`, `images.setFraming`, `authn.createUser` and `authn.updateUser`, which
  need `authz.keepFields:<resource>` in front of them where a role has a grant for media items or accounts. A project without
  `fields` needs nothing. See `docs/upgrading.md` § A field grant holds for writing too.
  Upgrade rule: none, by hand
- `content-default`, `revisions-default`: a `json` field takes at most 512 lists and objects inside each other
  (`JSON_DEPTH_LIMIT` of `kestrel-contracts/helpers/json-depth`), on every way that writes one: a save, an import, a restore
  from a version or from the trash and a working copy. More are refused with 400 and `details.reason` `value-too-deep`, the
  `field` and the `limit`. Without a schema for the field nothing bounded them before, and from about 3,000 on the write or
  the page answered 500. The tighter `maxDepth` of `validate-jsonschema`, 32 by default, stays as it is. Values stored
  already are read as before, but an export with one fails and names the entry and the field. See `docs/upgrading.md`
  § JSON fields that nest deep.
  Upgrade rule: `data/deep-json`
- `delivery-static`: with a `completeness@1` provider such as `validate-jsonschema`, the pages, the search index, `llms-full.txt`
  and the data files go without what the schema of a `json` field does not declare: blocks of a type that is gone, and members
  taken out of a block, a row or a slot. A component that shows a member nobody declared shows it no longer. Hidden blocks
  and `noindex` pages stay out of the files they were kept out of, also where the schema does not declare the mark. An entry whose
  value is above `maxDepth` or `maxNodes` of the provider is not delivered; its page goes offline with the reason
  `value-too-large`, and the log names the entry, the field, the cause and the fix. Files written before keep the old content
  until the page is rendered again. See `docs/upgrading.md` § Content the schemas no longer declare is not delivered.
  Upgrade rule: `data/undeclared-content`
- `authz-roles`: **a field grant holds for reading in every pipeline.** The boot refuses a pipeline that a role `fields` names
  for a resource reaches when it answers an entry, a list, a media item or an account without `authz.fields` at its end, or runs
  `revisions.read`, `revisions.readCopy` or `content.listTrash` without `authz.keepFields:<type>` in front. `kestrel check` lists
  the ones it cannot be sure of (`restricted-read`), among them pipelines that show a state, a title or an address. A report
  over entries of every type and a delete that `references.guard` can refuse are a note there, which fails no check;
  `links.report`, `insights.readStats` and `events.listDead` can repeat a value and are a warning. Such a caller finds no `bytes` in a version or a
  working copy, and `media.list` with `folder=` or `type=` answers it 400 unless its grant names `folder` or `contentType`. A
  project without `fields` needs nothing. See `docs/upgrading.md` § A field grant holds for reading in every pipeline.
  Upgrade rule: none, by hand
- `transfer-default`: **an export of a collection the user sees in part fails** with the reason `withheld-fields`, without a
  file, instead of a file that lacks the fields and says that it is complete. `deriveTransferPipelines` puts
  `authz.keepFields` in place of `authz.fields` into an export pipeline. Let an account export that sees every field, or leave
  the area out.
  Upgrade rule: none, by hand
- `content-default`: `content.update` and `content.set` no longer delete without a word what a stored `json` field holds and
  its schema no longer declares, such as a block of a removed type. They answer 409 with `details.reason` `undeclared`, the
  `places`, their `total` and in `unhidden` how many hidden blocks visitors would see afterwards, and write nothing; the
  same request with `?dropUndeclared=<total>` deletes the parts and answers their number in `_droppedUndeclared`. This holds
  in every pipeline: a save, a restore of an older version or of a translation in the trash, a working copy that is applied
  and a bulk action, which lists the entry as failed and takes no `dropUndeclared` for all of them. Once such an entry is
  saved that way, the parts are gone. A client has to show the refusal and ask; a script has to send the number. A role with a
  field grant is asked about the fields it sees; a write that would delete such parts in another field answers it 400 with
  `kept-undeclared`, without a number. Affected
  are sites with `validate-jsonschema` that took a type or a member out of a schema. See `docs/upgrading.md` § Content the
  schemas no longer declare is not delivered.
  Upgrade rule: `data/undeclared-content`
- `transfer-default`, `cli`: an import with `conflictMode` `overwrite` skips an entry whose stored document would lose such
  parts, with the reason `undeclared-content`. The check names the entries and places in `problems.undeclared` and their numbers in
  `undeclared` of the job; `transfer.confirm` with `removeUndeclared: true` and `kestrel transfer import --remove-undeclared`
  replace them for the whole run. An entry that holds such parts in the file, which 6.1.0 refused as invalid, is skipped in every
  mode with the reason `undeclared-in-file` and imported without them with the same option; `problems.undeclaredInFile` names the
  places and `undeclared.inFile` of the job counts them. A field that holds such parts with the same value in both is not written,
  so nobody is asked about it, and with the option a stored entry keeps a field of which nothing is left in the file. The derived
  import of a document runs `content.update:<type>?origin=import`, and its check hands `importLoss` to `transfer.recordCheck`; a
  list of import pipelines written by hand has to match, or the boot stops.
  Upgrade rule: none, by hand
- `validate-jsonschema`: `sanitizeHtml()` of the validator `createValidator` of `./impl` makes answers an object, where it was
  the cleaned text. Read its member `html`.
  Upgrade rule: none, by hand
- `images-default`: one process renders one picture at a time. Wirings that rendered several at once now render one
  after another: `events-direct`, `events-queue` with `relayPipelines: "all"` (its default) and `events.relay` in the
  upload pipeline, and `generateImageVariants` and `refreshImageVariants` in separate lanes. Uploads that arrive
  together with inline delivery therefore answer one after another. Set `renderConcurrency` to the number of pictures
  that rendered at once to restore that; the memory grows with it.
  Upgrade rule: none, by hand
- `images-default`: `images.generate`, `images.refresh` and `images.retryFailed` for one item, run from an HTTP trigger
  while the limit is reached, answer the stored rows at once, those still to render as `pending`, and render in the
  background; so `PUT /media/:id/framing` can answer `pending` variants. The crop is stored, and `images.resume`
  renders it when the process stops before. From an event or cron trigger they wait. A client that shows the pictures at
  once reads the item again while a variant is `pending`.
  Upgrade rule: none, by hand
- `content-default`: a step of a project's own behind `content.validate`, `content.planImport` or a write step can see the ISO
  text of a `date` field in `ctx.payload`, where 6.x over HTTP guaranteed a number. Read `ctx.result` behind a write, or accept
  both forms.
  Upgrade rule: none, by hand
- The boot warnings of the core and of every module name the fix in the new field `hint` and no longer in `message`;
  `code`, `module` and `check` are the same. A host that prints the warnings adds `hint`, and a filter that compares the whole
  `message` compares `check`.
  Upgrade rule: none, by hand
- `kestrel check --fail-on warning` fails on wiring 6.x did not name: a pipeline that saves or deletes a document without the
  step of `revisions-default`, `references-default` or `links-default` for it (`write-without-revision`,
  `write-without-reference-index`, `write-without-link-index`), no trigger for `workflow.due` (`schedule-event-without-trigger`),
  no trigger that runs `images.resume` (`resume-without-trigger`) and a `workflow.schedule` step outside an atomic group
  (`schedule-outside-atomic-group`). Wire the step, the trigger or the group the `hint` names.
  Upgrade rule: none, by hand
- `core`, `migrations-default`: a `migrations/default` in mode `check` with a migration still pending on stored documents refuses to start with
  the boot error code `pending-migrations`, where it was `setup-failed`; the message names the pending ids as before. A host
  or script that matches the code takes the new one.
  Upgrade rule: none, by hand
- `events-direct`, `events-queue`, `transfer-default`: the payload of an event run has `requestId` when the run that raised the
  event goes back to a request, and the one of `transfer.finished` has `failed`. A step whose `input` closes its schema
  (`additionalProperties: false`) and does not name them refuses the run with 400: name them, or leave the schema open.
  Upgrade rule: `steps/closed-event-input`
- `media-default`: `media.purge` deletes the other items when the store refuses one and answers 200, where it stopped there and
  answered the error, so `images.removeMany` and `media.deleted` never ran for the items it had already deleted. The answer
  has the new optional field `failed: [{ id, message, reason }]`, absent when nothing failed, and `ids` holds only what is
  deleted. The step still answers the error when it deleted nothing, with `failed` and `skipped` in its `details`. A client that
  takes a `200` as "everything is deleted" has to read `failed`.
  Upgrade rule: none, by hand
- `workflow-default`: a missed schedule has the `details` of the condition that refused it where `workflow.status` has
  them, `blocked.details.locale`; they stood one level too deep, in `blocked.details.details.locale`. A schedule missed
  before the update keeps the old form until it is planned again or removed. Read the new place, and the old one for
  such a schedule.
  Upgrade rule: none, by hand
- `events-queue`: `events.retryDead:one` refuses a row whose abandoned run is still going in this process, with a 409
  `RUN_ALIVE` (`details.reason` `run-alive`), instead of starting the same delivery a second time beside it;
  `events.retryDead:all` leaves such a row dead and requeues the others. Send the request again once the run has ended.
  `EventsQueue.retryDead()` answers the same refusal as an `Err`.
  Upgrade rule: none, by hand
- `transfer-default`: `transfer.retry` that loses against another request is refused with `409` and leaves the entries
  alone, where it answered as if it had started, had erased the causes of the failures and left the job `finished`. A
  retry the store refuses can be repeated, where the next one was refused as `none-failed`, and one takes up what such a
  retry of an earlier release left behind. A client that gets the 409 reads the job again.
  Upgrade rule: none, by hand
- `ops`: a deploy whose verification failed can end with exit 1 and the state `halted` while the new release serves, when
  that release wrote stored content or it cannot be told whether it did; up to 6.1.0 it ended with exit 3 and the previous
  release. A script that takes exit 1 for "nothing changed" reads `update status`, and goes on with `update resume`,
  `update accept` or `update rollback`.
  Upgrade rule: none, by hand
- `ops`: `--yes` does not answer the new questions of an update. `update rollback`, `update abort` and an `update resume` that
  rolls back ask `stale-replica` when the replica of the running app shows nothing younger than `update.syncWindowSeconds`; more
  than 24 hours after its start a release on which nobody saves looks the same. A script puts `"stale-replica": "accept"` into its
  `--answers` file or takes a snapshot with `replication.snapshot` right before. `update abort` asks `unready-previous` when the
  readiness check of the previous release does not pass. `update deploy` asks `missing-env` when a variable the host plugin
  names in `requiredEnv` has no value: set it, or answer `"missing-env": "accept"` when the app gets it in another way.
  Upgrade rule: none, by hand
- `ops`: `update deploy` ends with exit 1 before it stops the app when the disk of the machine it runs on has less than four
  times the size of the database free, or five times for an update with storage migrations, and `update prepare` warns. Until
  now a full disk showed only while the app was stopped. Free space there, or on Linux let `XDG_STATE_HOME` name a directory
  on a larger disk. An update deletes each copy of the database as soon as nothing needs it any more, and the promotion
  writes its copies to the working directory of the run, no longer to the folder for temporary files.
  Upgrade rule: none, by hand
- `images-default`, `ops`, `authz-roles`: the type `PruneOptions` of `kestrel-images-default/impl` is gone with `removePaths`, and
  `prune()` takes the names of the sizes alone. `sourceMajor` and `PROVENANCE_TABLE` are gone from `kestrel-ops`, and `check` of
  `GateWarning` in `kestrel-authz-roles/impl` has no `public-write` any more, which fails the boot. Drop what reads them.
  Upgrade rule: none, by hand
- `migrations-default`: a migration whose `up` returns a promise, as an `async` function does, fails with `MIGRATION_FAILED`, also at a
  start with `mode: "apply"`. It was recorded as applied with no document changed, and an error in it ended the process. `migrations@1` declares
  `up` without a promise, so only code that is not type-checked could pass one. Look through the migrations of the site, applied ones
  included: one with such an `up` has changed nothing. Write its `up` without `async` and `await` and give it a new `id`, since the
  ledger `content_migrations` holds the old one and the corrected `up` would never run under it. Take the entry with the old `id` out of the config; its
  row in the ledger may stay, nothing runs for it. While the old entry is in the config, `migrations.upgrade` runs its
  `up` for every revision recorded before it was applied, so restoring one fails with `MIGRATION_FAILED`.
  Upgrade rule: none, by hand
- The interfaces the `./impl` entries export, such as `AuthnMulti`, `Media`, `Images`, `Delivery`, `References` and `Validator`, and
  `Kestrel` of the core have new required members. Code that calls them is not concerned; a typed stand-in of a test, which
  implements one in full, does not compile until it has them. Add the members, or narrow the stand-in with `Pick` to those the test uses.
  Upgrade rule: none, by hand

### Added

- `core`: on `stop()` a module's `teardown` gets a second argument, `{ timeoutMs }` (`TeardownOptions`): what is left of
  the shutdown deadline, at least 1000.
- `bulk-default`: `bulk.job` of a restore lists in `restored` the entries it brought back, each with its document, so that a
  client can offer what of those documents is still in the trash.
- `references-default`: what is used can be deleted. `references.guard` and `guardAll` let a delete through whose request carries
  `?breakReferences=<n>`, the number of documents that may be left with a broken reference, and `references.dropReferenced` a purge with
  `breakReferences: { "<id>": <n> }` in its body. When more documents refer to it by then, the delete is refused with the new number. The places are listed by `references.report` at
  once, without a scan, and leave the list when the target comes back from the trash.
- `references-default`: a document that refers to something deleted can still be saved, published and translated: `references.check` passes
  a missing reference that the stored document holds in the same field and language, and with `?origin=trash` or `?origin=revision` every one. A new
  one is refused as before.
- `references-default`: `references.recheck:<target>` marks the references to the files or documents of a run as broken or intact, and
  `references.nameMissing:<type>` names in `_missingReferences` what a restored document refers to although it is not there, and which files the trash still holds.
- `site-default`: a page with subpages or a mounted collection can be deleted with `?breakAddresses=<n>`, the number of documents that
  lose their address. The delete withdraws their addresses in its transaction. They stay editable, `site.readTree`,
  `site.attachPaths` and `site.previewPath` name the page that is missing, and the return of the page or another parent gives them an address again.
  `site.refusals` answers the number in `losingAddress`, and names a delete that would move more than `maxCascade` paths ahead as
  `cascadeTooLarge`, without `consent`. A document from the trash gets its addresses back also above that limit.
- `site-default`: `site.indexPath:<type>?origin=revision` in the pipeline that restores an older version lets the version come back under
  a parent that was deleted since. Without it the restore is refused with `parentMissing`.
- `bulk-default`: `selection.entries[]` of `bulk.start` takes `breakReferences` and `breakAddresses`, the consent the single delete takes as a query
  parameter, for each entry. In `query` they are refused with `reference-consent`.
- `transfer-default`: `includeBroken` imports entries whose `ref` fields point at nothing as well. The derived import pipelines run
  `references.check` and `site.indexPath` with `origin=import`; a site that writes these pipelines by hand adds the argument.
- `content-default`: restoring a deleted document names the translations that are still in the trash, with their entry and when they go, in `_translationsInTrash`.
- `authz-roles`: the boot and `kestrel check` report (`restricted-write`) a role that may write entries, or sees a text of files it
  may write, and whose field grant leaves out the `updatedAt` its pipelines ask back as `expectedUpdatedAt`. Each such write
  answers 400, since the role never reads the value it has to send. Add `updatedAt` to the grant.
- `contracts`, `authz-roles`, `authn-multi`: the contracts `rights@1` (`covers`, `listRoles`, `rolesWith`), which compares what two identities may do, and `accounts@1`
  (`mayChange`), which says whether a caller may change an account. `authz-roles` provides the first beside `authz@1`, `authn-multi` the second beside `authn@1`. A module that changes
  accounts asks through `refusedAccountChange` of `kestrel-contracts/helpers/account-rights`.
- `authn-multi`, `authz-roles`: `authn.listUsers` and `authn.getUser` answer `_changeable` per account, and `authz.listRoles` answers
  `grantableRoles`, so that a client offers only what the server takes from the caller.
- `authn-multi`: `authn.createUserWithRoles:<role>[,<role>]` creates an account whose roles the pipeline fixes, for a sign-up without an identity.
  `roles` in the request is refused with `details.reason` `roles-fixed`.
- `authn-multi`: `recovery.roles` gives the named account these roles at the next start, once, for the case that no active
  account has the rights to give a role any more. It is logged and raised as `user.rolesSet`.
- `authn-multi`, `mfa-totp`, `workflow-default`: `kestrel check` reports a role no active account can give (`role-not-grantable`), an authz or authn module
  whose rights cannot be compared (`rights-not-compared`), a sign-up without an identity that gives a role with `adminPermission`
  (`open-admin-sign-up`), one that gives such a role to signed-in callers who lack a right of it (`fixed-role-beyond-caller`), and a route that runs `workflow.reassignActor` without `authn.requireAbsentUser` before it (`reassigns-existing-account`).
- `core`, `cli`, `insights`: a module can report a condition from `attach()` that is worth knowing and no fault: `warn({ …, note: true })`.
  It stands in `kestrel.warnings` and the manifest with `note: true`, and the log carries it as information. `kestrel check`
  prints it as `note`, has it in `--json` under `notes` instead of `warnings`, and does not fail on it with `--fail-on warning`.
- `content-default`: the step `content.dropUndeclared:<type>` leaves out of a result, one document or a list, what the schemas of
  its `json` fields do not declare any more. It belongs in every read of a visitor, behind `site.omitHiddenBlocks` and before
  `site.resolveLinks`, and in none an editor saves from. A hidden block whose mark `hidden` is not declared is left out as a
  whole. A document with a value too large to look into answers 404 with `details.reason` `value-too-large`.
- `contracts`: `undeclared(target, value, limit)` of `completeness@1` names the parts of a value its schema no longer declares,
  how many there are and how many hidden blocks lose their mark with them. `helpers/undeclared-loss` compares a stored entry with
  what is written over it, and `importGaps` declares the context keys `importLoss`, which carries the finding of an import, and
  `removeUndeclared`.
- `validate-jsonschema`: the refusal of `validate.check` for a value with undeclared parts says to leave them out and that the save
  takes `dropUndeclared`.
- `validate-jsonschema`, `content-default`, `revisions-default`, `bulk-default`: an entry of the trash, a translation there and an
  older version that hold blocks or members the site no longer declares can be restored. `validate.check` and `validate.sanitize`
  take `?origin=revision` behind `revisions.restore`, beside `?origin=trash` behind `content.loadTrash`; both leave such parts as
  they were stored and judge everything else. `content.dropTrash` and `revisions.reportRestore` name them in `_undeclared` of
  the answer, and `bulk.job` lists the entries in `undeclared`. A step without the origin behind `revisions.restore` is a boot
  warning (`undeclared-in-version`), and so is a `validate.check` without it behind `content.loadTrash` (`trash-entry-refused`).
- `content-default`, `validate-jsonschema`, `bulk-default`: an entry of the trash that holds parts which cannot come back can be
  restored without them. `content.requireRestorable` answers 409 with `details.omit`, the field, the place and the reason of each,
  and `?omitFields=<names>` agrees to leave out exactly these. The new step `validate.findUnrestorable:<type>?html=<fields>`
  before it finds texts in HTML that cannot be cleaned and values or parts of them of another kind than their field takes. A bulk restore lists
  such an entry as failed with the fix, and refuses `omitFields` for all of them. A choice that comes back as another one, such
  as a workflow state the site no longer has, stands in `_replaced` of the answer and in `replaced` of `bulk.job`.
- `content-default`: the trash keeps the values of fields that were removed from the content model, and a restore puts them back
  where the database still stores the field. No answer shows them. An entry in a language the site no longer has comes back
  too: its texts stand beside the schema, where the language finds them when the site has it again.
- `contracts`, `persistence-sqlite`: `undeclaredFields`, `readUndeclared`, `takenUndeclared` and `writeUndeclared` of `persistence@2` name, read, compare and write
  the values a collection still stores in fields outside its schema.
- `contracts`: `keysOf` of `helpers/corrections` splits a JSON Pointer into its keys, as `pointerTo` takes them.
- `contracts`: `declaredRest` of `helpers/schema-walk` answers a value without its undeclared parts together with the place each
  part of the rest has in it; `helpers/declared` has `undeclaredRestored`, which makes the `_undeclared` of an answer.
- `contracts`: `helpers/declared` has `declaredCut`, which cuts a document down to what the site declares, and
  `unreadSentence` and `unreadReport` for an entry that cannot be given out.
- `bulk-default`: `bulk.job` lists in `incomplete` and `unoffered` the restored entries that came back with empty required
  places or with values their choices do not offer, each with the places and the `documentId`.
- `references-default`, `contracts`: the boot and `kestrel check` report a pipeline that changes a document and runs
  `references.index` or `references.unindex` for it, but not in one atomic group (`reference-index-outside-atomic-group`).
  When the process ends between the two, the index lacks what the entry refers to, and a file only that entry uses can be
  deleted as not used until `references.rebuild` runs. `helpers/content-writes` finds such pipelines with
  `splitWriteCompanions`. Put both steps into one `{ atomic: [...] }` group.
- `references-default`: the boot and `kestrel check` report a pipeline that saves a type with a `ref` field without
  `references.check` for it before the save (`write-without-reference-check`). Such a save stored any text in the field, for
  example in the logo of the settings.
- `upgrade`: `kestrel upgrade data` names the published translations that only the default language's `noindex` hides from search
  engines (`data/inherited-noindex`) and those with fields only the default language fills (`data/inherited-values`).
  A type whose entries cannot be read is an error with the cause. `kestrel upgrade` names a `delivery-static` without
  `fallback` over more than one language, with the `site.resolve` steps that carry `fallback=true` (`delivery/page-fallback`).
- `upgrade`: `kestrel upgrade data` lists the stored values of `ref` fields that are not an id and keep an export from being
  written (`data/not-a-reference`). `DataContentField.reference` marks such a field in a plugin's `dataModel`.
- `contracts`: `WriteCompanion` of `./helpers/content-writes` takes `before`, for a step that has to run ahead of the save,
  and `types`, the types that need it whether or not a pipeline names them.
- `authz-roles`: `authz.keepFields:<resource>` puts the names of the fields a caller with a field grant may change into
  `keptFields` on the context. It sets nothing for a caller that sees everything.
- `contracts`: the context extension `keptFields` (`@michaelthielemann/kestrel-contracts/keptFields`) says which fields of an
  entry a run must leave as they are, and `helpers/kept-fields` holds what a writing step needs to honour it: the refusal of
  a sent field, the merge with what is stored, the empty required fields an answer may name, and the refusals that name
  none. `content-default`, `revisions-default`, `migrations-default`, `workflow-default`, `site-default`,
  `validate-jsonschema`, `references-default` and `redirects-default` use it, with the reasons `kept-field`, `kept-required`
  and `kept-invalid`. See `docs/contracts.md` § Fields a write must leave as they are.
- `revisions-default`, `content-default`, `workflow-default`, `site-default`: `notice` with the code `withheld-fields` in the
  answers of `revisions.read`, `revisions.readCopy`, `revisions.list`, `content.listTrash`, `workflow.status`,
  `workflow.history` and `site.previewPath` to a caller that sees the entry in part. It is the same for every entry and names no
  field. `helpers/kept-fields` of `contracts` holds its words and its schema.
- `media-default`: behind `authz.keepFields:media`, `media.upload` and `media.uploadWithId` answer an item that was
  there already without the members the caller does not see, since such a run ends before `authz.fields`.
- `core`: `describe().requiredUnless` names a context key. In a run where an earlier step set it, the input check does not
  ask for the required members of the body, because the step judges them by what is stored. The boot refuses a value that
  is no context key, a key every run may hold such as `body`, and one without an `input`.
- `revisions-default`: `restore.notice` with the code `kept-fields` in the answer to a restore by a caller that sees the
  document in part. It says with the same words in every such restore that the other fields keep the value of today. The
  new step `revisions.reportCopy` tells such a caller in `_appliedCopy.notice`, with the code `applied-fields`, that an
  applied working copy went into the document whole. A warning in the log names the hidden fields that both the copy and
  the document changed when a copy moves to the changed document.
- `validate-jsonschema`: the boot and `kestrel check` report a union in which one branch takes a string as HTML and
  another as plain text (`html-or-plain-text`), because such a string is cleaned. A `const` or an `enum` under one property
  that the branches require, such as `type` or `kind`, tells them apart, also for `validate.sanitize`.
  `uncleanTexts` of `./impl` lists what cleaning would take out of a stored value.
- `validate-jsonschema`: `rawHtml`, per `<type>.<field>` the reason why its HTML is stored as it was sent. The boot and
  `kestrel check` list every field in it with the pipelines that store it raw (`raw-html`), and each pipeline whose steps
  leave open whether they check and clean a field (`html-not-cleaned`). `validate.check`, `validate.sanitize` and
  `validate.sanitizeHtml` are `atomicSafe`, so they run in an atomic group whose first step brings the entry. `htmlFields` and `uncleanedWrites` of `./impl` compute both
  from a manifest.
- `migrations-default`: the result of `migrations.apply` names under `uncleaned` each `richtext` field a migration wrote,
  whose HTML no step cleans, and the start that applies one warns with `migrated-html-not-cleaned`. The README shows how a
  plain text moves into a field with HTML.
- `upgrade`: `data/unclean-html` reads `richtext` fields as well, whether or not a schema marks them.
- `upgrade`: `data/deep-html` names the stored texts over a limit on HTML, each with its reason (`markup-too-deep`, `frames-too-complex`,
  `formatting-too-complex`), which a write refuses and a site may leave out of the page, also in a field of `rawHtml`, and on their own
  those of entries in the trash, which cannot be brought back.
- `contracts`: `helpers/markup` has `nestingGuard`, the `onOpenTag` and `onCloseTag` for `sanitize-html` that stop reading below
  `MARKUP_DEPTH_LIMIT` with a `MarkupRefused`, `cleaningGuard`, which stops above `MARKUP_FRAME_LIMIT` and `MARKUP_FORMATTING_LIMIT` too, and
  `markupFailure`, the refusal for all three. With one `CleaningCount` for several texts the last two hold for them together. `MARKUP_FIXES`
  has the fix for each reason. `documentGaps` and `incompleteIn` of `helpers/completeness` throw a `MarkupRefused` with the place in the
  document where the rule of a field cannot read a text; `unjudgedFailure` makes the refusal of it. `MARKUP_REASONS` lists the
  reasons `markup-too-deep`, `frames-too-complex` and `formatting-too-complex`, each with the situation it stands for.
- `sanitize-svg`: `SVG_REASONS` lists the reasons `style-too-complex` and `copied-styles-too-large`, each with the situation it stands for.
- `upgrade`: `data/undeclared-content` counts, per field and name, what stored `json` values hold and their schema no longer
  declares, in the trash on their own, says separately how many hidden blocks become visible once their entry is saved (`info`),
  and names the values too large to look into (`warning`). `data/unclean-html` and `data/deep-html` leave these parts out. The subpath `./undeclared` has the same count for a
  loaded config.
- `cli`: `kestrel check` warns with `undeclared-content-delivered` (in `--json` under `host`) about a pipeline that hands such
  parts to visitors because `content.dropUndeclared` is missing. With `--db` it prints the counts as a note
  (`undeclared-content`, in `--json` under `notes`), on which `--fail-on warning` does not fail. A start logs neither.
- `ops`: `kestrel update prepare` prints the counts of stored content the release no longer declares, taken from the copy
  after the migrations. `RunOptions.reviewContent` hands the counts to `runUpdate`; a notice with `isNote` is no warning.
- `upgrade`: `data/deep-json` names the stored values of `json` fields with more than 512 lists and objects inside each other,
  and on their own those of entries in the trash, which cannot be brought back with them.
- `contracts`: `helpers/json-depth` has `JSON_DEPTH_LIMIT`, the check `nestsTooDeep`, the refusal of a write `depthRefusal`, the
  failure of a read `unreadableDepth`, and `visitValues`, which hands over every part of a value without a call stack of its depth.
- `site-default`, `authz-roles`: `SITE_REASONS` and `AUTHZ_REASONS` list `value-too-deep`, the reason of a 500 that names the
  entry and the field whose stored value nests too deep to be read.
- `contracts`: `helpers/schema-walk` with the walk through a JSON Schema that the sanitizer, the reference index and the
  empty texts of `completeness@1` share and the keywords it depends on (`WALK_KEYWORDS`), and `helpers/schema-marks` with the marks it looks for. The
  `undeclared` of a walk names the parts of a value the schema does not declare, a block whose type is gone or a member no
  schema for its place knows, and its `withoutUndeclared` answers the value without them.
- `redirects-default`: with `waitForDelivery: true`, `redirects.json` and `redirects.render` lead an old address only to one the
  page is delivered at, and leave the redirect out while there is none. Rules of editors and `redirects.lookup` do not
  wait. When the delivery cannot say where the pages lie, the steps answer 503 and the file stays as it is.
- `redirects-default`: `redirects.listAuto` says what the published list makes of an automatic redirect. `leftOut` names why
  the list does not hold it (`wildcard`, `reserved-path`, `rule-on-from` or `rule-on-to`), and `rule` the editor rule in the
  way. With `waitForDelivery: true`, `waiting` names why the list does not hold it yet (`not-delivered`, `still-answered` or
  `target-redirected`), and `leadsTo` the address it leads to while its page is delivered at an earlier one than `to`.
  `redirects.json` and `redirects.render` no longer hold an automatic redirect whose old address an editor rule redirects;
  that rule stands in front of it and answered already. The log names the redirects left out in one line per cause.
- `delivery-static`: the step `delivery.deliveredPaths` lets the steps after it ask at which address the files of a page lie,
  and the event `delivery.pathsChanged` is raised once renders changed that, and after a start. `contracts` declares the context field
  `deliveredPaths` between the two.
- `upgrade`: `redirects/before-delivery` names a project with `delivery-static` and automatic redirects that do not wait for the
  page, which `kestrel check` lists as the boot warning `redirects-before-delivery`.
- `redirects-default`: a refusal of `redirects.validate` carries `details.fields`, `[{ field, path, message }]`, with the
  list field of its `field` config and the JSON Pointer to the refused value, such as `/rules/1/to`, or `/rules` for a
  list refused as a whole. The other members of `details` are unchanged.
- `contracts`: `helpers/length-limits` holds the greatest length of each kind of value (`LENGTH_LIMITS`), the texts of a
  file and the name of a version included, for a server and a
  browser alike, the refusal of a longer one (`tooLong`, `details.reason` `too-long`) and `textOfAtMost`, which declares a
  limit the step judges once it has corrected the text, as `x-kestrel-max-length`.
- `upgrade`: `data/empty-texts` counts the stored empty texts per field and language: those 7.0 stores as `null` after
  its first start, the alternative texts among them, and those that stay, with the condition that keeps them and how to state it. A
  plugin's `dataModel` marks the text fields with `text: true` and the required ones with `required: true`.
- `contracts`: `helpers/content-schema` exports `isTextField`, `decisiveFields` and `keptEmptyTexts`, `helpers/guards`
  `areBothEmptyText` and a third argument of `deepEqual` for values that count as alike. `helpers/empty-text-conditions`
  answers which text fields a declared condition reads that tells `""` from `null`, where it stands and how to state it so
  that both get the same answer (`emptyTextConditions`, `tellsEmptyTextFromNull`, `alikeForEmptyAndNull`,
  `conditionsOfManifest`).
- `upgrade`: `data/name-length` lists the accounts whose name or role has more than 200 characters, `data/media-length`
  the media items with a longer folder, file name, AI tool or model than a new one may have.
- `transfer-default`, `cli`: an export that holds entries a transfer file cannot take, such as an account with a longer name,
  names every one of them at once, where it named the first. It still fails and leaves no file. `failure.message` holds the
  first 20 at most, each with its first three fields and their causes, and the report of the failed job, which was empty,
  all of them with `failure.fields`. The log line has the fix, and `kestrel transfer export` prints each entry with its cause and the fix.
- `media-default`: the subpath `@michaelthielemann/kestrel-media-default/names` exports `correctFileName(name)`, the name a
  rename stores for `name` with what that changes, `judgeFileName(name, held)`, the rule by which it refuses a long one,
  and `correctUploadName`, `safeName` and `nameFor`. It is the code the module runs and loads in a browser.
- `media-default`: a refusal with `details.reason` `name-taken` has the stored name in `details.filename`, and
  `details.shortened: true` when it lacks a part of the name that was sent, as for two files whose names differ only
  behind the place where they are cut.
- `transfer-default`: an import takes a medium whose file name has more than 255 characters, where the transfer file was
  refused, and shortens the name like every upload. Its report names a file name that is stored in another form.
- `contracts`: `helpers/identifiers`, `helpers/corrections`, `helpers/corrections.texts` and `helpers/text-characters`, with
  which a step of your own corrects a name or a text and says so in the answer, and `helpers/persistence.masked`, which
  stores a path or the text of an error with U+0000 in visible form. `redirects-default`, `authn-multi`, `media-default`,
  `content-default`, `revisions-default`, `workflow-default`, `persistence-sqlite` and `bulk-default` warn at
  boot about a pipeline that corrects a value and does not say so (`corrections-not-answered`, `corrections-cut`,
  `corrections-not-reported`). See
  `docs/pipelines.md` § Correcting a Value and Saying So.
- `validate-jsonschema`, `sanitize-svg`, `contracts`: the answer of a write names each text and each uploaded SVG that cleaning took an
  element, an attribute or an address out of, in `_corrected` with the change `disallowed-markup` and a `markup` that holds the
  names of what is gone and their number, never what they held. 6.x changed them without a word. An import names it in the
  report of the entry, `kestrel transfer import` prints it, and a bulk job names it per entry in `corrected` of `bulk.job`. The two modules
  warn at boot as the others do about a pipeline that does not say it. `helpers/markup` counts what a cleaning step of your own takes out,
  and `withoutCorrections` takes back what was noted about a part of the request that is not stored. See `docs/api.md` § Removed markup.
- `transfer-default`: the report of an import names each corrected name and address as a note with the reason `corrected`,
  the value of the file, the stored one and the `path`, `changes`, `removed` and `markup` of `_corrected`, the first 50 of an entry one by
  one and then, with the reason `corrected-more`, the number of all in `total` and that of each change in `counts`. The check pass compares the corrected values. For redirects it runs the new step `redirects.correct`,
  which refuses none; a rule no save takes ends in the import as `failed`.
- `authz-roles`, `authn-multi`: a role name in the config, or a name in `bootstrap`, that is stored in another form than it
  is written gets a boot warning (`role-name-corrected`, `role-name-unusable`, `bootstrap-corrected`).
- `core`: `ModuleHealth` has an optional `progress: { what, done, total, failed?, checking? }` for work a module still does in the
  background. `http.healthPath` answers it as `progress: [{ what, percent, failed? }]` while there is some, and
  `publicProgress(kestrel.health().modules)` gives a host with a health route of its own the same list. Both leave out an entry with
  `checking: true`, a comparison that refuses nothing.
- `kestrel-ops`: `status` names what the running app still builds in the background, as a warning and as `building` in `--json`.
  A target passes the URL it reads this from as the optional `readyUrl` of `Target`; the local and the Cloud Foundry target do.
- `references-default`: `References` has `building()`, how far a build of the index is, and `stop()`, which ends a rebuild or a
  scan. The reason `reference-index-building` is exported as `INDEX_BUILDING` from `/impl`, and
  `reference-index-migration-pending` as `INDEX_MIGRATION_PENDING`. `referrersMany(target, ids)` answers for several ids at once.
- `site-default`: the reason `site-paths-building`, and the state of the path index in `health()` with `progress`. `SitePaths` has
  `building()`, how far it is, `comparing()`, whether a start still compares the stored paths, and `end()`, which ends the work.
- `site-default`: the reason `site-routes-differ`, the state behind it in the `note` of `health()`, and `hasOtherRoutes()` of `SitePaths`.
- `delivery-static`: `delivery.publishAll` waits until the module behind `site@1` has brought the addresses of the pages up to date, for
  ten minutes at most, so that a script that starts, publishes everything and stops renders at the new addresses after a change of
  the routes. Otherwise it renders nothing and answers 503 with one of `PUBLISH_ALL_REASONS`: `paths-building`, `paths-failed` or `paths-stopping`.
- `contracts`: `helpers/background-work`, for a module that walks over every entry while the server answers: the turns of the event
  loop, pages in the order of the ids, saves that win over the walk, work that goes on after a start and is tried again.
- `migrations-default`: a start in `mode: "off"` warns with `migration-not-applied` when a migration is pending on a database
  that holds documents. `kestrel check --db` shows the same warning for every migration that database lacks.
- `core`: `printable()` in `@michaelthielemann/kestrel/logger` writes a control character, U+2028 and U+2029 as an escape
  such as `\u001b`, for a text that is printed to a log or a terminal.
- `upgrade`: `kestrel upgrade data` lists the stored texts with U+0000 or a surrogate without its partner, the comments of the
  workflow and the names of accounts included, and gives a text
  that reads as ended at U+0000 in full (`data/unstorable-characters`).
- `upgrade`: `DataContentField.slug` marks a `slug` field in a plugin's `dataModel`, for `data/slug-length`.
- `core`: `testing/nestedRepetition` with `findNestedRepetition(pattern)`, which names a nested repetition in the
  `pattern` of a step declaration, for a test.
- `validate-jsonschema`: the keyword `x-kestrel-rules` on a string schema lists rules on an existing input,
  `noEmptyContent`, `email` and `url`. Each broken rule is one problem at the path of the value; an empty value is never
  judged and no value is changed. A schema without the keyword behaves as before.
- `validate-jsonschema`: `x-kestrel-rules` also takes `{ "pattern": "<RE2 syntax>" }`. The node needs `maxLength`, and
  patterns run in linear time on re2js, which the new subpath `validate-jsonschema/patterns` offers a browser too.
- `contracts`: `helpers/value-rules` holds these rules and their sentences for a server and a browser alike
  (`brokenValueRules`, `valueRuleSentence`, `patternRuleSentence`, `valueRuleOfSentence`), `testing/valueRuleCases` their
  shared cases.
- `contracts`: `@michaelthielemann/kestrel-contracts/testing/inputFields` compares how like input fields treat the same
  values. `INPUT_PROBES` are the values, `probeInputField` sends them through a check the test supplies, `compareInputFields`
  names the fields that differ from others of their kind, the silent changes, the kinds with different limits and every
  known difference that is out of date, and `inputFieldReport` prints the result. A field can bring the answer it is
  expected to give, and an answer the value that arrived, which tells a change on the way in from one of the code under
  test. It runs in a browser environment as well.
- `contracts`: `@michaelthielemann/kestrel-contracts/testing/failureWalk` tests what an operation leaves behind when a
  store fails. `walkFailures` repeats the operation once for each of its calls to the database and the blob store and for
  each of four failures: the call is refused, it takes effect and its answer is lost, the process ends, or it takes effect
  after it was reported as failed. It then runs the repair the test names and answers what is wrong with the stored state,
  also right after an operation that reported success. `testing/storeFaults` with `createStoreFaults` is the wrapper around
  the two stores for a test of its own; it counts the commit of an atomic group as a call.
- `validate-jsonschema`: the keyword `x-kestrel-decimals` on a number schema limits the decimal places. A number with more
  is refused with `must have at most 2 decimal places` and never rounded; a restore from the trash passes it.
- `contracts`: `helpers/field-bounds` holds that check (`withinDecimals`, `isDecimals`, `MAX_DECIMALS`), its sentence
  (`decimalsSentence`, `decimalsOfSentence`) and `textLength`, the length of a text in characters as `minLength` and
  `maxLength` count them, for a server and a browser alike.
- `images-default`: saving a focus or crop against the version that was read. `images.attach` gives a signed-in reader
  `framing.updatedAt`, a save whose content is stored already succeeds, and an import of a transfer file keeps a framing
  somebody set meanwhile and reports it as `framing-kept`. The fit of a crop to another picture is exported as
  `images-default/refit`. After the original of a picture was replaced, `images.refresh`
  and the new step `images.reframe` narrow each stored crop that does not fit the new picture, or remove it, name them
  in `framingRefit` and raise the version.
- `kestrel-ops`, `kestrel-upgrade`, `kestrel-cli`: backup, status, restore and update learn from the modules of the project
  where the site keeps its files. A host plugin names the parts of the blob store in the new `blobAreas` of its `ops` hook,
  each with its prefix, its role (`replica`, `originals`, `delivery`, `derived` or `transient`) and the module, and in
  `blobAreasProblem` why it could not name all of them. A prefix without `/` at its end stands for one file, unless `rest`, a
  regular expression, says what may follow it. `replicaPrefix`, `mediaPrefix`, `deliveryPrefix` and `derivedPrefixes` in
  `kestrel.environments.json` are optional now, and a file that lets the modules name them needs this version or later. A
  place that nobody names ends the command with exit 2; the message names the setting and the reason.
- `kestrel-ops`: a backup also holds the files under `storage.prefix` that no setting and no module names. They were missing in
  every backup without a word. Files of a role the tool does not know and files in no area count as stored
  content: `status` and `backup create` name their number, size and place, the manifest lists them in `stored`, their copies
  lie under `stored/` of the backup location, `restore --backup` and a rollback put missing ones back, and no command
  deletes one. A restore replaces a changed one only when its `pre-restore` backup holds the present version. One that
  cannot be read ends `backup create` and a deploy (`stored-file-uncopied`), but never a restore or a rollback: these go on, and
  a warning, the journal and the manifest of the `pre-restore` backup name it. `backup verify` names the stored files a backup
  lacks, `backup list` marks such a backup, a restore or rollback from it warns before the stop, and `update status` names the
  files a rollback did not bring back. The new
  `app.foreignPrefixes` names what another system writes into the same bucket, which every command leaves alone.
- `kestrel-ops`: `status` prints where the replica, the originals and the public site are, and `status --json` has them in
  `areas` and the other stored files in `stored`. The manifest of a backup records `areas`, and `backup create` and the gate of
  a deploy warn when a place differs from the newest backup's. `kestrel-ops/error@1` and the error documents of `update`
  carry the `code` of a cause that has one: `area-differs`, `area-unnamed`, `area-several`, `area-whole-store`.
- `contracts`: the helpers `helpers/jobs.steps`, `helpers/jobs.advancing`, `helpers/jobs.hold`, `helpers/jobs.entries` and
  `helpers/jobs.pipelines`, for a module that works through the entries of stored jobs, each entry in a run of its own: one
  pass over the running jobs at a time, a job held by one process, an entry raised, claimed, ended and released, and
  pipelines derived from booted ones and compared with what the server boots. `transfer-default` runs on them and behaves
  as before.
- `core`: the config key `cron.timezone` names the IANA time zone the cron expressions are read in. Without it they are
  read in the time zone of the process, as before. A name the runtime does not know stops the boot with
  `unknown-time-zone`. In a zone with daylight saving time, a time in the skipped hour does not run that day and a time
  in the repeated hour runs twice. With the key, each cron trigger of the manifest names its `timezone`, also in the answer of
  the insights manifest route; the table of `kestrel manifest` has a `time zone` column, and `kestrel explain` names the zone
  beside a cron trigger.
- `persistence-sqlite`: a start warns when other users of the machine can read or write a database file
  (`database-readable-by-others`, `database-permissions-not-kept`).
- `blobstore-filesystem`: the setting `privatePrefixes` names key prefixes whose files, and newly created directories at
  or below them, are for their owner only. Default: none.
- `core`: `BootInput.warnings` takes what a host found before the boot, as `{ check, message, hint?, pipeline? }`. Each
  is logged once before any module is set up and is a `host-warning` in `kestrel.warnings`, in the manifest and in
  `checkBoot()`. A client of `GET /admin/insights/manifest` or of `kestrel check --json` sees the new code.
- `upgrade`, `cli`: a `HostProblem` of a host package's `hostChecks` takes a `hint`, which `kestrel check` prints as a line
  `hint: …` below the reason and `--json` carries in the field `hint`.
- `migrations-default`: the option `liveWhen` names per collection when a document is live, `{ field, equals }`,
  `true` for always or `false` for never. With it a migration that would put an empty required place into live content
  fails with `MIGRATION_FAILED`, in the dry run too: a new gap in what is live, and any gap in what the migration takes
  live. Drafts and migrations that take a document offline pass. Without it nothing changes, and `false` has the same
  effect for one collection: it says that the collection was left out on purpose.
- `contracts`: `content-locales@1` (`@michaelthielemann/kestrel-contracts/content-locales`), which languages of a document
  something was saved in (`storedLocales`), and an `update` that counts as no save of a language (`amend`), on request only
  of the version the caller read (`expectedUpdatedAt`).
  `content-default` provides it; `migrations-default` and `transfer-default` use it where it is there. The shared suite is
  `@michaelthielemann/kestrel-contracts/content-locales.contract.test`.
- `content-default`: `translatedLocales(type, row, locales)` in the `./impl` entry says which locales a stored row
  has, the rule behind `_translations`, for code that reads rows from persistence itself, and `stampColumn(CHANGED, locale)`
  names the column it needs of each locale beside the fields.
- `media-default`: each entry of `failed` of `media.purge` has a `reason`, `delete-failed`, `delete-in-progress`
  (another request is deleting the item, which is no fault) or `not-tried`, and `PURGE_FAILURE_REASONS` lists them. `TRASH_SKIP_REASONS` lists the reasons of a skipped id, and the type
  `TrashSkipReason` follows it.
- `media-default`: the failure of `media.reconcile` and `media.reconcileDelete` has `details.untried`, the number of files
  it did not try to delete.
- `transfer-default`: `TRANSFER_LIMITS` lists the values of `details.limit` and `failure.limit`.
- `ops`, `upgrade`, `cli`, `target-cloudfoundry`: the optional `requiredEnv` in what the `ops` hook of a host plugin
  returns names the variables the project does not start without, each with the text that says how to set it. When
  neither the app's own variables nor the configuration of the release give one a value, `kestrel update deploy` shows
  that text and asks the new question `missing-env` while the app keeps running; `--yes` does not answer it, and
  `"missing-env": "accept"` in the answers file goes on for an app that gets the value in another way, such as from a
  variable group or a bound service. `kestrel update prepare` warns about it. Until now a variable that was set for
  the rehearsal and forgotten on the platform showed only after the stop, when the new release refused to start. The
  optional `env` of what `UpdateTarget.checkReleaseConfiguration` resolves to names the variables the configuration of
  the release sets; for a target without it the deploy only warns. A project with `replication-sqlite` names the
  variable it reads `siteId` from.
- `ops`, `upgrade`, `cli`: the optional `instanceStateTables` in what the `ops` hook of a host plugin returns names the
  tables of a project that hold only instance state and that no module declares. When an update fails its verification and the new
  release changed nothing but these, login sessions and added audit entries, it goes back on its own, where any such row
  held it. `update rollback`, `update abort` and `update resume` judge by the same rule and then ask nothing. The message
  names the rows per table and the backup that holds them. A table that nobody names still counts as stored content.
  `update prepare` and `update deploy` end with exit 2 when a named table holds stored content of Kestrel, such as the media
  library, accounts, the audit log, versions or scheduled publications, or a recorded content type. See `docs/operations.md` § What counts as stored content.
- `replication-sqlite`, `ops`: for 24 hours after a start on a promoted or restored generation, every complete sync overwrites
  the new object `gen/<generation>/synced.json`, also one that ships nothing. An update whose verification fails now goes back
  on its own from a release on which nobody saved anything, where the run was held because the replica did not show whether
  the replication still ran. With a sync every minute this is at most 1,440 `PUT` requests for each update, rollback or
  restore. Releases before 7 ignore the object. See `docs/operations.md` § How a release shows that its replica is current.
- `core`: a module names its tables that hold only instance state in the optional `instanceState` of its definition;
  `kestrel.namedTables` and the boot report list them for each booted module. A table two modules name ends the start with
  `table-named-twice`. `content-default`, `delivery-static`, `images-default`, `links-default`, `references-default` and
  `site-default` declare theirs and export the same lists (`CONTENT_INSTANCE_STATE`, `DELIVERY_INSTANCE_STATE`,
  `IMAGES_INSTANCE_STATE`, `LINKS_INSTANCE_STATE`, `REFERENCES_INSTANCE_STATE`, `SITE_INSTANCE_STATE`), so a project has to
  name none of them.
- `core`: the optional `settled` of a module resolves with the tables it changed once the work it goes on with beside the
  running server is done. Only a local start (`boot({ localStart: true })`) waits for it, and ends with `settle-failed` when
  it rejects.
- `ops`: what a module of the release changes in the stored content beside its running server is done on the copy before the
  promotion, and `update deploy` takes the tables its `settled` names over from there. An update from 6.x to 7.0 whose
  verification fails therefore goes back on its own, where the tables and rows the new release writes at its first start held
  it. When the start changes a table no module names, the deploy takes nothing over, and a warning says so in `update prepare`
  already. The app stays stopped until the release is ready on the copy: 3 to 6 s with up to 50,000 short entries, plus what
  its modules convert; `update prepare` prints how long that took. Work that fails or does not end within
  `update.localBoot.timeoutSeconds` ends the deploy before the new release starts. See `docs/operations.md` § Migrating the
  cutover copy.
- `ops`: after an update with content migrations, `migrations.applied` is raised once by the first start of the new release,
  with `events-direct` as with `events-queue`, and not by the start on the copy. That the release notes this in
  `content_migrations` does not hold an automatic rollback; the automatic redirects its listeners write after a migration that
  moved a page do, and so do the events in `events_queue`. For every other event a start on the
  copy raised, `update prepare` and `update deploy` name it in a warning when the release keeps its events in memory, since
  nobody gets it. They also name a table such a start changed that belongs neither to the migrations nor to what the
  modules name. See `docs/operations.md` § Migrating the cutover copy.
- `core`: the module that delivers events can name those it only holds in memory in the optional `triggers.undelivered`;
  `kestrel.undelivered` and the boot report of a local start list them. `events-direct` does.
- `media-default`, `images-default`, `delivery-static`, `redirects-default`, `replication-sqlite`, `backup-blobstore`,
  `transfer-default`: each exports `blobAreas(config)`, which names the parts of the blob store the module writes with a
  role: `originals`, `derived`, `delivery`, `replica` or `transient`.
- `contracts`: `helpers/storage-reason` names the cause of a storage error in one of fourteen words (`storageReasonOf`,
  `STORAGE_REASONS`), builds the failure a store answers (`storageFailure`), gives the message of an error with its cause
  where Node has no name for it (`storageErrorText`) and says whether a failed write left nothing behind (`wroteNothing`).
  `helpers/entry-failure` runs a loop over entries (`createEntryLoop`, with `countWrites` and `causedOutsideEntry`): it
  goes on past one entry a store refuses and halts when the store refuses the next one too. `helpers/directory` creates
  a folder with the missing ones above it (`createDirectory`, `createDirectorySync`) and names the cause when it cannot.
  `createFakeBlobstore` fails every call after `failWith(cause)` until `recover()`.
- `delivery-static`: the publish status of an entry and `failures.outputs` of `delivery.readTypeStatus` have
  `failedPath`, the address a failed render was for, also where `path` is `null` or names the files of an earlier
  address, and `failedAsset`, the asset of the renderer when that is the file that could not be stored. Two columns of
  `delivery_publish_status` of the same names are added at start-up.
- `delivery-static`: the outcome of an export in `delivery.readStaleStatus` has `reason`, and an export that stops on an
  unexpected error is recorded as failed, where the last success stayed.
- `delivery-static`: the publish status of an entry names the cause of `error` in `reason` and that of `staleError` in
  `staleReason`, and each entry of `failures.outputs` of `delivery.readTypeStatus` has `reason`, for a failed render as for
  a file that was not deleted. `DELIVERY_REASONS` lists the values with the situation each stands for: the storage reasons,
  `render-timeout`, `render-failed`, `render-unavailable`, `render-threw`, `formats-disagree`, `asset-reserved`,
  `asset-invalid`, `reserved` and `no-path`; the README has the table. The field is left out when the cause is not known,
  also in `exports`, and for an error stored before the upgrade. A renderer names one of the values that start with
  `storage-` or `render-` itself in `details.reason` of its failure. Two nullable columns of `delivery_publish_status`, `errorReason` and `staleReason`, are
  added at start-up.
- `replication-sqlite`: after a snapshot the store refused at the only attempt, before it took a byte, the next sync ships
  frames without removing anything, so a key without the right to delete is enough. After any other failure, a thrown one
  and one after several attempts included, the snapshot is remembered and removed first.
- `authn-single`, `authn-multi`: a request may name the account it expects to act as, in the optional header
  `x-kestrel-account` (the `id` of `GET /me`, percent-encoded as by `encodeURIComponent`). `authn.identifyUser` and
  `authn.requireUser` then answer `409 CONFLICT` with `details.reason` `otherAccount` when the session belongs to
  another account, without counting the request as activity, and `401` when there is no session. Without the header
  nothing changes. `contracts`: `helpers/session` exports `ACCOUNT_HEADER`, `accountHeaderValue` and
  `OTHER_ACCOUNT_REASON`.
  A browser client takes them and `BACKGROUND_HEADER` from `helpers/session-headers`, which has no imports.
- `core`: a `KestrelError` may carry a `hint`, what the operator can do about the cause, given to `failure()` and
  `customFailure()`. It is written to the log line only; no answer, run result or observer event carries it.
- `core`: every line of a run carries `requestId` beside `runId` when it goes back to a request. A run an event starts
  takes it from the run `parentRunId` names while that is active, or from the new `requestId` of `ContextInput`.
- `events-direct`, `events-queue`: the event envelope carries the `requestId` the emitting run goes back to, and the event
  run takes it over, so its log lines are found with the id of the request that raised the event. A stored event without
  it runs as before, and an earlier release runs one that has it.
- `events-queue`: an entry of `events.listDead` has `requestId` and `failure`, with `runId`, `step`, `code` and `reason` of
  the event run that failed last. Where no run answered, `failure` has no `runId` and its `reason` names why: `run-threw`,
  or `pipeline-unknown` for a row whose pipeline the process does not have. The new nullable column `failure` of
  `events_queue` keeps it; a dead letter of an earlier release has none.
- `core`: `errorCodeOf(error)` of `@michaelthielemann/kestrel/logger` answers the `code` of an error, and the name the
  system has, such as `EDQUOT`, for an error number that Node has no name for.
- `core`: `errorData(error)` gives the log keys of a failure, with the texts of its causes, for a module's own lines.
  `logHttpCrash()` writes the line `http handler failed`, which `kestrel-h3` now writes too.
- `core`: `runEnd` of a run observer says in `retryable` whether a failed run can succeed without a change.
- `core`: lines of a throwing observer, `quiesce`, `health` or `teardown` hook carry the causes and the stack, and a run
  refused after `stop()` leaves a line.
- `core`: a run observer may implement `groupEnd`, called once for every atomic group with the pipeline, the number of the
  group, `waitMs` until it began, `holdMs` until its scope ended, and the verdict or the phase that failed. The event
  names no run, no request and no caller.
- `core`: a module may declare `usage(instance)` and return `ModuleUsage`, counters since its setup: `busyMs`, how long its
  calls ran, and `waits`, how long they waited for their turn. `kestrel.usage()`, also in the view `attach` gets, lists them
  per module. The core only collects them.
- `insights`: `load()` and the step `insights.readLoad` say what the process uses: its memory and the limit the system sets,
  its CPU, how busy and how late the event loop was, how long atomic groups and calls kept a store busy or waited for
  it, and how many of them it gave up or aborted. There is one sample a minute for the last hour and up to 360 for the
  whole time since the start, in a buffer that never grows; a restart empties it. No value is kept per account, address,
  request or run. Route it behind `insights.read` as `examples/minimal` does with `GET /admin/insights/load`.
- `persistence-sqlite`: the store declares `usage()`: how long its calls, transactions and checkpoints ran on the event
  loop, and how many calls outside an atomic group waited, waited longer than 10 ms or gave up at `acquireTimeoutMs`.
- `contracts`: `media-view@1` (`@michaelthielemann/kestrel-contracts/media-view`), what a visitor may see of files
  in one language: `viewsOf(ids, { locale? })` answers the public path, the texts, and whether a person or an AI made
  the file and each text, without the tool and the model; it leaves out a file in the trash. `media-default` provides
  it. `checksumsOf(ids)` answers the SHA-256 of the stored bytes, and of earlier bytes that show the same, and whether
  the file was ever `replaced`, for a module that keeps something made from a file. The shared suite is
  `@michaelthielemann/kestrel-contracts/media-view.contract.test`.
- `contracts`: `images@1` (`@michaelthielemann/kestrel-contracts/images`), the sizes of pictures: `picturesOf(ids)`
  answers the focus, the displayed dimensions of the original, and per size its dimensions, format, path and crop; a
  picture that cannot be read has no sizes and is left out. `images-default` provides it, where it provided no
  contract before; `images.attach` now lists the sizes by name, where their order differed from picture to picture.
  The shared suite is `@michaelthielemann/kestrel-contracts/images.contract.test`.
- `contracts`: `completeness@1` (`@michaelthielemann/kestrel-contracts/completeness`), which required places inside a
  stored value hold nothing: `gaps(target, value, limit)` answers their JSON Pointers in the order of the value and how
  many there are, `targets()` the fields it looks into. A missing member, `null`, `""` and `[]` hold nothing; `false`, `0`
  and blank text are values. The shared suite is `@michaelthielemann/kestrel-contracts/completeness.contract.test`,
  `testing/fakeCompleteness` an in-memory provider. `withoutEmptyTexts(target, value)` answers the value with `null` for
  each empty text at a place that may be `null`, `withoutUndeclared(target, value)` without the parts its schema does not
  declare, or why the value is too large to look for them. `helpers/completeness` has the rule itself, `isEmptyValue`,
  `documentGaps` for a whole document and `incompleteIn` for one in several languages; it runs in a browser too.
- `validate-jsonschema`: provides `completeness@1` beside `validate@1`, from two keywords of its schemas:
  `x-kestrel-filled` names the members of an object that must be filled before content goes live,
  `x-kestrel-filled-unless` exempts an object and everything below it. The check of a write ignores both, so a schema
  that has neither, and every write, behaves as before. `withoutEmptyTexts()` reads the types of the schema instead.
- `content-default`: the step `content.complete:<type>?<field>=<live>&initial=<state>` stands before a content write and
  refuses with 400, `details.reason` `incomplete` and the empty places in `details.gaps`, a write after which a live
  document would have an empty required field, its own or, with a `completeness@1` provider, one inside a field. A draft
  passes, and so does a save that takes a document offline. A draft save cannot empty a shared field another language
  shows live. Live content that already has a gap can be saved again only once the gap is filled, the row removed or the
  block hidden. Before `content.create` the step takes `&origin=new`. With `&origin=trash` it refuses nothing: the entry
  comes back in the state `initial`, or as it was where the type has none, and `content.dropTrash` names the empty places
  in the answer as `_incomplete`; `content.requireRestorable` takes the same `initial` and names both in its question.
  Both take `&address=<slug field>` for a type that `site-default` routes: a language that would stand live without a slug,
  or under one without its texts, counts as a gap, so the entry comes back offline where `site.indexPath` would refuse it
  until it expires. That was every live document with a translation where the languages share slug and state.
  With `&origin=revision` the message says that the revision stays in the history. Boot refuses a pipeline in which the
  step does not judge what is stored, such as one with `workflow.guard` between the step and the write. A pipeline without
  the step saves as before.
- `transfer-default`, `content-default`, `cli`: where the save pipelines run `content.complete`, an import puts no empty
  required field into live content. An entry that would go live with a gap is written in the initial state, with the
  note `incomplete` in its report; one that would replace live content, or whose type has no state that is not live, is
  `skipped` with reason `incomplete`, or with the reason that keeps it out without the gap too, such as `changed` where
  the import does not overwrite. The check pass names both before anything is written, per entry in
  `problems.incomplete` and as counts in the job's `incomplete: { total, areas }`, per choice of `includeBroken` and
  `removeHiddenBlocks` and per `conflictMode`; under one choice no entry counts both there and in `broken`.
  `kestrel transfer import` says how many entries it leaves out and how many it imports offline. A document whose
  languages share the state goes live with the entry that fills its last gap, and stays in the initial state when that
  entry fails or the job is cancelled; the default language of a document is written first. The derived pipelines run
  `content.complete` with `origin=import` and the new step `content.planComplete`; `contracts` declares what they pass
  on as `importGaps` and `importedDocument` (`@michaelthielemann/kestrel-contracts/importGaps`).
- `replication-sqlite`, `backup-blobstore`: with both on one database file and both restoring on start,
  `backup-blobstore` set up first now raises the boot warning `restore-order`, since after a lost disk the server would
  start from the backup and not from the replica. When that happens while the replica holds data, the start logs an
  error and `replication-sqlite` shows the health note `replica-unused` with the time of the data. List
  `replication-sqlite` first.
- `authn-multi`, `mfa-totp`: an applied `recovery` raises `user.passwordSet` and `user.secondFactorReset` through
  `events@1`, with the actor `recovery` and the account id, so a project's event triggers can write an audit entry and
  notify the account's owner. Both modules declare the events in `emits` and use `events@1` when one is configured;
  without a trigger the event stays pending and follows at the first start that has one. Nothing is sent for an account
  deleted in the meantime, and `restore --to local --scrub-accounts` clears the account ids of pending events. An `events@1` provider of
  your own that requires `authn@1` now fails the boot with a dependency cycle. `helpers/events.recovery`
  holds the shared sending. While the accounts cannot be read, the warning names the cause.
- `delivery-static`: a field of `data.collections` can name a file of the media library, such as `photo` or
  `author.portrait`. The data file then holds its public object: address, name, type, size and dimensions, the texts
  in the language of the data file, whether a person or an AI made it and each text, and with a provider of `images@1`
  focus, displayed dimensions and sizes; `null` while the file is in the trash or gone. It needs providers of
  `media@1` and `media-view@1` that know every delivered language and a trigger on `delivery.markDependents:media`,
  and the start says what is missing. `delivery.resumeStale` exports such a collection in every pass.
  `publishedDataFields` names the published paths under `media`; `{ images: false }` leaves out those of the sizes.
  The type `DataMedia` is in `@michaelthielemann/kestrel-delivery-static/data-format`.
- `delivery-static`: the option `unlistedPaths` (default `[]`) names paths whose pages, each with everything below it,
  `sitemap.xml`, `llms.txt`, `llms-full.txt` and the search index leave out, while the pages are delivered as before.
  **Set it when the web server protects a folder of the site**, with a password for example: those files name or contain
  every delivered page, and Kestrel does not know what the web server protects. With `llms.full` the whole text of such
  a folder has been readable in `llms-full.txt` in every version so far, and `sitemap.xml` and `llms.txt` name its
  addresses, titles and descriptions. A changed list takes effect after the next start without a save: about a second
  later when the boot pipeline runs `delivery.requestIndexes` or with `dependencies.render: "background"`, up to five
  minutes later with `"events"` and only the usual `delivery.resumeStale` cron. With `"events"` and neither of them,
  boot warns, because then nothing asks for an index export. An entry that matches no delivered page logs a warning.
- `delivery-static`: the option `search: { enabled, maxTextChars, warnBytes }` (off by default) writes a search index
  file per delivered locale, `<prefix>_search/<locale>.json`, with the title, description, headings and plain text of
  every page the index files list, for a site search that runs entirely in the browser. The new step
  `delivery.exportSearchIndex` writes them; with `dependencies.render: "events"` it needs a trigger on the new event
  `delivery.searchStale`, checked at boot, and in the background loop it runs once no render is due. The new step
  `delivery.readSearchIndex` answers `GET /_search/:file`, and `delivery.readStaleStatus` gains `exports.search`.
  `delivery.exportIndexes` takes a page that is unpublished, deleted, moved, redirected or set to `noindex` out of the
  files and their gzip copies without waiting for a render. With a new database over the same store each published page
  keeps its old entry until it is rendered again. What a second process writes late, from an older
  configuration or an older read as during a rolling deploy, is put right by the next `delivery.resumeStale`, also when
  that process is closed in the middle of the write. `seo.noindex` thereby also takes a page out of the site
  search. `data-kestrel-search="off"` on an element keeps its text out; on `<main>` the address, title and description
  of the page stay in the file. A page that only the web server protects is in the files like any other unless
  `unlistedPaths` names it.
  `examples/minimal` turns the option on and serves the files.
- `delivery-static`: the option `search.collections` (default `{}`) names collections in the search index files, with a
  label per language, so that a search can say what a hit is and narrow the results to one collection. A collection in
  `data.collections` that has no pages can be searched as well: `title` and `text` name fields its data file holds, and
  `page`, `pageField` and `anchor` say where a hit leads. The search index file then says where the data file is; of the
  entries it holds only the ids that the delivered page has an element for. A hit leads only to a page of the same file:
  when the page is withdrawn or set to `noindex`, `delivery.exportIndexes` takes it out about a second after the save and
  logs a warning that names the collection.
  Without the option the files are the same bytes as before, and `version` stays 1.
  `@michaelthielemann/kestrel-delivery-static/search-format` exports the types of the files, `searchTargetsOf` and
  `searchValueOf`; it imports nothing, so code in the browser can use it.
- `delivery-static`: the option `data: { warnBytes, collections }` (no collection by default) writes the public entries of
  the listed collections as JSON, `<prefix>_data/<collection>/<locale>.json`, for pages that show, filter or search them
  without a server. A collection names the values an entry has while it is public (`liveWhen`) and every field to publish;
  **naming a field makes it readable by anyone**. There is no way to name all fields, and nothing publishes a field or a
  member of a json field that nobody named: `openingHours[].day` is one member, `{ whole: "openingHours" }` everything in
  the field, also what is added to it later. `department.name` writes a field of a referenced entry while that entry is
  public too. Boot refuses an unknown field, a field `liveWhen` compares, a field that holds blocks, a reference to users,
  to media or to a collection that is not listed, and a listed collection with a change, in any pipeline that has a
  trigger, that reaches no `delivery.markDependents:<type>`. For a type with pages each entry carries its path, and one whose page is not delivered
  or lies below `unlistedPaths` is left out; one with `seo.noindex` stays in, as in a public list. With a new database
  over the same store, an entry whose page is still online with its old file keeps its path. `itemsPerFile` splits
  the entries. The new step `delivery.exportData` writes the files; with `dependencies.render: "events"` it needs a trigger
  on the new event `delivery.dataStale`, checked at boot. An entry that is withdrawn, trashed or deleted leaves the files
  and their gzip copies about a second after the save, before a backlog of renders. `delivery.resumeStale` puts right what
  another process on the same database wrote late, with an older configuration or from older entries, also when it was
  closed in the middle of the write. The new step `delivery.readData`
  answers `GET /_data/:collection/:file` from the stored documents, and `delivery.readStaleStatus` gains `exports.data`.
  A link in rich text to something that is not published stands there as its text alone, without the id.
  `@michaelthielemann/kestrel-delivery-static/data-format` exports the types of the files, and `publishedDataFields` of
  its `./impl` names the published paths per collection in the notation of `anonymousFields`, for a composition that
  grants field rights: the module compares nothing with them.
  With a collection listed, **`/_data` is a reserved path**: no page or asset is written at it or below it, and boot warns
  about a page that was delivered there before, which needs another address.
  `examples/minimal` exports its published news and serves the files.
- `content-default`, `workflow-default`, `site-default`: the steps `content.translationRefusals`,
  `workflow.translationRefusals` and `site.translationRefusals`, each with `?deletedBy=<pipeline>`, say in a referrer
  answer asked with `?locale=` what removing that translation is refused for, under `translation`: `lastTranslation`,
  `live`, `publishedBelowLosePath` (per type and locale, with `count` and up to 5 `ids`), `ownSlugMissing`,
  `translationIncomplete`, the parent reasons (`parentMissing`, `cycle` and the others) and `taken`, `reserved`
  or `locale`. Boot
  warns when a step the answer needs is missing.
- `content-default`: the `CONFLICT` for removing the last translation carries `details.reason: "lastTranslation"`.
- `links-default`, `references-default`: the steps `links.reportScope` and `references.reportScope` answer
  `{ filtered }`: whether the report of the module leaves rows out for `ctx.identity` under `reportVerb`. A host that
  asked `authz@1` itself for every collection can run these steps.
- `links-default`: `links.report` lists broken links only, so an empty report does not say that every link was checked.
  `links.reportScope` therefore also answers `unchecked`, how many indexed links no check has reached yet, and
  `lastCheckedAt`, when one was last checked. Both leave out the collections the report leaves out for the caller. A
  client can tell that every link was checked only when `unchecked` is 0 and `lastCheckedAt` is set; 0 with
  `lastCheckedAt: null` means that no link is indexed.
- `delivery-static`: a publish status carries `sourceUpdatedAt`, the `updatedAt` of the document the render read, so a
  client can tell the render of its own save from a late render of an earlier version; `null` when unknown.
- `references-default`: `references.referrers` and `referrersMany` take `?deletedBy=<pipeline>` and then answer
  `refusals`, one per referring document when that delete pipeline runs `references.guard` for the target.
- `site-default`: the step `site.refusals:<type>?deletedBy=<pipeline>` adds to those `refusals` the child pages and
  mounted collections `site.indexPath` of that pipeline refuses over. It needs `deletedBy`, and boot warns for a
  referrer pipeline that leaves it out.
- `contracts`: the helper `helpers/deleteRefusals` with the shape of a refusal, whose `reason` is an open string
  (`"reference"`, `"child"`, `"mount"`).
- `cli`: `kestrel user reset-mfa <name>` removes the second factor of an `mfa-totp` account on a stopped server and ends
  its sessions; with `requireEnrollmentCode` it prints the enrollment code the next setup needs.
- `redirects-default`: the step `redirects.coveredPaths` answers which of `payload.paths`, or else of `result.paths`,
  a stored editor rule redirects.
- `delivery-static`: the step `delivery.markPaths` marks the `live`, `error` and gone outputs at the paths in
  `result.paths` for a re-render (redirected ones are the job of `delivery.markWithheld:redirected`),
  `delivery.markWithheld:redirected` and `delivery.markWithheld:gone` every output withheld for that reason, and
  `delivery.servedPaths` answers the paths of every live, failed and withheld output. After a routing change, run
  `delivery.markWithheld:redirected` before `delivery.servedPaths`, the path filter and `delivery.markPaths`.
- `content-default`: the declared content model is stored, one row per type in the collection `content_model`, and
  compared with the declared one at every start. A field that is no longer declared (`model-field-removed`, or
  `model-field-renamed` next to a new field of the same type), a changed `localized` flag, a locale or a type that
  is no longer declared, a rename whose values were not copied (`model-rename-uncopied`) or whose successor differs in
  type (`model-rename-mismatch`) is a boot warning that stops a deploy, until the config acknowledges it with the new
  keys `renames`, `dropped` and `droppedLocales`. The first start on a database without rows reports nothing. The
  warning texts name the two-release path for retiring a field; see
  [Upgrading](docs/upgrading.md#the-content-model-is-stored-renames-and-removals-are-acknowledged). A field whose
  storage type changes between `string` and `json`, or `number` and `boolean`, while values are stored now fails the
  start, naming the collection and the field; it cannot fire on the first start of 7.0, so it is not breaking.
- `contracts`: `CollectionOptions.retiredFields` of `persistence@2` lists fields outside the schema that the caller gave
  up; `persistence-sqlite` keeps their values and does not report their columns as unexpected.
- `core`: `boot()` takes `localStart: true` for a start of the release on a copy of the data. `Kestrel.start()` then starts neither the scheduler nor the event consumers and logs a warning that says so, and every module reads `localStart` in the dependencies of its `setup()` ([Local starts](docs/submodule-template.md#local-starts)). `LOCAL_START_ENV` (`KESTREL_LOCAL_START`) and `localStartRequested()` name the variable a host reads to pass it. `kestrel start` and the server of a host package do; `kestrel update` sets the variable for every local start of the release, so the start for content migrations and for the check of the stored data no longer runs queue workers, cron pipelines or event-triggered pipelines on the copy.
- `replication-sqlite`: `replication.readStatus` has the note code `local-start` while the process is a local start.
- `replication-sqlite`: a sync that finds a generation of another process newer than its own says so, also when another
  writer was noted before: the note `other-writer` and a warning name both generations, what a start on an empty disk
  would not bring back and what to do. The note goes away once a snapshot of this process is the newest again. It stayed
  until the restart, and only the first key another process wrote was ever reported, so the last changes of the process
  before a restart hid a second server that came later. The warnings of both findings carry a `hint`. No sync makes an
  additional call to the store for it. Once a listing has shown `origin.json`, which
  marks a placed restore, in a generation newer than the one of this process, the note has the new code
  `restore-elsewhere` until the restart: either process can then be the one that is to go on, and the text says what to
  do in each case.
- `replication-sqlite`: once the process that wrote a newer generation has ended in order (`sealed.json`) and two
  listings five minutes apart show that generation as the newest, a sync writes a snapshot of the running process over
  it and logs a warning. A start on an empty disk then restores the data of the running process, where it restored that
  of the ended one until the next daily snapshot. A daily or manual snapshot that goes over such a generation first logs
  the same warning. That generation and the later ones of the process carry the new file
  `supersedes.json` while the other generation is kept, and a start that rebuilds the database from one of them warns
  and carries the new note code `superseded-generation`, which names the other generation and how long it is kept. Two processes on one replica stay unsupported; the one that still runs wins
  ([Another writer](packages/replication-sqlite/README.md)).
- `replication-sqlite`: `replication.readStatus` and `GET /admin/replication/status` return `newerGeneration`: the
  generation a start on an empty disk restores now, when a snapshot of this process would take its place, with its time
  and its origin (`other-process` or `placed-restore`), else `null`. It lets a client ask before
  `replication.snapshot`, also for a placed restore without a second process, which no note reports. It comes from a
  listing at most a minute old, and says `replicaChecked: false` with a reason when the replica could not be listed.
  Reading the status lists the replica at most once a minute for it and waits for the store for at most three seconds.
- `replication-sqlite`: `replication.snapshot` and `POST /admin/replication/snapshot` take the optional
  `expectedNewerGeneration`, the name the status gave or `null`. When the listing every snapshot starts with shows another
  newer generation, such as one uploaded since the status was read, the answer is 409 `NEWER_GENERATION` with its
  `generation`, `at` and `origin` in `details`, and nothing is written. Without it a snapshot is taken as before.
- `replication-sqlite`, `backup-blobstore`: a local start without the database file is refused with the boot error code
  `local-start-without-database`. `KESTREL_LOCAL_START` is then set on the deployed app by mistake, which would start empty
  on a new disk, and the next ordinary start would bring the replica or the backup back over what was saved.
  `requireLocalStartDatabase(file, module)` of `@michaelthielemann/kestrel-contracts/helpers/local-start` does the same for
  a module of your own.
- `core`: `writeBootReport(kestrel)` and `BOOT_REPORT_ENV` write whether a boot was a local start, and its module warnings, into the file the variable `KESTREL_BOOT_REPORT` names; `kestrel start` calls it after the boot, and `kestrel update` sets the variable for the local start of the release.
- `core`: a boot warning has an optional field `hint`, which says what to do about it, while `message` says what is wrong
  and why. A module passes it with `kestrel.warn({ check, message, hint })`. It is in `kestrel.warnings`, in the
  manifest, in the data of the log line and in the boot report; `insights.readManifest` answers it as `warnings[].hint`,
  `kestrel check` and `kestrel manifest` print it as a line `hint: …`, and `kestrel update` shows it below the question
  `database-check`. A warning without a certain fix has none.
- `core`: `ModuleWarning.stopsDeploy` marks a boot warning that is safe to start with but not to deploy. `kestrel check
  --db <file>` starts the project on a copy of a SQLite database, reports these warnings as errors under
  `db.problems`, and exits with `2` for a file that is no database or a project without `persistence-sqlite`.
- `media-default`: the refusal of an upload or replacement whose metadata cannot be removed carries
  `details: { reason: "metadata-format", format }` (the sniffed type) or `{ reason: "metadata-unreadable" }`, and every
  entry of `failed` and `copyFailed` of `media.stripStored` carries `reason`: `missing`, `unreadable`, `not-as-recorded`,
  `copy-write` or `unknown`. An original that is not the one the row records is left as it is. A client words the failures without comparing messages.
- `revisions-default`: working copies for live pages. With `workingCopies: ["pages"]` in the module config, an edit to a
  locale whose status is live is stored in the table `revisions_working_copies` instead of changing the page, and a
  person with the right to publish applies it later. The steps `revisions.saveCopy`, `readCopy`, `applyCopy`,
  `dropCopy`, `keepLive`, `markCopies` and `listCopies` take the collection as their argument. `saveCopy` and
  `applyCopy` require the `expectedUpdatedAt` of the copy as the caller read it and answer `409` with
  `details: { reason: "stale", updatedAt, copy }` otherwise; `applyCopy` then makes the update behind it require the
  `updatedAt` the copy began from, and with `?distinctEditor=true` refuses, with `details.reason: "sameActor"`, everyone
  who saved into the copy (`saveCopy?distinctEditor=true` is what remembers them). An apply to a changed page answers 409 with `details.pageChanged` and the base snapshot (`null` once pruned, or when too large to be kept). `saveCopy?rebaseOnto=<updatedAt>` moves the
  base of a copy to the page it was merged against, so a copy whose page changed can be applied after the merge. `keepLive` refuses, with
  `details.reason: "workingCopy"`, a write to a live locale unless it sets the status alone to a value that is not live;
  with `?origin=import` it lets the write pass. `dropCopy?absorb=true`, behind the update of an offline page, deletes
  the copy only when the write carries a field other than the status and the query parameter `copyUpdatedAt` names the
  stored state of the copy; otherwise the entry is saved, the copy stays and the answer carries `_workingCopy: true`.
  `readCopy?base=true` adds `base`, the content the copy started from, or `null` when that revision is pruned or too large to keep its content. A discard
  by `dropCopy` requires `expectedUpdatedAt` and answers `400` without it. A booted pipeline that runs `content.update` or `content.set` of a
  listed collection without `keepLive` in front of it, in the same atomic group, stops the boot unless it applies a copy.
  A copy names nobody: `readCopy` says only whether the caller saved into it, and the table keeps the id of the last
  person who saved, for that and for the clean-up when an account is deleted, and the ids of all of them only where
  `distinctEditor` is in use. `reassignAuthor` moves both. Without `workingCopies` the table stays empty and the module
  behaves as before; with copies stored and the option off, boot logs how many there are. A copy over
  `maxSnapshotBytes` is refused with `details.reason: "tooLarge"` and never stored empty.
- `transfer-default`: an import pipeline runs `revisions.keepLive` of the save pipeline it mirrors with
  `origin=import`, as it does `workflow.guard`, and leaves `revisions.dropCopy` out, so an import never deletes a
  working copy.

- `content-default`: the step argument `filter=<field,field>` of `content.list`, for example
  `content.list:pages?status=published&filter=category,date`. A request may then filter by those fields with
  `?field=value`, `?field[eq]=value`, `?field[in]=a,b` and, for `number`, `date` and the system timestamps,
  `?field[gte]=` and `?field[lte]=`; one operator per field. A localized field is filtered on the column of the
  requested locale. The step describes the parameters, refuses a value or operator that does not fit with
  `details.reason` (`invalid-filter-value`, `unsupported-filter-operator`, `conflicting-filter-operators`), and leaves
  the filtered fields in `searchedFields`, so `authz.fields` refuses a filter by a field the caller's grant does not
  name whole. A fixed filter of the argument cannot be overridden; `filter=` together with `fallback=true` fails to boot.
  Without the argument the step behaves as before.

- `content-default`: `content.list` with `filter=` also reports the fields it filtered on in `searchedFields`, system fields
  excepted, so `authz.fields` guards them as it does a search; `searchedFields` itself is unchanged.

- `authz-roles`: the 400 of `authz.fields?shape=list` for a sort, search or filter by a field the grant does not name
  whole carries `details.reason` `unreadable-field` and `details.field`.

- `events-queue`: `events.retryDead:all` answers `{ retried, skipped }`, `skipped` being the number of dead rows it left out
  because their abandoned run is still going; `events.listDead` gives each entry a `reason`, `"abandoned"`, `"crashed"` or
  `"failed"`, which names why the row is dead. `EventsQueue.retryDead()` and `DeadEntry` carry the same fields.

- `authn-multi`: the steps `authn.listSessions`, `authn.endSession` and `authn.endOtherSessions` list the caller's own
  live sessions (start time, last request time, the current one marked), end one of them by its opaque handle or
  every other one. Ending the current session also removes the session cookie. A handle of another user's session
  answers 404. The steps read the stored session rows as they are and record nothing new; `authn@1` is unchanged.
- `workflow-default`: `workflow.guard:<c>?origin=trash` guards the write that puts a document or a translation back from
  the trash. It comes back in its stored state when that is the initial state or the caller holds, through `authz@1`,
  the permission of a transition into it; otherwise in the initial state. Without the origin a restore wrote the
  stored state as it was, so a caller with `<c>.write` could bring an entry back live. `workflow.guard` takes no origin other than `import` and `trash`.
- `validate-jsonschema`, `core`: a `VALIDATION` answer lists each property a closed schema refuses
  (`additionalProperties: false`) in `details.unknownProperties: [{ path, property }]`, next to `details.problems`: the
  answer of `validate.check` and the answer of a step whose declared `input` or `query` the run does not match.
  A key that only an `anyOf` branch or a branch of an undiscriminated `oneOf` refused is not listed, as the core does
  not report it. `path` is the object that carries the property, in the form of the answer's problem paths (`/` or `/blocks/0` for
  `validate.check`, `$` or `$.rows[1]` for the core). A client reads the field instead of the message text.
  `validateSchema()` takes an optional third argument that collects the refused keys, and the module's `Validator`
  gains `inspect()`, which returns the verdict of `check()` plus that list; `validate@1` is unchanged.
- `media-default`: the option `replaceOriginals` (default `false`) and the step `media.replace`. With the option, the step
  puts the bytes of one uploaded file under the id of a ready item and keeps its blob key, public URL, name, folder and
  texts; `size`, `checksum`, `width`, `height`, `provenance` and `updatedAt` follow the new file and the public copy is
  written again. The new file must be published as the same type as the stored one, otherwise the step answers
  `UNSUPPORTED` with `details: { reason: "type-mismatch", expected }`; the same bytes again change nothing, and the steps behind it run again, so a
  request that did not get to its end is completed by sending the file again.
  Without the option the step answers `CONFLICT` with `details.reason: "replace-disabled"` and `media.serve` keeps
  answering originals as `immutable`. With it, `media.serve` answers `no-cache` and an `ETag` of the stored checksum
  instead, which the HTTP transports already turn into a 304 for a matching `If-None-Match`. Turn it on only where every
  host serving `/media/` revalidates originals; a browser or CDN that loaded a file as `immutable` before keeps it for up
  to a year. The earlier bytes are overwritten for good; a write that fails halfway puts them back or, when the store refuses that too,
  logs the key and marks the row until the file is sent again. A file that is moved to the trash or deleted meanwhile has no public copy
  afterwards, and the step answers `CONFLICT` with `details.reason` `trashed` or `deleted`. With the option `media.syncPublic`
  compares the checksum of every public copy, which takes one `get` of the blob store for each file; run it once before the option is switched off again. A second replacement of the same item is refused with `CONFLICT` (`details.reason: "replace-in-progress"`) while one holds the claim the row carries (`replaceClaim`, `replaceUntil`; a claim that outlives `uploadStaleAfterMs` can be taken over), across processes too; `media.stripStored` takes the same claim and `media.syncPublic` leaves a held item's public copy alone. Also `Media.replace` and `Media.originalsReplaceable` on the
  module's own interface; `media@1` is unchanged.
- `images-default`: step `images.refresh` (id from params or payload, or `ids`) plans the stored variant rows of an item
  again from its current original and renders every variant again at its path that does not show it yet, for an item whose
  original was replaced. A pipeline runs it on `media.replaced`, next to `delivery.markDependents:media`. Each size notes the
  checksum of its original, and where the originals come with `media-view@1`, `images.sync` and `images.resume` render the
  sizes again that show an earlier one, so a lost event is made up for, also for sizes stored by an earlier release. An
  original that is not the recorded one is not rendered: the log says so (`original-not-as-recorded`), and the job of `images.sync` counts the picture as failed.
- `content-default`: the step `content.expect:<type>` compares the stored `updatedAt` of the document of `params.id`
  with `?expectedUpdatedAt=`, declared in `requiredQuery`, and answers the stale `CONFLICT` or `NOT_FOUND`, without
  writing. `content.expect:<type>?optional` compares a value that is sent and lets a run without one pass. It is for the
  pipeline of a write that is not `content.update`, `content.set` or `content.removeTranslation`, and for multi types. `GuardedWrites` gained `expect()`.
- `kestrel-ops`: a backup records the `siteId` of `<prefix>replica.json` in its manifest next to `env`. `restore` and
  `update rollback` compare it with the marker of the environment's replica before they stop the app, and
  `update deploy` refuses a marker that holds no readable `siteId` before it stops the app. A marker that names
  another site, or none that can be read, ends the run with exit 1, naming both values, the backup and the key; a
  replica without the file, and a backup that records no site, proceed with a line saying so. `kestrel-ops` never
  writes or changes the file.
- `contracts`: `persistence@2` carries `CollectionOptions` and `IndexDeclaration` for secondary indexes, and
  `helpers/persistence` exports `checkedIndexes`, which validates a list of declarations the way every provider
  must (a wiring error for `id`, an unknown field, an empty list or a field twice within one list; identical lists
  are one index). `fakePersistence` and `ownedPersistence` take the third argument; the fake validates it and
  otherwise ignores it. `testing/findMany` exports `findManyOf`, which builds the overloaded `findMany` of a test
  double from one function.
- `persistence-sqlite`: `ensureCollection` creates the declared indexes as `<collection>_idx_<12 hex digits of the
  SHA-256 of the JSON field list>`, drops one that a call with `indexes` no longer declares when every field of it
  is in that call's `schema`, never touches a unique index, and logs a warning with the collection and the
  duration when one build takes longer than a second. `declaredIndexName` in `./impl` gives the name.
- `events-queue`, `revisions-default`, `references-default`, `links-default`, `delivery-static`, `authn-multi`,
  `workflow-default`, `audit-persistence`, `images-default`, `transfer-default`: the collections these modules
  own declare the indexes their queries read through, so a read by a document, a job, a user or a queue state is no
  longer a scan over the table.
- `content-default`: the config key `indexes` declares secondary indexes per type, `{ pages: [["slug"], ["title",
  "updatedAt"]] }`, as lists of field names of the model or `createdAt` and `updatedAt`. An index that names a
  localized field is built for every locale, each with that locale's column. A type or field the model does not
  have fails the config. The module always passes the full list, so removing an entry drops its index.
- `upgrade`: the rule `contracts/persistence-v2` lists each module of the project that requires or optionally uses
  `persistence@1`.
- `validate-jsonschema`: the format `timezone` accepts a string that names an IANA time zone, as
  `new Intl.DateTimeFormat("en", { timeZone })` of the running Node does, aliases such as `Europe/Kiev` and `UTC`
  included, and refuses any other string, also one with surrounding spaces, a UTC offset such as `+02:00` or the case of a name changed (`europe/berlin`). A value that is not a string is left to
  `type`, as for every format.
- `content-default`: a type with a localized field records when each locale's localized content last changed and, for a
  translation, the state of the default locale it was saved on, in system columns outside the `content@1` document.
  New steps `content.translationState`, `content.translationStates` (up to 200 ids) and
  `content.markTranslationCurrent` read where each locale stands, whether a translation is stale because the default
  locale changed after it, and confirm a translation as current without touching content or `updatedAt`; the last
  checks `expectedUpdatedAt` when it is given and requires it with `content.markTranslationCurrent:<t>?expectedUpdatedAt=required`.
  `stored` of a locale says that something was saved in it, also where it lacks its address and the document does not exist
  there yet. A time that is not known is `null`.
  A change of a localized `enum` field, such as a per-locale status, does not count. Upgrading: a document stored
  before the update has no stamps and shows its translations as current until its default locale changes, so one
  that was already out of date at the upgrade is not marked; a write made by an older version after a downgrade
  records no stamps either, and later writes by this version do not reconstruct them.
- `core`, `contracts`: a step description may declare `storesDocument: false`, for a step of a `content@1` provider that
  writes `result` and may answer `409` but stores no document. `isContentWrite` and `contentChangeOf` of
  `helpers/content-writes` take such a step as no content write, so `revisions-default`, `references-default`,
  `links-default` and `workflow-default` ask no companion of it and its `409` stays declared in the OpenAPI output.
  `content.markTranslationCurrent` declares it. Boot refuses a `storesDocument` that is not a boolean with
  `invalid-store-flag`.
- `content-default`: a trash for documents. `trashRetentionDays` in the config enables `content.trash` and
  `content.trashTranslation`, which keep a document with every locale, or one translation, in the persistence
  collection `content_trash` in front of the removal; `content.listTrash`, `content.selectTrash`,
  `content.selectAllTrash`, `content.selectExpiredTrash` and `content.purgeTrash` list, select and delete entries
  for good, and `content.loadTrash`, `content.requireRestorable` and `content.dropTrash` write one back through
  `content.createWithId` or `content.update` with `origin=trash`, `content.planImport` and `site.planImport`. With that
  origin an entry comes back as it was stored, also without a value in a required field, such as one the model requires only
  since the delete; everything else is checked as in every write. `content@1` is unchanged.
  The trash records who deleted an entry only with `trashRecordsActor: true` (default `false`);
  `content.anonymizeTrashActor` clears the recorded deleter of a user who is deleted, and a start without the switch
  clears the deleters stored before, so `content.listTrash` never names one, `content.listTrash` answers
  `recordsActor`, and `content.requireRestorable` takes `liveField` and `live`, or `always`, to refuse a live
  document, or a translation that comes back onto one, unless the request carries `confirmed=true`; its path refusal names the entry that holds the path as `details.holderId`. When the stored document it needs for one of these answers
  cannot be read, the step ends with that failure and nothing is restored. A restored locale keeps the
  translation state it had when it was trashed (`TranslationStates.restore`): `content.dropTrash` puts the stamps back,
  so a restore does not confirm a translation as up to date. `content.loadTrash` also finds a deleted document by
  `<document id>@<updatedAt>`, the version it was deleted in, and `content.dropTrash` names the translations a restored
  document left in the trash in `detachedTranslations` (`kestrel-contracts/detachedTranslations`).
- `revisions-default`: `revisions.removeTrashed:<collection>` drops the revisions of the entries a select step of the
  content trash selected, so the history stays as long as the entry. `missingWriteCompanions` takes an `instead`
  list on a companion, and the boot warning for a delete without `revisions.remove` accepts `content.trash`; a
  pipeline that runs `content.purgeTrash` for a recorded collection without `revisions.removeTrashed` boots with the
  warning `write-without-revision`.
- `validate-jsonschema`: `validate.check:<type>.<field>?origin=trash` checks an entry the trash brings back. A value outside a
  bound of its schema passes, such as `maxLength`, `maximum` or `maxItems`, and so does one that breaks a rule of
  `x-kestrel-rules`, also inside a block, and `integer` accepts any number; type, structure, allowed values, the keyword
  `pattern` and `format` are checked as in a save. Boot refuses it in a pipeline
  without `content.loadTrash:<type>` before it. A restore pipeline a project wrote itself needs the argument, see
  `docs/upgrading.md` § Restoring published documents from the trash. A choice that is not offered now passes too: an `enum` that carries the
  new keyword `x-kestrel-choice: true`, or that is the whole field, and `content.dropTrash` names each such value as
  `_unoffered`. An `enum` field of the content model is taken in the same way. Boot refuses the mark where it tells the
  branches of a union apart, and where a condition of the schema asks for more than filled places and bounds, every
  option is judged and `kestrel check` says so. A bound in a union whose
  branches nothing else tells apart stays judged, and `kestrel check` names it.
- `core`, `openapi`: a step description may list in `requiredQuery` the parameters of its `query` a run must carry.
  The runner answers a run without one with `VALIDATION` before the step, with
  `details.problems: [{ path: "$.<name>", message: "is required" }]`, and the OpenAPI output marks the parameter
  `required`. Boot refuses a name that `query` does not declare, and a pipeline with a cron or event trigger whose
  step lists one, since such a run never carries a query.
- `content-default`: `content.update`, `content.set` and `content.removeTranslation` take the argument
  `expectedUpdatedAt=required` after the type, for example `content.update:pages?expectedUpdatedAt=required`. It makes
  the precondition required: a write without `?expectedUpdatedAt=` answers 400 `VALIDATION` naming the parameter and
  writes nothing, and the description lists it in `requiredQuery`. Without the argument the parameter stays optional.
  `transfer-default` drops the argument from the import pipelines it derives.
- `transfer-default`: after the check pass, every entry of `transfer.report` carries
  `overwrite: { action, reason, requires }`, what `transfer.confirm` with `conflictMode: "overwrite"` does with it:
  `action` `replace`, `write`, `unchanged` or `skip`, the skip `reason`, and in `requires` the options
  `includeBroken` and `removeHiddenBlocks` without which the import skips it instead. The answer comes from the same
  planning the import runs, so a client need not rebuild it from the verdicts: a medium in conflict with a stored one,
  a changed document of a collection without an update route and a changed entry without a stored counterpart are
  never replaced, and a changed document whose path another entry takes first is. The job carries
  `overwrite: { total, areas }` with the number of entries replaced under each choice
  (`{ neither, includeBroken, removeHiddenBlocks, both }`) in total and per area, and in phase `checked` `blocking`,
  the number of changed, conflicting or invalid entries, and `stopBlocked`, whether `conflictMode: "stop"` refuses to
  start; all three are `null` where they do not apply.
- `transfer-default`: after the check pass, the job carries `broken: { total, areas }`, the number of entries an
  import without `includeBroken` skips with reason `broken-reference`, in total and per area of `summary`, each as
  `{ skipped, skippedOverwrite }` for `conflictMode` `skip` or `stop` and for `overwrite`, decided by the same planning
  the import runs, so a client knows whether to offer `includeBroken` without paging through the report; `null` before
  the check pass and for an export.
- `transfer-default`: the job carries `omittableBlockFields`, per collection the block fields `omitHiddenBlocks`
  applies to, resolved by the code that refuses the option: for an import from staging on, the `json` fields of the
  file that the collections' export routes name in `blockFields` (`transfer.check` refuses the option while it is
  `{}`), for an export the `blockFields` of its chosen collections, resolved when it started; `null` before an import
  is staged. Step `transfer.describeExport`, wired as a `POST` behind the export permission, takes the body of
  `transfer.startExport` and answers `{ omittableBlockFields }` for that choice without starting an export, with every
  validation refusal (`400`) of the start, so a client offers `omitHiddenBlocks` exactly when the start accepts it;
  the limit of one running export per user (`409`) is not predicted.
- `transfer-default`: while an import runs its waves, the job carries `step: { current, total }`, the running wave
  as the `current`-th of the `total` waves the import planned; `null` before it planned, in the relink pass, in every
  other phase and for an export. Steps `transfer.running` and `transfer.readRunning:<kind>` list the jobs that have
  not ended yet, of either kind or of one, oldest first and at most 100, as
  `{ items: [{ id, kind, phase, createdAt, mine }], total }`, where `mine` is true for the jobs the caller
  created, so that every caller the route's permission admits sees that an import or export is running, without
  the creator's id.
- `validate-jsonschema`: the keyword `x-kestrel-ascending` on an object schema lists two or more property names, for
  example `"x-kestrel-ascending": ["from", "to"]`. For each adjacent pair the later value must not be smaller than
  the earlier one when both are finite numbers or both are strings (strings by UTF-16 code unit, so `"HH:mm"`
  compares correctly); a missing or `null` value or values of different types are not compared. The problem has the
  path of the later property and the message `must not be smaller than "<earlier>"`. A list with fewer than two
  names or with a non-string fails when the schema compiles. The keyword is always registered and needs no option.
- `images-default`: every entry of `failed.recent` in `images.readStatus` and `GET /admin/images/status` carries
  `code`, the stable code of its `error` text: `undecodable`, `render-timeout`, `content-mismatch`, `render-failed`,
  `empty-render`, `storage-write-failed`, `attempts-exhausted`, or `unknown` for a row stored before codes were
  recorded. The codes are exported as `IMAGE_FAILURE_CODES`, with the type `ImageFailureCode`, from
  `@michaelthielemann/kestrel-images-default`; the variant rows gain the column `errorCode`, added at start-up.
- `references-default`: every entry of `references.referrers:<target>` and `references.referrersMany:<target>`, of
  `GET /admin/references/to/...` and of `details.referrers` in the `CONFLICT` of `references.guard` carries `locales`,
  the locales under which the document references the target, sorted and unique. It is empty when any of the
  document's references sits in a field that is not localized, because the use then holds in every language.
- `replication-sqlite`: `replication.readStatus` and `GET /admin/replication/status` return `notes`, a list of
  `{ code, text }` with one entry per hint of the module's health, next to the unchanged `note`.
  `@michaelthielemann/kestrel-replication-sqlite` exports the codes as `REPLICATION_NOTE_CODES`, with the types
  `ReplicationNoteCode` and `ReplicationNote`. The notes about a prepared, applied, superseded or rejected restore, an
  unused replica and a log that cannot be written back have the files, times and generations of their text as fields
  too; `docs/api.md` lists them per code.
- `bulk-default` (new package `@michaelthielemann/kestrel-bulk-default`, module `bulk/default`, no contract, needs
  `persistence@2` and `events@1`, for media also `media@1`, for translations from the trash also `content@1`; with `workflow@1` a
  start refuses a comment the transition does not take): one action on many entries as a stored job that goes on after the
  tab is closed and after a restart. `deriveBulkPipelines` builds, per route of the config, the pipeline each entry runs from the
  pipeline of the single entry, so that an entry is checked, written, announced and audited as if somebody had acted on it alone,
  with the rights the user has at that moment; the boot fails when a booted pipeline differs. `bulk.start:<pipeline>?action=<name>`
  stores the job and answers at once, and a second request with the same `requestKey` gets the same job; `&set.<field>=<value>` sets a
  field of the body every entry runs with, so that publish and unpublish can share one pipeline. `bulk.list`, `bulk.job`,
  `bulk.cancel`, `bulk.retry` and `bulk.remove` serve the user who started the job and nobody else. Each answer about a job
  carries the `body` and the `query` its entries run with. The folder of a move is corrected once, by the start, whose answer
  says so in `_corrected`. `bulk.advance` belongs in a cron
  pipeline and `bulk.removeUser` behind `user.deleted`. An entry that changed since it was selected is left alone, a passing failure
  is tried three times, a right withdrawn meanwhile stops the job, and documents that refer to each other are deleted in the order
  that works. An entry whose run ended between its write and its event is reported and not written again; a route names in `madeUpFor` the
  steps behind the write whose loss changes nothing, such as `events.relay` with `events-queue`. A failed entry names the `step` that
  refused it and says with `written` that its change is stored all the same, or, for a medium, with `writtenUnknown` that nobody
  knows whether it is. `bulk.finished` tells of a
  job that ended with failures or stopped; `bulk.advance` raises it again, with the same `eventId`, when the process ended before it
  was raised or `emit` threw. A route of kind `restore` brings deleted documents back from the trash, each with its
  translations, and a selection of kind `job` takes a bulk delete back: exactly the documents that job deleted. Content that
  somebody wrote in the language of a translation meanwhile is not overwritten: the translation stays in the trash. `bulk.job`
  answers in `corrected` the entries of which a restore removed U+0000 or a surrogate without its partner, or a change cleaned HTML of
  the body, each with `_corrected` as a single write answers it, with the language and without the text, and after a restore with
  the `documentId`. The collections `bulk_jobs` and `bulk_entries` hold no title and no time per entry; a job is removed seven
  days after its end. See `packages/bulk-default/README.md`.
- `presence-memory` (new package `@michaelthielemann/kestrel-presence-memory`, module `presence/memory`, no
  contract): shows who else has a record open. `presence.touch:<type>` marks the signed-in caller as present on
  `params.id` (the single document of a single type without one) and answers `{ present }`, the names of the others
  present there, never the caller's own and no times; `presence.leave:<type>` ends the caller's entry at once and
  `presence.leaveAll` every entry of the caller, for the sign-out pipeline. `presence.peek:<type>` answers for up to
  200 record ids who else is present on each, without marking the caller (`presence.peek:<type>?single` for the single
  document of a single type); it is off unless the config sets `peek: true`, and without that a pipeline using it is
  refused at boot. `presence.touch` and `presence.peek` belong behind the permission to write the type, which the boot
  does not check. An entry ends `ttlSeconds` (default 90)
  after its last touch; at most `maxEntries` (default 10 000) are held, and a new one beyond that pushes out the one
  touched longest ago. The name is the identity claim `nameClaim` (default `username`), else the identity id.
  Entries live only in the memory of one process: nothing is stored, emitted or logged, and with several processes
  the list is incomplete. `examples/minimal` wires `POST`/`DELETE /pages/:id/presence` and `presence.leaveAll` in
  `logout`.
- `inbox-default` (new package `@michaelthielemann/kestrel-inbox-default`, module `inbox/default`, no contract, needs
  `persistence@2`): short messages for one signed-in user, read and removed by that user alone. A message is a type
  and a few parameters, never finished text. `inbox.deliver:<type>?to=<path>&params=<paths>&unlessActor=true` runs in
  an event pipeline and stores one message for the user whose id sits at `to` in the event data, copying only the
  listed `params`; paths under `identity`, `ip` or `params` and a type outside the configured `types` fail the boot,
  `unlessActor=true` stores nothing when the event's own identity is the recipient, a repeat of the same event stores
  nothing, also after the message was removed, and a user's oldest messages beyond `maxPerUser` (default 100) go. Of a removed
  message only the id of its event and its expiry stay until then. `inbox.list`, `inbox.unread`,
  `inbox.markRead` and `inbox.remove` act on the caller's own messages only and take no user id from the request.
  `inbox.removeUser` deletes a deleted account's messages in a run its event started, and `inbox.prune` those older
  than `retentionDays` (default 30). Messages are stored in the collection `inbox_messages`, indexed by user and time
  and by expiry; the read state is yes or no, never a time. `inbox.deliver` and `inbox.removeUser` refuse a run no
  event started. The module raises no event and writes no audit entry. `examples/minimal` wires
  `GET /admin/inbox`, `GET /admin/inbox/unread`, `POST /admin/inbox/read`, `POST /admin/inbox/remove`, a message on
  `user.updated` and the clean-up.
- `workflow-default`: a planned transition that did not run can tell the person who planned it. The new cron step
  `workflow.emitMissed`, wired behind `workflow.emitDue`, raises the event `workflow.missed` once per schedule that was
  marked `missed`, with the document, the transition, the planned time and `blocked` (the code and of its details at
  most `locale`, `total` and `latenessSeconds`), and names no person. An event that failed or was cut off by a crash is
  raised again with the same `eventId`. `workflow.loadMissed:<collection>` reads the schedule again in the event run and
  puts the account that planned it, or its successor, into the payload as `userId`; it ends the run when the schedule was
  removed or planned anew. Without `workflow.emitMissed` in a pipeline nothing is reported, and adding it reports only
  what is missed from then on; a schedule planned before and missed afterwards counts. The new nullable column
  `announced` of `workflow_schedules` keeps what was reported. A schedule refused as `invalid` leaves one warning in the
  log with the text of the refusal. Boot warns when a pipeline raises `workflow.due` or `workflow.missed` and no trigger
  listens to it or none takes it for a collection that can be planned, and when one runs `workflow.loadMissed` while
  none runs `workflow.emitMissed`. `examples/minimal` stores a message in the inbox for a missed schedule.
- `authn-single`, `authn-multi`: `authn.checkRecipient:<path>?permission=<permission>` guards an event run that notifies
  one account. It ends the run without an error when the account is gone, deactivated or without the permission in
  `authz@1`, naming the reason and no account, and fails it when either cannot be read, so a queue repeats it. It writes
  no `identity`, runs only on an event trigger and refuses the boot without a provider of `authz@1`, which
  `authn-single` now takes as an optional dependency. `contracts`: `helpers/recipient` (`recipientSteps`,
  `recipientStepDescriptions`) builds the step for any authn module.
- `transfer-default`: `transfer.failed` is raised once, with `jobId`, `userId`, `kind` and `reason`, when a job ends in
  phase `failed` without finishing: an upload that is refused (a checksum that does not match, an archive that fails
  staging), or an export that cannot be read or packed. The module declares it in `emits`, so
  `audit.recordModuleEvent:userId` records it like `transfer.finished`. `transfer.finished` carries `failed`, the
  number of entries of an import that ended `failed` (0 for an export).
- `persistence-sqlite`: the optional `cacheSizeMiB` sets the page cache of the connection (`PRAGMA cache_size`). A
  cache that holds a scanned collection completely makes repeated scans faster and costs that much memory; unset
  keeps SQLite's default and issues no pragma.
- `media-default`: the optional config option `maxPixels`. With it, `media.upload` refuses an image with more pixels
  (width times height, read from its header) with `VALIDATION` before anything is stored; `details` carries
  `reason: "too-many-pixels"`, `width`, `height` and `maxPixels`. A repeat upload of a file already stored is still
  answered with that item, `media.uploadWithId` does not check it, and AVIF, HEIC and TIFF are not checked. The
  entries of `errors` in a multi-file `media.upload` answer carry the error's `details` when it has any.
- `contracts`: `helpers/user-names` holds `canonicalName`, `foldName` and `foldedNameClashes`, the name forms
  `authn-multi` stores and compares. `guardStorage` and `runShapeMigrations` of `helpers/shape-migrations` take
  `blobs` as optional, for a module that keeps no blobs; a migration that reaches for one then gets `TRANSIENT`.
- `upgrade`: `zod/describe-order` also reports, as a warning without an edit, a `.describe("secret")` that a later
  `.describe(…)` on the same node overwrites with no wrapper such as `.optional()` between them; zod keeps only the
  last description, so the mark is lost. Set `.describe("secret")` at the end of the chain.
- `delivery-static`: the step `delivery.readTypeStatus:<type>` lists what of one type needs a look: the 20 newest failed
  renders and refused file deletions with entry, language, address, `what` failed, the error, since when, and the
  attempts left, and the redirected and gone pages, each with the number of all. It takes every type of the content
  model, so `authz.require:<type>.manage` before it decides who sees the entries.
- `delivery-static`: `delivery.readStaleStatus` counts them over every type: `failures: { total, retrying, withoutType }`
  and `removals`, the addresses that still have a file that has to go. Outputs between two attempts were counted in
  `stale` alone, together with those that wait because contents changed; `retrying` tells them apart. `withoutType` counts
  the failures of types the content model no longer has, which only the log names.
- `delivery-static`: the option `orphanScanSeconds` (default `86400`, `null` turns it off) makes `delivery.resumeStale`
  list the page outputs under `prefix` that no status row owns, at most once per interval and only after the one-time
  removal is recorded and no output is marked, claimed or rendering. It reports and never deletes: one warning per
  scan with finds, which names the first 20 paths, and `delivery.readStaleStatus` answers
  `orphans: { at, count } | null`. Each scan costs one full `blobs.list(prefix)`. After upgrading, a deployment with a `prefix` ending in `/` does one full
  listing per day by default, which costs listing requests on a large S3 prefix; set `orphanScanSeconds: null` to turn
  it off. A prefix that does not end in `/` never scans and logs that once at startup.
- `content-default`: the config keys `liveWhen` (per type, the field conditions a live document meets) and
  `unfilteredPipelines` (per type, the pipelines that may read it unfiltered). For a type in `liveWhen`, a
  `content.get` or `content.list` step that an HTTP trigger reaches without `authn.requireUser` before it must state
  each condition in its argument, or the boot fails naming the pipeline and the step; a name in `unfilteredPipelines`
  that is no pipeline or has no HTTP trigger, or a type there without a `liveWhen` entry, is a boot warning. Without the keys nothing changes. The
  condition helpers both modules use, `isScalar`, `isStatable`, `stated` and `requirement`, are exported from
  `@michaelthielemann/kestrel-contracts/helpers/live-when`.
- `revisions-default`, `references-default`, `links-default`: a boot warning for a pipeline that saves, removes or
  removes a translation of a document of a type the module keeps without the module's step for that type:
  `revisions.record`, `references.index` or `links.extract` after a save, `revisions.remove`, `references.unindex`
  or `links.unextract` with a delete, and `revisions.removeTranslation`, `references.index` after it or
  `links.extract` after it with a translation removal. The step does not have to share the save's atomic group. The
  new `missingWriteCompanions` in `kestrel-contracts/helpers/content-writes` holds the rule; see
  [Companions of a Content Write](docs/pipelines.md#companions-of-a-content-write).
- `core`: a config record marked `.meta({ keys: "names" })` holds names, not field names: the manifest, `kestrel
  describe` and config errors no longer judge its own keys as credentials, so a lane, role, bucket or field called
  `auth`, `token-refresh` or `signature` stays readable; secret marks, URLs with credentials and credential-like keys
  further down stay redacted. `events-queue` lanes, `ratelimit-memory` buckets, `authz-roles` roles and fields,
  `content-default` types and fields, `delivery-static` types and `llms.headings`, `references-default` targets and
  schemas, `site-default` routes, `validate-jsonschema` schemas and `workflow-default` collections, states and
  transitions carry the mark, and `kestrel explain` names a pipeline's lane `auth` instead of reporting it unknown.
- `backup-blobstore`, `replication-sqlite`: the secret option `signingKey` signs the checksum of every backup,
  version, snapshot and WAL segment written with an HMAC-SHA-256 of the object's name, SHA-256 and size, stored as
  the new member `hmac` of the existing checksum file. With it, a restore refuses an object whose checksum carries no
  signature of the key or one that does not match, with `CONFLICT` and `details.signature`, so a writer to the store
  without the key can no longer replace an object together with its checksum. `requireSignatures: false` restores
  such objects with a warning while a key is introduced or replaced. Without `signingKey` nothing changes.
  `restoreFromBlobs` takes the key as `signing` and names objects restored without a valid signature in `unsigned`.
- `ops`: `app.replicaSigningKey` in `kestrel.environments.json` gives kestrel-ops the `signingKey` of the app's
  replica: the generations it places for a restore, a deploy or a rollback are signed with it, and a rebuild from
  the replica refuses an object without a signature of the key.
- `authn-multi`: a wrong current password in `changePassword` answers `VALIDATION` with `details.field: "current"`,
  and every `CONFLICT` of `createUser` and `updateUser` for a taken name, from the check before the write and from
  the database's unique index, carries `details.field: "username"`, so a client can tell them from other refusals
  without reading the message.
- `media-default`: the `CONFLICT` of `renameFolder` and `folderItems` (`media.renameFolder`, `media.listFolderItems`)
  carries `details` with `collection` `media_folders`, `field` `path` and `reason` `into-itself` (the target lies in
  the folder), `exists` (the target folder exists) or `not-empty` (the folder holds items or subfolders).
- `core`: `Trigger` has an optional `deliveryId`, the id of one delivery of an event to one pipeline: the same on every
  redelivery of it and different for every other, so a step can recognise a run it already handled. `events-queue`
  sets it to the id of the queue row it delivers; an event bus that never redelivers leaves it out.
- `audit-persistence`: `audit.recordModuleEvent:<member>` stores the trigger's `deliveryId` as the entry's `eventId`,
  so a repeated delivery of the same event through `events-queue` records nothing; without a `deliveryId` every
  delivery records an entry as before.
- `events-queue`: the config option `exclusiveStore` (default `false`) says that no other process uses the store. A
  process starting up then reclaims every `running` row before its worker starts, as if its lock had expired: a
  started run counts as a failed attempt, a row that had not started goes back to `pending`. Without it such rows
  still wait for `lockTtlSeconds`.
- `events-queue`: the config option `runTimeoutSeconds` (unset by default, below `lockTtlSeconds`) detects a run that
  does not end: once a run of this process has gone on that long, its row counts a failed attempt, the error is
  logged, and `events.readQueueStatus` names the run in the new field `blocked` of its lane, or in `worker.blocked`
  for the main loop, until it ends. The run goes on and the lane waits for it; a failure at its end is not counted a
  second time. `blocked` is `null` while no run is past the limit, and always without the option.
- `persistence-sqlite`: `@michaelthielemann/kestrel-persistence-sqlite/impl` exports `incompatibleColumns`, the check
  behind the `CONFLICT` of `ensureCollection`, with `IncompatibleColumn`, `TableColumn` and `COLUMN_TYPE`, the SQLite
  type of each field type. `kestrel-upgrade` depends on the package and runs the check on the stored columns.
- `content-default`: `FIELD_STORAGE`, the `persistence@1` type each content field type is stored as, is exported from
  `@michaelthielemann/kestrel-content-default/impl`.
- `upgrade`: `DataContentField` of a plugin's `dataModel` takes `type`, the `persistence@1` type the field is stored
  as; `kestrel upgrade data` compares it with the stored column of a `persistence-sqlite` collection.
- `upgrade`: `SourceRuleContext` and `RuleContext` carry `from`, the version `--from` names, for a rule whose finding depends on it.
- `upgrade`: `PLUGIN_API_VERSION` is `8`: `from` of `RuleContext` and `SourceRuleContext` and `type` of `DataContentField` are
  plugin API members that 6.1.0 does not have; `PLUGIN_API_MIN` stays `4`.
- `transfer-default`: `transfer.cancel` and `transfer.cancelJob:import` cancel an upload that is not staged yet and remove its
  parts, so it no longer counts against `maxOpenUploads`. The refusal `too-many-uploads` lists the open uploads in
  `details.uploads`, each with `id`, `size`, `received`, `createdAt` and `expiresAt`.
- `cli`: `kestrel transfer import` goes on with an upload of the same file that broke off.
- `core`, `h3`: `http.maxBufferedBodyBytes` and the handler option `maxBufferedBodyBytes` limit the bytes of request
  bodies held at the same time. A value without room for one body of `maxBodyBytes` beside the part for JSON, four times
  `maxJsonBodyBytes`, aborts the boot, and `createKestrelHandler` throws, with a text that names the smallest valid
  value. The `http` log line of a refused request has `reason: "body-budget"` with `pot`, `bufferedBytes`,
  `bufferLimitBytes` and a `hint` that names the option.
- `core`: `createBodyBudget(options)` creates the counter behind that limit for a host with an HTTP path of its own: `handleHttp`
  takes it as `budget`, hands its `read` callback a lease as the third argument and releases it once the run has ended;
  `readRequestBody` takes the lease as its fifth argument. `parseRequestBody` takes a callback as its fourth argument
  that gets the bytes of each multipart field, and `errorResponse` takes `details` as its fourth argument.
- `openapi`: the `503` of an operation with a request body names `details.reason` `body-budget` and `details.pot`.
- `core`: `jsonBodyLimit(maxBodyBytes?, maxJsonBodyBytes?)` returns the limit the HTTP trigger applies to a body that
  is not `multipart/form-data`, the smaller of the two with their configuration defaults, and
  `DEFAULT_MAX_BODY_BYTES` (10 MiB) names the default of `http.maxBodyBytes`. `kestrel upgrade data` measures stored
  documents against the limit a project's config yields.
- `core`: `cronSyntaxProblems(expression)` returns the parts of a cron expression outside the documented syntax, one
  message per part; the boot and `kestrel upgrade check` use it.
- `content-default`: `RESERVED_FIELDS`, the field names a content type may not declare (`sortable`, `filter`), is
  exported from `@michaelthielemann/kestrel-content-default/impl`.
- `site-default`: every `VALIDATION` field error of a save that `site.indexPath` refuses carries a stable `reason` code
  and the values its message names, as `taken`, `reserved` and `locale` did: `ownParent`, `parentMissing`,
  `homeHasNoChildren`, `homeHasNoParent`, `homeHasSubpages`, `cycle`, `tooDeep`, `parentWithoutSlug` (with `locale` and the nearest
  `ancestor` page without a slug), `publishedBelowLosePath` (with `affected`), `cascadeTooLarge` (with `cost` and
  `maxCascade`), `ownSlugMissing` and `translationIncomplete` (both with `locale`). The `VALIDATION` field errors of
  `site.indexMounts` carry one as well: `notMountable`, `mountNotAPageId`, `mountTargetMissing` and `homeHoldsMount`
  (with `collection`) and `mountTaken` (with `collections`), and their messages no longer print a page id. A client
  can translate every refusal without comparing texts. The values are ids, collection names and plain numbers, never
  a title. The package README lists the codes with their members.
- `media-default`: each stored original records whether its metadata was dealt with (`media_items.metadataState`:
  `pending`, `cleaned`, `clean` or `uncleanable`). A row without a state counts as `pending` for a JPEG, PNG, WebP or
  GIF and as `uncleanable` for an AVIF, HEIC, HEIF, TIFF or JPEG XL image, so a library stored by 6.x needs no
  migration. An upload sets the state, `media.stripStored` settles it and now answers `pending`, the number of
  originals still waiting; `Media.metadataStatus()` returns it with the originals that cannot be cleaned. While
  `stripImageMetadata` is on, boot reports the warning `metadata-pending` with the number and the step to run until a
  pass has left none, and, while `unstrippableImages` is `"reject"`, `metadata-uncleanable` with the ids of the stored
  originals that the setting would refuse today. `kestrel check` boots a scratch copy and does not read stored rows,
  so only the boot of the real instance reports them. A fresh installation never shows either, under either value of
  `unstrippableImages`.
- `images-default`: `images.prune` also accepts a size that has only retired paths left and removes them. The new
  collection `images_pruned` records each removed path.
- `transfer-default`: steps `transfer.readJob:<kind>`, `transfer.readReport:<kind>` and `transfer.cancelJob:<kind>`,
  the kind `import` or `export`, for a project that grants exports and imports separately. Each acts as
  `transfer.job`, `transfer.report` or `transfer.cancel` on a job of its kind and answers a job of the other kind with
  the same `404` as an unknown id, leaving it as it is; boot fails for a missing argument or any other kind.
  `transfer.job`, `transfer.report` and `transfer.cancel` serve jobs of either kind as before.
- `audit-persistence`: step `audit.recordModuleEvent:<member>` records an event a module emits with its own data
  and no event envelope, such as `transfer.finished`: the event named by the trigger, the time of recording, the
  acting user from the data's member `<member>` and, as params, the other members that are strings (at most 256
  characters), numbers, booleans or plain objects of counts (JSON of at most 4096 characters); nested records and
  arrays are left out. `audit.recordModuleEvent:userId` on `transfer.finished` records who ran an import or export,
  with `jobId`, `kind` and `counts`. Data with an event envelope answers `400`; boot fails for an argument that is not
  a plain member name and for the step on an event no module declares in its `emits`.
- `cli`: `kestrel transfer export` and `import` find the job and report operations of a server that wires the
  kind-scoped steps: an operation running `transfer.readJob:<kind>` or `transfer.readReport:<kind>` of the command's
  kind comes first, one running `transfer.job` or `transfer.report` otherwise. `--path transfer.job=…` and
  `--path transfer.report=…` give either.
- `persistence-sqlite`: `restartOnStorageFault` (default `false`, needs `reportStorageFaults`) reports an I/O error
  and a corrupt or foreign database file with `restartRequired: true`, so a liveness probe restarts the process; for
  a disk on which a restart rebuilds the database, such as an ephemeral disk with replication `restoreOnStart`.
- `authz-roles`: at `attach()` a boot warning (`module-warning`, check `unknown-pipeline`) for every entry of
  `publicWrites`, `rolelessPipelines`, `permissionlessPipelines` and `unlimitedPublicWrites` that names no booted
  pipeline, and for every entry of `unlimitedPublicWrites` that `publicWrites` does not name; the default entries
  `me` and `logout` are left out. `unknownPipelineWarnings` in `./impl` exposes the rule.
- `images-default`: the option `renderConcurrency` (1 to 16, default `1`), the most pictures one process renders at
  the same time over uploads, saved crops, the sync job, `images.resume` and background work.
- `images-default`: the option `isolation: { process: true, memoryLimitMb? }`, off by default, reads headers, decodes
  and renders in child processes. A crash, a kill, a process over `memoryLimitMb` or a render past `renderTimeoutMs`
  costs the variant one attempt and not the server; the new failure code `render-crashed` names the first two and
  `render-over-memory` the third. The start fails when no process can be started. It is no sandbox. Under systemd the
  unit needs `OOMPolicy=continue`.
- `images-default`: a boot warning (`module-warning`, check `resume-without-trigger`) when no trigger runs
  `images.resume`, which renders what still waited when the process stopped.
- `images-default`: a logged warning, at most one a minute, while a run has waited for its slot for longer than 60
  seconds. `events-queue` counts the wait into `lockTtlSeconds` and `runTimeoutSeconds`; the README names the wirings
  this concerns and the two ways out.
- `images-default`: a renderer passed as `deps.render` gets a `signal` in its options, aborted when the render exceeds
  `renderTimeoutMs`.
- `authn-multi`, `authz-roles`, `content-default`, `site-default`, `workflow-default`, `revisions-default`,
  `media-default`: each exports the values of its `details.reason` with the situation they stand for (`AUTHN_REASONS`,
  `AUTHZ_REASONS`, `CONTENT_REASONS`, `SITE_REASONS`, `WORKFLOW_REASONS`, `REVISIONS_REASONS`, `MEDIA_REASONS`), listed in
  its README.
- `transfer-default`: `TRANSFER_REQUEST_REASONS`, `TRANSFER_JOB_REASONS` and `TRANSFER_ENTRY_REASONS` list the reasons of a
  refused request, of a failed job and of an entry of the report, each with the situation it stands for. New reasons are
  `part-missing` and `file-missing` for a stored file the blobstore has lost, and `omit-hidden-blocks` also for an export.
- `transfer-default`: the `failure` of an export that could not read an area carries the reason of the failed run in
  `cause`, and that of an export whose time was over the time of its last progress in `progressAt`. An export that fails
  leaves a warning in the log. The `failure` of an entry no run of which left an outcome has a `reason`.
- `media-default`: `details.reason` `strip-disabled` when `media.stripStored` runs while `stripImageMetadata` is off, and
  `stale` when an item changed before its replacement or the removal of its metadata was recorded.
- `contracts`: a `MigrationNote` of a storage migration may carry a `code`, a fixed word for the finding. The note of
  `media-default:id-key-layout` about an original that is missing has `original-missing`.
- `workflow-default`: `details.reason` `no-workflow` and `unknown-locale` on the `NOT_FOUND` of a target without a
  workflow or with a locale the content model does not declare.
- `site-default`: the `CONFLICT` of a path another save claimed at the same time has `details.reason`
  `claimed-concurrently`; `details.paths` holds the path when the write held exactly one, and is empty otherwise.
- `authn-multi`: a taken name on `createUser` and on a rename has `details.reason` `username`, next to `field`.
- `contracts`: `helpers/session` exports `NOT_AUTHENTICATED`.
- `ops`: `OpsError` takes `hint`, `output` and `cause` beside `backupId` in a fourth argument, still also the backup id
  alone; the tool prints the first hint and the first output along the causes. `warn`, `error` and `info` of the output
  take the same two as notes. A target adapter hands on the fix of its own refusals this way.
- `ops`: a target adapter gets `redact` in its `TargetDeps`, which masks the secrets the run has read in a text of
  another program, to call before that text is shortened. The package also exports `StoreError`, the failure of a store
  call that names the call and the cause.
- `target-cloudfoundry`: what `cf` wrote to standard error about a failed call is shown on a line `output: …` of the
  terminal, for the calls whose output holds no value of the app; it was dropped. The line has at most 300 characters,
  and only plain words, short numbers, guids, times, host names and addresses without user and query stand in it;
  everything else is masked, and so is the name of a user. The README lists the calls and the forms. `cfRunner` takes `redact` as a second argument.
- `media-default`: an item of `media.listTrash` has `deleteStarted: true` when its delete has begun and is not finished. Its
  file may be gone and `media.restore` skips it, so a client offers no restore for it. The field is absent for any other
  item.
- `redirects-default`: the steps `redirects.requestRefresh` and `redirects.skipCurrent` write `redirects.json` once for many
  moved pages. `["redirects.recordMoves", "redirects.requestRefresh"]` on `site.pathsMoved` raises `redirects.stale`, and
  `["redirects.skipCurrent", "redirects.export"]` on that event and on a cron writes the file when the list changed. With
  `delayMs: { refreshRedirects: 1000 }` in `events-queue` the file follows a moved page about one second later.
  A pipeline with `redirects.export` right after `redirects.recordMoves` works as before. See the README of
  `redirects-default` § Writing redirects.json in the background.
- `media-default`: `media.update` takes `?expectedUpdatedAt=`, the `updatedAt` of the item as read. An item changed since
  answers 409 with `details: { reason: "stale", updatedAt }` and stays as it is. The new step `media.expectTexts` in front
  of it refuses a change of `alt`, `title` or `description` without the parameter, so that no editor replaces a text
  nobody has seen; a rename, a move and a change of the provenance pass. `update` of the `./impl` entry takes
  `{ expectedUpdatedAt }` as its fourth argument.
- `images-default`: `images.setFraming` takes `?expectedUpdatedAt=`, the `framing.updatedAt` of the item as read (`0`
  where nothing is stored), and answers 409 with `details: { reason: "stale", updatedAt }` when the framing changed
  since. The new step `images.expectFraming` in front of it refuses a request without the parameter. `setFraming` of the
  `./impl` entry takes `{ expectedUpdatedAt }` as its third argument and answers `framing` with `updatedAt`,
  `framingsOf` answers `updatedAt` too, and `Images` gains `reframe`. A reset keeps the row in `images_framing`, empty.
  Upgrade rule: none, by hand
- `media-default`: the new step `media.removeTrashed` deletes the one trashed item of `params.id` for good, for a route or a
  job that deletes trashed items one by one. It refuses an item that is not in the trash with `409` and `details.reason`
  `not-trashed`, such as one somebody restored meanwhile, and answers for one that is gone as `media.remove` does.
- `media-default`: the `CONFLICT` for a name the folder already holds carries `details.reason: "name-taken"` beside
  `details.field: "location"`, for an upload, a rename and a move, also when another file takes the name between the check and
  the write.
- `authn-multi`: the new steps `authn.updateImportedUser`, `authn.activateImportedUser` and `authn.deactivateImportedUser`
  change an account only while it is in the state `expectedAccountState` names, and refuse with `409` and the new
  `details.reason` `account-changed` otherwise. `authn.planImport` writes the state of the account it compared to
  `accountState`. `updateUser` and `setActive` of the module take it as `expectedState`, and `setActive` answers the account.
- `media-default`: the new step `media.importTexts` writes the texts of a transfer file only where the item has none and
  reports every other one as `text-kept`.

### Changed

- `examples/minimal`: `POST /admin/references/rebuild` and `POST /admin/links/rebuild` ask for `system.manage`, where
  `pages.manage` was enough. A project that took the two pipelines over may do the same.
- `migrations-default`: mode `"check"` no longer stops the start on a database that holds no document. The pending migrations
  are entered as applied there. What lies in the trash does not count and stays as it is, as in mode `"apply"`. With stored
  documents the start is refused as before. A wrong replica prefix on an empty disk therefore no longer stops at the
  migrations either: look for the `empty-start` note of the health report after moving a site.
- `examples/minimal`: the JSON Schemas mark the `path` of a navigation entry and the `url`, `email`, `tel` and `hash` of a
  hero's link with `x-kestrel-address`, so `PUT /settings` and the writes of a page store them without control characters
  and without white space at their edges and name that in `_corrected`. A navigation entry whose `path` is white space
  alone is refused with 400. A project that took these schemas over adds the mark to its copy to get the same.
- `contracts`, `validate-jsonschema`: cleaning keeps the `start` of an `ol` when it is a whole number of at most nine digits, and its `type` when it is `1`,
  `a`, `A`, `i` or `I`, so a list that begins at 3 or counts in letters still does after the save. 6.x removed both.
  `HTML_ALLOWED_ATTRIBUTES` names them, and `normalizeHtmlAttributes` drops any other value.
- `content-default`, `site-default`, `contracts`: the steps declare a `richtext` field with `format: "html"`, so `describe()`
  and the OpenAPI document tell it from a `text` field.
- `revisions-default`: a save that differs from the last version only in an empty text that is `null` now adds no version,
  so the first save after the update records none.
- `workflow-default`: `workflow.apply` takes `null` as the comment of a transition, which means none, as `""` does.
- `core`: a value other than `null` in a nullable place (`anyOf` with one branch that is not `null`) answers that
  branch's problems, such as `longer than maxLength 255`, instead of `matches none of the 2 anyOf schemas`.
- `kestrel-ops`: the gate of a deploy records the places of the files in the journal, and `update rollback`, `abort`, `accept`,
  `resume`, `verify` and `cleanup` take them from there, whatever `kestrel.environments.json` or the modules name by then. A run
  whose journal has none uses the settings. Prefixes of the settings that lie inside each other no longer end these commands
  with exit 2.
- `kestrel-cli`: `kestrel status`, `backup prune` and every form of `restore` load the project's host plugin. When it is
  refused, fails or is built for another kestrel, they go on with the prefixes of `kestrel.environments.json` and name the
  reason.
- `core`: a pipeline with a cron or event trigger may run a step that lists a query parameter in `requiredQuery` when an earlier
  step declares that it writes that parameter (`query.<name>`) or the whole `query`. The boot refused every such pipeline, although
  the runner judges the query the step gets. The message names only the parameters that no earlier step writes.
- `workflow-default`: in a pipeline without a route the boot accepts `authn.identifyActor` in place of `authn.requireUser` in front
  of `workflow.apply`, `workflow.schedule` and `workflow.unschedule`, so that an event run may take a transition for the user it acts
  for. That step refuses a run without a user just the same. When neither runs, the message names the one that fits the trigger.
- `content-default`: every content collection has an index on `updatedAt`, so that reading the latest change of a type,
  which `delivery-static` does for its data files after a save, no longer sorts the whole collection. It is built once,
  at the first start, and each write of a document updates it.
- `transfer-default`: the queries of an import for one entry or one batch of entries search an index of
  `transfer_entries` instead of reading the entries of the job, so that the cost per entry grows far less with the size
  of the file. That holds for an import with `conflictMode: "stop"`, which counts the failed entries before it goes on,
  and for the report narrowed to an outcome. The indexes are built at the first start, and each write of an entry
  updates them.
- `contracts`, `site-default`, `delivery-static`, `transfer-default`: the check whether a document is live,
  `site.resolve` for a type without a route, the check of recorded lists after a change and the search of an import for
  the document that holds a unique value ask the store for at most two documents instead of one, so `persistence-sqlite`
  answers them without counting the matches. A save and a delivery run one statement less per document and locale they
  check.
- `site-default`: a save takes the stored paths from memory and reads only what changed since, and it recomputes only the
  document, those below it and, when it frees a path, those that wait for one. `site.indexPath` read and recomputed every
  path of the site on each save. The paths a save stores or refuses are the same. `site.announcePaths` and
  `site.resumePaths` also bring in the paths another process stored on the same database, which a running process did not
  see before. The collection of path runs has two indexes, created at the first start.
- `redirects-default`: exports of one process write `redirects.json` one after the other, so two at the same time never
  leave the older list in the file.
- `redirects-default`: writing `redirects.json`, checking the rules and listing the automatic redirects read only the
  automatic redirects and ask for their targets in one query per 200. They read every path of the site and asked for one
  target at a time. The collection of paths has an index on the kind, created at the first start.
- `insights`: the output schema of `insights.readManifest` describes `hint` and `stopsDeploy` of a boot warning.
  A manifest with a warning that carries `stopsDeploy: true` did not match it.
- `core`: `errorResponse(503, …)` answers `TRANSIENT` with `retryable: true` and `Retry-After`, where it was `INTERNAL`.
- `openapi`: where several steps of a pipeline declare a text for one error status, the response description names
  every distinct one, in the order of the steps and joined with `; `. It was the text of the last step only.
- `replication-sqlite`: while the write-ahead log cannot be written back into the database file, a snapshot that is due
  waits, and changes the checkpoint had read are shipped in the same run. The new note `write-back-failed` in the health
  and in `notes` of `replication.readStatus` names the cause, the size of the log and the time up to which the replica
  holds every change, with the fields `since`, `reason`, `failing`, `walBytes` and `shippedUntil`. `failing` is `false`
  once writing works again and only a connection that reads the database holds a part of the log; snapshots go on then.
  The log has one warning per cause and one line once the whole log is written back.
- `persistence-sqlite`: when a commit fails with a read or write error, the message says that a crash before the next
  successful write can bring the changes back, and the log line says what to check. SQLite rolls such a commit back, but
  its pages can stay in the write-ahead log.
- `replication-sqlite`: a restore whose rebuilt database fails SQLite's `quick_check` answers `retryable: false` with
  `details.reason: "restored-image-damaged"`, where `retryable` was `true` and the message held the whole answer of SQLite,
  which is in the log line now. The boot error names the way back to an earlier time.
- `replication-sqlite`: a sync, a snapshot, a prepared restore and a stop fail with `TRANSIENT` when the `-shm` file does
  not tell how far the write-ahead log is committed, with `details.reason` `wal-index-invalid` or `wal-index-missing`.
- `replication-sqlite`: the note `sync-behind` names the reason the last sync failed for, where it could hold the text of
  an exception; that text is in the log line under `cause`. A start that the store keeps from reading the replica names
  the fix behind the reason in its boot error.
- `images-default`: `images_variants` has an index over `size` and `state`, and `images.readStatus` reads through it,
  so the status no longer holds up the server on a large library: at 90,000 variants a few milliseconds while few of
  them failed, about 40 ms when all did, where it took about a second. The index is built once at the first start and
  takes well under a second at that size; 6.x runs on the same database with it.
- `openapi`: the default description of a 503 answer says that `retryable` decides whether to repeat the request, where it
  promised that a repetition after `Retry-After` helps.
- `delivery-static`, `images-default`, `media-default`, `transfer-default`, `replication-sqlite`: the log line of work a
  store failure interrupted has `cause`, which names the file or object, `reason` and `hint` beside `error`.
- `delivery-static`: the log line about a page whose stored HTML is missing, or is not what its last render stored, names the
  page and what `llms-full.txt` or the search index does without it, and has the fix as `hint`. The lines about work that goes
  on after a failure carry its code, reason, cause and hint, where they had the message alone.
- `transfer-default`: a refusal says what happened and why, and the fix stands in the `hint` of its log line. Every answer
  with the reason `phase` names the phase in `details.phase`, also when the job changed while the request ran, and the
  refusal to stage an upload says whether it is incomplete, refused or staged already. The message for a refused file
  quotes no username and no text of the file, since it is stored with the job.
- `media-default`: a refusal says what happened and why, and the fix stands in the `hint` of its log line: another image
  format, a smaller picture, `replaceOriginals`, `stripImageMetadata`, `unstrippableImages`, `maxPixels` or
  `uploadStaleAfterMs`. The refusal of a listing names the permission it needs. An original the blob store has lost is
  named with its key and the way back in every log line about it.
- `media-default`: the warning about a file that is stored with its metadata, because it cannot be read to its end, names
  the item and comes once the file is stored. It also came for an upload that `unstrippableImages: "reject"` refused.
- `images-default`: `images.plan` and `images.generate` of a ready item whose original has no stored bytes answer
  `images: media/<id> is ready, but its original has no stored bytes, so none of its sizes can be placed or rendered`,
  where the text was `the stored bytes of media/<id> are missing`. The code stays `INTERNAL`. The log lines of the module
  carry `reason`, `cause` and `hint` of the failure beside `error`, and the warning about a render that waits long has the
  two ways out in `hint`.
- `images-default`: `images.hideMany`, `images.showMany` and `images.syncPublic` no longer render an item whose
  request they find open; a run in the background does. They still write the public copies themselves.
- `images-default`: a shutdown stops the sync job at the picture it renders instead of at the end of its chunk, and
  gives out no further render.
- `images-default`: a run with two or more different renders open decodes the original once instead of once per size,
  within `decodeOnceMaxBytes` (default 160 MB over all running renders, counted as width × height × channels and twice
  that for a progressive or EXIF-turned picture; `0` turns it off). A progressive JPEG renders about twice as fast, a
  plain picture needs about 45 to 70 MB more while it renders. New variants of JPEG, WebP and EXIF-turned PNG
  originals can differ slightly from earlier ones; existing variants are not rendered again. If the shared decode
  fails, the run reads the original for every size; if it times out, one size records the attempt and the run ends.
- `cli`: with an audit module in the project, `kestrel user set-password` records `user.passwordSet` and
  `kestrel user reset-mfa` records `user.secondFactorReset`, both with `identityId` `cli` and the account's id. A
  failing audit module only warns.
- `validate-jsonschema`, `revisions-default`, `transfer-default`: the README of `validate-jsonschema` states that the bounds a
  schema sets (`maxLength`, `minimum`, `maximum`, `maxItems`) hold on every path that runs `validate.check`, a restore of a
  stored revision and a derived import or check pipeline included, and that a stored value above one is refused with the
  field in the message, never skipped. Only `origin=trash` leaves them out. Tests cover the restore and the import.
- `authn-single`, `authn-multi`: `describe()` declares the claims of the identity that `login` returns: `roles` (a list of
  strings) for `authn-single`, `username` and `roles` for `authn-multi`, all required. Further claims stay allowed.
- `upgrade`: the info rule `delivery/dependents` also names a pipeline that runs `delivery.checkBuild` without
  `delivery.requestIndexes`, since a changed `siteUrl` or `robots.policy` then reaches the index files only after the
  next save.
- `replication-sqlite`: `replication.sync` lists the replica at the first sync and then only when its last successful
  listing is five minutes old or older, and runs the retention pass and the check for another writer on that
  listing; the syncs in between list nothing and answer `pruned: 0`. A failed listing fails the sync as before, and
  the next sync lists again. Another process writing into the replica is noticed by the first sync five minutes
  after the last listing. Before, every sync listed the whole replica, so a sync every minute made 1440 listings a
  day. `replication.listPoints` lists the replica itself when the instance wrote a segment since its last listing.
  A sync with nothing to ship and no listing due does not touch the store, so while the database is idle an
  unreachable store fails the next due listing, and the health note about failing syncs follows from there.
- `delivery-static`: an `llms-full.txt` export keeps the Markdown of each page in memory, keyed by the status row's
  version and HTML key, and reads and converts only the pages written since the last export. One listing of the prefix
  per export checks that the kept pages' HTML files are still there with the same size. The kept Markdown is bounded
  to 8 Mi characters (about 16 MiB); pages beyond the bound are read and converted on every export, as before. The
  file's content is unchanged. `blobstore@1` exposes only a file's size, so a write from outside the module of the same
  size to the same HTML key is missed until the next render of that output or a restart.
- `upgrade`: `kestrel upgrade data` reports data in an older storage shape as `data/storage-shape:<module>` for every
  module package with a `./storage` export, `authn-multi` included; 6.x named the rule `data/media-layout`. Its
  suggestion names the module's storage version, before whose first start the migration has to run, in place of
  6.0.0 for every module. `kestrel update` also runs the storage migration of `authn-multi`.
- `ops`: `backup prune` also removes the journal (`runs/<run>/`) and the lock trail (`locks/<run>/`) of finished
  runs of the environment that no update opened, once they are older than the new `backups.retention.runDays`
  (without it `maxAgeDays`, else 90 days), and names those runs in the new `runs` member of its result. A deployment
  that sets `maxAgeDays` for its backups thereby also sets how long these journals stay. Prune keeps the trail of a
  run while a backup the run wrote or pinned stays, while the run pins a backup, and while a placement record names
  it; update runs keep theirs. Before, both grew without bound. Reading an update run's journal reads its entries in
  parallel.
- `replication-sqlite`: `replication.listPoints` answers from the listing the instance made last, such as the one of
  the retention pass of every sync, while that listing is at most five minutes old and the instance has written or
  removed no snapshot or segment since; otherwise it lists the replica as before. The points are the same; against
  MinIO with 3000 segments the step took 215 ms (7 list requests) before and answers without a request after a sync.
- `upgrade`: a boot error whose every line a rule's finding for the same module carries as its message is no longer
  reported again as `boot/<code>`. The package depends on `@michaelthielemann/kestrel-authz-roles`, whose rules
  `pipelines/public-write` runs on the checked manifest.
- `upgrade`: the rule `pipelines/public-write` no longer lists the `missing-permission` warning, which is not a 7.0
  refusal; it computes the write check only on a manifest of a 7.x core.
- `upgrade`: the `docs` link of a finding points at `docs/upgrading.md` of the release tag of the engine that
  reports it (`blob/v<version>/`) instead of `main`, so it still leads to the rule's section after a later major
  drops it. The guide on `main` keeps the anchors the 6.x CLI links to and sends them to the guide at `v6.1.0`.
- `site-default`: the messages of the parent-field refusals no longer print a document id: `a page cannot be its own
  parent`, `the parent does not exist or has no path` and `that parent lies below this page and would make a cycle`.
  The page they concern is the `parent` member of the field error.
- `replication-sqlite`, `backup-blobstore`: the checksum of a snapshot, a WAL segment or a backup version is written
  before the object, so a process that stops between the two uploads leaves no such object without a checksum. When
  the checksum of a snapshot or segment cannot be written, the object is not uploaded and the sync fails, where the
  object was shipped and its checksum written at the next sync.
- `backup-blobstore`: `backup.run` keeps the checksum of `<key>` until it writes the new one, writing the checksum of
  the new version, the version, `<key>` and the checksum of `<key>` in this order, where it removed the checksum of
  `<key>` first. A restore of `<key>` passes when it matches its own checksum or the checksum of the newest
  version, so a run that stopped after its upload of `<key>` leaves a backup the start restores. The boot error for a
  backup it refuses names a repair in the store that needs no running app. Setup warns when `restoreOnStart` is on
  with `versions: 0`, where a run that stops between its two uploads leaves a backup the start refuses; with
  `versions: 0` that error names the repair of `<key>-sha256` and warns that a `backup.run` from an empty database
  replaces the only backup.
- `ops`: a promotion writes the checksum of its snapshot before the snapshot. A rebuild of a replica generation
  whose `sealed.json` names a Kestrel version refuses an object without a checksum; any other generation is rebuilt
  as before, but a `sealed.json` that cannot be read as a seal is refused. A rebuild that applied objects without a
  checksum is reported once per generation on stderr (`at least <n>`, as later rebuilds of the generation may apply
  more) and under `uncheckedRebuilds` (`generation`, `count`, the largest) in the `--json` document.
- `audit-persistence`: `audit.anonymize` also drops a stored param that carries the user's id as a JSON string, such
  as a key of a JSON param, so it removes more from entries already stored than before.
- `persistence-sqlite`: a `snapshot()` whose copy finds its target disk full no longer records a storage fault, so
  `health()` stays ready; the database itself is not at fault. Any other fault of a `snapshot()` is still recorded.
- `images-default`: turns off the operation cache of the image library (`sharp.cache(false)`) when it starts, also
  with a renderer of its own. With the cache, the memory of a render of a progressive JPEG grew with every size,
  past 1 GB for a 49-megapixel original; without it, it stays nearly flat at the same render time. The setting holds
  for the whole process, so it also applies to the project's own calls of the image library.
- `images-default`: sizes of one media item that would give the same picture (same spec, planned dimensions, format
  and crop) are rendered once per run and the bytes are written to each of them. Every size keeps its own row, file,
  public copy, path, state and attempt count. A renderer passed as `deps.render` is called once per group, with its
  first size, so a renderer that told sizes apart by name now gets one call for all of them.
- `contracts`, `authn-single`, `authn-multi`, `mfa-totp`, `authz-roles`: the answer `not authenticated` of their steps
  reads `authn: not authenticated, no valid session; sign in again`.
- `content-default`, `workflow-default`, `site-default`, `revisions-default`, `authz-roles`, `validate-jsonschema`,
  `migrations-default`: refusals name the object, the cause and, where one is known, what to change. A config key is
  no longer part of the text of the answer of `content.anonymizeTrashActor`, of an oversized working copy
  (`details.maxSnapshotBytes` stays) and of a path save over `maxDepth` or `maxCascade`, and the text of a
  storage error no longer of the answers of `site-default` and `workflow-default`. Status and `code` are the same.
- `content-default`: the refusal of a restore whose unique value another document holds names that document, in the
  text and in `details.existingId`, where it named the entry's own.
- `workflow-default`: `workflow.status` of a locale the content model does not declare answers with `details.reason`
  `unknown-locale`.
- `authn-multi`, `mfa-totp`, `site-default`: the warnings about a recovery password hash, a rehash that could not be
  stored and a unique slug field say what failed and what to do.
- `ops`, `target-cloudfoundry`: every refusal and failure names the call, the cause and, where the app was stopped or
  the store changed, the state left behind. A failure of the store names the object and the reason, such as
  `access denied (AccessDenied, HTTP 403)` or `no space left`, where the text of the SDK stood alone; a failure no part
  of the tool described reads `<command> failed: cause unknown (…)`. A fix that can lose something names what: the way
  back to a pre-restore backup, a start by hand after an interrupted deploy, `--break-lock` over a run that still works.
- `ops`: the finding of an old replica generation in `status` and `backup create` names the signs in the server's own
  status, each with its cause, what a start on an empty disk loses and the fix: the sync stands still, the disk of the
  database takes no write (`write-back-failed`), or, only with a recent `lastSyncAt` and no such note, the limit or the
  prefix does not fit the app. It said that the sync has stopped. The other text of `problems`, that the app's
  credentials can delete backups, names what that means.
- `ops`: a live backup of a replica that cannot be rebuilt says that no backup was written, that a start on an empty disk
  cannot take this generation either, and that a new snapshot of the running app may still save the state. A replica
  that is not signed with `app.replicaSigningKey` is a refusal of its own that names the key and calls nothing lost. For
  a gap in the replica of a running app, `replication.snapshot`, which loses nothing, comes before the way back to an
  earlier time. A `restore --at` or `--generation` of a state that cannot be rebuilt names the last time before the
  damage. A backup, a restore and the plan of an update over an empty replica name the prefix to check.
- `ops`: a database is called damaged only when SQLite finds damage; a check that could not run says so with its cause.
- `target-cloudfoundry`: an answer of the platform in another shape than expected is named by its fields, without the
  values, and a manifest without the app by the applications it does hold.
- `cli`: a failed request of `kestrel transfer` names the address without its credentials and why it was not reached;
  one that ended without an answer says that the job may run all the same. An address with a user name or a password in
  `--openapi` is refused with that cause. `kestrel user` names the module that did not
  shut down in time, and a command that finds no usable export of the project names the ones it looked for.
- `upgrade`: a copy that fails `quick_check`, an answers file that cannot be read or holds an answer outside the choices,
  and a failed `git status` name the cause and the fix; the answers of the choices are listed. A command that fails
  outside a rule ends with `<command> failed: …`.
- `transfer-default`: `transfer.check`, `transfer.confirm` and `transfer.retry` move their job on in the background as soon
  as they answered, as `transfer.startExport` does, and planning, a new wave, the relink pass and entries that are only
  skipped lead to the next step at once. Each of them waited for the next scheduled `transfer.advance`, so an import of four
  entries took two minutes. A project wires nothing; the schedule stays, for a job that a restart or a failure interrupted.
  `raiseBatch` limits the entries of a job taken at a time, skipped ones included. While an import is planned, its
  `progress.settled` is 0, where it counted the entries of the check.

### Fixed

- `events-queue`: `events.retryDead:one` no longer puts back a row that another call had requeued meanwhile, such as one
  of a second administrator, whose run then went on while the event was claimed and run a second time. The later call
  answers 404. Affected: up to 6.1.0.
- `events-queue`: a run that failed after its row had been moved to `dead` meanwhile, such as with `events.abandon`, set
  the older retrying rows of the same `coalesceKey` to `done` although the newer one was not delivered, so neither was.
  Older rows now give way only once the outcome of the newer run is stored. Affected: up to 6.1.0.
- `events-queue`: an event with a `coalesceKey` could be lost without an error: when a row that no longer waited, such as
  one an earlier release left, still held the key and the store refused to free it; when an event stored before its
  listeners were known was fanned out onto such a key; and when the waiting row it collided with was claimed at that
  moment. `emit` now fails in the first case, and the event is stored in the other two. Affected: up to 6.1.0.
- `events-queue`: a run that ended after its row had been moved to `dead` and requeued with `events.retryDead`
  meanwhile, by a process other than the one that ran it, wrote its outcome over the requeued row: the event was not
  delivered again, and a failed run could set the row back to `dead`. The requeued row now stays as it is. Affected: up
  to 6.1.0.
- `core`: a run started with `kestrel.run()` during `stop()`, after every earlier run had ended while connections were
  still open, was not waited for, so the modules were torn down under it. It is waited for within `shutdownTimeoutMs`
  like the others, and `drained` is `false` when it has not ended by then. Affected: up to 6.1.0.
- `persistence-sqlite`: `eq`, `ne` and `in` on a `json` field compare the value, as `persistence@2` says, where they compared the
  stored text. A row that another program had written in another notation, such as `[ "editor" ]` for the roles of an account,
  was not found by the value read from it. A filter on such a field now parses each row it looks at, and no index on the field
  helps it: about 1 ms per 1,000 rows with short values. The contract test of `persistence@2` holds other providers to the
  same. Affected: up to 6.1.0.
- `media-default`: a file that is deleted while `media.stripStored` cleans it stays deleted. The run could write the original
  and the public file again after the delete had removed them. A `media.purge` no longer deletes an item that is restored at
  that moment. Affected: 6.1.0, `media.purge` from 6.0.0.
- `revisions-default`, `workflow-default`: where the newest stored version or history entry could not be read at the
  start, the server ran on and could date new ones before stored ones after its clock was set back: a history listed them
  out of order, and retention could remove the newer version. The start now fails and says so. Affected: up to 6.1.0.
- `links-default`: `links.check` began every run with the same links. Where `checkBudgetSeconds` was too short for all
  that were due, the others stayed unchecked for good. A run now takes the links never checked first and then those
  checked longest ago. Affected: up to 6.1.0.
- `links-default`: the example rebuilds the link index after `migrations.applied` in a pipeline of its own,
  `rebuildLinksAfterMigrations`. Behind `references.rebuild` in one pipeline, it was left out whenever that step failed.
  A site that composes the two steps in one pipeline separates them the same way and adds the trigger
  `{ event: "migrations.applied", pipeline: "rebuildLinksAfterMigrations" }`; without it the links are never rebuilt.
- `references-default`: a mark that says whether a target is there could end with an older answer than the latest one.
  `references.scan` wrote what it had looked up before a delete or a recheck that ran meanwhile, and so did the slower of
  two rechecks in two processes; the report of missing targets was wrong until the next scan. Both now ask again after
  they write. Affected: up to 6.1.0.
- `references-default`: with `watch: true`, a changed schema file that cannot be read, such as one with a syntax error,
  was skipped without a word. The last good schema still applies, and the log now says once per fault what is wrong with
  the file. Affected: up to 6.1.0.
- `cli`: when `kestrel user` cannot take the lock on the database, it prints the cause the lock gives, where it said in
  every case that a running server holds the database.
- `workflow-default`: planning a transition that is already planned removed the earlier plan before it stored the new one.
  When the second write failed, no plan was left, and a document stayed online past its planned end. Two processes that
  planned at once could leave two plans. The new plan is now stored first, and `workflow.schedule` is meant to run in an
  atomic group, which keeps the earlier plan when anything fails and leaves one plan. The boot warns of a pipeline that
  runs it outside one (`schedule-outside-atomic-group`); write the step as
  `{ atomic: ["workflow.schedule:<collection>?transition=<name>"] }`.
- `cli`: a `SIGINT` or `SIGTERM` while `kestrel start` was still booting ended the process at once, without tearing any
  module down, so what the start had written, such as migrations, did not reach the replica and was lost on a disk that
  does not survive the process. The signal now takes effect once the step under way has returned: nothing further is
  started, and the modules are torn down. As process 1 of a container such a signal was ignored until the process was
  killed, and so was a second signal of the same kind at any time, which now ends it with exit code 128 plus the signal's
  number. Affected: up to 6.1.0.
- `cli`: a `kestrel start` that waited for something that never happens, with nothing left that could finish it, such as
  a module's `setup()` whose promise never settles, ended with exit code 13 and a warning of Node that named neither the
  cause nor the fix. It now logs `startup-abandoned` and exits with 1. Affected: up to 6.1.0.
- `core`: a `shutdownTimeoutMs`, or a `stop({ timeoutMs })`, above 2147483647 no longer gives the drain up at once: it
  counts as 2147483647, the longest a timer of Node can wait. Affected: up to 6.1.0.
- `events-queue`: the teardown no longer waits without limit for a run of the worker that does not end. Waiting so, it
  kept the database from being closed and `replication-sqlite` from sealing: the process hung until it was killed, or
  ended with the teardown unfinished, and on a disk that does not survive the process the changes since the last sync
  were lost. It now waits for what is left of `shutdownTimeoutMs`, at least 1 s, logs the run
  (`run-unfinished-at-shutdown`) and goes on. A run that is only slower than that is cut off the same way and counts as
  a failed attempt, so its row is `dead` when that was the last one and runs again otherwise; raise `shutdownTimeoutMs`
  and the grace period of the environment with it, or split the pipeline. Affected: up to 6.1.0.
- `cli`: when `start()` failed after the boot, such as on a port in use, `kestrel start` ended the process without
  tearing any module down, so what the start had written, such as migrations, was not sealed into the replica and could
  be lost on a disk that does not survive the process. The modules are now torn down before it exits with 1, and
  `boot failed` stays the last line. Affected: up to 6.1.0.
- `core`, `cli`: a second `stop()` waits for the shutdown the first one started and gets the same outcome. It returned at
  once with success while the modules were still being torn down, so `kestrel start` ended the process with exit code 0 when
  a second signal or an unhandled error came during the shutdown, possibly in the middle of the last upload of
  `replication-sqlite`, whose changes are then lost on a disk that does not survive the process. An unhandled error now
  ends `kestrel start` with exit code 1 also then, at the latest the drain deadline plus 30 minutes after the error even
  when a module's teardown never settles; the same signal sent twice still ends it at once. A run that never ends and holds
  nothing open no longer ends the process during the drain, which skipped the teardown and exited with 0: the deadline
  passes and the modules are torn down. A shutdown that waits for something that never happens ends with exit code 1 and
  says so; it ended with 0. A `stop()` during `start()` no longer leaves the server listening, and one after a `start()`
  that could not listen no longer fails. `start()` after `stop()` is refused with the code `start-after-stop`; it started a
  listener, scheduled pipelines and a worker on modules that were torn down. Affected: up to 6.1.0.
- `events-queue`: a stored event for a pipeline that no longer exists, after an update removed or renamed it, no longer holds
  up other events. The worker stopped at it, and the events it had fetched with it, up to `batch`, waited for
  `lockTtlSeconds` (300 s by default); the entry itself could end as dead with `process ended while the handler ran`. It is
  now a failed attempt of that one event, with an error that names the pipeline and the fix, retried like any other, and the
  same holds for any run that throws. A worker that stops early for another reason hands the events it had not run back at
  once, also one whose claim or start the database stored without the answer arriving; such a start counted as an attempt
  that ended the process. Affected: up to 6.1.0.
- `media-default`: `media.syncPublic` leaves the file of an import alone that repeats an unfinished upload under the same id
  while the sync runs. It decided on the row it had read before, and deleted the original and the public copy of the
  repeated import, whose row stayed `ready`. Such an import no longer answers `409` (`exists`) either when the sync marks
  the unfinished upload as failed at that moment.
- `validate-jsonschema`, `contracts`: a link or a picture in a text with HTML keeps an address with white space in front of its
  first colon, such as `Prices 2024: List.pdf`. A save removed it without naming it, although it has no scheme and leads
  to a file beside the page. The first white space is now stored as a percent code, `Prices%202024: List.pdf`, which leads
  to the same place and which no other sanitizer takes for a scheme; a soft hyphen or a zero-width character there and
  `<!--` anywhere in an address are stored as percent codes in the same way. Affected: 5.0.0 to 6.1.0.
- `contracts`: a server whose working directory was removed, such as by a deployment that deletes the old release folder,
  spun at full load and could not be stopped once it created a directory under a relative path, with Node 22. It now
  fails that once and names the cause and the fix. Affected: up to 6.1.0.
- `content-default`: removing a language clears the texts it has in fields that were removed from the content model. In 5.0.0 to
  6.1.0 they stayed in the database and were there again when the field was declared again.
- `delivery-static`, `audit-persistence`, `images-default`, `media-default`, `site-default`, `migrations-default`: a run
  over many entries leaves none out when others are deleted while it runs. Each deletion moved the entries behind it out of
  the next page: `delivery.publishAll` neither rendered nor reported them, `delivery.markAll` and `delivery.checkBuild`
  missed those that had no output yet, and orphaned files could be removed before each of them had one. `audit.anonymize`
  left the user in them, or ended with `NOT_FOUND`. A renamed or deleted media folder left items behind, and
  `images.retryFailed`, the exports of media and variants, the media list with a search or with subfolders, the media
  folders, the page tree and the list of migrations missed them. Affected: 6.0.0 to 6.1.0. Run `delivery.publishAll` again
  when documents were deleted during the last run. When old audit entries were removed while a user was anonymised, call
  `POST /admin/users/:id/audit/anonymize` for that user again. The media list with a search or with subfolders orders
  items with the same value by their `id`.
- `migrations-default`: a run keeps what is saved in a document between its read and its write, by a request of the same process
  or by a second process with `allowConcurrentProcesses: true`, and migrates it. That takes a provider of `content-locales@1`, such as
  `content-default`; with one of `content@1` alone such a save is still lost. Up to 6.1.0 it wrote over the save although that was
  answered with 200; where versions are recorded, the text is still in the history. A document that is saved five times while
  it is migrated fails the migration with `details.reason: "document-changing"`. A document deleted during the run no longer
  fails it, and one created before the run has been through the collection is migrated. A run repeated in the same process after a failure leaves the documents
  alone that it had rewritten, and a start that fails on a migration names the fix where there is one. Affected: up to 6.1.0.
- `migrations-default`: `migrations.applied` is made up for when the process ended after a migration was applied and before the event
  was raised, or when `emit` threw. It never came then, and what listens to it, such as `links.rebuild`, did not run until somebody
  started it. The ledger `content_migrations` has the new nullable column `announced`; the next start, in every mode,
  and every `migrations.apply` raise the event for the rows that say `false`, so a listener may get the same migrations twice.
  A local start raises nothing and leaves its rows to the next start of the app. Migrations applied before the update are
  not announced again, and after going back to 6.x the column is ignored. The result of `migrations.apply` does not depend
  on the event. Affected: up to 6.1.0. When a start ended during a migration, call `links.rebuild` once.
- `transfer-default`: an export no longer lacks entries without a word when others are created, moved or deleted while it
  reads them, or a language of an entry created or deleted between the reads of two languages. The export reads a collection,
  the media or the users again until it has read every entry that was there from the start. After five rounds in which it could not it
  fails with the new reason `kept-changing` and makes no file. Affected: 6.1.0; an export made while entries were being
  edited may lack some.
- `transfer-default`: an export goes on behind a chunk of which the read pipeline shows no entry. It ended there, and the
  file lacked everything behind it. Affected: 6.1.0, with a read pipeline that takes entries out of the page it read.
- `persistence-sqlite`, `replication-sqlite`: several processes on one database can start at the same moment. Opening the file
  did not wait for a process that was opening or writing it, so a start failed now and then with "database is locked"
  whatever `busyTimeoutMs` said. It waits that long now, `replication-sqlite` five seconds, and then fails with the new code
  `database-locked`, which names the file, the cause and the fix. Affected: 5.0.0 to 6.1.0.
- `persistence-sqlite`: of two processes that start at the same moment after an update with a new field, the second no longer
  fails with "duplicate column name". Affected: 5.0.0 to 6.1.0.
- `links-default`: `links.rebuild` keeps the links another process saves at the same moment. Links that save had removed
  could stay in the report, and new ones could be stored twice, until the entry was saved again or the index was rebuilt.
  The next call of `links.rebuild` removes what is left of that. Affected: 5.0.0 to 6.1.0 with several processes on one
  database.
- `revisions-default`: pruning keeps a version that is named or restored while it runs. `revisions.prune` decided on what it
  had read and deleted by id, so a version named in that moment was gone although a named one is never removed, and one
  restored in that moment left the restored version without its parent. A run that ended between its writes left versions
  outside the chain that no later run removed. Each removal now applies only to the state it was decided on, and the next run
  removes what an interrupted one left; what an earlier release left stays. Affected: 5.7.0 to 6.1.0, mostly with
  several processes on one database, as during an update without a stop.
- `site-default`: an update without a stop that changes the routes no longer leaves addresses of the earlier release. A save there stored
  the address by its own routes and announced the page as moved, and no start of the new release noticed, so the page stayed at the
  wrong address until it was saved again. The earlier release now refuses what would store an address, and a start of it, as in
  a rollback, stores its own paths.
  Affected: 6.0.0 to 6.1.0 with several processes on one database.
- `references-default`: the index notices what a process with another configuration or release has saved. After an update
  without a stop the earlier process went on storing references by its own rules, and neither the new one nor its next
  start noticed, so a file only a new rule finds counted as unused and could be deleted. Such a process now leaves a note
  for each entry it saves; until the entry is read again, every step that reads the index refuses with 503
  `reference-index-building` and the reason in `details.cause`. A process that finds the index unfinished, or built with
  another configuration, refuses as well instead of answering from it. A build another process takes over removes nothing
  more and never counts as complete. Affected: 6.0.0, 6.0.1 and 6.1.0 with several processes on one database. A 6.x
  process beside this major leaves no notes; see `docs/upgrading.md`.
- `references-default`: a rebuild of the reference index keeps the references another process saves at the same moment. The
  index could hold those of the content before instead, so a file in use counted as unused and could be deleted, and a
  file no entry uses any more could not; two rebuilds at once left references stored twice. It stayed that way until the
  entry was saved again or the index was rebuilt. Affected: 5.0.0 to 6.1.0 when `references.rebuild` runs, and from 6.0.0
  on also the start after a change of the content model or of the config, wherever several processes work on one
  database, as during an update without a stop. The first start with this major builds every index anew, which repairs it.
- `references-default`, `transfer-default`, `validate-jsonschema`, `contracts`: saving, checking and importing an entry
  with a large `json` field takes less time and memory, with and without a schema for the field; a block body of 1 MiB
  with a schema saves in about half the time. The walk along a schema built lists and copies for every value, the
  reference walk ran up to four times in one step, and measuring the value and `transfer.stage` cost something for every
  value in it. `mapStrings` of `contracts` now answers the value itself, not a copy, where nothing changes. Affected: 6.1.0.
- `transfer-default`: an import with `events-direct` lets the server answer between two entries, in the check and in the
  import; a pass ran up to `raiseBatch` entries in one go, during which no request was answered, the health check
  included. Affected: 6.1.0. The passes over all entries of a file (staging, the verdict of the check and the planning
  of the import) pause every 10 ms in the same way. `delivery.publishAll` gives the server its turn between two
  documents as well.
- `workflow-default`: `workflow.emitDue` and `runDue` let the server answer between two schedules,
  so that many that are due at once, as after an outage, do not hold up every request. Affected: 6.1.0.
- `transfer-default`: an import takes a `json` value as deep as a save does, 512 lists and objects inside each other. Before, it refused
  the whole file from 65 levels on, the ones of the format included, also a file the same site had exported.
- `transfer-default`, `cli`: an export that a stored value of a `ref` field keeps from being written, such as a text a script
  wrote into the logo of the settings, fails with the reason `not-a-reference` and names every such entry and field with the
  value and the fix. In 6.1.0 it named the first one and said only that it would not be read back (`invalid-entry`).
- `transfer-default`, `cli`: an export stops at media items whose file the store has lost, with the reason
  `media-file-missing`, and names every one of them and the fix: replace the file or delete the item. Such an export used to
  finish without them, and only a line in the log said so. Affected: 6.1.0.
- `transfer-default`: `transfer.sweep` no longer removes an expired upload while `transfer.stage` reads it, which answered
  `404` and left the entries already staged without a job. Affected: 6.1.0.
- `content-default`, `transfer-default`: an import of a single entry, such as the settings, keeps what its file leaves
  out, as an import of an entry of a collection does; it emptied such a field without a word when another one differed,
  and refused the entry when the field was required. A field the file names empty (`null`, `""`) is emptied, and one that
  would leave live content with a gap is reported as `incomplete`. The derived import of a single runs
  `content.set:<type>?origin=import`, and `content.complete` and `content.planComplete` judge what the file names over
  what is stored. Affected: 6.1.0.
- `media-default`: a rename no longer stores white space at the edges of a name as `-` (`a.jpg ` became `a.jpg-`), an
  unlisted type keeps its name ending in `.bin` when it is uploaded again (`x-html.bin` became `x-html-bin.bin`), and a
  name in another script is no longer reduced to its extension.
- `transfer-default`: an import gives a medium the file name the transfer file holds, such as one somebody renamed it to.
- `content-default`, `revisions-default`: a save by a role with a field grant no longer empties the fields it does not see.
  In 6.0.0 to 6.1.0 `content.set` replaced the whole entry, so a field the role never received, and therefore did not send,
  was stored empty without a word; an entry with such a required field could not be saved at all. Restoring a version put
  such fields back to the value of the version, also without a word. Projects that name a content type under `fields` for a
  role that saves a single type or restores versions are concerned: where the project records versions, those of the entry
  (`revisions.list`) hold what was lost. With one of these releases, let such a role write no single type and restore no
  version. A pipeline needs `authz.keepFields` for it, see `docs/upgrading.md` § A field grant holds for writing too.
- `references-default`, `links-default`: one stored `json` value with some thousand lists and objects inside each other ended the build
  of the reference index for the whole site, and with it every delete and every save that reads the index. The search for
  links takes a value of any depth now.
- `contracts`: `deepEqual` of `helpers/guards` compares values of any depth. With such a value in the entry, a save that changed
  nothing answered 500, because the comparison with the last version ran out of call stack.
- `core`, `site-default`, `authz-roles`: an answer that cannot be given because a stored value nests too deep names the entry, the field, the
  cause and the fix (`details.reason` `value-too-deep`, or `answer-too-deep` when only the JSON of the answer cannot be written).
  Before, it was a 500 with `cause unknown` or `unexpected RangeError`.
- `site-default`, `delivery-static`: with `allowConcurrentProcesses: true`, the process that had not saved an entry
  answered with its old path, and when it published the entry, it removed the files of the page. No restart and no
  `delivery.resumeStale` brought them back. Each process now reads the stored paths before `site.resolve` and
  `site.resolveLinks`, and a render removes no file when the page has another path by the time its outcome is stored;
  the page is rendered again. While another process replaces the stored paths, a publish answers `TRANSIENT` and the
  page stays marked until it can be rendered, however long that takes: waiting counts no attempt, the list of
  failures names it with the reason `paths-replaced`, and `health()` of `site-default` notes a wait of over a minute. A
  project with one process is not concerned. This holds for 6.0.0 to 6.1.0 with `routes`;
  pages that lost their files are written again by `delivery.publishAll`.
- `sanitize-svg`: the text of a CDATA section in an uploaded SVG is kept, as in `<text><![CDATA[Label]]></text>`. With
  `sanitize-html` 2.18.2 or later installed, which the range of 6.1.0 and before allows, it was lost without a word.
- `redirects-default`, `delivery-static`: a page that got a new address no longer becomes unreachable on a static host when its
  render there fails. In 6.0.0, 6.0.1 and 6.1.0 `redirects.json` named the redirect as soon as the page was saved, so the old
  address led to one without a page, although the last version still lay there. With `waitForDelivery: true` and
  `delivery.deliveredPaths` in the pipelines, the redirect is published once the page is delivered at the new address; a
  project with pipelines of its own turns it on. See `docs/upgrading.md` § redirects-default: a redirect waits for its page.
- `delivery-static`: pages that link to a page with a new address are rendered again once that page is delivered there. In
  6.0.0, 6.0.1 and 6.1.0 they were rendered at the move, so on a static host their links led to an address without a page while
  the render there waited or failed. With `redirects.export` the old links lead to the page only with `waitForDelivery: true`,
  since the old address is redirected at the move without it. An output that reads all documents of a type, such as a menu, is
  still rendered at once.
- `delivery-static`: pages that link to a page which is published for the first time, or again after it was withdrawn, show
  the link once that page is delivered. In 6.0.0, 6.0.1 and 6.1.0 they were rendered with the link as soon as the page was
  published, so it led to an address without a page while the render there waited or failed.
- `delivery-static`: a subpage that is published for the first time while its parent gets a new address is delivered below
  the new one. In 6.0.0, 6.0.1 and 6.1.0 it could stay at the address below the old one until its next publish or
  `delivery.publishAll`, also with one process.
- `delivery-static`: the publish status of a page whose render failed no longer names an address where another page is
  delivered by now. In 6.0.0, 6.0.1 and 6.1.0 `path` kept the old address, so an editor was told that the last version was still online
  there. `path` is `null` once the other page has replaced the files.
- `media-default`: a file name without an extension keeps what stands behind its last dot. 6.0.0, 6.0.1 and 6.1.0 took
  whatever stands behind the last dot for the extension and dropped it at an upload and an import: a PDF named
  `Protokoll 12.03.2026` was stored as `Protokoll-12-03.pdf`, now as `Protokoll-12-03-2026.pdf`. Only a known file
  extension is replaced by the one of the file's type. Stored names, keys and addresses stay as they are, so the same
  file sent again under such a name is a new item beside the stored one.
- `references-default`: the server answers while the reference index is built at the first start after a change of the
  content model or of the module's config. In 6.0.0, 6.0.1 and 6.1.0 the process answered nothing until the index was
  complete, not even `http.healthPath`: about 3 s with 2,000 entries and 8 to 13 s with 10,000, so a platform could end it as
  failed. The build now runs in steps of about 10 ms, and the start waits for it one second at most. A build that fails after
  the start is tried again by itself. What the steps answer meanwhile is under Breaking.
- `site-default`: the server answers while a start compares the stored paths with the entries and computes new ones. Up to
  6.1.0 the process answered nothing meanwhile, not even `http.healthPath`: 1.0 to 1.6 s with 10,000 entries and 5 to 7 s with 50,000 at
  every start, and 3.8 s and 55 s after a change of the routes. The work now runs in steps of about 10 ms, and the start waits for
  it one second at most. Until all new paths are stored the earlier ones are in use, so no page is rendered, removed or listed by half of
  them. See `docs/operations.md` § The path index after a change of the routes.
- `site-default`: the time to compute the paths grows with the number of entries. It grew with its square, since every page of
  the entries that pass `liveWhen` counted the whole collection and read past all pages before it: 100 s with 50,000 entries, now 11 to 19 s.
- `site-default`: a process that ends while it stores the paths of a changed configuration leaves a state the next start recognises and
  completes, with every move, and a second process that starts meanwhile waits for it. Two starts at the same time store the paths once.
- `links-default`: `links.rebuild` no longer empties the index first. Up to 6.1.0 the report of broken links was empty and then incomplete until
  the rebuild was done and lost the result of every check until the next `links.check`, a save at the same moment could leave the links from before
  it in the index, and the server answered nothing meanwhile, 3.6 s with 10,000 entries.
- `references-default`: `references.rebuild` runs in the same steps, and from its call until it is complete the steps that
  read the index refuse with the same 503, so a delete never relies on references from before a migration. A process that
  ends in between, at whatever point, builds the index anew at its next start, which refuses them until then, also when that
  start runs with the configuration before the change. A failed rebuild is tried again by itself.
- `references-default`: a rebuild skips no entry when others are deleted while it runs, and a save never leaves its entry
  without references while it is indexed again. `references.scan` no longer blocks the server either.
- `references-default`: the start builds the index anew after a migration `migrations-default` has applied since the last
  build, and after the migrations of the same start. Until now a start whose module order put `references-default`
  first indexed the entries from before the migration, and a process that ended before `references.rebuild` ran kept that index.
  A site with an applied migration builds its index once at the first start with this version.
- `references-default`: from the end of a migration applied at run time until the index knows what it wrote, and while one is
  not applied, no delete takes media or entries for unused any more. The index is built anew without a call of
  `references.rebuild`.
- `blobstore-filesystem`, `blobstore-s3`: a key with a name or a path longer than the storage allows, such as the file of a
  page whose address is too long, holds no file: `get` answers `null` and `remove` succeeds, where both failed up to 6.1.0.
  A `put` of one fails with the reason `storage-name-too-long`, which names the fix, where the request got 500.
- `references-default`: an id marked with `x-kestrel-ref` in `prefixItems` or `patternProperties`, behind a `$ref` to `#`, to an
  `$anchor` or beside `properties`, and in a branch told by a `const` under `properties.type` when the value has no `type` is
  indexed, so its target cannot be deleted while it is used, and an import gives it the new id. 6.0.0 to 6.1.0 missed it.
  The first start rebuilds the index once.
- `references-default`: an id in a block that fits no branch of its schema any more, such as one whose `type` was renamed,
  stays in the index, so its target cannot be deleted. Up to 6.1.0 it left the index with the next save or rebuild.
- `references-default`: `references.check` holds a file to the `x-kestrel-accept` of its own block where the branches of a
  union differ in a `const` or an `enum` other than `type`, such as `kind`. Up to 6.1.0 it asked for the types of every branch
  and answered `MEDIA_TYPE_NOT_ACCEPTED` for an accepted file.
- `content-default`: a `date` field written over HTTP as an ISO date or date-time is accepted, as documented; the
  declared input of the write steps refused every string with `expected number, got string`. The answer stays
  milliseconds.
- `revisions-default`: `revisions.saveCopy` keeps a `date` written as an ISO string as milliseconds, so a working copy
  answers it as a document does.
- `validate-jsonschema`: `patternProperties` next to `then`, `else`, `anyOf`, `oneOf` or `dependentSchemas` with `properties` no
  longer makes a valid value fail. Where the branch did not apply, or took every property, `validate.check` threw, so the save
  or the restore answered 500 and an import refused the entry. The fault is one of ajv, up to 8.20.0, and concerns 5.8.1 to
  6.1.0. `unevaluatedProperties` and `unevaluatedItems` judge as before.
- `validate-jsonschema`: a value refused by `then` or `else` of a condition is reported once, by what it breaks. The problem
  `must match "then" schema` beside it is gone.
- `validate-jsonschema`: a `oneOf` that more than one alternative matches is reported at the path of its value. It was
  reported at `/`, and not at all when the write had another problem.
- `backup-blobstore`: a file of somebody else whose name begins with the backup key and a dot, such as
  `kestrel.db.old`, no longer counts as a version. It used to take the place of a real version in the rotation, could be
  removed by it, was listed by `backup.listVersions`, and alone refused the first start of an app with
  `restoreOnStart`, as if there were a backup.
- `kestrel-ops`: a command refused with `another run holds the lock` when the listing of the store showed the start of a
  finished run before its release. It looks a second time after a short wait, and goes on only when that listing shows the
  release of every lock the first one showed as held.
- `blobstore-filesystem`: `remove` and `move` keep an emptied directory directly below the root, such as `media/`,
  so the owner and the permissions somebody set on it stay. It was deleted with its last file, and the next
  upload created it with the user mask, open to the group or everybody again. Emptied directories further down are
  deleted as before. Where `delivery-static` writes with an empty `prefix`, the directory of a removed page stays, empty.
- `core`: when the `attach` hook of a module throws, `boot()` calls the detach functions of the modules attached before it,
  then tears down. Their timers and observers kept running in a process that went on after the failed boot. A detach
  function that throws is logged and no longer keeps `stop()` from tearing the modules down.
- `site-default`: the refusal of a translation that would go live with its own slug while a required translated field is
  empty (`translationIncomplete`) named neither the field nor, for a caller that reads `details.reason`, a cause. It now
  carries `details.reason` `incomplete` with `locale`, `gaps` and `total`, as the refusal of `content.complete` does, for
  every locale concerned, and a `hint`. In a type that requires no translated field, only a locale nothing was saved in is
  refused; the reason is `translationFieldsEmpty` and the message names its empty fields. The message names every locale concerned, and `details.fields`
  holds one entry for each of them, with its `locale` and a message of its own. A language that was live and has no
  translated field left, after removing its translation or emptying every field, has the reason `translationIncomplete`
  and no `gaps`; the `hint` is to keep or fill in the texts. Removing the slug is offered only where the slug field is
  localized.
- `contracts`, `core`, `blobstore-filesystem`, `backup-blobstore`, `replication-sqlite`, `cli`, `upgrade`, `ops`: a write
  over a disk quota is recognized. Node has no name for this error and reports `UNKNOWN: unknown error, write` or
  `Unknown system error` with a number, so `ops` said `cause unknown`, the other tools printed that text alone, and
  `blobstore/filesystem` and the restore of a backup or a replica threw, which ended the call with 500. The cause is now
  `storage-full` with the hint `free space or raise the quota`: a call that writes ends with 503 `TRANSIENT`, and the tools
  say `no space left`. A log line shows the `code` as `EDQUOT`, and a module that runs into the quota at the start is
  reported with `(EDQUOT)` behind the message.
- `blobstore-filesystem`, `backup-blobstore`, `persistence-sqlite`, `replication-sqlite`, `media-default`,
  `images-default`, `cli`, `upgrade`, `ops`: a folder that an exhausted quota, a read-only mount or a failing disk keeps
  from being created is reported with that cause. Node says `ENOENT: no such file or directory` for each of them, so an
  upload into a new folder ended with `bucket or folder missing` and the advice to create it.
- `blobstore-filesystem`: every error number of the system answers `TRANSIENT`, also one Node has no name for, where the
  call threw.
- `upgrade`: `check`, `fix`, `data` and `migrate` name the fix below the message when the disk is full or the quota is used
  up. `migrate` also names the fix of every other error that the database or the blob store answers with one.
- `ops`: when SQLite cannot write the compact copy of a database, which it also reports for an exhausted quota, the hint
  names free space, the quota and the disk.
- `media-default`: a delete whose row is gone counts as done when the store then refuses to list or remove the files left
  under the item's id: `media.remove`, `media.removeFolder` and `media.purge` succeed, the id is in `ids`, so
  `images.removeMany` and `media.deleted` cover it, and the refusal is logged.
- `ops`: `restore` rebuilds and checks what it restores before it stops the app. `restore --at` and `--generation` stopped
  it first, so a damaged object of the replica, or a signature that did not match, ended the command with the app stopped;
  on a disk that is empty at every start the app could not start again, and its sound database was gone. Now the app keeps
  running, and the message says `nothing was stopped or changed`. `restore --backup` downloads the database before the stop
  too, and every restore refuses a wrong clock or an unsuitable target there. When the replica of the running app cannot be
  rebuilt, the questions `unreadable-current` and `access-changes` come before the stop instead of after it. What the app
  saves until it stops still belongs to a restore of the generation it writes to; when that part cannot be rebuilt, a
  warning names the time where the restored state ends, also in the `warnings` of `--json`. For a script with `--answers`:
  `unreadable-current` can now be asked for a segment missing in the listing that would have appeared by the stop, and
  `unsealed-stop` is no longer asked over a replica that cannot be read.
- `ops`: what `restore`, `update rollback` and an automatic rollback would discard includes the values of a column that only
  one of the two compared databases has. A text a person had entered into a field the new release brought was dropped
  without a word. A column that is empty or holds its constant default still counts as no change.
- `ops`: a command cancelled with SIGINT or SIGTERM right before it stops the app stops nothing. `restore`,
  `backup create --freeze` and `update deploy` noticed a signal that arrived during the last checks only after the stop.
  The message now says that the app was not stopped, also after a refused question of a restore, and a deploy cancelled
  there leaves no open run.
- `ops`: `backup create --freeze` rebuilds and checks the newest generation of the replica before it stops the app. It
  stopped the app first, so with a damaged replica the backup failed, and on a disk that is empty at every start the app
  could not start again. Now the command ends with exit 1 and `nothing was stopped or changed`, and the hint names
  `replication.snapshot`. When the app writes nothing between the check and the stop, the generation is read only once.
- `ops`: `update rollback`, `update abort` and an `update resume` that rolls back a started release check the clock,
  the cutover backup, the recorded configuration and the newest generation of the replica before they stop the app. They
  stopped it first, so a damaged cutover backup left the app stopped, and a damaged replica refused the rollback only after
  the stop, when an app on a disk that is empty at every start could not start again. Now a refusal ends with `nothing
  was stopped or changed`. A rollback over a replica that cannot be read goes on with the answers `unreadable-current`
  and `rollback-accepted`, both asked before the stop; its `pre-restore` backup then holds no database. A script that
  answers the questions of a rollback with `--answers` can meet `unreadable-current` there.
- `ops`: `update rollback`, `update abort` and an `update resume` that rolls back a started release ask the new question
  `stale-replica` before they stop a running app whose replica shows nothing younger than `update.syncWindowSeconds`.
  When the replication stood still and the stop left no seal, what had been saved since the last sync was gone without a
  word. The hint names `replication.snapshot`; after a new snapshot the question does not come. What scripts have to
  answer is under Breaking.
- `ops`: a deploy no longer discards what the new release saved while the deploy verified it. The release serves from its
  start on, and a verification or a start step that failed rolled back at once: what editors saved in that time was lost
  without a word and without a backup. Now the automatic rollback begins only after the tool has read that the release
  wrote no stored content; it reads that before the stop and again after it, takes a `pre-restore` backup and
  names it. Otherwise the run is held: it reads `halted`, the release keeps running, and the message lists the tables it
  wrote to. `update resume` verifies the release again, and `update accept` then keeps what it wrote; `update rollback` asks
  before it goes back. The run is held as well when the replica cannot be read, or when nothing shows within
  `update.syncWindowSeconds` that a running release still writes to it. `update verify` and `update resume` follow the
  same rule. The exit code is under Breaking.
- `ops`: a write that shows only after the stop of an automatic rollback is kept. `update verify` and `update resume`
  printed it and went on; now the app is started again and the run is held. The same happens when the release leaves no
  seal, also when the answers hold `unsealed-stop`: that answer no longer counts for an automatic rollback. A release that
  stopped in order while the deploy verified it, as a platform ends an instance that fails its health check, is still
  rolled back; the message names the time of its seal and says that what another instance saved after it, before its
  first sync, is in no backup. While such another instance runs, the rollback waits for its first sync, and without one
  within `update.syncWindowSeconds` the run is held without a stop. After a stop that left no seal of its own, the message
  and `update status` name `update rollback` first: `update resume` helps only when the release starts again and stays up.
- `ops`: a clock more than 30 s off or a damaged cutover backup holds a run whose verification failed as `halted`. The run
  read `rolling-back`: no command could end it while the backup stayed damaged, and every later deploy was refused. Now
  `update resume` verifies the release again, and a release that passes can be accepted. The hint for a missing or damaged
  object of the backup, or for a recorded configuration that cannot be read, names the object to bring back.
- `ops`: `update resume` of a rollback that ended before it stopped the app checks, asks and backs up like
  `update rollback`. It went back at once, although the new release had kept running and editors could have saved. It
  asks and backs up as well when the app was started by hand and stopped again after that rollback had stopped it.
- `ops`: another `update rollback` or `update abort` after one that ended once it had placed the cutover state again
  compares the stopped app with that state. It compared it with the state the new release had started on, so it listed
  what the update itself had migrated as lost, and asked `rollback-accepted` about it.
- `ops`: a seal that the replica showed before a stop no longer counts for that stop. When the running app had shipped
  nothing since its start, because it was just started or because it could not write to the blobstore, and then ended
  without its teardown, the newest generation still carried the seal of the stop before. `backup create --freeze`,
  `restore`, `update deploy` and `update rollback` took that for the state of the app: what had been saved since the
  start was missing from the backup, without a word. They now ask `unsealed-stop` unless the replica shows a seal of their
  own stop, for which the update commands wait up to `update.sealTimeoutSeconds` and the other two do not; the manifest of
  the backup then reads `unsealed`. The journal names the earlier seal before the stop, so `update resume` and another
  `update rollback` ask as well when the first process was killed while the app stopped.
- `ops`: two backups of the same kind that begin in the same second no longer get the same id. Within one second only four
  random digits tell the ids apart, so in rare cases a backup was refused with `refusing to overwrite`, also the
  `pre-restore` backup of a restore, which then ended before it changed the store.
- `target-cloudfoundry`: a crashed instance no longer counts as running, so `kestrel status` and the preflight of an update
  show 0 instances until the platform starts it again, and a release that crashes during its boot is rolled back
  automatically.
- `ops`: a failed verification of `update verify` or `update resume` holds the run, without a stop, when what the new
  release wrote since its start cannot be read. It was held before as well, but the message gave a write of the
  release as the reason. It now names the cause and the ways out: a new snapshot with `replication.snapshot` and
  `update resume`, then `update rollback`. `update status` names `update resume` as the next command when an instance
  of the release runs or when that could not be read.
- `replication-sqlite`: a replica stays right when the disk was full. In 6.0.0 to 6.1.0, a write that failed because the
  disk was full, and was rolled back, could reach the replica all the same. Later writes were then missing from the
  replica, and after the next checkpoint it could not be restored at all, while every sync reported success. Segments and
  snapshots now end at the last frame SQLite committed, and a WAL that does not go on where the replica ends starts a new
  generation. An app on a disk that is empty at every start needs
  [three steps before the update](docs/upgrading.md#replication-sqlite-a-full-disk-under-6x), also when no failure is known;
  the same section says how to go back when it restarted from a wrong replica.
- `replication-sqlite`: a disk that refuses to take the write-ahead log back, such as a full one, no longer ends the
  server between two syncs.
- `replication-sqlite`: an upload to the replica that failed without an answer, such as after a timeout, and that the
  store finishes later, costs no changes. In 6.0.0 to 6.1.0 a snapshot that arrived this way became the newest
  generation, and a start on an empty disk restored it without the changes shipped since; a segment that arrived after
  its repetition could replace it when both were sent within one second or the clock went back. The generation of such a
  snapshot now carries `abandoned.json`, a start leaves it out, and a later sync takes a new snapshot, up to an hour
  after the store accepts one again. A segment
  uploaded again has a later time in its name than the attempt before it. In 7.0 a start beside such a snapshot of an
  older release is refused, as it has no checksum, and the error names the generation that holds the later changes and
  how to start from it. 6.x does not know `abandoned.json`; see `docs/upgrading.md` § replication-sqlite: an upload that arrives
  late after going back to 6.x.
- `ops`: backups, restores and updates read past a generation with `abandoned.json`, also when its snapshot arrives
  later. When the replica holds nothing else, the message says so and what to do.
  A restore or an update names the generation it places after every one in the replica, also one
  whose snapshot the store may still finish, and refuses, naming it, when that one is stamped more than 30 s after the
  store's time. `promotionName` takes the listing of the new `stableNames`.
- `replication-sqlite`: a snapshot the store does not take is tried again at growing intervals of up to an hour, and at
  once by `replication.snapshot`. Until now every sync uploaded the whole database again. The syncs in between ship their
  changes, move `lastSyncAt` on and report the failure with the time of the next attempt (`details.nextAttemptAt`) until
  the snapshot is stored. The new note `snapshot-failed` in the health and in `notes` of `replication.readStatus` has the
  fields `since`, `reason`, `attempts`, `nextAttemptAt` and `shippedUntil`. None of this holds before the first snapshot
  of a process is stored: nothing is shipped then, and every sync uploads the whole database. So do not restart the app
  while `snapshot-failed` stands, unless the fix needs it.
- `replication-sqlite`: the retention keeps the newest generation that can be restored. When a newer one held only
  marker files, as after a first snapshot that failed, the one before it was removed once it was old enough.
- `backup-blobstore`: two `backup.run` at the same time, such as one by schedule and one by hand, no longer leave a
  backup the next start on an empty disk refuses. In 6.1.0 the file of one run could end beside the checksum of the
  other, while both runs reported success. Runs in one process now go one after the other, and for two processes any
  kept version can vouch for the latest backup, not only the newest one. When the latest backup holds another state
  than the newest version, the restore takes that version and logs a warning. When no kept version vouches for the
  latest backup, such as after a failed upload that arrives once its version is pruned, the restore takes the newest
  version if it holds the state the checksum of the latest backup names, with a warning instead of a refusal. After a
  start on an empty disk `health()` carries each of these warnings as a note. The warnings say that two states differ
  and how to compare them, not which one is older. The README lists what remains, such as two processes that back up
  to one key and failed uploads that arrive later with `versions: 0`. Names of versions rise also when the clock goes
  back, with a warning when they run more than a minute ahead of it.
- `workflow-default`: `approve` of the template `review` no longer puts a document online whose required field was emptied
  during the review. Only `submit` asked for the fields.
- `transfer-default`: `transfer.check` and `transfer.confirm` end a prepared import as `failed` with reason `file-missing`
  when a media file it staged is gone from the blob store, as after a restore of a backup, and write nothing. Until now
  the import ran without these files and left out the media items.
- `transfer-default`, `content-default`: a draft whose localized required field was cleared survives an export and an
  import. The export left out a document without a complete language, and the import refused `null` in such a field only
  when it wrote the entry, so the id was missing and references to it broke. An import now takes what saving a draft takes,
  and its check pass names what it will refuse for a required field, also a missing one and one of a single, and what
  `completeWhen` will refuse where the save pipelines run neither `workflow.guard` nor `content.complete`. The derived
  pipelines run `content.createWithId` with `origin=import` and `content.planImport` with `origin=new` and
  `completeWhen=true`. Without an argument `content.createWithId` is unchanged, and `content.planImport` also refuses a
  single whose required field is missing or `null`, which only `content.set` refused before.
- `transfer-default`: a server with imports but without `references-default`, or without content, no longer warns at boot
  that `transfer.recordCheck` reads something no step writes. The step takes the names of what the check steps before it
  write.
- `transfer-default`: an entry that the check of an import refuses, for example for a value the save does not take, no longer
  makes the stored document or medium count as missing. The document's other languages and the entries that refer to it are
  imported; they were skipped as `parent-not-imported` and `missing-target`, which named a wrong cause.
- `transfer-default`: an import with `conflictMode` `skip` no longer replaces a stored translation. Where the file names a
  document by another id and only its first language carries the unique value it is stored under, the check compared the
  other languages with nothing, called them `new`, and the import wrote them over the stored texts, which could also take a
  page offline. With `overwrite` their hidden blocks were removed without `removeHiddenBlocks`. Every language is now judged
  against the document it is written to.
- `transfer-default`, `content-default`: where the unique values of an entry lead to different stored documents, the import
  no longer picks the first one and writes the other languages into it. Every language is a `conflict`, nothing is written in
  any `conflictMode`, and `transfer.report` names the documents under `problems.matches`. `content.planImport` answers such
  a conflict without `existingId`.
- `transfer-default`: an import no longer writes over what somebody stored between the check and the import. The entry is
  left out with the new reason `changed-since-check`, with `conflictMode` `overwrite` too, unless the document still holds
  nothing in its language or holds the same values by now. An entry that waits for its references stays `deferred` with that
  reason. Writes of the same import, a retry and a run whose end was lost do not count as a change. A job checked before the
  update has no version to compare with: its entries that would replace something are left out as `version-not-noted`. See
  `docs/upgrading.md` § Imports checked before the update.
- `transfer-default`: a language that a stored document holds nothing in is `new` in the check, whether the document is found
  by the entry's id or by a unique value, and an import fills it with `conflictMode` `skip` too. Under the entry's own id it
  was `changed`, so `skip` left the translation out. A language that somebody emptied on purpose is filled as well; the check
  shows it as `new` before anything is written.
- `transfer-default`: looking up the entry of a run and the entries of a document no longer reads every entry of the job. Two
  indexes on `transfer_entries` for it are built at the first start.
- `media-default`: an item whose delete has begun and is not finished, because the store refused it for example, stays in the
  trash: `media.listTrash` lists it, and `media.selectAllTrash` and `media.selectExpiredTrash` hand it to the next
  `media.purge`, where only `media.selectTrash` with its id did. Its file may be gone, so `media.restore` skips it with
  the new reason `delete_started`, where it said `not_found`.
- `media-default`: `media.reconcile` with `delete` and `media.reconcileDelete` delete the other files when the store
  refuses one, and then fail with the keys they could not delete in `details.keys`, where they stopped at the first and
  named none.
- `media-default`: a file that `media.upload` leaves out of a request with several files has a log line with its name, the
  cause and the fix as `hint`, as the refusal of a single file has. The answer is unchanged.
- `transfer-default`: `transfer.check` that loses against another request, such as a `transfer.confirm`, leaves the
  entries alone. It reset them first and was refused only then: the import that had won could finish without writing
  anything, lose the report of documents it had replaced, or leave an account active that the file marks inactive. The
  message for the loser now ends in `so this request started no check`, because the winner may have started one.
- `transfer-default`: a check or a retry that is cut off while it changes the entries is finished by `transfer.advance`
  after `stuckAfterSeconds`. One that only stalled for that long changes nothing any more once `transfer.advance` has
  taken over.
- `transfer-default`: a check or a retry whose job is cancelled before all its entries are changed is refused with `409`
  and `phase` `cancelled`. An entry it has not changed yet keeps its verdict or the cause of its failure.
- `transfer-default`: `transfer.cancel` during the relink pass keeps the reason of an entry the pass is done with, such as
  `target-not-imported`, where it turned it into `relink-not-run`.
- `core`: the boot error for a step without its argument names the form to write and what the argument is for.
- `transfer-default`: an import with `conflictMode` `overwrite` writes the translations of a stored document whose own entry
  it leaves out, for broken references or hidden blocks, as the report of the check announced. They were skipped as
  `parent-not-imported`.
- `cli`: `kestrel transfer import` announces what it does with the chosen options. `--include-broken` listed every entry
  with a reference to nothing as imported, also one that is unchanged, that it does not overwrite or that the check
  refuses for a missing reference. `--conflict overwrite` counted every changed or conflicting entry as replaced, also a
  medium, which an import never writes over, and an entry it leaves for its broken links or hidden blocks. The numbers
  now come from the plan of the check, the entries it leaves are named, and it asks only when it replaces something.
  Without `--include-broken` it says how many entries it leaves out because a link or media id in them points at nothing.
  Its last line counted every entry that had not failed as imported; it counts the created and updated ones and names how
  many ended otherwise.
- `transfer-default`: the report of an import gives `broken-reference` and `hidden-blocks` only for an entry that
  `includeBroken` and `removeHiddenBlocks` would bring in. An entry with a link to nothing that is unchanged ends as
  `unchanged`, so a reference to it that was cut because of a cycle is filled in, where it stayed empty as
  `target-not-imported`. One the import would not write either way keeps the reason for that: `changed` or that of its
  conflict where the import does not overwrite, or `no-route`. Such entries had one of the two reasons, and turning its
  option on did not import them.
- `workflow-default`: a process whose claim on a schedule expired during its run no longer overwrites what another
  process stored for that schedule since: a schedule marked `missed` stays so with its reason, where a late failure
  could set it back to pending. Two processes that find the same overdue schedule count it once in `late`.
- `blobstore-filesystem`: calls that run at the same time no longer fail each other. `list` leaves out a file another call
  removes while it reads, and `put` and `move` create a folder again that another `remove` took away as empty, where each
  could end in an error.
- `backup-blobstore`, `replication-sqlite`: on one database file, a prepared restore of either module is applied
  whichever of the two is set up first. In 6.1.0, a `backup-blobstore` listed after `replication-sqlite` put its
  restore in place under the connections that were already open.
- `events-direct`: an event raised before `start()`, such as `migrations.applied` or one a module raises in `setup()`,
  reaches its pipelines: the module subscribes in `setup()`, holds up to 1000 events in memory and delivers them in
  order when `start()` runs. Before, nothing was subscribed yet and the event was lost, so after a boot that applied
  migrations the rebuilds on `migrations.applied` no longer have to be started by hand. An event raised after `start()`
  is delivered at once and can overtake the held ones. A `stop()` without a `start()`
  that delivers them logs their names.
- `delivery-static`: the text of a withdrawn page no longer stays public at an address another page took over. In 6.0.0
  to 6.1.0, when a page was deleted, moved, or set to draft and renamed while it was still being rendered, and another
  page was published at its address in that time, the late render overwrote the file of that other page. The address
  then showed the withdrawn page, without a log line, until the other page was rendered again, and `llms-full.txt` took
  its text over. A late render now stores nothing once its page left the address. If the page leaves during the upload
  itself, the other page is rendered again and a warning names the address and both pages; after a process stopped in
  between, the first `delivery.resumeStale` after the start does so. Each status row now records the hash of the files its
  own render stored, in the new column `writtenHashes`: a page that is redirected later keeps only files that are its
  own, and `llms-full.txt` and the search index read no others. A row without a hash keeps its files as before, and a
  warning names each redirected address that keeps files of unknown origin.
  On 6.x, publish the page that took over the address once more. **Existing damage is repaired only when every page is
  rendered again.** The update does that by itself only if the project runs `delivery.checkBuild` with a new build id at
  boot; otherwise run "publish all" once. An address that is redirected by then is not repaired and needs a look, see the
  [upgrade guide](docs/upgrading.md#delivery-static-publish-every-page-once).
- `delivery-static`: `sitemap.xml`, `robots.txt`, `llms.txt` and `llms-full.txt` no longer keep what a second process on
  the same database wrote late, such as an old process during a rolling deploy with another `siteUrl` or
  `robots.policy`, or with a list it read before a page was withdrawn. The next `delivery.resumeStale` puts them right,
  also when that process was closed in the middle of the write. The state rows `sitemap` and `llmsFull` of an earlier
  release are taken over. The pass also reads these files, the search index and the data files at the start of a process,
  ten minutes later and once a day, and compares them with what was recorded, which finds a write that took longer than
  `claimTtlSeconds` and one by a process that still runs 6.x. Going back to 6.x needs a look at the files, see the
  [upgrade guide](docs/upgrading.md#delivery-static-going-back-to-6x).
- `delivery-static`: `delivery.resumeStale` notices every page that was published, changed, moved or withdrawn since the
  last export, for `llms-full.txt`, the search index and the data files as well. Before, a process that stopped between
  the save and the export left the page out of them until the next export. A pass no longer asks for the index files
  while nothing changed, which it did up to `claimTtlSeconds` after every export. The first pass after the update asks
  for each export once.
- `delivery-static`: with a new database over the same store, or one restored without the rows of some pages, a page
  that is set to draft, deleted or moved no longer stays online with its old file. Before, the file was not known any
  more, and the publish status said `draft` or had no entry. The start now records the stored files of each published
  page without a status row, marks the page for its render and logs one warning with the code `status-rows-missing`. The
  files are removed with the page, and the publish status shows a removal the store refuses. A file placed by hand at the
  address of a published page goes with it as well; files at other addresses and those of another site below `prefix` are
  not touched. A page that was withdrawn, deleted or moved before that start is still named by the scan for orphaned
  outputs only.
- `delivery-static`: a page that was withdrawn leaves `sitemap.xml`, `llms.txt` and `llms-full.txt` also while the only
  other published pages wait for their first render, and with a new database over the same store, where these files stayed
  as they were until a page was rendered. `llms-full.txt` lists rendered pages only: while no page is rendered, it is
  removed, and it comes back with the first one, so a site with no published page has none instead of one with only a
  header.
- `delivery-static`: with a new database over the same store, `sitemap.xml` and `llms.txt` keep every published page that
  is still online with its old file until it is rendered again. Before, they listed only the pages rendered so far, so
  they shrank to one page with the first render and stayed short while others failed. The file can be of any configured
  format, and it can be copied into the store after the start. A page leaves them once its render has failed
  `dependencies.maxAttempts` times. The warning about an export that lists no pages, because none has a
  rendered output yet, has the code `no-page-rendered` and a `hint`. A `sitemap.xml` or `llms.txt` found in that state is
  removed.
- `site-default`: pages in a tree that breaks a rule can be saved again. A home page with subpages, a home page
  holding a mounted collection, a home page with a parent and pages deeper than a lowered `maxDepth` no longer
  refuse every save, not even a new title, `site.indexMounts` keeps a mount the home page already holds, and
  removing a translation is no longer refused over them. Only a save that newly breaks a rule or moves a too deep
  page further down is refused.
- `links-default`: `links.report` no longer lists rows of a type the content model no longer declares.
- `references-default`: a document that refers to a target from several fields keeps all of them in its referrer
  entry, not only the first, so a mount page that the navigation also links is still reported as a mount.
- `replication-sqlite`, `backup-blobstore`: a start that applies a prepared restore checks the file first and
  keeps the database it replaces as `<file>.previous-<time>` (the newest three) instead of deleting it. A damaged or
  empty file is set aside as `<file>.restore-rejected-<time>` and the start goes on with the current database, or
  is refused when there is none. A symlinked database file stays a link.
- `replication-sqlite`, `backup-blobstore`, `persistence-sqlite`: data loss and crash. The server closed descriptors of
  its own on the database file and its `-shm`, which drops SQLite's locks. On releases 6.0.0 to 6.1.0, another program
  that opens the database of a running server for writing and closes it, such as `sqlite3 <db> ".backup <copy>"`,
  deletes the write-ahead log: what the server writes from then on is missing from the replica and lost, while health
  stays ok. One that opens it read-only, `sqlite3 -readonly` included, can kill the server with `SIGBUS`. **Until the
  upgrade, do not open the database next to a running server**, and do not stop or restart a server whose log is already
  deleted before the rescue in the operations guide. The descriptors now stay open (`openDatabaseFile` of `contracts`).
  When the database file, its `-wal` or its `-shm` is removed or replaced under a server, `persistence-sqlite` refuses
  writes at once, and reads once the database file itself is gone or replaced; `replication-sqlite` ships the writes the
  replica lacks out of the log it holds open, seals the generation (note code `wal-lost`), and health asks for a restart
  only after that succeeded. No start replaces a database file because of a loss: a server moves its log away from a
  file that took the place of its database, and leaves a note `<file>.lost` that a start after an unclean stop reports
  (note code `earlier-loss`). A database file that is a symlink is followed, though a prepared restore still replaces the link with a file.
  See "Opening the database next to a running server" in the operations guide.
- `media-default`: the output schema of `media.stripStored` names `pending`, which every answer already carried, so the
  served OpenAPI document and generated clients see the count the start-up warning tells operators to watch.
- `content-default`: two first saves of a single type at the same moment no longer store two documents. A single
  that `content.set` stores first gets an id derived from the type's name, so the second save finds the first and
  writes over it, or with a precondition answers the stale `CONFLICT`. Singles stored before keep their ids.
- `audit-persistence`: `audit.recordModuleEvent` records an event a module raises with its own data, such as
  `transfer.finished`, as `events/queue` and `events/direct` deliver it. Both add `eventId`, `event` and `at` to the
  data, which the step took for the envelope of an `events.emit` step and answered 400, so under `events/queue` the
  delivery was retried until it was dead. The step now tells that envelope by its `identity` only and leaves the
  three members out of the params.
- `delivery-static`: a render no longer writes a page's files when an unpublish of the same output lands before the
  write. The render checks for the tombstone right before it stores each page file, so a re-render that overlaps a
  delete does not put the deleted page back into the public output. An unpublish that lands between that check and the
  store can still be overtaken for an instant, until the render's lost commit removes the files; the blobstore
  contract has no conditional write.
- `content-default`: the declared output of `content.get:<type>` on a single without a fixed filter no longer lists
  `id`, `createdAt` and `updatedAt` as required, for a stored single as well, so clients generated from the manifest
  or OpenAPI see them as optional. A never-stored single answers its empty document without them, and with
  `validateOutput: true` that read failed with 500 `INTERNAL`. Collections and a single read through a fixed filter
  still require the three properties.
- `delivery-static`: `delivery.resumeStale` asks for an index export only when the index files may be behind: the
  last export failed, was cut off or never ran, a status row changed or `delivery.requestIndexes` was called since that
  export began (with `claimTtlSeconds` of margin), or the pass removed status rows. A recovery pass with nothing to do
  writes nothing and starts no export. `delivery.requestIndexes` records the request in `delivery_state`, so a request
  a restart cuts off before its export is caught up by the next recovery pass; a pass that removed status rows records
  its request the same way. A changed `siteUrl` or `robots.policy` changes no status row: it reaches the files after a
  restart only through `delivery.requestIndexes` in the pipeline that runs `delivery.checkBuild`, so a hand-written
  boot pipeline without that step is no longer repaired by the recovery pass within five minutes.
- `migrations-default`: a dry run checks every write with `content.validate(collection, patch, "update")` in the
  locale of its pass, so a migration that writes a value of the wrong type or empties a required field fails the dry
  run with the same `MIGRATION_FAILED` as the real run instead of only the real run. A document that an earlier pending
  migration of the same dry run changes is not checked, because the dry run gives each migration the stored document.
- `kestrel explain`: the `cycle` mark in `--json` and `--mermaid` output is set on every listener edge that closes a
  cycle within the shown graph, whatever order the listeners are traversed in. Before, a back edge of a graph with
  several paths to the same pipeline could stay unmarked.
- `kestrel help restore`, the CLI README and the configuration guide list `restore --at <time>` and
  `restore --generation <name>`, also with `--to local`, as the operations tool does.
- `ops`: `restore --to local <dir> --scrub-accounts` also empties `events_queue`, pending events included, whose
  payloads carry the client address, username and roles of the identity and, for an event such as `user.deleted`,
  further names in its result. `scrubbed` in the JSON result has the new member `events_queue`, and the run output names
  the number of queued events it removed; a database without the table counts 0. What stays in such a copy are the
  author names in `revisions_entries` and `actorName`, `scheduledByName` and `byName` in `workflow_history` and
  `workflow_schedules`.
- `backup-blobstore`: `backup()` answers `INTERNAL` with `details.file` and `details.code` and uploads nothing when it
  cannot check `<file>-wal` or read the file it uploads, such as for a missing permission; it threw before.
- `delivery-static`: when a render loses to a newer write and the blob store cannot remove the files it wrote, the
  removal is recorded in `delivery_state` and `delivery.resumeStale` repeats it a `claimTtlSeconds` later, unless an
  output owns the path by then. Before, only an error was logged and the files stayed at a path no status row
  holds.
- `delivery-static`: a page that was taken offline and whose file the blob store does not delete is no longer reported as
  `draft`. Its publish status is `error` with the address still online in `path`, `stale: true` and an `error` that names
  the storage reason, after a withdrawal, an expired publication, a removed translation, a trash or a delete; a
  page that moved stays `live` at its new address with that `error`. The deletion is repeated after
  `dependencies.backoffSeconds`, up to `maxAttempts` times, and by every recovery pass after that.
  A deletion refused for good, such as `AccessDenied` from S3, ended the publish and every recovery pass with an exception.
  Now the other files are deleted all the same, a file that is already gone counts as deleted, and `delivery.unpublish`
  succeeds and runs the rest of its pipeline; it still answers `503` when the database fails. See "A file the blob store does not delete" in the README.
- `delivery-static`: with `precompress`, a refused deletion of the old compressed copy no longer fails the render. The
  copy is overwritten with the new content before the page is written.
- `delivery-static`: the publish status of a page whose files the blob store refuses to write names the storage reason.
  It showed the message of the store, which can name a bucket and a key; that message is in the log.
- `delivery-static`: a page published again while a render of its withdrawn state was still running is delivered. When
  that render ended first, the page stayed offline until the next save.
- `delivery-static`: a page that was deleted or set to draft no longer comes back online when a render that read it before ends
  afterwards. That happened to a page that was deleted, brought back with the same id, and withdrawn again while it was being
  rendered, and to one whose render took longer than `claimTtlSeconds`. The deletion had succeeded, the publish status said `live`,
  and no recovery pass took the page offline. `delivery.publish` of a page set to draft also takes it offline itself when
  an older render stored it in between, where it answered with the status `live` and left that to a later render; when that
  fails five times it answers 503 with `details.reason` `output-contended`, which `PUBLISH_REASONS` lists. Affected:
  up to 6.1.0. Pages that came back this way go offline once `delivery.checkBuild` sees a new build, or with
  `delivery.markAll`. See "Concurrent renders, unpublish, crashes" in the README.
- `delivery-static`: when a render of a deleted page ends late and replaces the file of the page that has taken the address, and that
  page then fails to render, its address answers `404` until a render succeeds. It showed the content of the deleted page.
  Affected: up to 6.1.0.
- `delivery-static`: deleting a page or setting it to draft also removes the files of a render that is still under way and has
  stored them already, such as the first one. They stayed online until that render ended.
- `delivery-static`: `delivery.publish` of an unpublished page whose files the store had refused to delete tries the deletion
  again and answers what is still online. It answered success and left the files to the recovery pass.
- `blobstore-s3`: `remove` answers `Ok` when the store says the key does not exist, as the contract asks; it threw for a
  store that answers `NoSuchKey`.
- `transfer-default`: the manifest summary of `transfer.cancel` names every job it cancels, exports included.
- `replication-sqlite`: a first `sync()` or a `snapshot()` whose snapshot was reading the database when the
  replication closed, and a `seal()` that starts or waits for the WAL copy-back after the replication closed, no
  longer reject with `database is not open`; they end with a `TRANSIENT` error like a `sync()` closed meanwhile.
- `replication-sqlite`: on Node 26 the server could end with `A FileHandle object was closed during garbage collection`
  while a sync waited for a store that never answered. The write-ahead log stays open until that sync ends.
- `replication-sqlite`: the worker threads that copy the WAL back and retry a missed `wal_checkpoint(RESTART)` keep
  the process alive until they end. A process with nothing else running, such as a script that awaits `sync()` at
  its top level, ended while a sync, a snapshot or a seal waited for such a worker, and the call never settled.
- `replication-sqlite`: a start that rebuilds a missing database file no longer applies the WAL segments after a
  gap in the newest generation when that generation has no `sealed.json`, which built a state that never existed.
  It lists the replica again, up to 10 times, while a sequence number below the highest one listed is missing, and
  then refuses to start with a `KestrelBootError` that names the generation, the missing numbers and the one
  command that restores the newest complete state in place: `kestrel restore --at <time>` of kestrel-ops, with the
  time of the last segment before the gap. `listSealedReplica` of `./impl` names those numbers in `gaps`. See
  "A start that refuses a gap in the replica" in the operations guide.
- `replication-sqlite`: before the first generation the WAL stays bounded beside a writer on another connection or
  thread that holds the write lock almost all the time. The `wal_checkpoint(RESTART)` of the periodic check took
  the write lock only if it was free at that instant and otherwise waited for the next check, so the WAL could grow
  with every commit until the first sync succeeded; a missed `RESTART` now goes to a worker thread that tries again
  without blocking the event loop.
- `replication-sqlite`: two calls of `replication.sync` in quick succession, such as a manual one after a scheduled one,
  no longer start the note `sync-behind` and its warning within moments. The interval is measured between calls and
  now counts as one minute at least, the shortest one of a cron trigger, so the note comes after three minutes at the
  earliest.
- `audit-persistence`: a store that throws while a security entry is written, as `persistence-sqlite` does when the disk
  is full, leaves the line `audit/persistence: the security entry <event> was not recorded`. The rejection was not
  handled and ended a server that `kestrel start` runs, so a refused sign-in on a full disk could stop it.
- `transfer-default`: the same for the end of a run and for the advance of the jobs and exports, which `transfer.advance`
  makes up for. The four lines carry the error with its causes and code, those of a run also `requestId`.
- `transfer-default`: `transfer.retry` takes an entry up again whose references the relink pass failed to fill in, and an
  import whose process ended while the relink pass began goes on. Both stayed in phase `importing` for good. A cancel while
  the import is planned leaves no entry `pending`, and two processes that advance one job neither plan it twice nor raise a
  reference twice. One that stalls for longer than `stuckAfterSeconds` changes at most the write it had already begun.
- `transfer-default`: when a store fails while a check is completed, an import planned or an export packed, the next
  `transfer.advance` tries again, as the log line says. The job waited for `stuckAfterSeconds`, 15 minutes by default. It
  still does when the store refuses the release of the job as well, and the line then says so. A job that fails holds up no
  other import or export, each failure has a line of its own, and the end of another job's entry does not try it again.
  Packing an export again first removes the parts the attempt before had written.
- `transfer-default`: a finished export raises `transfer.finished` also when removing what it had read fails. The log line
  names `transfer.sweep`, which removes the rest after `exportTtlSeconds`, for a finished and for a failed export; it
  promised another try by `transfer.advance`, which passes over an export that has ended.
- `transfer-default`: every entry of an import cancelled after its confirmation ends with an outcome; one cancelled before
  that keeps the verdicts its check has so far and no outcomes. An entry stayed open when the cancel fell into the
  planning, when its run failed for now or never reported back afterwards, or when the store failed during the cancel,
  which was then answered with that failure although the import was cancelled. `transfer.advance` settles such entries
  now, and the cancel is answered as done. An import cancelled before it was planned shows its entries as `cancelled`. An
  entry that had lost a run and was still to get its outcome is `cancelled` with the reason `no-outcome`, since its
  document may be written.
- `migrations-default`: a dry run hands `up` the shared fields an earlier language of the same document would have written,
  as the real run does. It handed on the stored ones, so a migration whose languages depend on each other could answer
  differently in the dry run.
- `transfer-default`: an import with `conflictMode` `stop` leaves an entry that had lost a run as `skipped` with the reason
  `no-outcome`, since its document may be written; it said `stopped`, as for an entry that never ran. `transfer.retry`
  runs both again.
- `kestrel`, `kestrel-cli`: a server goes on when its output can no longer be written, because the reader of the pipe has
  ended or the volume of the log is full; the lines are lost. After the first lost line, each further one raised
  `uncaughtException`. The server then stopped the site with exit 1, or logged that error in a loop that took a whole CPU,
  answered nothing and ignored `SIGTERM`. `consoleLogger` gives stdout and stderr an `error` listener unless they have one,
  so this holds in an embedded host too.
- `kestrel-cli`: every command finishes when the reader of its output closes the pipe, as in `kestrel manifest | head`, and
  ends with its own exit code; `kestrel update`, `backup` and `restore` could end in the middle of their work. When stdout
  cannot be written for another reason, the command names the cause on stderr and ends with 1.
- `kestrel-ops`: when another process takes the port of the local start of a release (`update.localBoot`) before the
  release listens on it, the tool starts the release again on another port, up to 5 starts. The step failed, for a host
  that goes on without listening only after `update.localBoot.timeoutSeconds`. When a content migration or the boot
  report is missing and the ready path still answers after the release was stopped, the refusal says that another
  process answers there. A release that ends before it is ready is refused with the error in its output, where only the
  last three lines were shown, for a crash of Node the end of its dump. An answer of such a process counts as the
  release's no more: the tool waits for the boot report of the release (`KESTREL_BOOT_REPORT`), which every local start
  now asks for. It took the first 200 on the port, ended the release, also in the middle of a content migration, and
  reported a migration that was not applied. A server entry of your own writes the report with
  `writeBootReport(kestrel)` after `boot()`, as `examples/h3` does; without it every local start waits for
  `update.localBoot.timeoutSeconds`, and `update prepare` refuses after the first one, with a message that names the call.
- `kestrel-ops`: a local start of a release (`update.localBoot`) leaves no process behind. The release went on, with its port
  and the database copy open, when the tool was killed or a CI job was cut off, and the server behind a start script that
  does not pass `SIGTERM` on went on after every start. A signal to the tool ends the release and then the run, and after the
  stop of the app `kestrel update resume` continues that run. Ctrl-C, which ended the release too, counted as a failed step
  there, so `update resume` rolled back, and a `SIGTERM` took effect only once the local start was over.
- `kestrel-ops`: Ctrl-C while an update waits for a program of the platform, such as `cf`, leaves the run open for
  `kestrel update resume` or `abort`, while the app is being stopped for `abort` alone. The terminal ends that program
  as well, which counted as a failed step: the deploy announced a rollback, and `update resume` rolled back. In every
  command a signal now decides over the failure of the step it arrives in: the failure is printed as a warning, and the
  error is `interrupted by SIGINT`, also of `kestrel backup` and `kestrel restore`, which named the end of `cf` as the
  cause. The message of an update names the command that goes on.
- `kestrel-ops`: a signal that arrived while an update saved the code of the previous release, or while a rollback read
  the seal of the stopped app, was lost. The update then deleted the previous release without having saved its code, so a
  rollback would have left the app stopped, and the rollback ran on.
- `kestrel-ops`: a signal during the storage migrations of an update no longer counts as a failed migration. The deploy
  and `update resume` rolled back, and `update prepare` and the gate reported a migration that failed.
- `kestrel-ops`: a rollback that a signal ends after its `pre-restore` backup and before its first step is finished by
  `kestrel update resume`, for which it has no question while the app is still stopped as that backup found it. The
  message named `update resume`, which refused with "there is nothing to resume"; only `update rollback` and `update abort`
  went on. A signal right after the previous release was verified left the run `rolled-back` with the cutover backup pinned
  for ever, and named `update resume` as well. Of a run begun with an earlier version, whose journal does not hold what the
  rollback was for, `update status` names `update rollback` there.
- `kestrel-ops`: a rollback that finds no previous release to start and ends with the app stopped releases the pin on the
  cutover backup. The pin stayed, `update cleanup` and `update abort` refused the closed run, and `kestrel backup prune`
  kept that backup for ever.
- `kestrel-ops`: every message of a rollback that did not finish names `update resume` with `--env` and `--run`. Without
  them the command takes the latest run, so after the rollback of an earlier one it said "there is nothing to resume"
  while the app was stopped.
- `kestrel-ops`: `kestrel update abort`, and an `update resume` that rolls back, release the pin on a cutover backup that a
  signal or a failure ended before it was finished. The pin stayed, and `kestrel backup prune` kept that backup for ever.
- `kestrel-ops`: what editors saved once `kestrel update abort` had started the previous release again could be lost without
  a question or a backup. When a signal ended that abort, or the release was not ready in time, the run stayed open,
  `update status` named `update resume`, and `resume`, `rollback` and a second `abort` went back over what was saved. A
  signal keeps such a run open only when it also ends the `cf` that waits for the readiness check; when it stays open, only
  `update abort` ends it, and the release goes on running.
- `kestrel-ops`: `kestrel update abort` that finds the previous release started waits for its readiness check. It reported
  that the release runs and closed the run, also when that release had crashed or was not ready. When the check does not
  pass, the command ends with exit 1; the new question `unready-previous` ends the run from a machine that cannot reach
  the check.
- `kestrel-ops`: `kestrel update abort` that cannot release the pin on the cutover backup says that the previous release
  runs, that the pin is still held and which command ends the run. It said only that the abort had failed.
- `kestrel-ops`: what editors saved on an app that someone started by hand while an update had stopped it is no longer
  dropped without a question or a backup. When the update had not started its release yet, `update resume`, `update
  rollback` and an automatic rollback went back over it. `update resume` now refuses to go on with such a deploy, and an
  automatic rollback does not begin; the message and `update status` name `update abort`, which keeps what was saved. Where
  going back is still possible, the rollback asks `rollback-accepted` and takes a `pre-restore` backup first.
  What was saved after someone restored a backup in between, also the cutover backup itself, is kept the same way.
  When the update ended in the middle of its promotion, `update resume`, `update rollback` and `update abort` refuse
  while an instance of that app runs: stop it by hand, which ships what it saved, then `update abort` keeps it.
  A rollback of a started release that finds a start by hand after its own stop ends with exit 1, and `update resume`
  asks before it discards what was saved since. The deploy and the rollback warn when an app that ran while they uploaded
  the database they place saved a generation that sorts before it, and name the commands that bring it back.
- `kestrel-ops`: `kestrel restore --at` and `--generation` restore a point from before an update that was rolled back also
  when the update did not know the release before it, as on the first update with the tool. They refused it as the data of
  an unknown release. A point from before the rollback of an update that had promoted nothing no longer counts as data of
  the release that update was to deploy.
- `kestrel-ops`: `kestrel restore --backup` places the backup again when the newest generation of the replica is one that a
  rollback of an update did not finish. It took that one for the restored state, and the app it started crashed.
- `kestrel-ops`: an `update` command that continues a run ends at once when a signal arrives before it opened that run;
  it went on reading the journal for about a minute.
- `replication-sqlite`, `backup-blobstore`, `media-default`, `images-default`, `delivery-static`: a local start of a release
  leaves the blob store of the deployed app alone when the configuration names that store directly. Replication restored
  from it, wrote its site marker, a snapshot and a seal there, so the next start of the app could be refused, and a store
  with the marker of another site ended `kestrel update prepare`; media and images removed files of interrupted deletes and
  rendered variants, and delivery exported pages. That work stays due for the next ordinary start. The steps of
  `replication` and `backup` that reach the store answer 503 with `details.reason: "local-start"` in a local start.
- `kestrel-ops`: the refusal that quotes the last output of a local start masks the values of its secret variables, those
  the host or `update.secretEnvNames` lists and those whose name contains `SECRET`, `TOKEN`, `PASSWORD`, `KEY` or `HASH`.
  A value of several lines, such as a private key, is masked line by line as well.
- `kestrel-target-cloudfoundry`: an answer of the platform that is no JSON and the teardown lines of the app's log are
  masked before they are cut to length, so no first part of a secret stays readable.
- `images-default`: a picture that is removed right after its upload no longer leaves a failed event.
  `images.generate`, run by the event of the upload, ended with `NOT_FOUND` for the removed file, was retried, and its
  row stayed `dead` in `events-queue`. A run an event started now answers `{ items: [] }` for such an id, as for one in
  `ids`, and writes nothing; `images.refresh` does the same, and `images.retryFailed` retries nothing. A request over
  HTTP or a cron run still answers `NOT_FOUND`.
- `transfer-default`: an entry the check refused no longer leaves a failed event behind when the import goes on. The module
  settles such an entry at once, and `events-queue` still runs its event again after the backoff. When the import was
  confirmed or the check repeated by then, `transfer.loadEntry` answered `FORBIDDEN`, and the row ended `dead` although the
  import was right. An import event whose retry came after the relink pass had begun ended the same way. Such a run now
  ends at once and changes neither the entry nor the report, and so does one whose job is gone, as after the cancel and
  the sweep of an export. An event that does not carry the nonce of its job is refused as before. A repeated check keeps
  that nonce, so the new ids an import gives are the same in every check of one job.
- `transfer-default`: an export no longer leaves out a chunk or reads one twice when an event is delivered again. Of two
  deliveries at the same time, the second could read the chunk once more and count it as the next one, whose entries were
  then missing from the file without a warning. An event delivered after its chunk was read started the next one, or was
  refused when that one belonged to another pipeline. An advance that spent longer than `stuckAfterSeconds` on one export
  could also set another one back to a chunk it had read.
- `transfer-default`: an export with users no longer fails for good when a user is read a second time, for example because
  another user was created while the export ran, or because the store was busy. The second read added an empty `locales`
  to a user it already had, and packing refused the file with `invalid-entry` (`Unrecognized key: "locales"`). The file
  now has each user as last read.
- `media-default`: two changes of an item at the same time no longer lose one of them. Saving the texts of two languages, or
  a text and a new name, could store the texts of one language only. A change now lands on the version it was made from,
  and is laid over the other one when that was first. Two changes within one millisecond give two values of `updatedAt`.
- `transfer-default`: an import no longer replaces the alt text, title or description somebody typed after the file was
  stored, for example before `transfer.retry` repeated the entry. The text stays, the report names it next to the
  one of the file (`text-kept`), and an entry of which no text was written is `skipped`.

### Security

- `core`: a line of the log carries every control character of a value as its JSON escape. In 5.0.0 to 6.1.0 U+0080 to
  U+009F, U+2028 and U+2029 were written as they are, so a value from a request that a line names could send a command to the
  terminal that shows the log, and start a line of its own in a program that ends a line at U+0085 or U+2028. With one of these
  releases, read the log through `cat -v` or in a log collector.
- `cli`: `kestrel transfer` prints a control character of a name, a title or an error as its escape. In 6.1.0
  `kestrel transfer import` printed the titles of the transfer file as they are, so a file from somebody else could send
  commands to the terminal of the person who imports it. With 6.1.0, import such a file in the admin.
- `kestrel-ops`: `status`, `backup`, `restore` and `update` print a control character of a stored value and of the output of a
  command as its escape, in lines, questions and `--json`, and a user name with a line break stays on its line. In 6.0.0 to
  6.1.0 `kestrel restore` and `kestrel update rollback` printed the names of the accounts they discard or bring back as they
  are, so somebody who may create or rename accounts could send commands to the terminal of the operator and write a line of
  their own into the list the operator confirms. With one of these releases, run them with `--answers <file>` and
  `2>&1 | cat -v`, and compare the names with the list of accounts in the admin.

## 6.1.0 – 2026-12-12

### Added

- Hidden blocks: a node of the page builder's block tree may carry `hidden: true`; it stays stored and is left out
  where the tree is delivered. Hidden means not delivered, not confidential: media keep their URLs, revisions and
  event handlers keep the text.
  - `contracts`: `helpers/blocks` with `HIDDEN_BLOCK_KEY`, `HIDDEN_BLOCK_SCHEMA` (`{ "const": true }`),
    `isHiddenBlock`, `omitHiddenBlocks` (a tree without hidden nodes and their subtrees, at any depth of `slots`) and
    `omitHiddenBlocksIn` (the same for named fields of a document), `countHiddenBlocks` and `hiddenBlockCounts` (how
    many hidden blocks a tree or the named fields of a document hold, a hidden block once), `blockFieldProblem` (why a
    field cannot hold a block tree), and `OMIT_HIDDEN_BLOCKS_STEP` with `hiddenBlockArgument` (the step's argument read
    into its type and fields); no runtime imports, the input is never changed.
  - `site-default`: step `site.omitHiddenBlocks:<type>?field=<name>[,<name>…]` for one document or a `{ items }`
    list. Boot fails for an unknown argument key, type or field, a repeated `field`, a field that is not `json`, and the step after
    `site.resolveLinks`. No pipeline carries it by default.
  - `delivery-static`: per-type config `omitHiddenBlocks` (`["body"]`) gives the renderer the document without hidden
    blocks in those fields, before links are resolved; absent, nothing is filtered.
  - `transfer-default`: a content export route may name `blockFields`, its `json` fields that hold block trees (boot
    fails for one that is missing or not `json`); `transfer.startExport` takes `omitHiddenBlocks` (default `false`),
    which leaves the hidden blocks out of those fields and marks the collection in the manifest with
    `hiddenBlocksOmitted` (a field of format version 1), and answers `400` when no chosen collection names
    `blockFields`. An export whose read pipeline carries `site.omitHiddenBlocks` sets the same marker for the fields
    the step names and warns at boot (check `export-omits-hidden-blocks`). The check pass of a marked file counts the
    hidden blocks of each stored document it would overwrite (`problems.hiddenBlocks: [{ field, count }]` in the
    report, `count: null` for a document that cannot be read, `hiddenBlocks` per collection in the job), and
    `overwrite` skips such an entry with reason `hidden-blocks` unless `transfer.confirm` carries
    `removeHiddenBlocks: true`, which `skip` and `stop` refuse. `transfer.check` takes `omitHiddenBlocks` (default
    `false`): the import drops the hidden blocks of a file without the marker from the `blockFields` of each
    collection's export route, counts and protects the stored ones in the same way, shows the choice as
    `omitHiddenBlocks` in the job, and answers `400` (`details.reason` `omit-hidden-blocks`) when no collection of the
    file names `blockFields`. A marked file cannot update a document's visible
    blocks and keep its hidden ones; media used only by hidden blocks stay in the file.
  - `cli`: `kestrel transfer import --remove-hidden-blocks` (only with `--conflict overwrite`) passes that consent;
    without it the command says how many entries an overwrite leaves alone for their hidden blocks.
    `kestrel transfer export --omit-hidden-blocks` sends `omitHiddenBlocks`; the server's refusal when no chosen
    collection names `blockFields` is printed as its reason. `kestrel transfer import --omit-hidden-blocks` sends
    `omitHiddenBlocks` with the check.
  - `migrations-default`: `Block` gains the optional `hidden`.
  - The example instance declares `hidden` in its block schema and leaves hidden blocks out of `resolvePage`,
    `listPages`, `readPage` and its static pages.
- `references-default`: a media reference can be held to the media types its field accepts. New config `accept`
  (`{ "<type>.<field>": ["video/*"] }`) for a `ref` field to a media target, and the schema keyword
  `x-kestrel-accept` next to `x-kestrel-ref` for an id inside a `json` field, exported as `ACCEPT_KEYWORD`.
  Patterns match as `mediaTypeMatches` does. `references.check` loads the referenced files with one
  `media@1` `files` call and answers the new code `MEDIA_TYPE_NOT_ACCEPTED` (400, exported with
  `MEDIA_TYPE_NOT_ACCEPTED_STATUS`) with `details.fields` messages that name the accepted types and the file's
  type, and `details.refs`. A file that is not ready is left to the existence check as before. Setup fails for
  an `accept` key that is no `ref` field to a media target, for a pattern of no known form or with parameters
  (`video/mp4; codecs=avc1`), and for a misplaced or malformed `x-kestrel-accept`, including one behind a local
  `$ref`. New method `refused` on the instance. A watched schema file whose
  `x-kestrel-accept` setup would refuse is logged as a warning once and not read again until it changes.
- `contracts`: `isMediaTypePattern(pattern)` in `helpers/mediaType` tells whether a pattern has a form
  `mediaTypeMatches` knows (`*`, `type/subtype`, `type/*`, `type/*+suffix`, and `*/*` or `*/*+suffix`); a pattern
  with a `*` anywhere else, such as `*/png` or `video/*mp4`, matches no type whose name has no `*`.
- `cli`: `kestrel transfer export` and `kestrel transfer import`, an HTTP client of a running server with
  `transfer-default`. They sign in with an existing account, find the operations in the server's API description
  by the `authn.login` and `transfer.*` steps their pipelines run (or take them from `--path`), download an export
  in parts and check its SHA-256, and upload, check and start an import, asking before stored entries are replaced.
- `transfer-default` (new package, module `transfer/default`, no contract): the transfer file format version 1
  (a ZIP archive with a manifest, JSON Lines per area and the media files, or one JSON object without media; media
  entries may carry the image framing), uploads in parts with a declared size and SHA-256 kept in `blobstore@1`,
  and staging into its own collections `transfer_jobs` and `transfer_entries`. Staging uses no member name as a
  path and refuses unsafe names, duplicates, symbolic links, encryption, ZIP64, bombs, checksum mismatches and
  entries outside the format's closed schemas; every limit is module config. Steps `transfer.createUpload`,
  `transfer.uploadPart`, `transfer.stage`, `transfer.job` and `transfer.sweep`.
- `transfer-default`: the import. `deriveTransferPipelines(saved, routes, lookup)` derives from the save pipelines a server
  boots one import and one check pipeline per route, with the entry's origin changed and every other step kept;
  `attach` derives again from the booted manifest and stops the boot on any difference, on a mirrored step that reads
  the request, and on an HTTP or cron trigger of a derived pipeline. A job runs a check pass (one run per entry, as
  its creator, writing nothing), completes the verdicts with missing targets, cycles and duplicate paths, and after
  the creator's confirmation imports in waves through `events@1` (`events-queue` or `events-direct`), cuts cycles of
  optional references and fills them in a relink pass, and reports every entry. Each run claims its entry, so a
  second delivery writes nothing; a migration keeps the file's ids, an import gives new ones and rewrites the
  references; the importing account itself is never changed. The check pipeline keeps the steps of `authz/roles`,
  `validate/jsonschema` and `sanitize/svg`, found by the module that registers them (`moduleOfSteps`). A failed
  entry's report carries the failing step's `details.reason` (such as `locked`); an entry whose write landed before
  its outcome was lost counts as created, and in a migration says it may have been written by this job. In `stop`
  mode the entries not yet run are skipped as `stopped`, and a cut reference whose target never landed stays
  `deferred` with reason `relink-not-run`; `transfer.retry` picks up both along with the failed entries. A route
  for a content collection named `media` or `users` is refused. New config `routes` and `raiseBatch`; new steps
  `transfer.check`, `transfer.confirm`, `transfer.cancel`, `transfer.retry`, `transfer.report`, `transfer.advance`,
  `transfer.loadEntry:<route>` and `transfer.recordCheck`; the module now requires `events@1`.
- `contracts`: `transferContext` declares the context members `actor`, `remap`, `foundRefs` and `importCheck` that
  steps writing entries taken from a file exchange (no contract); `helpers/transfer` holds `isGeneratedId` (the
  lower-case UUID form of every generated id) and the builder of `authn.identifyActor`. `ImportPathCheck.parent`
  names the parent a routed entry hangs under; `site.planImport` writes it from the route's parent field.
- `authn-multi`, `authn-single`: `authn.identifyActor` writes `identity` for the user an event run acts for
  (`actor.userId`) with the account's current roles; it refuses any trigger but an event, and an unknown or
  deactivated account. `authn-multi` also gains `authn.importUser`, which creates a user under a given lower-case
  UUID, deactivated and without a usable password, and `authn.planImport`, which compares a user to import with the
  stored one of the same id or name and writes the verdict to `importCheck`. None of them is part of the `authn`
  step set.
- `transfer-default`: the export. `deriveTransferPipelines` takes export routes as a fourth argument (`exports` in
  the config: export pipeline, read pipeline, area and collection) and derives one export pipeline per route from the
  project's read pipeline: `transfer.loadExportChunk:<pipeline>`, `authn.identifyActor` in place of the sign-in step,
  every other read step unchanged, `transfer.appendExport` last, so the read's permission checks and field cut apply
  to the user who started the export. `transfer.startExport` starts an export of the chosen collections, media and
  users in the chosen locales; `transfer.advance` reads it chunk by chunk (the chunk is the `limit` maximum the read
  steps declare), loads media files through `media@1`, takes framing from the media list, and packs a ZIP archive in
  the transfer format, compressed while it is written into parts of `exportPartBytes` in the blobstore. Every entry
  is checked against the schema the import reads it with. `transfer.exportPart` answers one part as binary, to the
  user who started the export only; `transfer.sweep` removes finished exports after `exportTtlSeconds`, cancelled ones at
  its next run. `transfer.job` names the job's `kind` and the file's `sha256`; `transfer.finished` carries `kind`.
  A user has one running export at a time, held by the unique `exportLock` column of `transfer_jobs`.
- `authz-roles`: `authz.fields` may be followed by steps that write nothing, such as a step that reads the cut answer;
  a step that writes anything after it still fails boot.
- `contracts`: `transferContext` declares `transferJob`, which `transfer.loadEntry` writes next to `actor`: the job's
  mode (`migration` or `import`) and `report`, through which a step adds a line to the report of the entry it
  writes. `transfer.report` lists the lines of the run that settled an entry under `notes`.
- `workflow-default`: in a migration job, `workflow.guard:<c>?origin=import` lets a new document keep the file's state
  when it is the initial state or the job's creator holds, through `authz@1` (now optional), the permission of a
  transition into it; otherwise the document starts in the initial state. A migration onto a stored document keeps the
  stored state. Every state not kept is reported on the entry (`state-not-kept`, with document, locale, the file's
  state and the state written). An import keeps its rules, and a write without `origin=import` ignores the job.
  `WORKFLOW_STEP_ACCESS` lists `identity?` and `transferJob?` as reads of the guard, declared with `origin=import`.
- `content-default`: `content.createWithId:<type>` stores a document under a given lower-case UUID (`params.id`)
  with the same validation, unique-field and completeness checks as `content.create`; a taken id is `409` with
  `details.reason: "exists"`. `content.planImport:<type>` compares a document to import with the stored one of the
  same id, else with the one holding the same unique value, and writes `new`, `unchanged`, `changed` or `conflict`
  to `importCheck` without writing anything else. `site-default` checks `content.createWithId` on a routed type like
  every other write: it must run in an atomic group that ends with `site.indexPath`.
- `media-default`: `media.uploadWithId` stores one file under a given lower-case UUID like `media.upload` (type
  sniffing, size limit, metadata removal); the same id, folder, name and bytes again end the pipeline with the
  stored item, the id holding another file is `409` with `details.reason: "exists"`, and a folder and name taken
  under another id stay a `409` on `location`; an upload under the id still under way is `503` (`TRANSIENT`).
  `media.planImport` applies the same checks, provenance included, and writes what such an upload would meet to
  `importCheck` without storing anything. Both count as uploads for the `sanitize.svg` rule.
- `site-default`: `site.planImport:<type>` computes the public path an entry to import would get, as
  `site.previewPath` does from the route's slug and parent fields, and writes it with what blocks it (a taken,
  reserved or locale path) to `importCheck.path`; a blocked path also sets `importCheck.status` to `conflict`. It
  answers no path when it cannot be computed yet, for instance under a parent the store does not hold, and writes
  nothing else. The entry's own stored document (`importCheck.existingId`, else `params.id`) never counts as
  holding the path. `site.previewPath` (and `site.planImport`) answer the new `reasonDetail.code`
  `parentMissing` when the page above is not stored at all, apart from `parentWithoutSlug`.
- `references-default`: the config switch `richtextLinks` (default `false`) indexes `kestrel:<type>:<id>` links in
  `richtext` fields as `"body"` references. With it on, `references.guard` refuses (`CONFLICT`) to delete a
  document that a `richtext` link names, `references.report` lists such links once `references.scan` finds their
  target gone, and `references.remap` rewrites them. Turning it on or off rebuilds the reference index on the first
  boot after, which takes longer on a large site. The default becomes `true` in the next major.
- `references-default`: `references.remap:<type>` rewrites the references of an entry in `body` and `payload` to
  the ids `remap.ids` gives for `<target>:<old id>`, writes every reference it found to `foundRefs` and writes
  each optional `ref` field `remap.defer` names as `null` where the entry holds it; a new id that is not a
  lower-case UUID is refused. It walks the same positions as `references.index`,
  which now shares that walk; what the index holds is unchanged.
- Core: a module may declare event names that depend on its config with the optional `emitsFromConfig(config)` beside
  `emits`. Boot evaluates it with the parsed config: its names silence the unemitted-event warning, are listed in the
  manifest's `emits` and by `kestrel explain`, and the module is set up after the event trigger hook. `kestrel upgrade`'s
  `modules/emits` rule counts the computed names as declared, never adds one to `emits`, and reports such a module as
  partly checked.
- `examples/minimal` has a `news` collection under the `default` workflow of `workflow-default`, wired by hand: one
  pipeline per transition, `transitionNewsPublish` and `transitionNewsUnpublish` on `POST /admin/news/:id/transitions/:T`
  (permission `news.publish`, which editors lack), `scheduleTransitionNews<T>` and `unscheduleTransitionNews<T>` on
  `PUT`/`DELETE …/transitions/:T/schedule`, status and history under `/admin/news/:id/workflow`, the cron pipeline
  `emitDueTransitions`, the event pipeline `runScheduledNewsTransition` on `workflow.due`, `reassignWorkflowActor` on
  `user.deleted` and its retry `POST /admin/users/:id/workflow/reassign`. `docs/api.md` describes the routes, and its
  personal-data table lists the workflow tables.
- `upgrade`: the sandbox of `kestrel check`, `manifest` and `openapi` runs the `setup()` of `workflow-default` like the
  other official modules that reach nothing outside the database, so a project with it is no longer reported as outside.
- `workflow-default`: planned transitions run. `workflow.emitDue` (cron) claims the due schedules with a conditional
  update for `claimSeconds`, so several processes on one store run each once, and raises one `workflow.due` per schedule
  through `events@1`; the module declares it in `emits`, and boot fails when a pipeline runs the step without an
  `events@1` provider. `workflow.applyScheduled:<collection>` (event, in an atomic group) runs the transition with the
  planner as `scheduledBy` and deletes the schedule, or keeps it as `missed` with its reason. A schedule of a transition
  into the live state more than `latenessSeconds` overdue, at the claim or when its event arrives, is marked `missed`
  with `late` instead; a transition out of the live state runs however late. Each `workflow.due` is raised on its own,
  a failed emit is listed in the step's `result.failed` and emitted again once its claim expired.
- `revisions-default`: `revisions.record:<collection>?author=<name>` records the author `{ id: null, name }` for a run
  without an identity, e.g. `?author=schedule` after a scheduled transition. Without the argument the step records as
  before, and an identity always wins. An `author` that is not a plain name is refused at wiring; another argument
  logs a warning and is kept as part of the collection name, as before.
- `workflow-default`: the new package `@michaelthielemann/kestrel-workflow-default` provides `workflow@1` on
  `persistence@1` and `content@1`: a declarative state machine per collection over an `enum` status field, from the
  templates `default` and `review` or a definition of its own, with a permission per transition, the conditions
  `complete`, `defaultLocaleIn` and `notBy`, a history of every transition and planned transitions. Its steps are
  `workflow.guard`, `apply`, `status`, `history`, `schedule`, `unschedule`, `remove` and `reassignActor`. At attach it
  fails boot for a transition without `authn.requireUser` and `authz.require` of its permission before it or outside an
  atomic group, and for a content write of a workflow collection without `workflow.guard` before it in the same atomic
  group. It creates the collections `workflow_history` and `workflow_schedules`.
- `contracts`: `@michaelthielemann/kestrel-contracts/workflow` and `/workflow.steps` hold `workflow@1`, its step set and
  `WORKFLOW_STEP_ACCESS`, the frozen reads, writes, arguments, query and input of each step;
  `/workflow.contract.test` is its contract suite and `/testing/fakeWorkflow` an in-memory implementation.
  `helpers/content-writes` exports `isContentWrite`, which tells a content write from a read by its step description
  (writes `result` and declares an `input` schema or a `409` error); `content-default` meets it on `create`, `set`,
  `update` and `removeTranslation` only.
- `authn-multi`: the option `recovery: { username, passwordHash }` gives a locked-out account back at the next start:
  it sets the hash on the existing account of that name and ends its sessions, without creating an account or
  changing roles. The hash is checked like `bootstrap.passwordHash`. Each value applies once: a digest of name and
  hash in the new collection `authn_recoveries` makes a restart with the same value change nothing. While the option is
  set, every start reports the boot warning `recovery-set` (in `kestrel.warnings`, `checkBoot()` and the manifest),
  and the start that applies it logs a warning naming the account. The README's new section "Locked out" gives the
  steps and names the risks.
- `mfa-totp`: the option `recovery: { username, passwordHash }`, given the same value as in `authn-multi`, removes
  the second factor of that account at the next start and leaves an empty factor row, so the account sets up a new
  factor without an enrollment code. It finds the account through the `listUsers` of the `authn@1` module and
  stops the start when that module has none. Once per value, recorded in the new collection `mfa_recoveries`; the
  same boot warning as in `authn-multi`. The recovery script in the README's "Locked out" section is replaced by it.
- `cli`: `kestrel user set-password <name>` sets the password of an `authn-multi` account without signing in and ends
  the account's sessions, for an administrator who has lost the password. The password is read without echo from a
  terminal (twice) or from standard input, checked against `minPasswordLength`, hashed in the module's `hashFormat`,
  and never printed or logged. Only the module that provides `authn@1` and what it requires boot, without triggers.
  It needs the server stopped: the database file's instance lock refuses it while a server holds the file. It writes
  no audit entry.
- `contracts`: `@michaelthielemann/kestrel-contracts/helpers/guards` holds `isRecord` (a plain object, never an array)
  and `deepEqual`, and `helpers/content-schema` gains `contentFieldDefinition`, which turns a content field given as
  `"text"` into `{ type: "text" }`. The modules that kept their own copies import them.
- `contracts`: `@michaelthielemann/kestrel-contracts/testing/fakeBlobstore` is an in-memory `blobstore@1` for tests:
  `createFakeBlobstore()` stores a copy of the bytes, reports sizes in bytes, lists by prefix sorted by key and answers
  `NOT_FOUND` when `move` has no source. It passes `blobstoreContractTests`.
- `replication-sqlite`: `sealed.json` and `applied.json` name the version of `@michaelthielemann/kestrel` the app runs
  as the optional `kestrelVersion`, taken from `manifest.core.version` when the app attaches the module; a file written
  before that names none. `createReplicationSqlite` takes it as the option `kestrelVersion`, a function asked at each
  write, and `Seal` and `Applied` carry the optional field. Readers that do not know it read both files as before.
- `ops`: a seal that names `kestrelVersion` gives the cutover backup of a deploy whose running versions are unknown
  its `major`, ahead of the major the pending storage migrations tell, so the warning that the cutover backup records
  neither no longer comes up for such an app on the Cloud Foundry target. Any other backup of a stopped replica whose
  versions tell no Kestrel major records that major as well. `SealReport.seal` carries the field; a seal without it
  is read as before.
- `site-default`: a field error of a path that cannot be claimed (`site.indexPath`, `site.indexMounts`) carries, next
  to `field` and `message`, the code `reason` (`taken`, `reserved` or `locale`), the `path` and `locale` it concerns,
  and `segment` (the locale code that starts the path) or `reservedPath` (the reserved path it lies under). The path
  preview answers `reasonDetail: { code, segment?, reservedPath? } | null` next to the unchanged `reason` text, with
  `code` one of `taken`, `reserved`, `locale` and `parentWithoutSlug`. A rebuild conflict of a reserved or
  locale-code path carries `segment` or `reservedPath` as well. Messages and the `reason` text are unchanged.
- `contracts`: `@michaelthielemann/kestrel-contracts/helpers/password` holds the scrypt password functions both authn
  modules use: `hashPassword`, `hashPasswordAsync`, `verifyPassword`, `verifyPasswordAsync`, `checkPasswordHash`
  (reads a stored hash without throwing and names why it checks no password), `verifyParsedPassword`, `deriveKey`,
  `malformedHashError`, `weakerThan` and the parameter constants. `hashPassword`, `verifyPassword` and
  `verifyPasswordAsync` stay exported from `authn-multi/impl` and `authn-single/impl`.
- `contracts`: `helpers/session` exports `sessionSteps`, which builds `identifyUser`, `requireUser`, `loadIdentity` and
  `logout` on an `Authn`, and `sessionStepDescriptions`; `authn-single`, `authn-multi` and `fakeAuthnSteps` take their
  session steps from it. The steps and their descriptions are unchanged.
- `contracts`: `helpers/session` exports `BACKGROUND_HEADER` (`x-kestrel-background`) and `isBackgroundRequest`. The
  `identifyUser` and `requireUser` steps of `sessionSteps` resolve a request carrying the header through the module's
  optional `resolveWithoutActivity` (`SessionAuthn`), so it does not count as activity for an idle limit; a module
  without that method resolves it as before.
- `authn-multi`: `hashFormat: "scrypt2"` (default `"scrypt"`) writes new password hashes as
  `scrypt2$<N>$<r>$<p>$<salt>$<hash>` with N=16384, r=8, p=5 and rehashes an older hash at the next successful login
  or password confirmation. Every login then derives two keys, whichever account it names, so it costs about five
  times as much. Releases before this one refuse `scrypt2` hashes: after a rollback those accounts cannot sign in
  until their password is set again. Without the setting nothing changes: hashes stay three-part and nothing is
  rehashed. `hashPassword(password, { format: "scrypt2" })` writes the new format; `authn-single` and both
  `passwordHash` config checks accept it.
- `authn-multi`: `idleTimeoutSeconds` (no default, at least 120) ends a session that has seen no request for that
  long, on top of the fixed `sessionTtlSeconds`, which still nothing extends. The session row gains the nullable
  column `lastSeenAt`, set at login and rewritten by `resolve` at most once a minute; a row stored before starts its
  idle clock at its next request. Without the setting nothing is written and sessions behave as before. After a
  rollback to 6.0.x the schema drift check warns about the column while it holds values, and the start continues.
- `authn-multi`: a request with the header `x-kestrel-background` passes `authn.identifyUser` and
  `authn.requireUser` without moving the idle clock, and `resolveWithoutActivity` does the same on the instance. The
  new step `authn.loadSession` answers the seconds left until the session's fixed end and until its idle limit.

- `media-default`: `GET /media` and `GET /media/trash` take the optional `texts=true` (`ListOptions.texts` and
  `TrashListOptions.texts`). With a `q` it also matches the alt text, title and description in every stored language;
  `q` alone still matches the filename only. A search with `texts` leaves `searchedFields` on the context.
- `contracts`: the context member `searchedFields`, declared in `@michaelthielemann/kestrel-contracts/searchedFields`,
  names the fields beyond the name that a listing searched.
- `authz-roles`: `authz.fields:<resource>?shape=list` answers 400 `VALIDATION` to a caller whose field grant does not
  name every field in `searchedFields` whole. Run `media-default` and `authz-roles` of this release together: a
  pipeline with a field cut and an older `authz-roles` does not refuse a `texts` search over fields the caller may not read.
- `ops`: `restore --to local <dir> --scrub-accounts` empties `authn_users`, `mfa_factors` and `audit_entries` before
  the copy is written, so its file holds no account, password hash, second-factor secret or audit entry, not even in
  free pages. What stays are the payloads of `events_queue` (with `events-queue`: client address, username and roles
  of the identity) and the author names of the revision history. The flag cannot be combined with `--keep-sessions`
  (exit 2). The `restore-local` result has the new field `scrubbed` (`{ authn_users, mfa_factors, audit_entries }`,
  `null` without the flag). Without the flag the copy is as before; the kestrel-ops README lists what a copy holds.
- `cli`: `kestrel check` warns with `mixed-versions` (in `--json` under `host`, severity `warning`, `module` the
  package name, both versions in `reason`) about a backend module whose installed version differs from the core's,
  such as after updating only the core. With a host package, the copy installed below it counts, since the host loads
  that one; the project's own copy is the fallback. A project that has such a mix and passes `--fail-on warning` now exits 1.
- `upgrade`: `@michaelthielemann/kestrel-upgrade/hosts` exports `BACKEND_PACKAGE_NAMES`, the list of packages
  released together with the core.
- `core`: the boot warning `unsupported-schema-keyword` (in `kestrel.warnings`, the manifest and `kestrel check`,
  with `step`, `path` and `keyword`) for a keyword in a step's `input`, `query`, `output`, `extendsOutput`,
  `extendsItems` or `terminalOutput` that the validator neither evaluates nor accepts as a limit or annotation, such
  as `allOf`, `not` or `uniqueItems`. It is reported once per step, whatever the number of pipelines that use it;
  `maxItems`, `maxProperties`, `exclusiveMinimum`, `exclusiveMaximum`, a schema-valued `additionalProperties`, the
  annotations `description`, `title`, `default`, `examples`, `format`, `writeOnly` and `x-*` raise none. The
  validator itself is unchanged. `kestrel check` now shows the step of a warning that names one. A project whose
  own step declares such a keyword boots as before, logs the warning on every boot, has it in `kestrel.warnings`,
  and fails `kestrel check --fail-on warning` until the declaration is cleaned.
- `audit-persistence`: the step `audit.list` answers one page of audit entries, newest first, as `{ items, total }`,
  filtered by the query `event`, `identityId` and the span `from`–`to` of `at` (milliseconds, both included), with
  `limit` (1–200, default 50) and `offset`; other values answer 400. `Audit.list(query)` is the same read. The
  example instance serves it as `GET /admin/audit` behind the permission `audit.read`.
- `audit-persistence`: the boot warning `retention` (in `kestrel.warnings`, the manifest and `kestrel check`) when
  `retentionDays` is not configured, since entries are then kept until someone deletes them. Nothing is deleted.

- `audit-persistence`: every entry the module writes is also an `info` log line `audit` with a `category` field
  (`security` for a security entry and for an event named `auth.*`, `access.*` or `user.*`, `change` for every other,
  or the one the new step `audit.recordAs:<security|change>` names), the event, its time, `eventId`, `identityId`, `ip` and the params, without the attempted username of a sign-in and
  without params for `audit.recordActor`. A redelivered event writes no second line. `Audit.recordOnce(entry)` writes
  an entry like `record` and answers `{ created }`, `false` when the `eventId` was already stored; `record` is
  unchanged.
- `audit-persistence`: an entry keeps the `ids` of its event as a JSON array in `params.ids`, and of a `result` only
  the sorted `roles` as a JSON array in `params.roles`, so `events.emit:user.updated?with=result` records the roles
  after the change. `audit.anonymize` removes the deleted user's id from `params.ids`.

- `core`, `h3`: the optional limit `maxJsonBodyBytes` (no default) for every request body that is not
  `multipart/form-data`, on every route, chosen by the declared `Content-Type` before the body is read: `http.maxJsonBodyBytes`
  in the config, `HttpOptions.maxJsonBodyBytes` and `KestrelHandlerOptions.maxJsonBodyBytes`. A larger body answers 413
  before the pipeline runs, also on a route whose pipeline reads files; multipart keeps `maxBodyBytes`, and the limit is
  never above `maxBodyBytes`. Unset, `maxBodyBytes` applies to every body as before.
- `h3`: the optional option `bodyReadTimeoutMs` (no default). A streamed body that has not arrived in full within it
  answers 408 `request timeout` with the log reason `body not received: request timeout`, without running the
  pipeline. Unset, the handler waits as before. `createKestrelHandler` throws when `maxJsonBodyBytes` or
  `bodyReadTimeoutMs` is not a positive integer. `readRequestBody` takes the timeout as an optional fourth argument;
  `bodyRefusal` answers its error with 408.
- `core`: `handleHttp(request)` answers one HTTP request the way the built-in server and the h3 adapter do: it refuses
  a dot segment in the target (400), a path no route matches (404), a multipart body for a route without files (415)
  and a body that cannot be read or parsed (the answer of `bodyRefusal`), runs the pipeline and returns the response
  with the pipeline, the refusal reason and the declared body length for the `http` log line. The caller supplies the
  request URL, the path the routes are matched against (without a mount path) and a body reader that receives the
  size limit. Both HTTP paths use it; their answers
  are unchanged. Exported with the types `HttpRequestInput` and `HttpHandled`.
- `backup-blobstore`, `replication-sqlite`, `ops`: backups, their versions, replica snapshots and WAL segments, and the
  snapshot `kestrel promote` places, get a SHA-256 checksum next to them: `<key>-sha256` (and
  `<key>-sha256.<iso-time>` for a version) in backup-blobstore, `<key>.sha256` in the replica, each holding
  `{ "sha256": <hex>, "size": <bytes> }`. Rotation and pruning remove a checksum with its object. Every restore
  compares the object with its checksum before it writes anything. One that differs, or a checksum that cannot be
  read, is read again; when they still differ the restore fails with `CONFLICT` (not retryable) naming both keys, when
  the second reads match it fails with `TRANSIENT`. At the start either is a boot error and no file is written. An
  object without a checksum, as 6.0 wrote it, is restored as before with a warning in the log. `restoreFromBlobs`
  reports such objects in the new `unverified` field of its result; `prepareRestore` and `restoreWhenMissing` of
  backup-blobstore return `verified`. The checksum protects against damaged and cut-off uploads, not against
  someone who can write to the blobstore.
- `links-default`, `references-default`: the optional config option `reportVerb` (no default) filters `links.report` and
  `references.report` by the caller's rights. With it set, a report keeps only the rows whose collection the caller
  may `<fromType>.<reportVerb>` (for example `pages.manage` with `reportVerb: "manage"`), asking `authz@1` once per
  collection in the report; without an identity no row is kept, and an error from `can` fails the step. Both modules
  take `authz@1` as an optional dependency, and setup fails when `reportVerb` is set and no module provides it. With
  the option, both `report` steps declare `reads: ["identity?"]`. Without it the reports and their step descriptions are
  unchanged.
- `authz-roles`: the config option `publicWrites` (default `[]`) lists the pipelines an HTTP trigger with a method other
  than `GET`, `HEAD` and `OPTIONS` runs that are reachable without signing in on purpose, such as a login. At `attach()`
  every other such pipeline that a caller without an identity gets through (no step besides an `authz.*` one declares
  `security: "required"`, and `anonymous` grants every `authz.require` permission it checks) is reported as a boot
  warning `{ code: "module-warning", module: "authz/roles", check: "public-write", pipeline }`, whether or not it writes
  `result`. When a module registers `ratelimit.check`, a pipeline in `publicWrites` that does not run it before its
  first step outside `ratelimit.*` is reported with `check: "public-write-rate-limit"`. Both boot as before.
  `publicWriteWarnings` is exported from `./impl`. The examples list `login` in `publicWrites`.
  A project whose `login`, or any other write pipeline open to callers without an identity, is not in `publicWrites`
  logs a `public-write` warning for it on every boot, has it in `kestrel.warnings`, and fails
  `kestrel check --fail-on warning` until the entry is there. For a login, the upgrade step is
  `publicWrites: ["login"]` in the `authz-roles` config.
- `authz-roles`: the config option `permissionlessPipelines` (default `["me", "logout"]`) lists the pipelines an HTTP
  trigger runs that need a signed-in caller and may run without an `authz.require` step. At `attach()` every other
  such pipeline (a step besides an `authz.*` one declares `security: "required"`, no `authz.require` step) is reported
  as a boot warning `{ code: "module-warning", module: "authz/roles", check: "missing-permission", pipeline }`,
  because `authz.requireRole` only refuses an account without a configured role and every account with one may call the
  pipeline. It boots as before. `missingPermissionWarnings` is exported from `./impl`. `examples/minimal` lists `me`, `logout`, `changePassword`, `confirmPassword` and `contentModel`. A project
  with a pipeline of its own that runs `authn.requireUser` without an `authz.require` step logs this warning on every
  boot, has it in `kestrel.warnings`, and fails `kestrel check --fail-on warning` until the step or the entry in
  `permissionlessPipelines` is there. An entry replaces the default list, so it repeats `me` and `logout`; a pipeline
  in `rolelessPipelines` goes into `permissionlessPipelines` as well.
- `upgrade`: the rule `pipelines/public-write` lists the `public-write`, `public-write-rate-limit` and `missing-permission`
  warnings as boot-tier findings with a manual fix.
- `kestrel`: a module can report a boot warning from its `attach()` hook. The hook's second parameter is now
  `AttachContext`, which extends `Introspection` with an optional `warn({ check, message, pipeline? })`. A call adds
  `{ code: "module-warning", message, module, check, pipeline? }` to `kestrel.warnings`, to `checkBoot()`'s `warnings`
  and to `describe().warnings`, including a manifest another module already took in its own `attach()`, and logs it
  through `logger.warn`; `module` is set by the core, and a call after the attach phase throws. An `attach()` declared
  with an `Introspection` parameter and a hand-built `Introspection` passed to `attach()` stay valid. Code that reads
  `kestrel.warnings` already has to accept a `code` it does not know. `kestrel check` names a warning's `check` in its
  text output.
- `media-default`: the subpath `@michaelthielemann/kestrel-media-default/transliterate` exports `transliterate(text)`, the
  function file names go through: `ä`, `ö`, `ü`, `ß` and their capitals become `ae`, `oe`, `ue`, `ss` and `Ae`, `Oe`,
  `Ue`, `SS`, other Latin accents are dropped, other scripts stay. It has no dependencies.
- `persistence-sqlite`: the config option `reportStorageFaults` (`false` by default). With `true`, a call that fails with
  a full disk, an I/O error, a corrupt or foreign database file or a read-only database (SQLite primary result codes 13,
  10, 11, 26 and 8) makes `health()` report `{ ok: false, reason: "persistence/sqlite: storage fault <FULL|IOERR|CORRUPT|NOTADB|READONLY>: <message>", restartRequired: false }`
  from then on, until the process restarts; the failing call throws or answers as before, `checkpoint()` and
  `snapshot()` included. A store that is unusable after a failed rollback keeps reporting that state, with
  `restartRequired: true`. Without the option `health()` is unchanged.
- `migrations-default`: the new step `migrations.upgrade:<collection>`, placed right after
  `revisions.restore:<collection>`, brings a restored revision up to the migrations applied since it was recorded. It
  reads the revision named by `revisionParent` through `revisions@1` (a new optional dependency; the step fails boot
  without a provider), takes the migrations of the collection whose ledger entry is at or after the revision's
  `createdAt`, and runs the body through them in config order, writing the result to `body` and `payload` with the
  `locale` kept and without `id`. Pending migrations and revisions recorded after a migration are left alone. A
  throwing `up` answers `MIGRATION_FAILED`. Without the step, restoring a revision from before a block rename fails
  validation, or, without a body schema, stores a block type no renderer knows. `MigrationsDefault` has the matching
  method `upgrade(collection, documentId, fields, since)`.
- `delivery-static`: the new option `precompress` (`false` by default). With `true`, every text file the module writes (pages, renderer assets, `robots.txt`, `sitemap.xml`, `llms.txt`, `llms-full.txt`) gets a gzip copy `<key>.gz`, which a file server can serve in place of compressing per request (nginx `gzip_static on;`). A copy is removed before its source is written and written after it, is recorded in `writtenKeys` as `<format>.gz` and is removed with its page, and a failed write of a copy fails the render. Binary content gets no copy. The module records in `delivery_state` (row `precompress`) that the option is on; with it turned off, the recovery pass removes the copies under `prefix` until that record has not been refreshed for `dependencies.claimTtlSeconds`, then deletes the row.
- `events-queue`: the admin steps `events.listRunning` and `events.abandon`. `events.listRunning` (`?limit`, max 500)
  answers `{ items }` with the `running` rows of every process, oldest lock first, each with `id`, `name`, `pipeline`,
  `lane`, `attempts`, `lockedAt`, `lockedBy`, `startedAt` (`null` while the run has not started), `createdAt` and
  `runId`. `events.abandon` moves the `pending` or `running` row `params.id` to `dead` with the error `abandoned by an
  administrator` and answers `{ abandoned: 1 }`, or 404 for any other row; `events.listDead` and
  `events.readDeliveryStatus` then show it, and `events.retryDead:one` requeues it. This is the way out for a row whose
  run hangs or ends the process. A run that is still going when its row is `dead` ends without changing the row.
  `EventsQueue` has the matching methods `listRunning()` and `abandon()`. Both steps check no permission, so put
  `authz.require:<permission>` in front of them, as for `events.retryDead`. `events.listDead` and `events.listRunning` take
  a `limit` that reaches them without the query check and is no whole number above 0 as the default 50.
- `audit-persistence`: the new config key `recordAttemptedUsername` (`true` by default). With `false`, the entries
  `auth.failed` and `auth.secondFactorRequested` carry no `params.username`: pipeline, step, code, address and time
  stay. The default keeps recording the name as before. `securityEntry` takes an optional third argument
  `{ recordAttemptedUsername }`.
- `core`: a run that has been going for at least the new top-level config `longRunThresholdMs` (default 300000) shows
  up in `kestrel.health()` as an extra entry `{ module: "kestrel", ok: true, note }`, the note naming each such
  pipeline and how long it has been running. `ok` and `restartRequired` never change because of it, so neither does
  `http.healthPath`; without such a run `kestrel.health()` is as before. `createRunTracker()` from
  `@michaelthielemann/kestrel/runner` takes an optional pipeline name as the second argument of `track()` and returns
  an `ActiveRunTracker`, whose `runs()` lists each active run with its `pipeline` and `startedAt`; `RunTracker` itself
  is unchanged apart from the optional argument.
- `site-default`: the new route option `requireTranslatedFields` (`false` by default). With `true`, a save is refused
  with `VALIDATION` on the slug field when it leaves a locale other than the default locale passing `liveWhen` with a
  slug of its own while its required localized fields, the title among them, are still empty. Such a locale counts as
  published for delivery and the API while its public page answers 404, so the render fails for good. Add the missing fields or remove the slug in that locale. Rows stored in that
  state before keep working, the default locale is never checked, and without the option a save behaves as before: the
  locale is served with the default locale's title and `_translations` reports it as incomplete. The option does not
  change the stored paths, so it triggers no rebuild.
- `redirects-default`: the new step `redirects.match` tells an admin which editor rule redirects which request paths, so
  that a client does not copy the matching. It takes `paths` (a list of at most 1000 strings) and optionally `rules`
  (the rows of a list that is not saved yet, instead of the stored ones) and answers `{ matches, skippedRules }`: per
  path `rule` is `null` or `{ row, from, to, status }` of the first rule that `redirects.lookup` applies, with the
  reserved paths, the skipped rows and the path reading of the lookup. Automatic redirects are not considered. Like the
  other steps of the module it checks no permission, so put `authz.require:redirects.read` in front of it.
- `mfa-totp`: the step `mfa.listFactorStates` answers the second-factor state of every user with a stored factor,
  as an object by user id: `confirmed`, `pending` (set up or reset, not confirmed yet) or `none`; a user missing from
  it has `none`. Unlike `mfa.listEnrolled`, which still answers only the confirmed ones, it shows that a reset
  account has a setup pending. `MfaTotp` has the matching method `factorStates()`.
- `media-default`: the new option `unstrippableImages` (`"store"` by default, or `"reject"`). With `"reject"` and
  `stripImageMetadata` on, `media.upload` refuses with `UNSUPPORTED` (415) an AVIF, HEIC, HEIF, TIFF or JPEG XL image,
  judged by its bytes whatever type was declared, and a JPEG, PNG, WebP or GIF that cannot be read to its end, because
  their metadata, such as the GPS position, cannot be removed and would be published. The message names the file and
  tells the editor to convert it to JPEG or PNG. ICO, BMP, SVG and every other type are stored as before. An upload of
  a file that is already stored is answered with the stored item (`created: false`) as before. The default keeps
  today's behaviour, so nothing changes until an operator sets `"reject"`; a later major makes `"reject"` the default.
- `media-default`: the new step `media.stripStored` removes the metadata (EXIF with GPS, XMP, IPTC, comments) from the
  stored JPEG, PNG, WebP and GIF originals that were stored with it, such as every original of a 5.x release, where
  re-uploading the same file only answers the existing item. It rewrites the blob and the public copy under the same
  key and URL, records the new `size` and `checksum`, keeps the earlier checksum in `sourceChecksum` and leaves an item
  without such metadata alone, so running it again changes nothing. It answers `ids` (the changed items, for
  `events.emit:media.updated`), `unchanged`, `failed` (`{ id, message }` for a file it cannot read to its end or a store
  that refused, without stopping the others), `counts` and `next`; a call looks at 100 items, or `limit` (up to 500), and
  `after` with the `next` of the answer continues, so a caller pages through the library.
  It refuses with 409 while `stripImageMetadata` is off. It is a step to add to a pipeline behind
  `authz.require:media.manage`, not a storage migration, so no start refuses without it; `examples/minimal` wires it at
  `POST /admin/media/strip-stored`. The public copy keeps its URL and is served with `Cache-Control: public,
  max-age=31536000, immutable`, so a CDN or a browser that fetched it earlier keeps the version with the GPS data until its
  cache is purged: purge the CDN for the media paths after a run, or upload the cleaned file under a new name.
- The HTTP trigger of the core server and `kestrel-h3` answer a `GET` or `HEAD` carrying an `If-None-Match` that
  matches the `ETag` of a 200 answer with an empty 304 that keeps the `ETag` and the cache headers, so a client
  revalidates `sitemap.xml`, `robots.txt` and `llms.txt` without downloading them. The comparison is weak per RFC 9110
  and takes a list of tags and `*`. `responseForRun` takes an optional third parameter `{ method, ifNoneMatch }` for
  this; a host that calls it without the parameter answers as before, and the request log of both servers shows the 304. The sandboxing `Content-Security-Policy` of binary answers stays, so Chrome
  shows a served `sitemap.xml` without an XML tree.
- `kestrel check` and `kestrel upgrade check`/`fix` warn (`config/unset-env`) about the environment variables that
  `kestrel.config.ts` and the project's other files read while loading and that have no value in the run, with the
  file that reads each. A config that adds a key only when a variable is set is checked without that key, so the
  result holds only for the variables as set. Reads from `node_modules` do not count. The `kestrel check --json`
  report gains a `warnings` entry with `variables`; the warning fails a run only under `--fail-on warning`, where
  setting the variables the way the deployment sets them clears it.
- `kestrel-ops`: `promote` takes `verifiedSha256`, the sha256 of a database file that was written with `VACUUM INTO`
  and passed `integrity_check` already. A file that still hashes to it is uploaded as it is, without another
  `VACUUM INTO` and the `integrity_check` before the upload; the snapshot it reads back is checked as before. Without
  the field, or for a file that hashes to another value, `promote` copies the file with `VACUUM INTO` as before.
- `authn-multi`: boot logs a warning while exactly one active account holds `adminPermission`, since losing that
  account's password or second factor blocks user management, system and restore. The check needs `authz@1` and a
  logger, runs at every start and has no switch; a second admin account ends it. `createAuthnMulti` takes the logger
  as an optional fifth parameter, so existing calls stay valid; the module passes its dependencies' logger.
- `mfa-totp`: the "Locked out" section of the README describes how to reset a factor, lift its lock or set a new
  password while the server keeps running, with a script for a second process on the database file. The script
  also ends the account's sessions when it removes the factor or sets the password, and records an audit entry.
- A request with `X-Forwarded-For` to a server whose `http` options set neither `trustProxy` nor `trustedHeader` is
  attributed to the peer as before, and the server now logs one warning per peer and hour that no forwarding header
  is trusted and that `trustProxy` or `trustedHeader` belongs there when a proxy sits in front. `clientIpResolver`
  marks such a request with the new field `forwardingUnconfigured` of `ClientAddress`, and the function
  `forwardingWarner` returns takes the `ClientAddress` as an optional second argument to word the line for it; without
  the argument the line reads as before. `forwardingIgnored` keeps its meaning.
- `delivery-static`: `delivery.resumeStale` records the delivered `types` and the content model's `locales` in
  `delivery_state`, and when a type leaves `types` or a locale leaves `locales` after that, it unpublishes their
  outputs; the tombstone sweep removes their files a `claimTtlSeconds` later, except at a path a delivered output
  serves by then. The first recovery pass after upgrading only records the delivered set and unpublishes nothing, so
  nothing that is served changes on upgrade. Outputs of types and locales removed before the first recovery pass of
  this version recorded the set stay online until they are removed by hand or by kestrel 7. The pass waits while delivered outputs are marked or rendering or a
  published document of a delivered type and locale has no output yet, and logs a warning with the count per type and
  locale. Its result has the new field `undelivered` (`{ type, locale, count }` per type and locale), and
  `delivery.readStaleStatus` has `undelivered: { at, outputs } | null`. Earlier, such pages stayed online under their
  old paths. Adding the type or locale back and running `delivery.publishAll` delivers them again.
- `content-default`: building a `content.*` step checks its argument against the model and logs one warning naming
  the step, the type and the field for an unknown type, a fixed filter on an unknown field, or an `enum` filter value
  outside the field's `options`, such as `content.list:pages?status=publishd`, which answers every call with an empty
  list. The step is still built and the instance boots; a later major refuses such a step at boot. `kestrel check`
  does not show the warning. `@michaelthielemann/kestrel-content-default/impl` exports `SYSTEM_FIELDS`, the members
  every document carries (`id`, `createdAt`, `updatedAt`).
- `revisions-default`: with a `content@1` provider, building a `revisions.*` step for a collection the model has no
  type for logs one warning naming the step and the collection. The step is still built.
- `@michaelthielemann/kestrel-contracts/helpers/step-argument`: `parseStepArgument` splits a factory step's argument
  into its target, the converted values the content and site steps filter on, and the values as written.
- `content-default`: the steps `content.set`, `content.update` and `content.removeTranslation` take
  `?expectedUpdatedAt=`, the `updatedAt` of the document as the client read it. When the stored value differs, the
  step writes nothing and answers 409 `CONFLICT` with `details: { reason: "stale", updatedAt }`, or `updatedAt: null`
  for a single type that was never stored. The value covers the whole document, every locale and field. Without the
  parameter the last write wins as before. `content@1` is unchanged; the module's own writes with the precondition
  are `guarded` on the instance (`GuardedWrites` in `@michaelthielemann/kestrel-content-default/impl`).
- `mfa-totp`: boot logs a warning for every pipeline that runs `authn.login` without `mfa.check` as the very next
  step, naming the pipeline; a sign-in through such a pipeline opens a session with the password alone. Boot still
  starts.
- `upgrade`: the suggestion of `pipelines/require-role` also asks for an `authz.require:<permission>` step after
  `authz.requireRole`, since `authz.requireRole` alone only refuses an account without a role.
- `kestrel-ops`: a deploy records the value of an app variable only as a fingerprint when its name contains `SECRET`,
  `TOKEN`, `PASSWORD`, `KEY` or `HASH` in any case, or is listed in the new optional `update.secretEnvNames` of
  `kestrel.environments.json` (a list of names, in addition to the names the host lists). Earlier, every other variable
  stood verbatim in the recorded configuration. The name rule misses `*_PASS`, `*_CREDENTIALS`, `PRIVATE_*` and
  variables whose value is a URL with a password, such as `DATABASE_URL` or `SENTRY_DSN`; list those in
  `update.secretEnvNames`. A `kestrel.environments.json` that sets `update.secretEnvNames` needs this kestrel-ops
  version or later.

- `kestrel-ops`: the new optional `backups.retention.maxAgeDays` (a positive whole number) makes `backup prune`
  remove a backup older than that many days even when the count of its kind or the newest-of-its-major rule would keep
  it. The newest complete verified backup of the environment that holds a database, backups an update or an open run
  pinned, and backups written to within the last day stay. Without the field nothing changes. A deploy within a major
  that pins no cutover backup loses it after the limit, and `update rollback` of that run is refused from then on. A
  `kestrel.environments.json` that sets the field needs this kestrel-ops version or later; the schema of earlier
  versions rejects it with exit 2.

- `kestrel-ops`: `status` reports a newest replica generation older than a limit while the target runs, and, with the
  new optional `backups.maxAgeHours`, a newest verified backup that is older. The report carries `warnings` and
  `replica.ageMs`.
- `kestrel-ops`: the new optional `app.replicaMaxAgeHours` (a positive whole number) sets how old the newest replica
  generation of a running app may get. Set to 26 or to the snapshot interval of the app plus a margin, a stale replica
  is a problem in `status` and ends `backup create` with exit 1 and `ok: false` after the backup is written and
  verified. Without the field the limit is 26 hours and the finding is a warning with exit 0 in both commands. The
  `backup create` document carries `replica` with `generation`, `lastFrameAt` and `ageMs`. Setting the field is
  recommended.
- `docs/runbook.md`: the everyday operations of a deployed instance with exact commands.
- `kestrel-ops`: `restore --at <time>` restores the database the replica held at that time, and `restore --generation
  <name>` a whole replica generation, over the environment: the newest generation whose snapshot was taken at or
  before the time, with its WAL segments up to it. The restore reports what it discards, writes a `pre-restore`
  backup, empties the login sessions, promotes the database with `origin.json` of kind `restore` (or installs it on a
  target that keeps its disk) and starts the app. It changes neither originals nor the delivery prefix and warns
  before the `confirm` answer that outputs of documents created or moved after the time stay online and that
  originals deleted for good since then stay missing. It reaches back as far as `retentionSeconds` of
  `replication-sqlite` keeps generations (48 hours by default); the time is compared with the segment times the app
  stamps by its own clock, in whole seconds. A time before the oldest snapshot, an unknown generation, an unfinished
  placement, a missing segment among those up to the time, a point that holds the data of another release than the
  one that runs (by the placements of deploys and rollbacks in the update journal) and a replication runtime before 6
  end with exit 1 before the app stops; segments missing right after the last one up to the time end the restored
  state there, with a warning. The `kestrel-ops/restore@1` document of such a
  restore carries `point` and `warnings` and no `backupId`; that of `restore --backup` is unchanged.
  `restore --to local <dir>` takes `--at` and `--generation` as well. The library exports `restoreAt` with
  `RestoreAtOptions`, `RestoreAtResult` and `RestoredPoint`, and `PointTarget`; `LocalRestoreOptions` takes the
  optional `point`, and `buildDatabase` takes an optional time and also answers the number of segments applied.
- `replication-sqlite`: `@michaelthielemann/kestrel-replication-sqlite/impl` exports `snapshotTime`, the time the
  snapshot of a generation was taken, read from its name.
- `replication-sqlite`: `replication.readStatus` returns `note`: `null` without a hint, otherwise the text of the
  module's health, including the note of the instance lock. The note covers syncs that have fallen behind, a second
  process writing to the replica and a prepared restore; the health itself stays `ok`. Once the instance lock is lost,
  the health is no longer `ok` and `note` carries its reason.
- `replication-sqlite`: when syncs fall behind, the module writes one warning, and when a sync succeeds again one
  info line, each with a fixed message text and the field `since`. The check runs on a timer, so it also fires when
  a sync hangs and no further sync is called, and before the first sync has succeeded.
- `replication-sqlite`: the optional config key `databaseSizeNoteBytes`, with no default. When set, the size of the
  database file is measured after each successful sync, and the health adds a note, staying `ok`, while the file is
  larger than that many bytes, because every snapshot holds a full copy of the database in memory.
- `target-cloudfoundry`: the option `retryDelaysMs` of `cloudFoundryTarget` sets the pauses between the tries of a
  read, `[2000, 5000]` by default.
- `replication-sqlite`: `replication.readStatus` and `GET /admin/replication/status` return `segmentsSinceSnapshot`,
  the number of WAL segments the current generation has written or queued since its snapshot, close to how many reads
  a restore of it makes after the snapshot. `Status` has the new field, and `ReplicaListing` the optional `sizes`, the size the store listed for every
  key of `points`.
- `replication-sqlite`: when `restoreOnStart` rebuilds a missing file, the start logs one line with `file`,
  `generation`, `durationMs`, `segments` and `bytes`. Earlier, a restore from the module's own generation logged
  nothing; the lines of a restore from a placed generation carry the three measures as well.
- `replication-sqlite`: the optional config key `siteId`, with no default. Set, the start compares it with
  `<prefix>replica.json` before it restores or writes anything and fails with a boot error when the file names another
  value or holds none it can read, so a process started with the credentials of another environment no longer restores
  that environment's data or writes its own database over it. The check protects a replica only once its marker
  exists: a replica without the file, including every replica written before this version, is taken over, the file is
  written with the process's `siteId` and one line logs the newest generation taken over. Every environment therefore
  needs its own `siteId`, set from its first start on. Without `siteId` nothing is read or written. `kestrel-ops`
  leaves the file as it is.
- `replication-sqlite`: a start that restores its own generation logs `at`, the time of the last segment applied, and,
  for a generation with no `sealed.json` that is named with an order key, one warning that changes after `at` can be
  missing. A start on a replica without a snapshot logs one info line and adds a note to the health, still `ok`, until
  the process ends; before, it started empty without a trace. `ReplicationOptions` has the new `startNote`, and the
  function `namedByTimeAlone` is exported.
- `kestrel upgrade check` and `fix` take `--from <version>`, the kestrel version the project comes from. A rule
  with `since` then runs only while that version is below its `since`, so an update within 6.x no longer lists the
  5.8 -> 6.0 rules that carry `since: "6.0.0"`; every other rule runs as before, among them several for that jump.
  Without `--from` every rule runs. `--from-host <version>` filters the rules of a host plugin the same way, against a
  version of the host package. A `--from` above the engine's major, a `--from-host` without a host plugin and a
  plugin rule's `since` that is not a version are `upgrade/from` warnings. `Rule` has the optional member `since` for
  this, and `PLUGIN_API_VERSION` is `7`; `PLUGIN_API_MIN` stays `4`, so a host declaring `pluginApi: 6` keeps loading.
- Workspace: `pnpm storage:check` compares the collections every module creates with
  `fixtures/storage-shapes.json` and fails on a change the lock does not justify by a `migrated` entry naming a newer
  storage migration of the owning package or by an `additive` entry; `pnpm test` runs the same check, and `--write` rewrites the lock. Each storage migration is named in the
  section of its release by a line `Storage migration: <id>`.
- `contracts`: the helper `eachPage` in `@michaelthielemann/kestrel-contracts/helpers/paging` walks a collection page by
  page in `id` order (`id > last` per page, no count over the matches), starting at an optional first `id` and ending
  early when the visitor answers `"stop"`. A page's persistence error and the visitor's error come back unchanged,
  and a filter that names `id` is refused with `VALIDATION`.
  `images-default`, `media-default` and `delivery-static` page through their rows with it.
- Workspace: `scripts/fileSize.test.ts` fails `pnpm test` when a source file under `packages/` has more than 600 lines.
  The files that are longer today are listed there with their exact line count, so growth or a split of such a file
  edits the entry in the same commit.
- `images-default`: `images.prune` takes the optional input `removePaths` (boolean, `false` unless given). With `true` it
  deletes, for each named size, the variant row, the private blob and the public copy, and also every retired path of
  that size whatever its extension, and records no `images_retired` entry; those paths then answer 404. Without it
  `images.prune` retires the paths as before, and they keep answering the original's bytes, which leaves a public copy
  per item and size behind. Paths retired earlier stay until the item is deleted, and `images.syncPublic` does not
  remove them. The `POST /admin/images/prune` body accepts the field.
- `images-default`: the new config option `limitInputPixels` (default 268402689, the image library's own limit of
  16383 x 16383 pixels, so nothing changes without it) caps the pixels an original may have. A larger original,
  interlaced PNGs included, is rejected from its header before any pixel is decoded: it counts as not decodable, its
  variants are `failed` with `cannot decode`, and its paths keep answering the original. Set a value in the size of the
  largest originals you expect, for example `50000000` for 45-megapixel camera files; a 16383 x 16383 image is
  within the default limit and takes close to 900 MB to render.

- `content-default`: the new config key `rejectNullRequired` (`false` by default). With `true`, an update that sets a
  required field to an explicit `null` is refused when the field is not localized: `content.update` answers 400
  `VALIDATION` through the input schema (`details.problems`), `content@1`'s own `update()` answers `VALIDATION` with
  `details.fields`, and the update input schema of the step no longer allows `null` for those fields. An absent field,
  optional fields and localized required fields (checked through `completeWhen`) stay as they are. Without the key
  nothing changes. `createContentDefault` takes the switch as the option `{ rejectNullRequired }` after `now`.

- `content-default`: a locale code with a region such as `de-CH` works with localized fields. The column of a localized
  field replaces `-` in the code by `_` (`title__de_CH`); the code itself stays `de-CH` in the URL prefix, `_locale` and
  `?locale=`. A code without a hyphen keeps its column, so no stored data changes. A model with a localized field now
  refuses at boot a locale code outside letters, digits, `_` and `-`, and two codes that share one column (`de-CH` and
  `de_CH`, or `de-CH` and `de-ch`), naming the codes, where the start used to end in an error about a column name. A
  model without a localized field boots with any code and logs a warning for one outside that set; a later major
  refuses it. A custom persistence that stored a hyphenated code in its columns (`title__de-CH`) has to rename them to
  the underscore form; `persistence-sqlite` never accepted such a column. `kestrel-contracts`: the helpers
  `localeColumnKey(locale)` and `localizedColumn(field, locale)` in `helpers/content-locale` build that name;
  `kestrel upgrade data` uses them to read the stored columns.

- `content-default`: the step argument `sortable=<field,field>` of `content.list`, for example
  `content.list:pages?sortable=title,date`. It lists the fields of the type, or the system fields `id`, `createdAt` and
  `updatedAt`, that a client may sort by. A `sort` outside the list answers 400 `VALIDATION`; the `sort` query parameter
  in `describe()` and the OpenAPI document carries the allowed values as an `enum` (`title` and `-title`), and a name
  the type does not have fails the boot with `step-argument`. It is no fixed filter; on a type with a field named
  `sortable`, `?sortable=x` stays a fixed filter, and the boot logs a warning for such a step. Without the argument
  every field of the type sorts as before.

- `contracts`: `@michaelthielemann/kestrel-contracts/helpers/process-lock` (`lockDatabaseFile`, `withLockHealth`,
  `ProcessLock`) and `helpers/restore-sidecar` (`restoreSidecar`, `markRestoredThisBoot`, `readRestoreSidecar`,
  `restoredThisBoot`, `reportedRestoreAt`, `fileBirthMs`, `freshnessOf` and the types `Freshness`, `FileTimes`,
  `PlacedSidecar` and `RestoreSidecarContent`) hold what
  `persistence-sqlite`, `replication-sqlite` and `backup-blobstore` shared as three and two copies. Locks and the
  `<file>.restored-at` sidecar keep their behaviour and their on-disk form, and the modules still agree through the
  process-wide map under `Symbol.for("kestrel.instanceLocks.claims")`, so a project that loads an older release of
  one of the packages beside this one keeps working.
- `upgrade`: `@michaelthielemann/kestrel-upgrade/codemods` exports `scriptValues` and `ScriptValue`, which read the
  `scripts` block of a `package.json` with the position of each command, so a plugin's rule edits scripts without its
  own scanner. `scripts/kestrel-binaries` uses the same function.
- `media-default`: an origin per text and locale, `{ kind: "ai" | "mixed", tool, model }`, kept apart from
  `provenance`. `media.update` takes `textOrigin: { alt?, title?, description? }` with the texts of the request's
  locale and refuses an origin of another shape or one without its text in the same request; a text changed without
  an origin loses the stored one. Every item answer carries `textOrigin: { alt, title, description }` for its
  locale (`null` where none is recorded), cut by `authz.fields:media` like any other member: a grant names
  `textOrigin` or `textOrigin.<field>`. New nullable column `textOrigin` in `media_items`; rows stored before read
  as no origin. Each origin is stored with the SHA-256 of its text, and an origin whose text changed without it
  reads as none. A text edited after a downgrade to a release before this one keeps its origin in the row, and that
  origin reads as none after the upgrade back. The `media@1` contract is unchanged.
- `transfer-default`: a media entry's texts of a locale may carry `textOrigin` with an origin per text it holds;
  the export writes it from the read pipeline's answer and the import hands it to `media.update`. The format
  version stays 1.

### Changed

- `authz-roles`: the answer `authz.fields` cuts is frozen, so a step after the cut can read it but not change it. This
  also holds for in-process callers of `kestrel.run`: when the caller's grant cuts the answer, the `result` of a
  pipeline that ends with `authz.fields` is frozen, and code that changed it in place has to copy it first. A caller
  whose role has no field grant for the resource receives the provider's answer as it is, unfrozen. Arrays and plain objects in the answer are copies of
  what the provider answered, so the provider's own objects, such as cached ones, stay changeable; the bytes of a file
  answer are made non-extensible, and other objects (class instances, `Date`, `Map`) are left unfrozen and shared.
- `site-default`: the error messages and the preview `reason` no longer print the title of another document. A taken
  path reads `<path> (<locale>) is taken` (409 `CONFLICT`) and the preview `reason` is `taken`; the occupant's type,
  id and title stay in `details.conflicts` and in the preview's `conflict`. Publishing below a page that has no slug in
  the locale names `the <type> document above it`, and a slug that would strand published documents names
  `<type> (<locale>)`, both as `VALIDATION` field errors.
- `authn-multi`: a login name no longer has to match the stored name exactly. `login` takes the account whose name
  is exactly what was entered, else the one whose name is the entry trimmed and in Unicode NFC, else the only account
  whose name matches it ignoring letter case, Unicode form and surrounding spaces; when two or more accounts match that
  way, nobody is signed in, at the same cost as an unknown name. Every name that signed in before still signs in to the
  same account. `createUser`, `updateUser` and `bootstrap` store names trimmed and in NFC; a rename that differs only
  in surrounding spaces or Unicode form changes nothing. Names stored before are kept as they are. `createUser` and
  `updateUser` therefore answer `CONFLICT` for a name that differs from an existing account's name only in surrounding
  spaces or Unicode form, where they created a second account or renamed before; renaming an account stored with
  surrounding spaces to its trimmed name works unless another account holds that name.
- `ratelimit-memory`: `ratelimit.rememberDevice` hands out the device cookie when the entered name and the signed-in
  account's name match the way a `username` bucket keys them (letter case, width and surrounding spaces do not matter),
  so a sign-in under another spelling of the account's name gets one too. The cookie stays bound to the name as
  entered, so cookies issued before stay valid.

- `scripts/kestrel-binaries`: the messages about a fetching runner (`npx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bunx`)
  and an unscoped name say what the runner does, which is to start whatever the registry holds under that name
  when the CLI is not installed locally, and no longer claim who owns the name. Rule logic and severities are unchanged.

- `upgrade`: `verifiesAfterEdit()` accepts an edit to a `.yaml` or `.yml` file as long as no line is indented with a tab,
  instead of parsing the file as a TS source and rejecting it. A plugin rule's automatic edit to a YAML file is written
  by `fix` rather than falling back to manual.
- `insights`: `stats().recentFailures` keeps two rings, one for server-side failures (status 500 and above, and every
  run that is not HTTP-triggered) and one for the remaining failed runs, so 401s and validation errors no longer push a
  500 out of the list. The `recentFailures` config sets the size of each ring; the merged list, newest first, holds up
  to twice that. `insights@1` and the config key are unchanged.

- `ops`: the report of what a restore or a rollback discards no longer reads `access changes: none` when it
  could not compare any access. `AccessChanges` (and `loss.access` in `kestrel-ops/restore@1`) has the new field
  `checked`, `false` when neither the current database nor the backup has `authn_users`, and the report then says
  `access changes not checked: no authn_users table`. A users or factors table that only one side has now counts as
  empty on the other, so a backup without `authn_users` lists every current user as created, and a current database
  without it lists every user of the backup as brought back; before, such a report was empty. A current database
  with `authn_users` but without `authn_sessions` (or the other way round), or a login table without a column the
  comparison reads, makes `lossReport` throw instead of ending the restore: `restore` warns, reports `loss: null`
  and asks `access-changes` in every environment; a rollback goes on as when it cannot read the database.
  A scripted restore of a non-production environment with `--yes` therefore needs the answer `access-changes` in its
  `--answers` file when users differ: a backup older than the login module, or only one login table on one side.
- `replication-sqlite`: when the rebuild of a missing file under `restoreOnStart` restores a generation whose snapshot
  is stamped more than five minutes after the machine's time, the start reports a boot warning with
  `check: "generation-ahead"` that names the generation and says to check the clock. The snapshot's time is compared,
  not the generation's name. The restore itself is unchanged.
- `authz-roles`: the boot error for a pipeline that answers anonymous callers without ending with `authz.fields` now
  adds that `authz.fields` is no access gate, and names `authn.requireUser` with `authz.requireRole`, or `publicWrites`
  with a rate limit, for a pipeline that changes data; the start of the message is unchanged. `kestrel upgrade`'s
  `pipelines/field-step` adds the same hint for a pipeline a `POST`, `PUT`, `PATCH` or `DELETE` trigger runs.
- `media-default`: a file name is transliterated before it is reduced to `[A-Za-z0-9._-]`: `ä`, `ö`, `ü` and `ß` become
  `ae`, `oe`, `ue` and `ss` (`Ä`, `Ö`, `Ü` and `ẞ` become `Ae`, `Oe`, `Ue` and `SS`), `æ`, `œ`, `ø` and `ł` become
  `ae`, `oe`, `o` and `l`, and the accents of other letters are dropped (`é` becomes `e`), the same for composed and
  decomposed input. `Geschäftsbericht 2026.pdf` is stored and published as `Geschaeftsbericht-2026.pdf`, where it was
  `Gesch-ftsbericht-2026.pdf`. The published name changes for new uploads only; a rename with `media.update` changes the display name only, and the
  key and path stay. Stored names, keys and URLs stay as they are. Three visible consequences: uploading the same file with an umlaut in its name into the
  same folder again creates a new item, because the stored name no longer matches; `Müller.png` now meets an existing
  `Mueller.png` (409), and `Müller.png` and `Möller.png` no longer collide.
- `persistence-sqlite`: `ensureCollection` logs a warning for each column of an existing table whose stored type
  differs from the declared one (collection, field, both types), and for each column outside the schema that still
  holds values (collection, column, count). A renamed model field, which leaves its data in the old column and shows an
  empty new one, and a field whose type changed, which keeps its old column type, no longer pass unnoticed. Nothing
  is converted or removed and `ensureCollection` still answers `ok`; an empty orphaned column stays silent.
  The rename sequence in the upgrade guide names the warning.
- `core`, `h3`: the `http` log line of a request answered with status 500 or above is written through
  `logger.error` instead of `logger.info`, in the core server and in `kestrel-h3`'s handler. With `consoleLogger` that
  line moves from stdout to stderr and carries `"level":"error"`; a filter on `level: info` plus `message: http` no
  longer sees those requests. Fields and message text are unchanged, and lines below 500 stay on `info`.
- `core`: `logHttpLine(logger, entry)` writes the `http` line with that level rule; the core server and `kestrel-h3` both use it.
- `core`: the line `pipeline "…" step "…" failed with a cause` is written through `logger.warn` (stack included) when the
  failure's status is below 500, so a business conflict such as a unique violation answered with 409 no longer raises an
  `error` line. From status 500 it stays on `logger.error`; a logger without `warn` receives the line through `info`.
- `core`: a cron tick skipped because the previous run of its pipeline has been going for at least
  `longRunThresholdMs` is logged with `logger.error`, naming the pipeline and the time it has been running, instead of
  `warn`. A tick skipped behind a shorter run is still a `warn` line.
- `ratelimit-memory`: when a sign-in from a device with a valid device cookie for the account succeeds,
  `ratelimit.rememberDevice` renews the cookie with the same device id and a new expiry, so `knownDevice.id` stays
  the same for that device across sign-ins. A request without such a cookie gets a new id as before. Cookies issued
  by earlier versions stay valid.
- `kestrel-ops`: `update deploy` keeps the app down for less time. It takes the database of the cutover backup from
  the copy it just wrote and verified instead of downloading it again, unless that copy is gone or no longer matches
  the backup's manifest, as in an `update resume` from another process. A deploy without a migration promotes that
  database as it is, without another `VACUUM INTO`; with a migration, `promote` copies the migrated database as
  before. The gain depends on the data: for a database of about 1.1 GB of many small rows on a store on the same
  machine, the downtime fell from about 40 s to about 35 s; for one of the same size in few large rows, whose
  `VACUUM INTO` and `integrity_check` are quick, it stayed the same. A deploy refuses to promote that database
  when it no longer hashes to the backup's manifest by then, and rolls back.
- `replication-sqlite`: `restoreFromBlobs` reads the WAL segments of a generation with up to eight reads at once and
  at most 64 MiB reserved for the reads under way and the segments not applied yet, then applies them in key order, so
  the reads of a generation with many segments overlap instead of following each other. This covers the
  start restore, `replication.prepareRestore` and the restore of `kestrel-ops`. After the first failed read no read
  starts, the reads under way end, and the error of the first failed segment in key order is returned. The function
  takes the listed sizes as an optional sixth parameter and returns `segments` and `bytes` next to `generation` and
  `at`; the answer of `replication.prepareRestore` carries the same four members as before.
- `kestrel-ops`, `kestrel-target-cloudfoundry`: the gate of a deploy and `update prepare` ask the readiness URL of the
  running app once, from the machine they run on, before anything is stopped. Any answer other than 200 or a 5xx,
  such as a redirect, 401, 403, 404 or 429, a timeout (after one more try) or no connection is reported as a warning,
  naming the reason; the deploy goes on as before, and a running app that answers 200, 503 or 5xx, or none that runs,
  is not reported. The new optional setting
  `update.refuseUnreachableReadiness: true` makes the gate of a deploy end with exit 1 before the stop instead, so a
  deploy that would halt in `verify` after the stop never stops the app; `prepare` only warns. An `unverifiable`
  `ReadyProbe` has the new optional field `unanswered`, set when the request ended without an HTTP answer, which the
  Cloud Foundry target sets for a timeout and no connection.
- `kestrel-target-cloudfoundry`, `kestrel-ops`: the preflight of the Cloud Foundry target also makes, as reads only,
  the requests the later steps of an update make before and after the stop (the app, its current droplet, droplets,
  revisions, environment variables, the web process as the configuration record reads it, and the audit events of the
  last minute), with the paths, filters and schemas those steps use. `update prepare` ends in its step `preflight`, and
  every `update deploy`, also an ordinary one without `prepare`, ends in its step `gate` before the stop, with
  production unchanged, when the platform answers one of these requests with an error or an unexpected document; the
  message names the path. Such a request would have halted a later step of the deploy, a rollback or the retire.
- `content-default`: every save sets `updatedAt` to at least one millisecond after the stored value, also through
  the plain `content@1` methods, so it always moves forward, for two writes within one millisecond and for a clock
  that goes back.
- `kestrel-ops`: a rollback no longer puts back the value of an app variable whose name contains `SECRET`, `TOKEN`,
  `PASSWORD`, `KEY` or `HASH` (any case) when the release changed it, since the record holds only a fingerprint of it:
  it stays at the new release's value, the rollback reports the variable as not restorable and warns. This also hits a
  variable that is no secret, such as `RECAPTCHA_SITE_KEY`; before, a rollback restored it. A variable the release did
  not change is untouched.
- `kestrel-ops`: `update cleanup` and the `retire` step of a later verified deploy delete the recorded configuration
  (`updates/<env>/runs/<run>/configuration.json`) of a run together with its saved droplet bits, under the same
  conditions: the run is closed, holds no update pin and, for `retire`, a later deploy superseded it. A configuration
  that cannot be deleted stays with a warning. `savedCode` of `update status` and `backup prune --json`, the
  `leftovers` of the `retire` entry and the text of both commands now also name these files, and the `unpin` entry of
  `update cleanup` carries `configuration`, whether it deleted one. `backup prune` also removes the configuration of a
  run that `update cleanup` ended, when `cleanup` could not delete it.
- `kestrel-ops`: `status` now also ends with exit 1, without any new configuration, for a store clock more than 30 s
  off this machine's, a held lock without a heartbeat for 30 minutes and an update run in an open state that no live
  process continues (the output names the command it needs next). A running scheduled backup or update, whose lock
  beats, is none.
- `events-queue`: the worker tick no longer asks the store to count the matches of its lane discovery, fan-out and claim
  queries, so a full page no longer costs an extra `COUNT(*)` per query.
- `images-default`: a render now counts its attempt before it starts, so a process that ends during a render (a crash,
  a kill, a platform stop before the render finished) uses one of the `maxAttempts` of that variant. A variant whose
  attempts are used up when the next render would start becomes `failed` with the error `no attempts left; the last
  render did not finish`, without being rendered again; before, such a render restarted after every `staleAfterMs`
  without ever failing. `images.retryFailed` puts it back. A render whose result is dropped because another request
  asked for the item gives its attempt back. A render that another instance overtook after `staleAfterMs` (a write
  that stalled, or a hard end) keeps its attempt, so a write that stalls past `staleAfterMs` costs one attempt. An
  orderly shutdown waits for the render in flight and costs nothing extra.

- `backup-blobstore`: without `source` the module logs one warning at setup. The file is then uploaded as it is; next
  to a running `persistence-sqlite` database the transactions still in `<file>-wal` are not part of that copy, so the
  backup can lose them or be unusable. Set `source` to a snapshot written by `persistence.snapshot:<path>` before
  `backup.run`. `backup.run` behaves as before; the README says so in its introduction.

### Deprecated

- `references-default`: leaving `richtextLinks` unset. The next major changes its default to `true`, and that is a
  behaviour change: `kestrel:` links in `richtext` fields are then indexed, deleting a document that such a link
  names is refused by `references.guard`, `references.report` lists those links, and the first boot rebuilds the
  index. Set `richtextLinks: false` to keep today's behaviour.
- `OpsFacts` (the answer of a plugin's `ops` hook) and `HostFacts` (the facts `bundle.json` stores): `readyPath`,
  `exportChecks` and `migrationSwitches` are marked `@deprecated`. `kestrel update` passes them on and reads none of
  them; the readiness path of a local start is `update.localBoot.readyPath` of the environment file. The members stay
  and keep their types.

### Fixed

- `replication-sqlite`: a `sync()` that was still waiting on the blobstore or on a file read when the replication
  closed no longer rejects with `database is not open`; it ends with a `TRANSIENT` error like the other calls.
- `upgrade`: the rule `pipelines/media-repair` checks each module with `publicCopy` for its own sync step. When
  `media.syncPublic` runs and `images.syncPublic` does not (or the other way round), it reports the missing step and
  proposes `repairPublicImages` and `syncPublicImages` (or the `Media` pipelines) for that step alone; it stays manual
  when a pipeline of that name or the trigger path is already in use. That check also applies when both steps are
  missing, where the rule used to propose pipeline files and triggers regardless of existing ones. It used to stay
  silent as soon as either step ran.
- `docs/pipelines.md` no longer says steps can live in config or JSON: a pipeline is a `.ts` file under `pipelines/` or a
  `PipelineDefinition` an embedded host passes to `boot()`.
- `authn-multi`, `authn-single`: a three-part password hash whose salt or key is not hex of even length, or whose
  key is under 16 bytes, no longer accepts a password; `scrypt$abcd$zz` accepted every one. Such a hash now checks no
  password and logs a warning that never repeats it. `authn-single` starts with it and signs nobody in.
  `authn-multi` answers a login like one for an unknown name, `changePassword` with `VALIDATION` and
  `confirmPassword` with `false`, warning once per user and process; a `bootstrap.passwordHash` like that no longer
  creates the bootstrap user, which is created at the next start after the hash is fixed. `verifyPassword` and
  `verifyPasswordAsync` answer `false` for any hash they cannot read instead of throwing. A hash that is not a scrypt
  hash at all still stops the start. To let such an account sign in again, set a new password: another account with
  `adminPermission` does that with `authn.setPassword`. When the account is the only admin,
  write a new hash into its row of `authn_users` as the "Locked out" section of the `mfa-totp` README describes (with
  `persistence-sqlite`, by a second process while the server runs); for `authn-single`, put a new `hashPassword()`
  value into `passwordHash` and restart.

- `upgrade`: `kestrel upgrade migrate` stops with exit code 2 before converting anything when the module that registers
  `sanitize.svg` lists `svg` in `describe()` but does not return it from `steps()`, instead of keeping every 5.x SVG as
  a `.bin` download. When `svg` is a step that takes an argument, `migrate` still keeps them as downloads, as media/default
  does at runtime, and its note names that module instead of saying no module registers `sanitize.svg`.
- `upgrade`: `deps/kestrel-range` leaves `link:`, `workspace:`, `catalog:` and other protocol ranges and `latest`
  alone instead of replacing them with `^6.0.0`, and reads `^6` and `6.x` as 6.x. It reports
  `@michaelthielemann/kestrel-cli` listed in both dependency blocks as listed twice instead of as a wrong range, and
  keeps a protocol range when it moves the package into the right block. A `||` range must be 6.x in every
  alternative, and an `npm:` alias, `file:` tarball or repository reference that pins another major is reported
  without an edit.
- `upgrade`: `pipelines/media-repair` adds `images.syncPublic` to the pipelines it creates only when `images-default` has
  `publicCopy`, and `media.syncPublic` only when `media-default` has it; before, a project without it got pipelines
  that failed to boot.
- `upgrade`: `kestrel upgrade fix` rewrites a `package.json` script automatically when its name contains a colon,
  such as `build:openapi`; before, such a script was left for manual editing.
- `upgrade`: `LoadedProject.moduleFiles` is keyed by the loaded module's `name`, not by its `use` string. A plugin
  that builds its own project image has to key it the same way for `modules/emits`, `pipelines/query-body-member`
  and the boot-wrap rules to find a module's file.
- `upgrade`: `model/underscore-field` no longer offers the answer `remove`, which never changed anything; the suggestion
  says to delete an unused field from the model. It no longer renames a field onto a name the same type already
  declares, whether that name is its own default or your answer: it asks again and names the clash.

- `upgrade`: the `responses/breaking-step-shapes` note for `media.removeFolder` names the right order, `images.removeMany`
  after it, matching `pipelines/media-delete-order`.

- `upgrade`: `modules/emits` accepts the answer `none` and closes the question; the offer to switch to
  `events-queue` is no longer blocked by it afterwards.

- `upgrade`: `kestrel upgrade` no longer reports "added" for an answered `steps/undeclared-output`,
  `steps/undeclared-required` or `modules/emits` finding whose place in the source it could not edit; the suggestion
  then says what to add by hand. An answered `modules/emits` finding stays a warning instead of becoming an error.

- `upgrade`: an automatic insert after an anchor step puts the new step directly behind the anchor when further steps
  share its line, instead of behind the last of them. `pipelines/require-role` no longer treats an `authz.requireRole`
  that follows a step outside `authn.*`, `authz.*` and `ratelimit.*` as done: it reports it as manual, matching the
  boot check of authz-roles.

- `upgrade`: `check`, `fix`, `data` and `migrate` print a warning on stderr for a flag they do not act on: an unknown
  name (`--pln`), the `--name=value` form (`--answers=a.json`, `--fail-on=warning`), a value flag without a value, a
  switch given a value (`--plan false`) and an invalid `--fail-on` value. Exit code and effect of the call are
  unchanged.
- `upgrade`: the last line of the `check` and `fix` text output counts the fix kinds over all findings and states them
  after a `fixes:` label, instead of in a bracket behind the error count that read as a breakdown of the errors.
- `upgrade`: when `fix --write` stops with exit 2 after resolving questions (an `--answers` value outside a question's
  choices, or a file that is now affected has uncommitted changes), it still names every file it already wrote with
  `wrote <file>`, prints the `pnpm install` reminder when `package.json` changed, and saves `--save-answers` together
  with the entries of the `--answers` file, so `--answers a.json --save-answers a.json` loses none.
- `upgrade`: the write question of `fix --write` takes `y`, `n` and `d` in any letter case and asks again on any other
  answer, where every answer but exactly `n` used to write the file. A custom `prompt` that answers the write question
  with something else, such as `yes`, is now asked again.
- `upgrade`: `applyEdits` replaces every accepted edit that a larger edit fully contains, not just the last one, so
  nested edits no longer leave a stale inner edit behind that shifts the outer one. An edit that only partly overlaps
  an accepted edit is reported as a conflict.
- `cli`, `ops`: the usage text and the docs of `restore --to local` wrote `--with-media` as an option of every source;
  it belongs to `--backup <id>`, and `--latest`, `--at` and `--generation` refuse it with exit 2. The syntax line now
  reads `(--backup <id> [--with-media] | --latest) [--keep-sessions]` (with `--at` and `--generation` in the ops usage).
- docs: `operations.md` has the sections "Taking the data out" and "Moving an environment".
- `core`: a config field marked `.describe("secret")` stays secret when a wrapper around it (`.optional()`,
  `.default()`, `.nullable()`) carries a description of its own: it is redacted in the manifest, gets `writeOnly` in
  the JSON Schema and no `default`, as it does without the second description. Two `.describe()` calls on the same node still
  keep only the last one, so `.describe("secret")` goes last there.
- `core`: a `:param` segment whose decoded value contains `/` (sent as `%2F`) no longer matches, on the core
  server, in the h3 adapter and in `matchRoute`; the request answers 404, also on a consumer's own routes. This is
  the rule the docs already gave for every segment; before, only the `*rest` part refused it.
- `examples/minimal` (the reference instance `docs/api.md` describes) matches the wiring its editors use. `readPage` and
  `listPages` run `site.attachPaths:pages?reachable`, so anonymous callers receive `_paths`. `createUser`,
  `updateUser`, `deleteUser`, `setPassword`, `deactivateUser`, `activateUser`, `retryAnonymizeAuditUser` and
  `replicationRestore` run `authn.requireRecentAuth:300` after their `authz.require` step and answer 403
  `REAUTH_REQUIRED` once the session's password check is older than 300 seconds. The new pipeline `confirmPassword`
  (`POST /me/confirm-password`) refreshes it, and `confirmPassword` and `changePassword` check the new
  `ratelimit-memory` bucket `passwordCheck` (5 wrong passwords in 300 seconds per account). A project that copied these
  pipelines gets the same behaviour by adding the steps. `docs/api.md` documents the routes and answers.
- `media-default`: logs a warning at setup when `maxBytes` is above 32 MiB. An upload keeps the whole file in memory and `media.serve` reads the whole blob before answering, without `Range` support, so a large `maxBytes` or video held by this module puts memory pressure on the process; the warning carries `maxBytes` and the threshold. The README describes the limit and where large files belong.
- `kestrel-contracts`: `createFakePersistence().updateMany` behaves like `persistence-sqlite` in two cases. A patch that sets a
  unique field to one non-`null` value on more than one matching row answers `CONFLICT` with `details: { collection, field }`
  and writes nothing, where it used to give every row the same value. An empty patch answers `0` instead of the number of matches.
- `references-default`: `references.rebuild` no longer empties the index before it refills it. It reads each
  document and only then replaces its entries, as `references.index` now does too, and at the end removes the entries
  of documents that no longer exist (for a single type, of every id other than the current document's) and of types
  without `ref` or `json` fields. While a rebuild ran, `references.guard`, `references.guardAll` and
  `references.dropReferenced` saw an incomplete index and let a referenced target be deleted, and a rebuild that
  failed left the index incomplete until the next successful one; now every referrer stays visible during the run and
  a failed run keeps the entries it did not reach. The result is still `{ documents, entries }`.
- `docs/pipelines.md`: the render-lane example puts only `publishPage` into the lane. `unpublishPage` renders nothing, and in a lane a deleted page would stay served until the lane runs. The note on a failed blob write no longer lists a page file before its assets and names a page whose gzip copy could not be written.
- `delivery-static`: a render writes the assets of every format before the first page. A failed asset upload used to
  leave the new page live at its path without its scripts while the status read `error` with the old output kept; it now
  leaves the previous page untouched.
- `events-queue`: a run whose process ended while its pipeline ran (a crash, a kill for memory, a deploy that stopped
  the process after its drain time) counts as a failed attempt. Until now the row went back to `pending` without
  counting once its lock expired, so an event that ended the process on every run started again every
  `lockTtlSeconds` without end. The row is now requeued after the backoff with the error `process ended while the
  handler ran`, and at `maxAttempts` it is `dead` with the log line `events/queue: event moved to dead-letter`, as a
  failed run is; with `maxAttempts: 1` a run that a deploy cuts off is `dead` instead of running again. A row that was
  claimed but not started, such as the rest of a main-loop batch, and a row the same process is still running count
  nothing. Each row records the start of its run in the new field `startedAt` of `QueueRow` (`number | null`); a row
  stored by an earlier version has `null` and is reclaimed without counting. The lock of a row counts again from the
  start of its run, so a row that waited behind the rest of its batch is not taken for a crash. A run on another
  instance that outlives `lockTtlSeconds` costs an attempt too. The end of such a run records its outcome only while
  the row is still its own or back at `pending`, never over a row that is `dead`, `done` or claimed again by another
  instance.
- `docs/api.md`, "Personal data", lists `mfa_factors`, `events_queue`, the `ip` and `path` of the `http` log line, replica
  generations and backups with how each is removed or kept, names `mfa.forget` among the listeners of `user.deleted`,
  describes the session id as the SHA-256 digest of the token and says that the `ip` of an audit entry stays after
  anonymising until `audit.prune`. The sentences that nothing else carries a user reference and that password hashes
  never leave the backend are gone, and two sentences say how to answer an access request. The `audit-persistence`
  README says the same about `ip`.
- `docs/pipelines.md` and `docs/architecture.md` no longer say that the boot's dataflow check proves a read value
  exists: it proves that an earlier step writes the path or an overlapping one, not the shape of the value, so a step
  that reads a field such as `result.id` checks it at run time. The example now uses `links.extract:<type>`, which
  reads `result.id`, instead of `delivery.publish:<type>`, whose read is optional. The boot sequence lists the full
  baseline of the context and when a `params.<p>` read counts as satisfied.
- `core`: a cron expression with a field outside the documented syntax, such as `-30` (read as `0-30`), `1-2-3`,
  `0x1`, `1e1`, `+5` or `*/5/3`, no longer boots without a word: the boot logs a warning per such field part with
  the field, the `cron` and the `pipeline`. The expression is read as before; the next major version refuses it with
  `invalid-trigger`.
- `core`: a cron timer that fires a millisecond before the minute boundary no longer evaluates the previous minute
  again, which started a pipeline a second time when its first run of that minute had already ended. Each minute is
  now evaluated at most once, and an early first timer no longer evaluates the minute `start()` ran in. Minutes the
  scheduler skips, for example while the event loop is blocked, and a system clock stepping back are logged as
  warnings.
- `core`: `stop()` stops the cron trigger right after the modules' `quiesce()` hooks, before it waits for the
  in-flight runs, so a tick at a minute boundary during the shutdown no longer starts a run that lengthens the drain
  or is overtaken by `teardown`. The event triggers still stop after the drain. A `kestrel.run()` after `stop()` now
  logs a warning naming the pipeline; it still runs as before.
- `media-default`: `media.trash` and `media.restore` no longer stop at the first store failure of a block. Earlier, an
  id whose status had changed stayed in its new state while the step answered the error, so `images.hideMany`,
  `images.showMany` and the event did not run for the ids already moved and the admin reported every id as failed.
  Now the step goes on with the next id, every id in the target state stays in `ids` and `trashVersions`, an id whose
  public copy could not be removed or written is also named in the new optional `copyFailed: [{ id, message }]`, and an
  id that could not be moved stays as it was and is named in the new optional `failed: [{ id, message }]`; the
  failures are logged, and repeating the step finishes the copy. Both lists are absent when empty, so an answer
  without a failure is unchanged. Only when no id reached the target state and one failed does the step answer the
  error as before. `media.trashFolder` reports the same lists and keeps the folder rows while an item is in `failed`.
  An admin interface that counts only `ids` as done does not show a request that failed in part as failed, for the
  ids in `failed` and `copyFailed`, until it reads the two lists.
- `delivery-static`: `delivery.markMoved` marks the outputs of every delivered locale of a moved document, not only
  the locales whose path moved. Each output embeds the paths of all locales, so renaming the English slug of a parent
  left the German output of its subpages linking to the removed English path until they were saved again or published
  with "Publish all". A move costs one render per further delivered locale.
- `replication-sqlite`: `restoreFromBlobs` and `prepareRestore` answer `TRANSIENT`, naming the image size and the
  directory, when the disk is full or the quota is used up (`ENOSPC`, `EDQUOT`) while the restore image is written;
  earlier they threw. The error carries `details.diskFull`. The `.part` file is removed as before, and other write
  failures are still thrown. `kestrel restore` ends with that message and starts the app again unchanged when the
  local disk fills while it rebuilds the current database; it does not read it as an unreadable database.
- `kestrel-ops`, `target-cloudfoundry`: `kestrel update` warns (`verify ready`) when the readiness answer is 200 and
  its body is not a JSON object, for instance because a proxy cut it. The verdict still follows the status. A
  `ReadyProbe` of outcome `ready` has the new optional field `note`.
- `kestrel-ops`: `update rollback`, `update abort` and the guarded rollback after a failed verification record the
  journal step `rollback-guard` (phase `rollback`) as started before they stop the app, so a process that ends between
  the stop and the start of the rollback leaves the run `rolling-back`: `update status` names `update rollback`, and
  `update accept` and `update resume` refuse it. The step ends as `done` with the `pre-restore` backup, as `skipped`
  when the guard ends without a rollback and the app runs again, after which the run reads as before, and as `failed`
  when the app does not start again. Earlier, such a run read `verified`, so `update status` recommended
  `update accept` with the app stopped. A run whose deploy step failed after the stop and whose process ended during
  the guard of its automatic rollback continues with `update rollback`; `update resume`, which rolled such a run back
  before, refuses it now. Journals without the step read as before.
- `kestrel-ops`: the `gate` entry of a deploy records `sourceMajor`, the major of the release that wrote the stored
  data the pending storage migrations convert (null without pending storage migrations or when it cannot be told).
  `update resume` of a deploy with unknown running versions that stopped between `stop` and `cutover-backup` takes
  it for the seal and the cutover backup, so the seal is not `unknown` and the cutover backup records the major, as
  in a deploy that was not interrupted. A run whose gate entry has no `sourceMajor` resumes as before, with the
  warning that the cutover backup records neither.
- `kestrel-ops`: the verification check `render-started` of a deploy counts only a page written since the start under
  the delivery prefix (`<prefix>index.html` or `<prefix><path>/index.html`). Index files such as `sitemap.xml`,
  `robots.txt` or `llms.txt`, build assets and public media copies do not count, so a release that wrote only those no
  longer passes it. When the `site.jsonl` of the run's cutover backup lists no page, the check is skipped and its
  detail says so. `VerifyInput` has the new optional field `cutoverBackup`; without it the check applies.
- `kestrel-ops`: `backup prune` deletes the `manifest.json` of a backup before its other keys. A prune that stops
  between two deletes leaves a backup that `backup list` shows as `incomplete` and the next prune removes. Earlier, it
  deleted the keys in list order, so a stop could leave a backup without `db.sqlite` that `backup list` still showed
  as `verified`.
- `mfa-totp`: a device cookie lets a device past the factor's lock only once the device passed a check of that
  factor with it. The factor keeps the `knownDevice.id` of the last 20 such devices; a device with a valid cookie
  that is not on the list is checked like an unknown device until its first correct code, and a reset empties the
  list, so the cookies of a removed factor no longer pass the lock of the new one. `CheckOrigin` has the new optional
  field `deviceId`, which `mfa.check` fills from `knownDevice.id`. Factors stored by earlier versions have no list
  and keep treating every device with a valid cookie as known until their next reset. The recovery script's `clear`
  empties the list as well.
- `mfa-totp`: wrong codes from a known device count towards a lock of their own, kept in `mfa_factors`: after
  `knownDeviceMaxFailures` of them in a row (default five times `maxFailures`, so 50) the known devices of the
  account wait `knownDeviceLockSeconds` (default 86400, doubling with each repeat up to 30 days, and back to the start
  after a correct code from a known device) and get 429 `RATE_LIMITED`. Before, only the in-memory device
  budget of `ratelimit-memory` bounded them, and a restart refilled it. The factor's own lock still does not apply to
  known devices, and unknown devices still sign in while the known devices' path is locked. The recovery script in
  the README lifts this lock with `unlock` and `clear` as well. Stored factors need no migration: the new columns are
  added empty (`NULL`), existing factors read the counts as 0, have no device list and keep the 6.0 behaviour (every
  device with a valid cookie counts as known) until their next reset.
- `sanitize-svg`: an SVG that sets its colours through CSS keeps them. The declarations of `style` attributes and of
  `<style>` rules with plain class selectors (`.cls-1`, `.a, .b`) become presentation attributes of the elements
  they apply to, the `style` attribute winning over class rules and those over the element's own attribute; each
  declaration is checked like the attribute it becomes, so `fill:url(#g)` stays and `fill:url(http://…)` goes. The
  output still contains no `style` attribute and no `<style>` element. Other selectors, @-rules and properties
  without a presentation attribute are dropped; the README lists them. Earlier, the whole CSS was dropped, so logos
  exported by Illustrator (`<style>` with `class="cls-1"`) or Inkscape (`style="fill:…"`) turned black without
  notice. `postcss` is a new direct dependency of the package.
- `sanitize-svg`: the attributes of the filter primitives (`stdDeviation`, `in`, `in2`, `result`, …), of markers
  (`markerWidth`, `markerHeight`, `refX`, `refY`, `orient`) and further presentation attributes such as
  `stroke-miterlimit`, `font-style`, `display` and `visibility` are kept. The text inside a removed
  `<foreignObject>` is removed with it; earlier, it stayed in the file as loose text.
- `sanitize-svg`: an attribute value with many unclosed `url(#…)` functions is checked in linear time; earlier, a
  file of a few hundred kilobytes kept the step busy for tens of seconds.
- `kestrel upgrade`: `--help`, `-h` and `help` after any subcommand (`kestrel upgrade fix --help`) print the usage
  and exit 0. Earlier `fix --help` started a preview of the project and `check -h` ignored the flag; nothing is
  loaded, checked or written now.
- `kestrel-ops`: the TSDoc of `migrateCopy` and of `MigrateResult.changedTables` says what `migrate-check` checks:
  a storage migration still pending, and a table the storage phase changed although no module converted anything.
  It no longer claims that only the content-migration ledger and migrated collections may change; what the local
  start of the content phase writes is recorded in `changedTables` and not refused. No well-behaved release
  changes behaviour.
- `kestrel-ops`: `update status`, and `nextCommand`, name `kestrel update rollback --env … --run …` for a run in
  `rolling-back` that `update resume` does not continue: an `update rollback` that ended before its rollback began,
  or a verification that failed after `accept`. Earlier, they named `update resume`, which refuses such a run with
  "nothing to resume", so the app could stay stopped. `update status` names `update resume` only for a run
  `update resume` continues.
- `replication-sqlite`: `restoreFromBlobs` with `at`, and so `replication.prepareRestore` with `at`, applies the WAL
  segments in key order up to the first one stamped after the time and answers `NOT_FOUND`, naming the generation
  and the missing numbers, when a segment number below that first later segment's is missing; no `<file>.restore`
  is written then.
  Earlier, it applied every segment stamped at or before the time, skipping missing ones, so a gap or a clock that
  jumped back rebuilt a state the database never had. Without `at` nothing changes.
- `kestrel update` names a second cause when its local start becomes ready without applying a pending content
  migration: besides the environment of `update.localBoot`, the migrations module may not have been given the list of
  the project's migration files.
- `core`: under `http.trustProxy` without `http.trustedHeader`, a `GET` of `http.healthPath` from a trusted proxy
  that sends no `X-Forwarded-For` is checked against `http.allow` by its peer address, as a probe without the trusted
  header already is. Earlier, such a probe had no client address and `http.allow` refused it with 403 whatever the
  list held, so a platform health check behind that proxy could not reach the server. A probe with a chain shorter
  than `proxyHops`, and every other route without the header, are refused as before.
- `target-cloudfoundry`: one failed read of the Cloud Foundry API no longer ends an update step. A read (a `GET`
  through `cf curl`, `cf target`, `cf app --guid`) that exits with an error, answers no JSON (such as the error page
  of a gateway, with exit code 0), a document of another shape, `CF-ServiceUnavailable` or `CF-RateLimitExceeded` is
  tried up to three times, 2 s and 5 s apart. Earlier, a single such answer while the app was stopped for a deploy
  started the automatic rollback, halted `verify`, or stopped the rollback itself. Writes, calls that ran out of time
  and other API errors are not repeated. The error after the last try names the HTTP status, and for an answer
  that is no JSON quotes its first 200 characters, unless it begins like JSON.
- `kestrel-ops`: when the automatic rollback of a failed deploy step started the previous release and then failed, the
  message says that the previous release runs unverified and not to stop it by hand, instead of saying that the app
  stays stopped; when the start itself may have failed, it says that the app may run or be stopped.
- `delivery-static`: a page switched to draft, renamed, or re-rendered with fewer formats no longer stays online
  when the blob store fails to remove its old files. The status row records the keys still to be removed (the new
  optional `pendingRemoval` of `StatusRow`) in the same write that changes it, and `delivery.resumeStale` removes them
  on a later pass, never at a path another output serves by then and never a key the row has written again. A
  `deleted` row stays until its recorded keys are removed. Existing rows read `pendingRemoval: null`. During a rolling
  deploy, a 6.0.x process still removes a `deleted` row together with the keys it records as still to be removed.
- `links-default`, `references-default`: `links.report?type=` with a type outside the model and
  `references.report?target=` with an unknown target answer 400 `VALIDATION` instead of 500. `report()` of
  `@michaelthielemann/kestrel-links-default/impl` and `@michaelthielemann/kestrel-references-default/impl` returns
  `Err(VALIDATION)` for such a type or target instead of throwing.
- `kestrel-ops`: `status`, `backup prune`, `update status` and the deploy and rollback gates read the journal entries
  of the runs in the backup location eight at a time instead of one after the other, so a location with many runs
  takes a fraction of the time. The result and its order are unchanged.
- `cli`: `kestrel explain` reported a listener pipeline in another lane, or with a `delayMs` above 0, as relayed
  whenever `relayPipelines` was `"all"`. It now marks a pipeline as relayed only when it is eligible for the relay:
  lane `main`, no delay, and listed or default. A lane the manifest redacts is shown as unknown instead of
  as lane `main` and relayed.
- `cli`: `kestrel explain --depth` left out pipelines within the depth limit when a listener was first reached over a
  longer path, for example over a shorter and a longer path to the same pipeline. A pipeline is now expanded again
  when it is reached at a smaller depth, so every pipeline within `--depth` appears with its steps. Where a pipeline
  is reachable over several paths, the order in `--json` and which back edges carry `cycle` follow the traversal and
  can differ from before.
- `upgrade`: `kestrel upgrade fix --write` with `--answers` keeps the entries of the answers file that the run never
  asked when it finishes and saves them with `--save-answers`, whether that names the same file or another one, as it
  already did when the run stops with exit code 2.
- `upgrade`: `deps/kestrel-range` reads short versions in `npm:` aliases, `file:` tarballs and repository references
  (`npm:@michaelthielemann/kestrel@^5`, `file:../kestrel-5`) and reports those that pin another major, and treats a
  range with only an upper bound below 6.0.0 (`<6`, `<6.0.0`) as not 6.x instead of reading its number as the major.
- `upgrade`: an answer to the `modules/emits` question that names only some of the events a module raises no longer
  ends in a misleading `could not edit defineModule` finding. The finding names the events still undeclared, and the
  offer to switch to `events-queue` stays withheld until every event is declared or the question is answered `none`.

## 6.0.1 – 2026-11-18

### Fixed

- `images-default`: **`./storage` loads without `sharp`.** The storage entry no longer imports the renderer, so
  `kestrel update prepare` and `deploy` from a bundle written on another platform (for example a Linux x64 build
  run on macOS arm64) plan and migrate image storage without that platform's `sharp` binaries.
- `ops`: when a module's storage export cannot load, the exit 2 error names the platform of the machine that runs
  the update, such as `darwin-arm64`, next to the package and the cause.
- `target-cloudfoundry`: `update deploy` halted at `verify` on every Cloud Foundry deploy, and `update resume`
  halted the same way, because reading the app's crash events since the start sent `created_ats[gte]` with
  milliseconds, which the Cloud Controller refuses with `CF-BadQueryParameter`. A timestamp in a Cloud Foundry
  filter is sent as `YYYY-MM-DDThh:mm:ssZ`, rounded down to its whole second; crash events from before the exact
  start time within that second are still left out.

## 6.0.0 – 2026-11-16

Net changes since 5.8.2. 5.8.2 was not published; upgrading from 5.8.1 brings its fixes as well.

### Breaking

- `persistence-sqlite`, `replication-sqlite`, `backup-blobstore`: **a second process on the same database file
  fails to boot.** Each of the three modules takes an instance lock on its `file` as the first thing its `setup()`
  does: before it opens the file, applies a staged restore or rebuilds a missing file from the replica or the
  backup. Another process that boots on the same file while one runs fails with the new boot error code
  `instance-locked`, naming the module setting `allowConcurrentProcesses: true` and, for a readable lock, the
  holder's host, PID and start time and the time from which the lock is taken over (an unreadable lock file is
  refused while it was written within the TTL); the database, its `-wal` and
  `-shm`, a staged restore and the restore records next to it stay as they were, and `restoreOnStart` creates no
  file. The lock is the sidecar `<file>.instance` next to the database, never a row inside it, and it is not part
  of a snapshot, a replica or a backup; the lock also writes short-lived siblings whose names start with
  `<file>.instance`, and none of them belongs in a copy of the data directory (the scratch copy of `kestrel check`,
  `explain`, `manifest`, `openapi` and `upgrade` leaves them out). The modules of one process that
  name the same file share the lock, and the lock file goes with the last of them; `replication-sqlite` gives its
  share up only after its teardown has shipped the last WAL frames and sealed the generation. An in-memory
  database takes no lock. `kestrel.health()` reports a lost lock (another instance took it over, or its file was
  gone after the process had not renewed it for longer than its TTL) as `ok: false` with `restartRequired: true`.
  `checkBoot()` with `setup: "all"`, or with `setup: { only: [...] }` naming one of these modules, takes the lock
  on the real file while it runs and gives it up before it returns, so a process that boots on the file during the
  check is refused;
  `kestrel check --run-setup` runs these modules against a scratch database. To run several processes on one file
  on purpose, set the new option `allowConcurrentProcesses: true` (default `false`) on every module that names
  the file; one module of the file with it and another without it fails boot with `invalid-module-config`, naming
  both. The mismatch is found when the second of them is set up: `replication-sqlite` or `backup-blobstore` with
  the option, set up before `persistence-sqlite` without it, has by then run without a lock, also beside a process
  that holds one, and may have applied a staged restore or rebuilt a missing file, and `replication-sqlite` ships
  and seals a generation when the failed boot tears it down. After an unclean stop (a crash, `kill -9`, a power loss, a container restarted in a new PID namespace, a
  restart of the machine) the next start is refused until the old lock's TTL (60 s by default) has passed since
  its last heartbeat, unless the old process is provably gone on this machine: the lock was written on this
  machine and in this PID namespace, and its process no longer runs. On Linux that is judged by PID and process
  start time; on macOS and Windows by the PID alone, so a lock whose PID went to a new process waits for the TTL.
  "The same machine" means the same Linux boot id, or the same hostname where the system has none; on Linux a
  restart of the machine changes the boot id, so its lock always waits for the TTL. Only when the kernel gave a
  restarted container's new namespace the old one's id is its lock judged by PID and start time and taken over at
  once. A supervisor should restart the service with a delay; for systemd, `Restart=on-failure` with
  `RestartSec=15s`, so that the retries during the TTL do not reach `StartLimitBurst`. A clean stop releases the
  lock at once, and the next start takes it without waiting. The lock comes from the new core entry point
  `@michaelthielemann/kestrel/instanceLock` (`acquireInstanceLock`, `instanceLockFile`), which a module of a
  project can use for its own database file the same way. A `KestrelBootError` that a module's `setup()` throws
  and that names that module is reported with its own code, module and reason instead of `setup-failed`, also
  when another copy of the core created it; `isKestrelBootError` from `@michaelthielemann/kestrel` makes the same
  check.

  Upgrade rule: `runtime/single-process`
- `site-default`: **a resolve step must carry the route's `liveWhen` filter, and `site.resolveLinks` a filter.** A
  pipeline whose `site.resolve:<type>` on a routed type lacks a field of the route's `liveWhen`, or names a value
  the route excludes, fails boot with `site/default: pipeline "<name>": <step> must carry status=published, …`,
  because the step would serve drafts and other unpublished documents at their path. A `site.resolveLinks` step
  with no filter argument fails boot when any route has a `liveWhen`, because it would give drafts a path in
  every document it rewrites. Add the filter, for example
  `site.resolve:pages?home=home&status=published&fallback=true` for `liveWhen: { status: "published" }`, and
  `site.resolveLinks:pages?home=home&status=published&fallback=true`. A filtered `site.resolveLinks` links a
  target only while it passes the filter's fields that its own type declares, and a routed target also only
  while its own route publishes it; a type without a field of the filter is not restricted by it. A resolve step behind `authn.requireUser` is a signed-in
  preview and stays unfiltered; `authn.identifyUser` does not make a step one. Routed types without a
  `liveWhen` and resolve steps on types that are not routed are not checked.

  Upgrade rule: `boot/<code>`
- **zod 4.** Every package that lists `zod` requires `^4.6.6` (was `^3.23.8`), which fixes a published
  advisory in array parsing that no zod 3 release fixes. A module's `configSchema` is read through
  zod 4's own definitions for its JSON Schema, variables, defaults and secrets, so a project's own
  modules build their schemas with zod 4: depend on `zod` `^4.6.6`, and the install resolves one copy
  for the project and kestrel. `ModuleDefinition["configSchema"]` and the `configSchema` that
  `defineModule` takes are zod 4 types. In a module's own schema, `z.record` takes the key schema
  first (`z.record(z.string(), value)`); an object schema's `.default({})` no longer fills the nested
  defaults inside it, `.prefault({})` does, as zod 3's `.default()` did; a function as the second
  argument of `.refine()` is ignored, pass `{ error: … }`. `.strict()`, `.passthrough()` and
  `.describe("secret")` keep working, but `.describe()` must come after the methods that drop it:
  zod 4's `.strict()`, `.passthrough()`, `.extend()`, `.partial()`, `.pick()` and the other object
  methods return a copy without the description, as do `.or()`, `.and()`, an enum's `.extract()`
  and `.exclude()` and a tuple's `.rest()`, so a `"secret"` mark set before them is lost and
  the value shows in plain text in `describe()`. The JSON Schema, variables and defaults of every
  bundled module's config are unchanged, but the integer settings of `kestrel.config` and of every
  bundled module refuse a value above `Number.MAX_SAFE_INTEGER` (`http: { maxBodyBytes:
  Number.MAX_VALUE }` now fails boot with `Too big: expected int to be <=9007199254740991`), and every
  number setting refuses `Infinity`. `kestrel upgrade`'s new `deps/zod-range` raises the
  project's `zod` range, `zod/record-key` inserts the key schema, `zod/object-default` renames such
  a `.default` to `.prefault` and `zod/describe-order` moves a `.describe()` after the methods that
  follow it and drop it; `types/breaking-signatures` names the schema type. A module whose `configSchema`
  holds a node not built with zod 4.6.6 or a later 4.x, at the root or nested at any depth, such as a
  field from a package that still depends on zod 3 or imports zod 3.25's `zod/v4`, fails boot with the
  new problem code `invalid-config-schema`, naming that module, the path of the first such node
  (`configSchema.servers[].endpoint`) and the zod version it reports, before its config is parsed.
  `zodSchemaProblem(schema)` from the package root returns that reason, or `undefined` for a schema
  boot reads.

  Upgrade rule: `deps/zod-range`, `zod/record-key`, `zod/object-default`, `zod/describe-order`, `types/breaking-signatures`
- An `invalid config: …` or `invalid kestrel.config: …` boot error carries zod 4's messages: a missing
  key reads `Invalid input: expected string, received undefined` (was `Required`), an unknown key
  `Unrecognized key: "name"` (was `Unrecognized key(s) in object: 'name'`). A secret path reports
  zod 4's issue code, `invalid_value` where zod 3 said `invalid_enum_value` or `invalid_literal` and
  `invalid_format` where it said `invalid_string`. An enum mismatch still reads
  `Invalid enum value. Expected 'a' | 'b'`. A value in a union, such as `http`, a trigger or a
  `references-default` target, reports the issue of the option it fits under that issue's full path
  (`http.port: Invalid input: expected int, received number`, `targets.page.content: invalid_type`):
  an option whose literal or enum differs at a key the value shares with another option, or that
  calls a key unrecognized that another option declares, does not fit, and the option declaring
  most of the value's keys wins. A value that fits no option, or two equally (a trigger with both
  `event` and `cron`), reports `Invalid input` at the union's path.

  Upgrade rule: none, by hand
- `images-default`: the `VALIDATION` error of `images.register` for an invalid size carries zod 4's
  message after `images: <path>: `: a width below 16 reads `Too small: expected number to be >=16`
  (was `Number must be greater than or equal to 16`), a missing name `Invalid input: expected
  string, received undefined` (was `Required`), a name that is not a slug `Invalid string: must
  match pattern /^[a-z][a-z0-9-]*$/` (was `Invalid`) and an unknown `fit` or `format` `Invalid
  option: expected one of "inside"|"cover"` (was `Invalid enum value. Expected 'inside' | 'cover',
  received 'fill'`).

  Upgrade rule: `responses/thrown-error-text`
- `delivery-static`: **`delivery.exportLlms` is gone.** A pipeline that still names it fails at boot
  as an unknown step. Index files are never written inside a request any more: put
  `delivery.requestIndexes` where `delivery.exportLlms` was, and with `dependencies.render: "events"`
  subscribe `delivery.exportIndexes` (sitemap.xml, robots.txt, llms.txt) to `delivery.indexesStale`
  and `delivery.exportLlmsFull` (llms-full.txt) to `delivery.llmsStale`. A response that carried
  `llms` from the old step no longer has it. `kestrel upgrade`'s `delivery/export-llms` renames the
  step, to `delivery.exportLlmsFull` in a pipeline on `delivery.llmsStale` and to
  `delivery.requestIndexes` everywhere else, and `delivery/index-triggers` adds the `refreshIndexes`
  and `refreshLlms` jobs that `"events"` needs.

  Upgrade rule: `delivery/export-llms`, `delivery/index-triggers`
- `delivery-static`: **`llms.siteUrl` moved to a top-level `siteUrl`**, which llms.txt, sitemap.xml and
  robots.txt share. `llms.siteUrl` fails at boot; `kestrel upgrade`'s `delivery/site-url` moves it.
  `siteUrl` must be an absolute `http` or `https` URL without credentials, query or fragment; it is
  normalized (host lower-cased, default port dropped, trailing slashes stripped) and keeps a base path.
  The fix also moves a value read from an environment variable that is unset where the check runs.

  Upgrade rule: `delivery/site-url`
- `delivery-static`: **writes and owns `<prefix>robots.txt` and, with a `siteUrl`,
  `<prefix>sitemap.xml`** (`sitemap` defaults to `true`), overwriting a file of either name found
  there, and removing a `<prefix>sitemap.xml` while no page is listed (every page `noindex`, or
  nothing published). Both appear at the first `delivery.requestIndexes` or `delivery.resumeStale`
  run, not at boot by themselves. Without `robots.policy`, robots.txt is `Disallow: /` unless
  `NODE_ENV` is `production`, which Kestrel never sets itself; boot warns, and `kestrel upgrade`'s
  `delivery/robots-policy` reports it without changing the config. `robots: false` keeps a
  robots.txt of the site's own. With `sitemap: false` or without `siteUrl` only a sitemap.xml that
  still holds what an earlier export wrote is removed. `<prefix>llms.txt` is written on every export, whether or not a
  pipeline asked for llms files before, and overwrites a file of the site's own; without
  `llms.full`, only an llms-full.txt that still holds what an export of this version wrote is removed.

  Upgrade rule: `delivery/robots-policy`
- `delivery-static`: **deletes orphaned page files once after the upgrade.** On a database that held
  status rows when 6.0 first started, `delivery.resumeStale` (so only with the `*/5` recovery cron)
  removes every `index.<ext>` file under `prefix`, with the extension of a configured format, at a
  path no status row has and outside `reservedPaths`, logging each key (see upgrading.md,
  "delivery-orphan-removal"). The root page stays. It runs once per database and waits for the build
  check of the process; a restore that `delivery.checkBuild` learns of through `_databaseRestoredAt`
  records it as done. It never runs on a new or empty database or with a `prefix` that does not end in
  `/`. Paths at and below a directory under `prefix` that holds a robots.txt, sitemap.xml or llms.txt
  are taken for another site and left alone; any other site below `prefix` and hand-placed index
  files that no page owns need their path in `reservedPaths`.

  Upgrade rule: none, by hand
- **A slug belongs to its locale; a translation without a slug of its own is never served.** `site@1`
  finds a locale only by its own slug there: `site.resolve`, `pathOf`, `resolveLinks`, `_paths`,
  `site.attachPaths`, the moves `site.pathsMoved` reports (and so the automatic redirects built from
  them) and `delivery-static`'s export no longer use the default locale's slug for a locale that has
  none, whether the default locale is published or not, in routed and unrouted mode; such a locale
  answers 404 and a link to it is broken. `/en/<default slug>` no longer finds a translation that has
  a slug of its own either. In routed mode `site.indexPath` refuses a save (`VALIDATION` on the slug
  field) that leaves the written locale published, translated and without a slug of its own; the
  written locale is `params.locale`, else `payload.locale`, else the default locale, so a pipeline
  writing a translation passes its locale that way. Every path segment comes from a slug of the path's
  own locale: a page without a slug in a locale gives nothing below it a path there, publishing a
  document below such a page is refused (`VALIDATION` on the parent field, the slug field for a mounted
  document, naming the page), and so are clearing a page's slug, removing its translation or moving a
  mounted collection while documents below are published in that locale (naming them). The shared
  `site@1` suite tests it, and `pathOf` answers `null` for a document whose slug came from another
  locale. `kestrel upgrade data` reports stored translations that are published without a slug of
  their own, and published documents below a page without a slug in their locale
  (`data/translation-slug`, an error).

  Upgrade rule: `data/translation-slug`
- One command, `kestrel`, from the new package `@michaelthielemann/kestrel-cli`, replaces the three
  binaries. `@michaelthielemann/kestrel` no longer ships the `kestrel` binary: add
  `@michaelthielemann/kestrel-cli` at the same version, in `dependencies` for a backend project,
  since its `kestrel` starts the production server. `kestrel` alone still starts the project in the
  current directory, with the same log lines and exit codes; any argument after `start` is an error.
  `kestrel upgrade`'s `deps/kestrel-range` adds the dependency (to `devDependencies` when a host
  package's plugin loads the project) and moves it out of the wrong block.

  Upgrade rule: `deps/kestrel-range`
- `kestrel-openapi` is gone; run `kestrel openapi` with the same options, plus `--root`,
  `--run-setup` and `--no-plugins`. It refuses an unknown option (exit 2), and it boots the project
  in a sandboxed scratch copy: storage modules write into the copy, and a module the sandbox does not
  know stops it (exit 2, naming the module) unless `--run-setup <use>` names it, so it no longer
  opens the project's own database or files. `@michaelthielemann/kestrel-openapi` is a library only.
  `kestrel upgrade`'s new `scripts/kestrel-binaries` rewrites the command in `package.json` scripts
  and warns about it in other project files, including a flag the command now refuses.

  Upgrade rule: `scripts/kestrel-binaries`
- `kestrel-upgrade` is gone; run `kestrel upgrade check|fix|data` with unchanged options, and from a
  5.x project `npx -y @michaelthielemann/kestrel-cli@6 upgrade …` (or `pnpm dlx`). The package
  ships the program under a second name, `kestrel-cli`, which is what both run.
  `@michaelthielemann/kestrel-upgrade` is a library only; `scripts/kestrel-binaries` rewrites the old
  command, including the `pnpm dlx`/`npx` form.

  Upgrade rule: `scripts/kestrel-binaries`
- `scripts/kestrel-binaries` reports every command that runs the unscoped name `kestrel`,
  `kestrel-cli`, `kestrel-openapi` or `kestrel-upgrade` through a runner that installs a missing
  package on the fly (`npx`/`pnpx` and `npm exec`/`npm x` without `--no`, `pnpm dlx`, `yarn dlx`, `bunx`,
  with any flags, or through `-p`/`--package`) as an error,
  in `package.json` scripts, other project files and Markdown: those names belong to unrelated
  registry packages. In a script it drops the runner (`npx kestrel check` becomes `kestrel check`);
  elsewhere it names `pnpm exec kestrel …`, `npm exec --no -- kestrel …` or
  `npx -y @michaelthielemann/kestrel-cli@6 …`.

  Upgrade rule: `scripts/kestrel-binaries`
- A host package registers its upgrade plugin through a `kestrel` field in its own `package.json`
  (`plugin`, `pluginApi`, `engine`) instead of shipping its own binary; the load-failure hint that
  pointed at such a binary is removed. A direct dependency that depends on
  `@michaelthielemann/kestrel-upgrade` without that field, or whose `engine`/`pluginApi` do not match
  the running CLI, is reported as `deps/host-outdated` (an error): its plugin is never run, and
  `fix --write` and `data` refuse to run (exit 2) until its matching release is installed. A
  malformed field is `deps/host-refused`: it stops the kestrel commands with exit 2, and the engine
  refuses `fix --write` and `data` for it too. `--no-plugins` loads no plugin but keeps both guards.
  `PLUGIN_API_VERSION` is `6`; the new `PLUGIN_API_MIN` (`4`) is the lowest `pluginApi` the engine
  runs. Plugin API `5` adds the optional `UpgradePlugin.dataFindings` hook, through which a host
  package reports what only its stored data can show in `kestrel upgrade data`. Plugin API `6` adds
  the optional `UpgradePlugin.ops` hook and its `OpsFacts` type: the readiness path, environment
  mapping for the blob store and the database file, secret variable names, migration switches and the
  ids of the release's content migrations the operations tooling needs; the upgrade commands do not
  call it. A plugin that declares `pluginApi` `5`
  keeps running.

  Upgrade rule: `deps/host-outdated`, `deps/host-refused`

- The pipeline grammar gains an atomic group: `steps` accepts `{ atomic: [...] }` next to a plain
  step name, and the runner wraps such a group in one all-or-nothing scope it obtains from a
  module hook. `PipelineDefinition["steps"]` is now `readonly PipelineEntry[]`, not
  `readonly string[]`; code that reads, filters or maps a pipeline's steps as plain strings must
  flatten first with the exported `pipelineSteps()`, or narrow a single entry with the exported
  `isAtomicGroup()`. `ResolvedStep` and
  `PipelineStepManifest` gain an optional `atomic` ordinal; `ModuleManifest` gains a required
  `atomicScope` boolean, so a hand-built manifest must add it.
  - `ModuleDefinition` (and `ModuleInput`) gain an optional `atomicScope(instance, info, body)`
    hook, published as `AtomicScope` from the new `@michaelthielemann/kestrel/atomic` export path.
    At most one loaded module may declare it; a pipeline with a group and no provider, or two
    providers, fails to boot naming the pipeline or the two modules.
  - `StepDescription` gains an optional `atomicSafe` boolean, default `false`. A step inside a
    group whose `describe()` does not declare `atomicSafe: true` fails boot, naming the pipeline
    and the step. `atomicSafe` means the step writes only through the scoped `persistence@1` and
    has no effect outside it; it says nothing about how long the step runs. A group holds the
    store's write lock for its whole duration.
  - `persistence/sqlite` implements the scope: one `BEGIN IMMEDIATE` … `COMMIT`/`ROLLBACK` per
    group, serialized by a FIFO mutex so a concurrent read never observes an uncommitted row.
    `createMany` now uses `BEGIN IMMEDIATE` and joins an outer scope instead of opening its own;
    outside a group, a `COMMIT` that fails with an error SQLite reports rolls back and answers
    `Err(TRANSIENT)`.
    Two new config keys, `acquireTimeoutMs` and `scopeTimeoutMs`. `scopeTimeoutMs` defaults to
    `5000`; `acquireTimeoutMs` defaults to `busyTimeoutMs + 10000`. An explicit `acquireTimeoutMs`
    that does not exceed `busyTimeoutMs` is rejected at setup, naming the key. `acquireTimeoutMs`
    bounds every wait for the connection: a `persistence@1` call still waiting when it runs out
    answers `Err(TRANSIENT)` and a group a failed `begin`, and neither runs afterwards. Both budgets
    are timers enforced when the event loop gets a turn, so synchronous SQLite work delays them,
    and neither covers SQLite's own busy wait on a lock another connection holds, which
    `busyTimeoutMs` bounds. An `acquireTimeoutMs` at or below `scopeTimeoutMs + busyTimeoutMs`
    boots and logs a warning at setup. A persistence call
    made after its own atomic scope rolled back or timed out **throws** instead of writing (only
    reachable from work a step did not await); a call made after the scope committed writes
    normally, with a warning logged.
  - These steps declare `atomicSafe: true`: every step of `content-default` and
    `revisions-default`; every step of `events-queue` except `events.relay`; every step of
    `references-default` except `references.guardAll`, `references.scan` and `references.rebuild`;
    every step of `links-default` except `links.check` and `links.rebuild`; `delivery-static`'s
    `delivery.readStatus`; and `authn-multi`'s `authn.verifyUser` and `authn.deleteUser`. Each of
    them writes only through `persistence@1`, some over a whole collection (`events.purgeDone`,
    `references.report`, `revisions.prune`). Every other shipped step keeps the default `false`.
  - `fakePersistence` (the contracts package's testing fake) gains the same `scope`/`failScope`/
    `scopeTimeoutMs`/`acquireTimeoutMs` surface, so a module test can exercise a grouped pipeline
    without SQLite, including its own FIFO queue, the same acquire budget for every call and scope
    (`Err(TRANSIENT)` or a failed `begin` once it runs out, never running afterwards) and the two
    terminal states of a closed scope. Both run the shared `atomicScopeTests` suite
    (`@michaelthielemann/kestrel-contracts/atomic.contract.test`), whose fixture names the store's
    `acquireTimeoutMs`. **`FakePersistence` gains four new required members**: anyone who built a
    hand-written implementation of that interface's type (rather than using `createFakePersistence`)
    must add them. The core's `testing/runPipeline.ts` test helper gains a typed `atomicScope`
    option with no default.
  - `insights.readManifest`'s output schema follows the two new manifest fields.

  Upgrade rule: `types/breaking-signatures`
- Event delivery is a separate module from the `events@1` bus. `events-inmemory` now provides
  `events@1` and nothing else — no `events.emit` step, no event trigger hook. Configure exactly one
  delivery module next to it: `events-direct` (new, inline — subscribes event-trigger pipelines to
  the bus and runs them within the emitting request) or `events-queue` (outbox — see below). An
  instance without a delivery module fails to boot as soon as a pipeline has an event trigger
  (`event triggers need a module that provides an event trigger hook`) or uses `events.emit`
  (`unknown step "events.emit"`); two delivery modules fail to boot with `step "events.emit" is
  already registered by <module>`.

  Upgrade rule: `modules/event-delivery`
- `events-direct`'s `events.emit` no longer swallows a subscribed handler's rejection: it answers
  500 `INTERNAL` with the aggregated failure as `cause` instead of logging and ignoring it. This
  only affects a programmatic `events.on` handler that throws; a pipeline handler never throws.

  Upgrade rule: `runtime/bus-handler-throws`
- `events-queue` no longer provides `events@1` and now requires it (`persistence@1` + `events@1`);
  it keeps its own `events.emit` (writes one row per subscribed pipeline, never touches the bus),
  the worker and the admin steps. It subscribes on the bus, at `setup()`, to every event name a
  configured pipeline trigger names, so an event raised through `events@1` by a module (for example
  `migrations.applied`) is still queued and a failed insert still rejects that `emit`.

  Upgrade rule: `modules/event-bus`, `runtime/bus-subscriber-queue`
- `events-queue`'s dead-letter and retry are per pipeline: one row per `(event, pipeline)`, so a
  failing pipeline's retries no longer re-run the other pipelines subscribed to the same event.
  `events.listDead` items gain a required `pipeline` field (`""` for a row stored before this
  change); queue counters grow accordingly, since they now count `(event, pipeline)` rows. **No
  ordering is guaranteed between the pipelines subscribed to one event.** Rows stored before this
  change (or written while the delivery table did not exist yet) carry no pipeline; the worker fans
  them out to every currently subscribed pipeline at the start of its first tick after upgrading.

  Upgrade rule: `data/queue-unfanned`, `data/queue-dead-unassigned`, `responses/breaking-step-shapes`
- Every event a pipeline receives now carries `eventId` (a fresh UUID unless the emitter supplied
  one), `event` and `at` — additive to the payload, not a contract change — including events raised
  through `events@1` by a module. `eventId` is the documented dedup key for at-least-once delivery.
  A consumer step that validates the event payload against a schema with
  `additionalProperties: false` must allow these three fields, or validation now rejects an event
  it accepted before.

  Upgrade rule: `steps/closed-event-input`
- `core`: `Deps` (the argument to a module's `setup()`) gains a required `eventTriggers` property,
  the configured event triggers in configuration order. `Kestrel["contracts"]` is now typed
  `ContractLookup & { names(): string[] }` instead of `Deps & { names(): string[] }`; a reader of
  `kestrel.contracts` is unaffected, a consumer constructing a `Deps` by hand must add the field.

  Upgrade rule: `types/breaking-signatures`
- `core`: `sortModules` adds a soft ordering edge from a module declaring `emits` to the module
  providing the event trigger hook, unless that module already depends on it, so an event a module
  raises during its own `setup()` can already be delivered once the instance starts. This changes
  the setup order only for such a module; every other module keeps the order the config lists.
  **`emits` is load-bearing for this edge**: a module that raises an event through `events@1` during
  its own `setup()` and does not declare that event in `emits` may be set up before the delivery
  module exists, and with `events-queue` that event is then lost — there is nobody subscribed yet to
  catch it.

  Upgrade rule: none, by hand
- Rolling back to the previous major with `events-queue` configured requires a drained queue first
  (`pending` and `running` at zero, visible through `events.readQueueStatus`): a fanned-out row is
  one row per pipeline where the previous major expects one row per event, and its worker would
  otherwise run every registered handler for each row it claims.

  Upgrade rule: none, by hand
- `core`: `Introspection` (the read-only view a module's `attach(instance, kestrel)` receives)
  gains a required `health()` method next to `describe()` and `observe()`. A hand-built
  `Introspection` value, such as a test double, must add it.

  Upgrade rule: `types/breaking-signatures`
- `sortModules` applies `defineModule`'s `before: readonly Contract<unknown>[]` as a real ordering
  edge: a module declaring `before: [C]` is now set up before the provider of `C`, regardless of
  where either module sits in `kestrel.config.modules`. A module whose target's provider depends on
  it, directly or transitively — including a module that both `requires` and declares `before` on
  the same contract — fails the boot as a dependency cycle naming the path, since "set up before
  the thing I need" cannot be satisfied. The `BootWarning` member `module-order` is removed: a
  hand-written `modules` list that this reordering silently fixed no longer produces a warning,
  since there is no longer anything to warn about.

  Upgrade rule: `boot/dependency-cycle`
- `content-default`: a content field name may no longer start with `_`, on every path and under no
  feature condition. Boot fails naming the type and the field. That namespace is reserved for
  members the system adds to a document (`_locale`, `_links`, `_translations`, and any future one), and
  closes a collision that nothing previously guarded.

  Upgrade rule: `model/underscore-field`, `data/underscore-field-stored`
- `delivery-static`: `delivery.publish` merges its result into `_delivery` instead of replacing it
  with `{ document, delivery }`, a member of the reserved underscore namespace (the index exports add
  `_indexes` and `_llmsFull` the same way). `delivery.publish` and `delivery.unpublish`
  take the document id from `result.id`/`params.id` or, when neither is present, from an event
  envelope's `payload.id`, so both can run as the first step of a pipeline an event triggers.
  `delivery.publish` answers `VALIDATION` (400) when no id is available; it used to throw, which
  surfaced as `INTERNAL` (500).

  Upgrade rule: `responses/delivery-members`
- Both event delivery modules gain the step `events.relay`, and `EVENT_DELIVERY_STEPS` lists it
  next to `events.emit`. Placed after a pipeline's last `events.emit:`, it reports how that run's
  own events were delivered and adds `_events: { status, pipelines: [{ event, pipeline, status,
  attempts, dead, error }] }` to the result — so a pipeline ending in an emit now has that member
  in its response and its OpenAPI schema. The step is not `atomicSafe`; boot rejects it inside an
  atomic group.
  - `events-direct`: the subscribed pipelines already ran, inline, during `events.emit`; the relay
    only reports the outcome (`attempts` is always `1`, `dead` is always `true` on an error, since
    nothing here retries). Recorded outcomes older than 60 seconds are dropped on the next emit,
    with one `warn` naming the count.
  - `events-queue`: the relay **delivers** the run's own rows inside the request, through the same
    `attempts`/backoff/dead-letter machinery the worker uses. A new config key `relayMs` (default
    5000, `0` disables the relay) bounds how long it may spend; a row it does not reach stays
    `pending` for the worker. `events_queue` rows gain a `runId` column, filled from the event
    envelope, and a row belonging to a run is written with `availableAt = createdAt + relayMs`
    instead of being immediately due, so the worker takes it only once no relay claimed it in time.
    `events.listDead` items gain a required `runId` field (`""` for a row that names none).
  - Both relays require `ctx.result` to be an object or `undefined`: a result that is already some
    other value (an array, a string, …) is a wiring error and throws, the same way
    `authz.listRoles` treats it.
  - `events-queue` gains a config key, `relayPipelines`: an array of pipeline names, or `"all"`
    (the default, the behaviour above unchanged for every subscribed pipeline). A row whose
    pipeline is left out of the list gets no head start (`availableAt = createdAt`, same as a row
    with no `runId`) and the relay never claims it by id, so it is the worker's from the moment
    the response goes out; `events.relay`'s `_events` report still names it, with a new fourth
    status, `"queued"` (`RelayEntry["status"]` in `@michaelthielemann/kestrel-contracts`), so a
    client can tell delivery is still pending. This is the setting for a pipeline whose delivery
    work must not run inside the emitting request (rendering image variants on upload, writing a
    login audit) while another subscriber of the same event keeps its head start. Naming a
    pipeline the booted manifest does not know, or one no event trigger runs, fails boot at
    `attach()`, naming the module, the pipeline(s) and which of the two it is. `events-direct` has
    no equivalent key: its delivery is inline by nature.

  Upgrade rule: none, by hand
- `core`: `boot()` fails outright, with a `KestrelBootError` naming the pipeline and the step, for
  shapes it previously let through: a step that writes `result` without declaring `output`,
  `extendsOutput`, `extendsItems` or `binary: true`; an object schema inside one of those that
  declares `properties` without a `required` key (the error also names the JSON path); and a
  step's `extendsOutput` or `extendsItems` that cannot fold onto the active output schema.
  `extendsOutput` now merges into every branch of a `oneOf`/`anyOf` instead of silently collapsing
  it to the extension alone, and `extendsItems` merges into the list-shaped branches of a union and
  falls back to a root merge on the others; the error names the step, which of the two keywords it
  used, the reason, and, where relevant, the earlier step that set the active schema. The reason is
  one of: another type, a type array, a schema without a declared type, an `allOf` schema, `type:
  "object"` together with `oneOf`/`anyOf`/`allOf`, a schema with both `oneOf` and `anyOf`, a union
  with a non-object branch (a boolean branch included), an extension that is itself not an object
  schema, or, for `extendsItems` only, no list-shaped branch in the union, or list items that are
  not an object schema (a plain type or a union) at the root or in a union branch. Every one of
  these previously coerced silently instead of failing boot.

  Upgrade rule: `steps/undeclared-output`, `steps/undeclared-required`, `steps/output-fold`
- `core`: `StepDescription` gains `terminalOutput`, the complete shape of `result` when a step ends
  the run with `ctx.done()` — never folded with any other step's `output`, `extendsOutput` or
  `extendsItems`, and never applied to a run that continues past the step. With `validateOutput`
  (always on in `testing/runPipeline`), a step that calls `ctx.done()` without declaring it, or
  whose early result does not match it, fails the run naming the step; a step that declares only
  `terminalOutput` but changes `result` without calling `ctx.done()` fails as well. Boot cannot
  detect a `ctx.done()` call, so a mismatch surfaces only at run time — add `terminalOutput` to
  every step that calls `ctx.done()`, the same schema as `output` when the early result has that
  shape, and declare `writes: ["result?"]` with no `output` for a step that only ever writes
  `result` through `ctx.done()`. Boot fails for `terminalOutput` on a step with no write to
  `result`, and for `terminalOutput` together with a `binary` step in the same pipeline.

  Upgrade rule: `steps/terminal-output`, `steps/ctx-done-terminal-output`
- `redirects-default`: `redirects.lookup`, which declared no `output` at all, now describes its hit
  as `terminalOutput`: `{ redirect: { to, status } }`, with `status` narrowed to
  `301 | 302 | 307 | 308` and the schema closed (`additionalProperties: false`). The 200 of a route
  running it already published the page; it now also documents this redirect shape, combined as
  `anyOf`, and generated types become a union.

  Upgrade rule: `responses/breaking-step-shapes`
- `media-default`: `media.upload`'s 200, `oneOf[item, list]`, is now `anyOf` as well: the continuing
  branch (after `events.relay`) carries the item or list result plus `_events`, and the idempotent
  `ctx.done()` paths — which never reach `events.relay` — carry the item or list result alone.
  `_events` is therefore not on every member of the union; a client narrows with `'_events' in res`,
  the only way TypeScript narrows a union like this, not `res._events`. Responses themselves are
  unchanged.

  Upgrade rule: `responses/breaking-step-shapes`
- `media-default`: the step `media.folderItems`, deprecated since 5.4.0 in favour of
  `media.listFolderItems`, is removed; call `media.listFolderItems` instead.

  Upgrade rule: `steps/removed`
- `revisions-default`: `revisions.reassignAuthor` no longer reads `reassignTo` from the payload or
  the event hand-over itself. It declares `reads: ["verifiedUser"]` and requires a preceding step —
  `authn.verifyUser:reassignTo` or `authn.verifyUser:result.reassignTo` — to verify the target and
  write it there; a pipeline that omits such a step fails to boot naming both steps, instead of
  reassigning to an unverified target at runtime. `examples/minimal`'s `reassignRevisionAuthor` and
  `retryReassignRevisionAuthor` pipelines already run the verify step first.

  Upgrade rule: `pipelines/verified-user`
- `Manifest` gains a required `warnings: BootWarning[]`, the same entries as `kestrel.warnings`, so
  `describe()` and `insights.readManifest` carry the boot warnings. Code that builds a `Manifest` by
  hand adds `warnings: []`.

  Upgrade rule: `types/breaking-signatures`
- `new KestrelBootError(module, reason, code)` now requires a third argument, `code: BootErrorCode`;
  code that constructs a `KestrelBootError` directly (rather than catching one `boot()` throws) adds it.

  Upgrade rule: none, by hand
- `core`: the `./dataflow` export path is gone. `checkDataflowCollecting` was only ever meant for
  `boot()`'s own use; `checkDataflow`, the throwing check pipelines already relied on, remains
  available from the package's main export.

  Upgrade rule: none, by hand
- `core`: `Kestrel.steps` is now typed as the new exported `Steps` interface (`has`, `names`,
  `owner`, `list`, `resolve`) instead of the internal `StepRegistry` class. `register()` and
  `failedToRegister()` are boot-time-only operations with no reader outside `boot()` and are no
  longer part of the public type; code that only read a booted instance's steps is unaffected.
  `RegisteredStep`, already `list()`'s return type, is now exported alongside `Steps`.

  Upgrade rule: none, by hand
- `site-default`'s `site.resolve` and `resolveLinks`, and `delivery-static`'s `delivery.publish` and
  its llms.txt and llms-full.txt exports, no longer fill an empty localized field from the default locale unless the
  default locale's own values pass the request's filter too (e.g. `status=published`); with no such
  default locale the field stays empty instead of showing a draft value — including a linked page's
  slug (`resolveLinks`, so a link no longer points at a path taken from a draft default locale) and a
  page's title/description in `llms.txt`/`llms-full.txt`. `_translations` now lists only the locales
  that pass the filter themselves. A locale that does not pass the filter itself was already never
  replaced by another one, and still isn't. A page that relied on inheriting a field, a link target's
  slug, or an `llms.txt` title/description from a default locale that is only a draft renders with
  that field, link or entry empty after upgrading; publish the default locale, or fill the field
  directly in each locale, to keep it.

  Upgrade rule: none, by hand
- The same rule now also covers `content-default`'s `content.get`/`content.list` steps: whenever a
  step argument carries a fixed filter (e.g. `content.list:pages?status=published`, already what
  every shipped public read pipeline uses), `_translations` on the response is narrowed to the
  locales that pass that filter too. This is automatic wherever a public read pipeline's step
  argument already names the filter (as `content.list:pages?status=published` does); a consumer
  whose collection pipelines apply a public filter some other way (outside the step argument) must
  move it into the step argument for the narrowing to see it. The narrowing applies to every fixed
  filter alike, not only a public one: an editorial step such as
  `content.list:pages?status=draft` now reports `_translations` as "complete and matching that
  filter" too, not just "complete".
  `delivery-static`'s index exports re-check a source locale's own current values instead of trusting
  its `delivery_publish_status` row being `live` (that row can lag one failed or queued publish behind).
  `delivery.publish` removes a locale's previous static output once it can no longer be published at
  all (no slug of its own), instead of leaving the old file live at its old path. A step
  argument may no longer combine a fixed filter with `fallback=true`; boot refuses it, naming the
  step and pointing at `site.resolve` — `fallback` is status-unaware by contract, so a filtered read
  must never use it. Every `site@1` implementation must follow the fallback/`_translations` rule now;
  the shared contract suite (`@michaelthielemann/kestrel-contracts/site.contract.test`) tests it.

  Upgrade rule: none, by hand
- **Every media file has exactly one public URL, and the API returns it.** `media-default` stores an
  original under `<prefix><id>/<name>`. `media.upload`, `media.get`, `media.list` and `media.update`
  return it as `path`, `<publicPath>/<id>/<name>` (new config key `publicPath`, default `"/media"`).
  Renaming or moving an item and renaming a folder change metadata only: no blob moves, and neither
  the key nor `path` changes. `filename` starts out equal to `<name>` and is the display name from then
  on. A name is still unique within its folder; a clash answers 409 with `details.field: "location"`
  (was `"key"`).
  - The declared content type must be exactly one media type — `type/subtype` of RFC 9110 token
    characters, optionally with `;` parameters, and no comma. A list such as
    `image/png; x=1, text/html`, which a browser would read as its last type, or an empty type answers
    415 (`UNSUPPORTED`). What is stored and written to the blob store is the lower-cased
    `type/subtype`, plus the `charset` of a `text/*` type when it is a token, lower-cased
    (`text/plain; charset=utf-8`); no other parameter survives. `allowedTypes`/`deniedTypes` and their
    entries are matched by the `type/subtype` alone, ignoring parameters and case on both sides:
    `image/svg+xml; charset=utf-8` is denied wherever `image/svg+xml` is, and an entry
    `IMAGE/SVG+XML; charset=utf-8` denies `image/svg+xml`. An entry `*/*` now matches every type, like
    `*`; it used to match none, so `deniedTypes: ["*/*"]` refuses every upload.
  - `<name>` is fixed at upload and never changes, except for a demotion to `.bin` (below); its one
    extension comes from the stored type, never from the uploaded name. A listed type — images, PDF, audio, video, plain text, CSV, JSON, office documents
    (DOC, XLS, PPT, RTF, DOCX, XLSX, PPTX, ODT, ODS, ODP) and archives (ZIP, 7Z, RAR, TAR), none of
    which a browser runs as a document — replaces the uploaded extension (`Photo 1.JPG` sent as
    `image/jpeg` is stored as `Photo-1.jpg`). Every other type gets `.bin` and keeps the uploaded
    extension in the stem (`x.html` sent as `image/x-foo` or `text/html` is stored as `x-html.bin`);
    its public copy is stored as `application/octet-stream`, and `media.serve` answers with that type
    too. Every other dot becomes `-`, so a name has exactly one extension.
  - An SVG is published as `image/svg+xml` only when its bytes passed `sanitize.svg`. `media_items`
    gains a `svgSanitized` column (rows without it read as `false`), which `media.upload` sets when its
    pipeline runs `sanitize.svg` before it with no step in between that declares a write to `files`
    — known from the pipelines at attach, never from the request. Any other SVG is stored and served
    like an unlisted type (`logo.svg` becomes `logo-svg.bin`, `application/octet-stream`, on
    `media.serve`, `media.download` and in the public copy), also once `publicCopy` and
    `sanitize.svg` are turned on later, and each write of its public copy logs a warning naming its
    id. A run the booted instance did not start (the `testing/runPipeline` helper) never counts as
    sanitising. With `publicCopy` set and SVG uploads allowed, boot fails unless every pipeline that runs
    `media.upload` runs `sanitize.svg` before it with no such step in between.
  - Every public copy — `media-default`'s upload and `media.syncPublic`, `images-default`'s variants
    and placeholders — and `media.serve`, `media.download` and `images.serve` take the `Content-Type`
    from `publicFormOf` (new, see Added), never from the stored value as it is, and the published name
    is the stored one. A name stored as `.bin` stays `.bin` and is published as
    `application/octet-stream`, also once the list holds its type, so the name and the type always
    agree for a static host that types by extension. Any other name that does not end in the extension
    its type is listed with — an SVG without the `sanitize.svg` record, a row already stored with a
    list or an empty type — is demoted: every `.` turned into `-`, plus `.bin`, published as
    `application/octet-stream`; `path`, `media.serve` and the public copy follow it. The list only
    ever grows.
  - An upload stuck in `uploading` for longer than `uploadStaleAfterMs` — its `ready` update failed, or
    the blob store threw — is released by the next upload of the same name, also without
    `publicCopy`.
  - An upload turns its row `ready` only while the row is still `uploading`. When `media.syncPublic`
    abandoned a stalled upload meanwhile, the upload removes what it wrote and answers `TRANSIENT`
    (503); uploading the file again succeeds.
  - A media item in any output no longer carries `key`, `checksum` or `status`.
  - Anonymous callers read media by id only: `media.list` without `ids`, and `media.listFolders`,
    answer 401 to a caller without an identity. Set `anonymousList: "all"` to allow listing the
    library anonymously.
  - The start-up key migration of `media-default` is removed. Setup refuses media stored by 5.x
    (keys `<prefix><folder>/<filename>`) and `images_variants` and `images_retired` rows without a
    `slot`, naming the storage migration and the command that runs it. `media-default:id-key-layout`
    converts the media offline (`kestrel upgrade migrate --db <file> --blobs-dir <dir>`, or
    `kestrel update`); `images-default:variant-slots` fills in the slots, also at start-up with
    `storageMigrations: "apply"` (see Added). The refusal is no dry run: before it, setup adds this
    release's columns and tables of the module and the table `kestrel_storage_versions` to the
    database.
  - New step `media.serve` answers a file at its public URL (`params.id`, `params.name`), cacheable
    for a year as `immutable`; any other name is 404. `media.download` answers with the same type as
    `media.serve` (see above), so an unlisted type is a download there too.
  - `media.remove` and `media.removeFolder` delete the copy and the blob first and the row last, then
    sweep the item's files once more. A failed blob delete now fails the step with the blob store's
    error; it used to be logged. `media.removeFolder`'s result gains `ids`. Run `images.remove` /
    `images.removeMany` after them, not before.

  Upgrade rule: `data/media-layout`, `modules/media-public-path`, `responses/breaking-step-shapes`
- **Image variants have their URL before an image can be used.** New step `images.plan` decides each
  size's format, extension, width and height from the original and makes every variant path answer
  with the original's bytes and type until the rendered variant replaces them at the same path. With
  a queue-style delivery module, placing and rendering are separate jobs connected by the new event
  `images.planned`, so an item never waits for a render to become usable; with inline event delivery,
  `images.generate` renders straight into the paths and a size it could not render is placed and
  rendered by `images-default`'s background loop right after the request. `images.attach` adds `available` per
  item: `false` while an image still lacks a variant path, and such an item lists no variant; an
  output never names a path without a file. Variant rows gain the state `planned` (never in an
  output); an attached variant carries its final `width`/`height` and `path` in every state. A variant
  that fails keeps answering with the original instead of 404; an image that cannot be decoded gets
  its variant paths the same way, and its rows turn `failed` only once those paths exist. A size
  whose format changes, and a pruned size, keep their old path answering with the original's bytes
  until the item is deleted (new collection `images_retired`); a format change moves the size's own
  row to the new path, so an item never has two rows for one size. `original`-format sizes render
  as JPEG for types other than JPEG, PNG, WebP and AVIF; every render has exactly the planned
  dimensions, and `cover` keeps the declared aspect without enlarging. `images.serve` answers a
  size's current file and every file a format change or a prune retired, and 404 for any other file;
  until a render is at the path, and after a render failed for good, it answers with the original's
  bytes and type (header `x-kestrel-variant: original`) instead of 404. Variants are generated for
  `ready` media items only. `publicPath` must be `/` followed by path segments, without a trailing
  `/`.
  - `images_variants` gains a unique `slot` (`<mediaId>/<size>`) and `images_retired` a unique `slot`
    (`<mediaId>/<file>`): the store keeps at most one row per item and size, so two planners of one
    item at once create one set of rows.
  - `retryFailed`'s return type `RetriedFailures` is renamed `RetiredFailures`. `Images.failure()` and
    its `VariantFailure` return type are removed; a variant's failure is visible on its own row
    (`state: "failed"`) instead of a separate lookup.
  - A plan or a render re-reads its media item after writing; when the item was deleted meanwhile —
    in this process or another — it removes what it wrote. `images.remove` waits for a plan or a
    render of the same item already running in this process.
  - A missing original is a data problem: `images.plan` and `images.generate` answer `INTERNAL` (500)
    for it instead of `TRANSIENT`, unless the item was deleted meanwhile. The repair pass in
    `images.resume` and the sync job log an item they cannot place or render and go on with the next
    one; `images.resume` resumes a stalled sync job either way. The repair pass reads only media items
    created in the last 24 hours.
  - A failed write of a rendered variant, private or public, counts an attempt like a failed render,
    so a size whose copy cannot be written gives up after `maxAttempts` instead of being retried for
    good.
  - Whether an item gets variants, and the format of an `original` size, are decided by the media type
    without parameters, ignoring case: `image/svg+xml; charset=utf-8` gets no variants, and neither
    does any other XML image type (`image/foo+xml`), which a browser would open as a document.
  - A sync job that cannot start after a size-set change is logged instead of being dropped.
  - `images.remove` stops a render of the same item in this process after the size it is rendering,
    instead of waiting for every size.
  - `images-default` raises its own event `images.variantsChanged` (`{ id: null, ids, identity: null,
    params: {} }`) through `events@1` for items it made available, after `images.prune`, and for items
    whose variants changed because a size was added or its spec changed. It declares the event in
    `emits` and uses `events@1` optionally. It never raises `media.updated`, which stays the fact of a
    pipeline that edits a medium: a pipeline that re-renders what shows media subscribes to both, as
    `mediaDependents` does in `examples/minimal`.
  - When a size is added or a size's spec changes (via `images.register` or at start), `images-default`
    notices and its background sync places the new or changed variants of every existing image.

  Upgrade rule: `pipelines/images-plan`
- **Public copies.** `media-default` and `images-default` gain an optional `publicCopy: { prefix }`.
  With it, each module keeps a copy of every ready original and every variant path at
  `<prefix><publicPath without the leading "/">/<id>/<name>` and `…/<id>/variants/<size>.<ext>`. The
  copy is written by the step that makes the file visible — upload, variant planning and rendering
  including the background sync job and retries — and removed when the item is deleted. A failed copy
  fails that step like a failed blob write. New steps `media.syncPublic` and `images.syncPublic`
  reconcile the copies with the stored items and add `_publicMedia` / `_publicVariants` to the result;
  `media.syncPublic` also treats an upload stuck longer than the new `uploadStaleAfterMs` (default 15
  minutes) as failed, and `images.syncPublic` plans missing variants and starts a sync job that
  renders unrendered ones. Both syncs page through their rows by id, so rows deleted or added during
  a run never make them skip another, and `images.syncPublic` also reads a file's owner again right
  before it removes the file, so a concurrent upload, plan or delete never costs a live item its copy.
  Setup fails when the copy location overlaps the module's own `prefix`; boot fails
  when `publicCopy` is set and no pipeline runs the module's serve step, or when a pipeline runs a
  `syncPublic` step without `publicCopy`.

  Upgrade rule: `pipelines/media-serve`, `pipelines/media-repair`
- `StepDescription` gains an optional `anonymous: "required"`: the step's output is also published
  without an access check, so every pipeline running it must let an anonymous caller through. With
  `publicCopy`, `media.serve` and `images.serve` declare it. `authz-roles` checks it when attached and
  fails boot, naming the pipeline, the step and the permission anonymous callers lack, the step
  that requires a signed-in caller, or the missing `authz.require` step: such a pipeline without any
  `authz.require` fails boot as well. Another `authz@1` provider has to make the same check itself.
  `insights.readManifest`'s output schema follows the new field.

  Upgrade rule: `pipelines/media-serve`
- A binary step result may now set its own `cache-control`; without one, or with an empty one,
  responses stay `no-store`.
  `media.serve` uses it to mark an original `immutable`; `images.serve` keeps `no-store`, because a
  variant path changes content when its render replaces the original's bytes.

  Upgrade rule: `responses/binary-cache-control`
- **`delivery-static` no longer handles media.** The `media` option is removed — a config that still
  sets it fails validation — and with it the rewriting of media URLs in rendered output, the copying
  of media into the output prefix and the reads of `media_items` and `images_variants`. Rendered
  output is stored byte for byte. `rewriteMedia`, `MediaMatch`, `MediaConfig` and
  `contentTypeByExtension` are no longer exported from `./impl`. Pages reach media through the URLs the
  API returned; set `publicCopy` on the media modules instead. New option `reservedPaths`: a page, or a
  renderer asset, whose path equals or lies under one of them is not written, and the page's status is
  `error`. Every asset is checked before the page is written, so such a publish leaves the live page
  as it was.

  Upgrade rule: `modules/delivery-media`, `data/site-media-leftovers`
- `blobstore-filesystem` replaces a file atomically (a temporary file in the same directory, then a
  rename), so a reader never sees a partly written file. Keys ending in `.kestrel-tmp` are rejected.
  The temporary name has a fixed length, so a key's last segment may still use the file system's
  whole name limit.

  Upgrade rule: `data/blobstore-tmp-suffix`, `data/blobstore-scan-incomplete`
- **`authz-roles`: what anonymous callers may do, every signed-in caller may do too.** `can`, and with
  it `authz.require` and `authz.describePipelineAccess`, grants a permission to a signed-in caller when
  its roles grant it or when `anonymous` grants it. A signed-in user whose roles lack `media.read` was
  refused (403) a medium that an anonymous visitor could read; it is now served. A deployment that
  relied on signed-in users being refused something anonymous callers may do must remove that
  permission from `anonymous`. `authn-multi`'s last-admin guard asks the same `can`, so granting its
  `adminPermission` to `anonymous` makes every user an administrator.

  Upgrade rule: `runtime/authz-anonymous-floor`
- `images-default` requires `media@1` and reads media only through it. A config with
  `images-default` and no `media@1` provider fails boot (`missing-provider`); its `media` option
  (`media.collection`) is removed, so a config that still sets it fails boot; `createImages` takes
  `deps.media`. The module's setup hands `createImages` only a persistence handle limited by
  `ownedPersistence` to the collections it stores, exported as `COLLECTIONS` (`images_sizes`,
  `images_variants`, `images_jobs`, `images_retired`, `images_hidden`, `images_framing` and
  `images_items`), which throws a wiring error for any other collection; `createImages` uses the
  handle it is given as it is.
  - `images.generate` and `images.retryFailed` answer 404 for an item that is not ready (an upload in
    flight, a failed upload, an item being deleted); they answered 200 with no variants.
  - The sync job's `total`, `done` and `failed` count the ready items that get variants, not every
    media item, and its cursor is the provider's.
  - Which items get variants is one rule, `ELIGIBLE` (`image/*` without `image/gif` and
    `image/*+xml`), used both by the module and for the provider's `scan` and `count`, so the size-set
    check at start begins a sync only for a real shortfall. A type that is not exactly one media type
    no longer gets variants.
  - A placeholder, a retired path and `images.serve`'s fallback carry the `publishedType` the provider
    reports for the original. `images.export:<dir>` skips variants of an item that is not ready. A
    ready item whose provider lost its bytes fails a plan or render with
    `images: the stored bytes of media/<id> are missing`, naming no storage key; an item whose delete
    began while it was planned or rendered ends that work quietly instead of failing `INTERNAL`.

  Upgrade rule: `modules/images-media-option`
- `contracts`: the package exports its contracts, helpers, testing fakes and the shared contract
  suites, each suite listed by name (`@michaelthielemann/kestrel-contracts/<name>.contract.test`), and
  nothing else. Its own unit tests are neither built nor published; any other `*.test` subpath answers
  `ERR_PACKAGE_PATH_NOT_EXPORTED`.

  Upgrade rule: none, by hand
- `http.healthPath` answers from `kestrel.health()`: the body is `{ ok, restartRequired }`, and the
  status is 503 while a module reports `restartRequired: true`, 200 otherwise (also while `ok` is
  false). `uptimeSeconds` is gone from the body. A probe that expected `{ ok: true }` on every 200,
  or 200 on every request, reads the new body and status.

  Upgrade rule: none, by hand
- **Field grants in `authz-roles`.** `anonymousFields` (resource → field paths) and `fields` (role →
  resource → field paths) say which fields of an answer a caller keeps; the new step
  `authz.fields:<resource>?shape=<item|list|array|file>`, last in a pipeline, cuts the answer to them.
  A caller without an identity, or with one that holds no configured role, keeps its resource's
  `anonymousFields` (403 where there is none); any other signed-in caller keeps everything unless every
  one of its roles has a grant for the resource, and then the union of those grants and the anonymous
  one. Boot fails when a pipeline anonymous callers reach over HTTP does not end with the step, when
  `anonymousFields` grants nothing for its resource, when the pipeline's declared output does not fit
  the shape or `?shape=item` cuts a `{ items, total }` answer as one object, when a grant names a
  field no pipeline of that resource declares or a resource no
  pipeline cuts, or when the pipeline can end earlier with an answer the anonymous grant or a role's
  grant does not cover. Add the step and the grants to every pipeline your anonymous
  callers read; `examples/minimal` shows the lists, and `kestrel-upgrade`'s `pipelines/field-step`
  proposes them. An anonymous caller of the example receives no `createdAt` or `updatedAt`, and no
  media item's `folder`, `available`, `variantCounts` or variant `bytes` and `state`.

  Upgrade rule: `pipelines/field-step`, `authz/field-grant-unknown`, `responses/anonymous-fields`
- A step that throws answers `"<pipeline>/<step>: unexpected <ErrorName>"` as its `error`, for every
  caller, instead of its message; the message and the stack are in the log under the answer's `runId`.
  A failure a step returns with `ctx.fail` keeps its message. `testing/runPipeline` called without a
  `logger` answers `"<pipeline>/<step>: <message>"`, so a failing module test still names the cause;
  with a `logger`, the message is in its log. The log entry of a thrown step carries `message` next to
  `stack`.

  Upgrade rule: `responses/thrown-error-text`
- A step that ends the run with `ctx.done()` without declaring `terminalOutput` fails the run with
  `INTERNAL` in every mode, not only under `validateOutput`, and never answers the early result.

  Upgrade rule: `steps/ctx-done-terminal-output`, `steps/terminal-output`
- OpenAPI: the 200 of an operation ending with a narrowing step is `anyOf`
  `#/components/schemas/<operationId>` and one `#/components/schemas/<operationId>.<label>` per
  audience (`.anonymous`, `.role.<name>`); types generated from the 200 become a union — use the
  components.

  Upgrade rule: none, by hand
- The boot error for a step writing `result` without a declaration names `narrows` among the
  keywords that declare it.

  Upgrade rule: none, by hand
- `redirects-default` requires `persistence@1`; a config loading it without a persistence provider
  fails to boot, naming the contract. It stores `redirects_auto_paths` and `redirects_auto_targets`.
  `Redirects.validate` returns a `Promise<Result>`, and `createRedirects` is async and takes `db`.

  Upgrade rule: `redirects/requires-persistence`
- `redirects-default`: a rule's `from` holds at most 8 wildcards and 512 characters, and a list at most
  1000 rules; saving more fails with `VALIDATION`, and on publish a stored rule over a limit is skipped
  and logged.
  `redirects.lookup` matches `from` in linear time instead of through the regex, with the same
  captures; a request path longer than 2048 characters matches no rule. Every entry of
  `redirects.json` and `redirects.render` carries `from` (the canonical wildcard path) next to
  `pattern`; a field grant for `redirectRules` names `from` to pass it on. The njs example matches
  `from` with the same algorithm.

  Upgrade rule: none, by hand
- `links-default` resolves a URL's hostname before a check and requests it only when every address is
  globally reachable, connecting to the checked address; redirects are followed by hand, at most 5
  hops, each checked the same way (`private address`, `too many redirects`). Hostnames are compared
  without trailing dots, and the blocked ranges cover the IANA special-purpose ranges, including
  shared, benchmarking, multicast and broadcast addresses and IPv4 addresses inside IPv4-mapped,
  NAT64 and 6to4 IPv6 addresses. `Fetcher` receives `redirect: "manual"` and the checked
  `addresses` (the connection falls back from one to the next) and returns `headers` for `Location`; the default is `httpFetcher` (`node:http`/`node:https`)
  instead of the global `fetch`. `createLinksDefault` takes an optional `Resolver` after `now`.

  Upgrade rule: none, by hand
- `links-default` stores at most `maxLinksPerDocument` links per document (default 1000) and marks a
  document with more by one report row carrying `LINK_LIMIT_ERROR`; extraction stops scanning at the
  limit and leaves out URLs longer than 2048 characters (`MAX_URL_LENGTH`). `links.check` works in batches of 100 rows, yields to the event loop between them, writes
  results by row, and ends after `checkBudgetSeconds` (default 3600), leaving the rest due for the
  next run; `urls` counts the URLs handled in the run. `Config` has both new fields.

  Upgrade rule: none, by hand
- `media-default` treats an upload declared as an image type or PDF as the type its leading bytes
  identify when they differ: SVG or HTML markup sent as `image/png` meets `deniedTypes`, and PNG bytes
  sent as `image/jpeg` are stored as `image/png` with a `.png` name. `sanitize.svg` also sanitizes SVG
  markup declared as another image type. `images-default` hands an original to sharp only when its
  bytes are its stored type, passes `renderTimeoutMs` to sharp's own time limit (`Renderer` takes an
  optional `RenderOptions`), and renders no further size of an item in a run after a timeout.
  `helpers/mediaType` adds `sniffMediaType`, `verifiedMediaType` and `contentMatchesMediaType`. An AVIF
  file whose major brand is `mif1` counts as AVIF.

  Upgrade rule: none, by hand
- `@michaelthielemann/kestrel-contracts`'s runtime helpers moved under
  `@michaelthielemann/kestrel-contracts/helpers/*`, no re-export left at the old path:
  `content-locale` → `helpers/content-locale`, `content-schema` → `helpers/content-schema`,
  `mediaType` → `helpers/mediaType`, `persistence.owned` → `helpers/persistence.owned`, `steps` →
  `helpers/steps`. Four old paths split between frozen surface (unchanged) and a helper (moved):
  `events.envelope`'s `eventEnvelope`/`parseEmitSpec`/`withEventIdentity` and `events.steps`'s
  `relaySummary`/`mergeRelayReport` → `helpers/events.envelope` (its `EventEnvelope`/`EventIdentity`
  types stay at `events.steps`, frozen with the step set they belong to); `stepSet`'s
  `defineStepSet`/`stepSets` → `helpers/stepSet` (its `StepSet` type stays at `stepSet`, frozen);
  `links`'s `collectInternalRefs` → `helpers/links` (`INTERNAL_REF`/`InternalRef`/`LinkTarget` stay
  at `links`, frozen); `persistence`'s `fieldDefinition` → `helpers/persistence`; `renderer`'s
  `renderFailed` → `helpers/renderer`; `migrations`'s `migrationFailed` → `helpers/migrations` (each
  contract's own interface and types stay at its unchanged path). `errors` stays at its top-level
  path. `kestrel-upgrade`'s new `imports/contract-helpers` rule rewrites a consumer's import
  specifiers automatically, splitting an import statement that names both a frozen and a moved
  symbol; it reads a project's `.vue` files too (their `<script>`/`<script setup>` block only), and
  reports — rather than silently skipping — a namespace, default, side-effect, `export *` or dynamic
  import of one of the seven split paths, and a file it cannot parse at all. The contracts package's
  own README states which of its exports are frozen contracts and which are helpers, additive-only
  within a major.

  Upgrade rule: `imports/contract-helpers`
- `blobstore-s3` refuses a plain `http://` `endpoint` outside loopback (`localhost`, `127.0.0.0/8`,
  `[::1]`) with a config error at boot. The new option `allowInsecureEndpoint: true` accepts it for a
  trusted network and logs a warning at every boot.

  Upgrade rule: `boot/<code>`
- `replication-sqlite` names a new generation by its time, an order key, the time its snapshot was
  taken and 20 random hex digits (`<prefix>gen/<time>-<order><taken><random>/…`); generations of the
  same second sort in the order they were taken, so a snapshot key cannot be guessed from the time it
  was taken; generations named by the time alone are still listed, restored and pruned. The READMEs of
  `media-default` and `blobstore-s3` list every key family on the blobstore and which of them may be
  public (`site/*` only), with an example bucket policy.

  Upgrade rule: none, by hand
- `replication-sqlite` refuses to rebuild a missing database at start when a generation named by its
  time alone and without `origin.json`, as 5.x releases name every generation, sorts after the newest
  generation that this version wrote or that carries `origin.json`. Restoring it would start from data
  this version never wrote; the error names the generations and how to go on. A replica written only by
  5.x releases restores its newest generation as before.

  Upgrade rule: none, by hand
- `replication-sqlite`: the `Replication` interface of `./impl` gains `seal()` and `restoreHandled()`;
  an implementation of it outside this package has to add both.

  Upgrade rule: none, by hand
- `replication-sqlite`: the `Replication` interface of `./impl` gains `settled()` and `quiesce()`; an
  implementation of it outside this package has to add both.

  Upgrade rule: none, by hand
- `examples/nginx-njs` proxies to the origin over `https://` with certificate verification and passes
  `Host`, `X-Forwarded-For` and `X-Forwarded-Proto`; `ORIGIN_UPSTREAM` defaults to `origin` (port 443).

  Upgrade rule: none, by hand
- Forwarding headers count only from a trusted proxy. The new `http.trustedProxies` (also an option
  of `createKestrelHandler`) lists the peers, as addresses or CIDR ranges, whose `trustedHeader` or
  `X-Forwarded-For` is read; it defaults to loopback, and a connection without a peer address (a Unix
  domain socket, an in-process call) counts as loopback. A request from any other peer is attributed
  to the peer's own address for `ctx.ip`, `http.allow` and rate limits. A proxy on another host must
  now be listed, otherwise every request is attributed to the proxy. `trustedHeader` takes the value
  the proxy set last instead of the first. The core server answers 403 to a request from a trusted
  proxy without the trusted header, with or without `http.allow`, except a `GET` of `http.healthPath`,
  which is answered and judged by its peer address so load-balancer probes keep working; the h3
  adapter leaves `ctx.ip` absent for such a request. A request from an untrusted peer that carries the
  forwarding header is logged once per peer and hour (`forwarding header from <peer> ignored`), and
  `kestrel upgrade`'s new info rule `http/trusted-proxies` names a config with `trustProxy` or
  `trustedHeader` but no `trustedProxies`. **Upgrading:** if your proxy does not connect over loopback,
  set `http.trustedProxies` to its address or network before deploying 6.0.0. New exports:
  `clientIpResolver`, `forwardingWarner`, `LOOPBACK_PROXIES`, `ClientAddress`, `ForwardingWarnerOptions`,
  `PeerRequest`; `clientIp` accepts any request with `headers` and `socket`.

  Upgrade rule: `http/trusted-proxies`
- A `multipart/form-data` body is limited per request by the new `http.multipart`
  (`maxParts` 120, `maxFiles` 20, `maxFields` 100; the h3 adapter's `multipart` option): the core's own
  multipart parser reads it part by part, and the first part past a limit answers 413 before it is
  decoded. The `Content-Type` parameters are parsed per RFC 9110; a malformed or repeated parameter, a
  missing `boundary` or a body without its closing delimiter answers 400. A file part's name follows
  the HTML form encoding (`%22`, `%0D`, `%0A` decoded), its content type is lowercased and defaults to
  `application/octet-stream`. A route whose
  pipeline has no step reading `files` answers 415 (`UNSUPPORTED`) to a multipart body without reading
  it. Boot marks each route with `files`; new exports `MultipartLimits`, `DEFAULT_MULTIPART_LIMITS`,
  `isMultipart`, `multipartRefusal`, and `parseRequestBody` takes the limits as a third argument.

  Upgrade rule: none, by hand
- A request whose path has a `.` or `..` segment, literal or percent-encoded, answers 400 on the core
  server and in the h3 adapter instead of being routed to the resolved path (new export
  `hasDotSegment`). The h3 adapter exports `routedPipeline(event)`, the pipeline a request was routed
  to, for a handler that wraps it.

  Upgrade rule: none, by hand
- `authn/multi` stores a session under the SHA-256 digest of its token instead of the token itself,
  and issues tokens of 32 random bytes (base64url). A copy of the database — a replica, a backup —
  holds no token that authenticates. Sessions stored in the earlier plain format are removed when the
  module starts, so everyone signed in logs in once more after the upgrade. `authn/single` issues
  tokens of the same shape.

  Upgrade rule: none, by hand
- A request body is parsed as JSON only when its `Content-Type` says so (`application/json` or
  `application/*+json`); a non-empty body of any other type, or without one, is answered
  `415 UNSUPPORTED` before a pipeline runs, by the built-in server and by `kestrel-h3` alike. Send
  `content-type: application/json` with every JSON body.

  Upgrade rule: none, by hand
- `authn/single` and `authn/multi` set the session cookie themselves: `authn.login` answers with
  `Set-Cookie: __Host-kestrel_token=…; Path=/; Max-Age=<sessionTtlSeconds>; HttpOnly; Secure;
  SameSite=Strict` and `authn.logout` removes it; a cookie named `kestrel_token` is no longer read, so
  everyone signed in through a browser signs in once more. A `POST`, `PUT`, `PATCH` or `DELETE` authenticated by that cookie
  must come from the same origin (`Sec-Fetch-Site: same-origin`, or an `Origin` matching `Host`), or
  `authn.identifyUser`/`authn.requireUser` answer `403 FORBIDDEN`; bearer requests are unchanged. The
  new config option `secureCookie` (default `true`) drops `Secure`, and with it the `__Host-` prefix
  (the cookie is then `kestrel_token`), for development reached over plain HTTP from another host;
  browsers accept the `Secure` cookie on `http://localhost`.

  Upgrade rule: none, by hand
- `authn.setPassword` refuses the caller's own account with 400; one's own password changes only
  through `authn.changePassword`, which needs the current one. The step now reads `identity?`.

  Upgrade rule: none, by hand
- A signed-in account without a configured role may only sign out and read its own identity. New step
  `authz.requireRole` (401 without an identity, 403 without a configured role); `authz-roles` fails boot
  for every pipeline in which a step declaring `security: "required"` (such as `authn.requireUser`) is not
  followed by it before the first step outside `authn.*`, `authz.*` and `ratelimit.*`, unless the new config option `rolelessPipelines` (default `["me", "logout"]`) names the
  pipeline. `kestrel upgrade`'s new `pipelines/require-role` inserts the step. On public pipelines such an
  account is served like an anonymous visitor.

  Upgrade rule: `pipelines/require-role`
- `media.list` without `ids` and `media.listFolders` need the new `listPermission` (default `media.list`)
  when an `authz@1` module is loaded, instead of any signed-in identity; 403 otherwise. `media.*` grants it.
  `kestrel upgrade`'s new `authz/media-list` adds it to each role in authz-roles' config that grants
  `media.read`.

  Upgrade rule: `authz/media-list`
- The media trash changes exported types of `media-default` and `images-default` (`/impl`):
  `MediaStatus` gains `"trashed"`, so an exhaustive `switch` over it needs the case; `MediaItem` gains
  `trashedAt` and `trashVersion`, and its `location` is `null` while the item is trashed, so code that
  reads it as a string needs a check; `Media` gains `trash`, `trashFolder`, `restore`, `listTrash`,
  `trashIds`, `selectTrash` and `purge`, and `Images` gains `hide`, `show` and `hidden`, which a
  hand-built implementation or test double must add. `kestrel upgrade`'s `types/breaking-signatures`
  names them.

  Upgrade rule: `types/breaking-signatures`
- Focus and crop change exported types of `images-default` (`/impl`): `Images` gains `setFraming`
  and `framingsOf`, and `Variant` gains `crop`, `renderedCrop`, `renders`, `originalWidth` and
  `originalHeight` (`""` or `null` for the centre, `0` or `null` for no render yet or unknown
  dimensions), which a hand-built
  implementation, test double or variant row must add. `Planned` gains `crop`: a `Renderer` passed
  to `createImages` as `deps.render` must cut `planned.crop` from the original after its EXIF
  orientation before it resizes, or a framed size records a crop its bytes do not have. `kestrel
  upgrade`'s `types/breaking-signatures` names them.

  Upgrade rule: `types/breaking-signatures`
- `images-default`'s config must set `renderTimeoutMs` below `staleAfterMs` (the defaults are 30000
  and 60000); a config that does not fails boot, since a render could outlast the lease on its item.
  `kestrel upgrade`'s `modules/images-render-timeout` reports (manual) such a config, defaults
  included.

  Upgrade rule: `modules/images-render-timeout`
- `redirects-default`: a redirect source may not take a path the application serves itself. The new
  config key `reservedPaths` (default `["/admin", "/api", "/media"]`) lists the prefixes; the editor
  refuses a `from` that equals, lies below or, through a wildcard, can match one of them
  (`/admin`, `/admin/x`, `/*/login`; `/administration` stays allowed) with `VALIDATION` and the row.
  A rule whose first segment is a wildcard, such as `/*/old-page` for every language prefix, is
  refused too; write one rule per prefix. A rule already stored under such a path is left out of
  `redirects.json`, `redirects.lookup` and `redirects.render` and logged. An automatic redirect from a
  reserved path is left out of the same three, but only `redirects.json` and `redirects.render` log it. Set `reservedPaths`
  to the mounts of your own project. `kestrel upgrade data`'s `data/redirect-reserved-paths` lists the
  stored rules and the stored automatic redirects an upgrade would leave out, wildcard sources such as
  `/**` included.

  Upgrade rule: `data/redirect-reserved-paths`
- The two admin routes that repeat a user's cleanup, `POST /admin/users/:id/revisions/reassign` and
  `POST /admin/users/:id/audit/anonymize`, answer 409 `CONFLICT` while `:id` still names a user,
  active or not, so they can no longer rewrite the revisions or erase the audit trail of an existing
  account. The guard is the new step `authn.requireAbsentUser`, which reads `params.id` and is
  `atomicSafe`, and refuses an id that is not a UUID with 400 `VALIDATION`, so the routes cannot be
  aimed at a username or a step name. An id in UUID form that names no user passes, whatever else it
  identifies; a project that exposes `revisions.reassignAuthor` or
  `audit.anonymize` on a route of its own should run it first. Each successful run raises `user.revisionsReassignRetried` or
  `user.auditAnonymizeRetried`, which `examples/minimal` records through an `auditUsers` pipeline, so
  the log shows who ran the repair without naming the deleted user. Both routes now end in `events.relay`, so their responses carry `_events`.

  Upgrade rule: `runtime/user-cleanup-guard`
- `audit.anonymize` refuses an id that is not a UUID with 400 `VALIDATION` and leaves the entries
  alone, so an id that is no user id, such as a username or a step name, can never match a param value
  of another meaning. User ids of `authn-multi` are UUIDs; a project with another auth module whose
  ids have a different form has to anonymise through its own step. It still clears the identity id and
  every param that holds the user's id, whatever the param is called.

  Upgrade rule: none, by hand
- `persistence@1`'s `findMany` has three overloads (`withTotal: false` answers a page without `total`).
  A custom `Persistence` provider or a wrapper that assigns `findMany` as an arrow function without
  parameter types no longer compiles, since the parameters are typed from all three overloads at once
  (TS2322). A wrapper that does not pass `withTotal` on types its parameters explicitly
  (`<T extends Document>(collection: string, filter: Filter, options?: FindOptions)`); one that does
  declares the three overloads the contract lists and implements them in one function, as
  `persistence/sqlite` does. A test double can use `vi.spyOn(persistence, "findMany")` instead. Callers
  are unaffected.

  Upgrade rule: none, by hand
- `media-default` removes metadata from JPEG, PNG, WebP and GIF files before it stores them: EXIF
  with the GPS position, XMP, IPTC, comments, text chunks, embedded thumbnails and trailing data, so a
  published original no longer reveals where and with what a photo was taken. Pixels, colour
  profiles and animation are copied byte for byte, and the EXIF orientation stays as the only tag.
  Second pictures go with the metadata: an Ultra HDR photo loses its gain map and a motion photo its
  video, and both are stored as plain SDR images. The stored file, its `size` and its checksum are
  those of the stripped bytes. A JPEG, PNG, WebP or GIF is recognised by its bytes, whatever type the
  upload declares. New option
  `stripImageMetadata` (default `true`; `false` restores the earlier behaviour of storing uploads as
  sent, so a consumer that relies on the copyright or credit fields of an original sets it). Files
  uploaded earlier keep their metadata, and uploading a file again to the place where it is stored
  still answers the existing item, with the option on or off. While the option is on, a file that
  differs only in its metadata is answered as the existing item as well, provided the stored file
  has no metadata; a file with other metadata at the same place is a conflict when the stored item
  keeps its metadata or the option is off. `MediaItem` (`/impl`) gains `sourceChecksum` (the
  sha256 of the bytes sent when they differ from the stored ones, otherwise `null`), which a
  hand-built implementation or test double must set. AVIF, HEIC, TIFF and other image types
  are stored as sent and keep their metadata.

  Upgrade rule: `types/breaking-signatures`
- `authz-roles`: **a caller kept to a field grant sorts a list only by a field it receives.** For a
  pipeline ending with `authz.fields:<resource>?shape=list`, a request whose `sort` names a field the
  caller's grant does not name whole (a member the grant names only in part, a hidden field, a name that is
  no member such as `constructor`) answers `400 VALIDATION` instead of ordering by it, because the order of a
  list shows what the grant withholds. `id`, `createdAt` and `updatedAt` stay sortable for every caller,
  also where the answer leaves the two timestamps out, so `?sort=-updatedAt` keeps working on public lists.
  A caller whose roles have no field grant for the resource sorts by anything.

  Upgrade rule: `runtime/sort-field-grant`
- `authz-roles`: **`anonymous` takes only read permissions.** An entry that is not `<name>.read`
  (`"*"`, `"pages.*"`, `"pages.write"`, `"media.list"`) fails boot with
  `anonymous may hold only read permissions such as "pages.read"` and the path of the entry. Grant a
  wildcard or a write to a role instead.

  Upgrade rule: `authz/anonymous-read-only`
- **A query parameter that names a member of a step's body schema answers `400 VALIDATION`.** The payload
  merges the query with the body, but a step's `input` schema only checked the body, so `?roles=admin&roles=admin`
  gave `authn.updateUser` (with an empty body) or `authn.createUser` (next to the credentials) roles its schema never
  saw, and `POST /admin/migrations/apply?dry=true`
  applied the migrations for real because `dry` is a body flag. The runner now refuses such a parameter before the
  step runs (`details.problems` names it) unless the step lists the same name in `describe().query`;
  `content.create`, `content.set`, `content.update` and `content.validate` do for `locale`, which stays valid in the
  query. A parameter the body schema does not describe is still ignored; the four content steps
  leave such a key (`?_=1`) out of the document. A custom step whose `input` and query use
  the same name declares it in `query`; `migrations.apply` reads `dry` from `ctx.body`.

  Upgrade rule: `pipelines/query-body-member`
- `sanitize-svg`: **an attribute holding a `url()` that does not point to a `#fragment` of the same file
  is removed** (`fill="url(http://…)"`, `filter`, `mask`, `clip-path`, `marker-*`, a `url()` with quotes or
  spaces, a `data:` or protocol-relative target), together with any attribute other than `font-family` whose value
  quotes a string outside a `url(#…)`, calls `image-set()`, `-webkit-image-set()`, `cross-fade()`, `element()`,
  `image()` or `src()`, or uses a CSS escape.
  `fill="url(#gradient)"` and every other attribute are unchanged. `style` and `<style>` stay removed.

  Upgrade rule: none, by hand
- `validate-jsonschema`: **the HTML sanitizer gives every link whose `target` is not `_self` (in any
  case) `rel="noopener noreferrer"` and removes `opener`** (`target="_BLANK" rel="opener"` and
  `target="win1"` were left open), keeps other `rel` tokens such as `nofollow`, and drops an `href` or `src`
  starting with `//` or a backslash pair. `data:` stays allowed only in `img[src]`; a scheme is read as a browser
  reads it, so `java<tab>script:` is refused.

  Upgrade rule: none, by hand

### Added

- `replication-sqlite`: `health()` adds a note, still `ok: true`, when no `replication.sync` has succeeded for
  three times the longest recent gap between sync calls. The note names the last successful sync, whether a sync
  is still running and the error of the last failed one, and goes once a sync succeeds again.
- `kestrel upgrade` checks the stricter request and permission rules of 6.0.0 (the manual steps are in
  `docs/upgrading.md` § Rule reference):
  - `authz/anonymous-read-only` (error, manual) names every entry of `authz-roles`' `anonymous` that is not a
    `<name>.read` permission, the entries boot now refuses.
  - `pipelines/query-body-member` (warning, manual) names a step of the project's own modules whose function reads
    a member of its `input` schema from the query (`ctx.query`, or a `query` taken from the context) without declaring
    it in `describe().query`, and every undeclared `input` member of a step on a `GET` or `HEAD` route, where the
    query is the only place a member can come from. An info finding names an HTTP pipeline running
    `migrations.apply`, whose `dry` is a body flag. A step built by `stepFactory` is checked per argument.
  - `runtime/sort-field-grant` (info) names each HTTP pipeline ending a list with `authz.fields:<resource>?shape=list`,
    where `sort` is now restricted to the fields the caller's grant names, and each running `content.list`, where a
    name that is no field answers 400.
  - `runtime/user-cleanup-guard` (warning, manual) names an HTTP route running `audit.anonymize` or
    `revisions.reassignAuthor` without `authn.requireAbsentUser` before it.
- `contracts`: `helpers/html-allowlist` holds the one allowlist for HTML shown to visitors: the lists
  `HTML_ALLOWED_TAGS`, `HTML_ALLOWED_ATTRIBUTES`, `HTML_ALLOWED_SCHEMES`, `HTML_IMG_SCHEMES`, the pattern
  `HTML_ID_PATTERN`, `isAllowedHtmlUrl(tag, attribute, value)` and `normalizeHtmlAttributes(tag, attributes)`,
  which applies the link and id rules above to one element. The file has no imports, so server-rendered pages and
  browsers can apply the same rules as `validate-jsonschema`, which builds its `HTML_ALLOWLIST` from it.
- **5.x media are converted, not discarded.** New helper `helpers/shape-migrations` in
  `kestrel-contracts` runs a module's storage-shape migrations in dependency order and by the release
  that introduced them, verifies each and then records the module's storage version in the
  collection `kestrel_storage_versions`. A run that stops halfway is finished by running it again; a
  second run writes nothing; data newer than the release, or older than a module converts, is
  refused (`update through <major>.x first`). A cleanup migration runs only in a run that selects
  the kind `cleanup`, also after the version was recorded; an `ask` migration waits for an answer to
  each of its questions, and the run lists those still unanswered. Blobs are copied through an injected `BlobOps`
  (`copy`, `head`); `blobOpsOf` builds one from any `blobstore@1`.
  - `media-default` exports `./storage` (`storage(config)`, `migrations`), `images-default` exports
    `./storage` (`storage()`, `migrations`).
    `media-default:id-key-layout` copies each original a 5.x release stored under
    `<prefix><folder>/<filename>` to `<prefix><id>/<name>`, checks size and sha256, switches the item
    and fills in a unique `location` (a name its folder already holds becomes `<stem>-<n>.<ext>`). The
    old blob stays and its key is recorded in `media_legacy_keys`; an item whose original is missing
    is kept and reported, and its old key is recorded too. `storage(config, { sanitizeSvg })` cleans each
    5.x SVG with the given sanitizer and stores it as `<stem>.svg`, `image/svg+xml`, with `svgSanitized`
    set, `updatedAt` set to the time of the run and the same id (`svgSanitized`). A 5.x SVG the sanitizer refuses, one whose original is
    missing (unless the one `.svg` file in its `<prefix><id>/` folder that no item uses as its key is a cleaned copy an earlier run
    wrote, which the sanitizer answers unchanged), and every 5.x SVG without a sanitizer becomes `<stem>-svg.bin`, served as
    `application/octet-stream`; the run lists each one with the reason (`svgDemoted`), and uploading it
    again through `sanitize.svg` serves it as an image. An item stored with a type `EXTENSION_BY_TYPE`
    does not list, other than `application/octet-stream`, becomes `<stem>-<ext>.bin`, served as
    `application/octet-stream`; the run lists each one with its stored type (`typeDemoted`),
    `kestrel upgrade migrate` adds a note with their number, and the plan of `kestrel update` warns
    with their number and ids.
  - `images-default:variant-slots` fills in the `slot` of 5.x variant and retired rows, keeping the
    newest finished row of a slot and reporting the rows it drops.
  - Storage migration: media-default:id-key-layout
  - Storage migration: images-default:variant-slots
  - Both modules take `storageMigrations: "check" | "apply"` (default `check`). `check` refuses to
    start on data in an older shape and names the migration and the command that runs it
    (`kestrel upgrade migrate --db <file> --blobs-dir <dir>`, or `kestrel update`); `apply` runs
    migrations that write no blobs. A migration that writes blobs, such as the media conversion,
    never runs at start-up.
  - `media.reconcile` and `media.reconcileDelete` gain `legacyKeys`: the recorded 5.x blobs, reported
    apart from `blobsWithoutRow` and never deleted.
  - `kestrel upgrade migrate --db <file> --blobs-dir <dir> [--root <dir>] [--plan] [--answers <file>] [--originals-gone] [--media-prefix <prefix>] [--json]`
    converts a copy of the database and of the filesystem blob store in place, offline and without
    network access: it runs the storage migrations of every module whose collections the database
    holds, from the `./storage` export of the module package the project has installed (found from the
    project or one of its direct dependencies), through the project's own `persistence-sqlite` and
    `blobstore-filesystem`. Old blobs stay where they are; a second run changes nothing; a run after an
    interruption continues where it stopped. `--plan` only detects and counts. An item whose original is
    not under `--blobs-dir` stops the run before anything is converted, with exit `2`, until
    `--answers` answers `media-default:id-key-layout:missing-original` with `keep` or `trash`; when no
    original is found at all and `--blobs-dir` holds no blob under the media key prefix, it names what
    `--blobs-dir` holds and stops whatever the answers say, unless `--originals-gone` confirms that it
    is the root of a store whose originals are all lost; the answer then applies to every item. A database SQLite cannot open for lack of space or write access next to
    it is named as such, apart from one that fails `quick_check`. The module
    configs come from `kestrel.config.ts`, or through the project's host plugin when that file does not
    load by itself; when neither loads, migrate stops with exit `2` before converting anything, unless
    `--media-prefix` names the prefix. Each 5.x SVG is cleaned with the project's own `sanitize.svg`
    step, set up offline with its module config, and keeps its id and stays an image; one the step
    refuses, whose cleaned root element is not in the SVG namespace or whose original is missing, and
    every 5.x SVG of a project without that step, is kept as a `.bin` download and named. A module registering `sanitize.svg` that cannot be set up without other
    modules, whose config does not parse, or whose config schema boot refuses (an older `sanitize-svg`),
    stops the run with exit `2` before anything is converted, and so does a store with a 5.x SVG when
    the config or a module entry does not load and no loaded entry registers `sanitize.svg`, or when
    `--root` holds no `kestrel.config.ts` and no host plugin loads the project, also
    with `--media-prefix`. A `sanitize/*` module whose `describe()` lists no `svg` step is neither
    parsed nor set up. `kestrel upgrade data` warns with `data/media-layout:config` in
    that case. It neither takes nor
    honours the instance lock, so a lock file left next to the copy does not stop it. Exit `0` when
    every module is in this release's shape, `1` when a migration is still pending or the stored data
    is older or newer than this release reads, `2` when the run could not start, an original is
    missing without an answer, no original is found without `--originals-gone`, or a migration failed. `docs/upgrading.md` § "Converting the stored media".

- `replication-sqlite` documents its replica layout as a storage format (README, "Replica layout") and
  adds three files to a generation. Teardown writes `sealed.json` (`{ lineage, lastFrame, segments, at }`)
  once the frames committed since the last sync are shipped; only the newest generation of a process that
  stopped through teardown carries one, so a newest generation of the stopped process without one shows a
  stop that may have lost frames. A start that rebuilds the missing database lists the replica again, for
  up to five seconds, while the newest generation's listing lacks a WAL segment its seal names, or a newer
  generation named by its time alone shows `origin.json` without a snapshot, and refuses to start when it
  still does. A tool that places a database into the replica writes the snapshot and then `origin.json`; a
  start that rebuilds the missing database from such a generation reports the restore through
  `replication.checkRestored`, so `delivery.checkBuild` renders every output again. It rebuilds the file
  into `<file>.rebuilding` and renames it into place only after the `<file>.restored-at` sidecar records
  the restore, so a start that stops in between leaves the rebuild to the next one. Once a pipeline run
  through that step, or through `backup.checkRestored`, which reads the same report, ended without
  failure, the first successful sync or teardown seal after it writes `applied.json` naming the generation
  and the `nonce` of `origin.json`, and without such a step in any pipeline the first successful sync or
  seal does; until then every generation the process starts carries a copy of `origin.json`, written ahead
  of its snapshot, so a start that stops earlier leaves the restore reported to the next one. A start that
  restores a generation whose listing shows `applied.json` does not report the restore again; one whose
  listing does not show it yet reports it once more. Whether a generation carries `sealed.json` or
  `origin.json` is read from the blobstore, not from a listing, since teardown writes the last segment and
  the seal one after the other and a listing that shows new keys late hides both; `applied.json`, which
  the module writes itself, is never read. `./impl` exports `listReplica()`, `listSealedReplica()`,
  `markerKey()`, `readOrigin()`, `readOriginNonce()`, `unplacedNewerGenerations()` and the types
  `GenerationMarker`, `Seal`, `Origin`, `Applied`, `PlacedRestore`, `ReplicaListing` and
  `SealedListingOptions`; `restoreFromBlobs()` takes an optional fifth argument `listed`, the points of a
  listing already made, instead of listing again; `ReplicationOptions` gains `logger`, `listedBefore`,
  `placedRestore` and `onAcknowledged`.
- `replication-sqlite` notices another process writing to the same replica: a snapshot or WAL segment it
  did not write, outside a generation placed with `origin.json`, that the listing the start restored
  from (or else the first sync's listing) did not show, logs a warning and makes `health()` answer
  `{ ok: true, note }` until the process restarts. Health stays ok, so that a readiness probe does not
  restart the process into the other process's data.
- `audit-persistence` has the step `audit.recordActor`: like `audit.record` it persists an event, but
  only with the event, its time, the caller and the client address, leaving out the params and the id
  that name whom the event was about.
- New package `@michaelthielemann/kestrel-ops`: verified backups and restore for an instance with
  `replication-sqlite` and S3-compatible storage. A backup takes the database from the replica, copies
  every original the media rows reference and the delivery prefix into write-once objects
  (server-side, guarded by the listed ETag) and is verified from the backup location: hash, full
  `integrity_check`, row counts, entry counts and delivery keys against the manifest, an entry and
  object for every referenced original, and a hashed sample. A restore refuses, before it stops the app, a
  backup of another Kestrel major than the environment runs (the newest deploy run of the update journal tells
  the running one, else the target), naming `kestrel update rollback` and `restore --to local` with `kestrel
  upgrade migrate`, unless the answer `other-major` accepts it (`--yes` does not), and warns when either major is
  unknown. A restore stops the app, reports what it discards, including access it would bring back
  (which needs the explicit answer `access-changes`), takes a `pre-restore` backup, copies originals
  back without deleting any, sets the delivery prefix to the backup's, ends every login session and
  promotes the database as the newest replica generation under a plain time name from the store's
  clock, with `origin.json` next to it, and reports `applied` once the runtime writes `applied.json` into that
  generation with the same nonce, which it waits for up to `update.syncWindowSeconds` (default 120 s) after the
  app is ready; when none appears in that time it reports `unconfirmed` with exit 0 and a warning naming the key
  to look for and the app's log to check, and for a runtime before 6, which writes no `applied.json`, it reports
  `unconfirmed` at once with a warning that the app does not render its output again. The seal, origin and acknowledgement files use the formats
  `replication-sqlite` defines; listings, server-side copies into the backup location and the store's
  clock go through the admin client of `kestrel-blobstore-s3`; a request attempt that opens no connection, or
  sends and receives nothing, for 60 s fails as a timeout, while a transfer that keeps moving data is never cut
  off. Neither a backup nor a restore holds or writes the instance-lock file
  next to the database. Also `status`, `backup list|verify|prune` with retention per
  kind, `restore --to local`, a `local` target, credentials from environment variables or commands
  that never reach any output (lines for a person are masked; the documents the tool stores and its `--json`
  output hold no credential value, except a plain value, the start command or the health check endpoint of the recorded configuration when it holds a credential shorter than 16 characters neither as a token of its own (neither preceded nor followed by a letter, a digit, `_` or `-`, nor by a run of `.` and `/` with such a character beyond it) nor as the user or password of a URL, and mask only their free-text fields `message`, `error`, `failure`, `detail`
  and `problems`, wherever a credential occurs there, so a credential that is part of a fixed text, such as the access key `kestrel`, leaves every schema, key and name in them intact; in terminal lines, questions and messages, the questions and their ids, command names, flags, environment names and ids the tool writes itself stay as written when a credential equals one of their words, while a credential in an answer to a question, an error of the store, an answer of the platform, the output of a command or a table, user or host name read from the data is masked, and one of 16 characters or more everywhere), a
  journal and lock trace in the backup location, a clock measurement and a protection probe of `status` whose
  probe object a key without delete rights leaves behind with a warning instead of failing (`backup prune` removes probes older than an hour where
  its credentials may delete them and leaves the others with a warning, still pruning the backups that are due;
  `docs/operations.md` lists the permissions per prefix), and `writeBundle()`
  for a self-contained runner in a deploy artifact that carries the target adapters it needs.
- `kestrel-h3`'s `createKestrelHandler` takes a `logger` and writes one `http` line per request
  with the fields of the core server's line (`runId`, `requestId`, `method`, `path`, `pipeline`,
  `status`, `ms`, `ip`). A request refused before its pipeline (unknown route, dot segment, body too
  large, unreadable body, unsupported content type, body cut off by a closed connection or the
  request timeout) gets a line too, with a `reason` and, for a body too large or cut off, the
  `declaredBytes`. A line holds no body, no cookie, no query string and no header value except a
  valid `X-Request-Id`, the declared `Content-Length` and the client address derived under the peer
  policy. A handler that throws writes a line with status 500 and answers with that line's
  `X-Kestrel-Run-Id` and the echoed `X-Request-Id`.
- The core server's `http` log line also covers requests answered without running a pipeline:
  unknown route (404), dot segment, unreadable body (400), client refused by `http.allow` (403),
  body too large (413, with `declaredBytes`), unsupported content type (415), a CORS preflight (204)
  and a failing handler (500), each with a `reason`. The line of a 500 carries the run id of the
  response. A body the client stops sending is logged as `body not received: connection closed`
  (400), one ended by `http.timeouts.requestMs` as `body not received: request timeout` with the
  408 Node answers. In both HTTP paths `path` is the URL path alone, also for an absolute-form
  request target, so neither its host nor its userinfo reaches the line.
- `bodyRefusal(err, req, requestId)` maps an error from `readRequestBody` or `parseRequestBody` to
  the answer and log reason both HTTP paths use; `httpLogLine(entry)` builds the fields of the
  `http` line.
- With `corsOrigin` set, the core server allows the `X-Request-Id` request header and exposes
  `X-Kestrel-Run-Id`, `X-Request-Id` and `Retry-After` to the browser; a preflight answer carries an
  `X-Kestrel-Run-Id`.
- `kestrel check`, `kestrel explain` and `kestrel manifest` inspect a project without starting it,
  in a sandboxed scratch copy, through the project's own core. `check` lists every load issue, boot
  problem, warning and not-checked item with module and cause (`--json`, `--fail-on`) and is meant
  as a CI gate. `explain <pipeline>` / `explain --event <name>` shows steps, atomic groups, emitted
  events, the relay, listeners and their delivery (direct, or queue with lane and relay), as text,
  `--json` or `--mermaid`. `manifest` prints `describe()` of the checked project.
- `kestrel upgrade`'s new info rule `runtime/single-process` names every `persistence-sqlite`,
  `replication-sqlite` and `backup-blobstore` entry that takes the instance lock on its database file,
  once per entry, and stays quiet for a database that takes no lock (in-memory or temporary, in any
  spelling the lock itself accepts) or `allowConcurrentProcesses: true`.
  `types/breaking-signatures` names `MediaItem.sourceChecksum`.
- `@michaelthielemann/kestrel-upgrade` gains the subpaths `./hosts` (`scanHosts`,
  `loadHostPlugins`, `selectHostPlugin`), `./project` (`loadBackendProject`, which takes the
  project core's loaders as an optional third argument) and `./scratch` (`createScratchCopy`,
  `removeScratchCopy`); `./sandbox` also exports `mergeSandboxEntries`. `./plugin` adds
  `UpgradePlugin.hostChecks`, `KestrelPluginHost`, `HostProblem`, `KestrelPluginFactory`,
  `RunUpgradeCliOptions.hosts`, `PLUGIN_API_MIN`, and the engine's `parseArgs`/`stringFlag`.
- A `step-argument`, `describe-threw` or `step-not-function` problem of a pipeline step also names
  the module that registered the step in `BootProblem.module`, next to `pipeline` and `step`.
- `checkBoot()`'s result carries `manifest`, the checked engine's `describe()` output, taken before
  teardown and present also when problems were found.
- `media/default`'s `media.list` accepts a `type` query (`image`, `video` or `other`), matched against
  each item's content type with the contracts package's `mediaTypeMatches` (`other` is neither
  `image/*` nor `video/*`). `image`/`video` filter at the store; `other` cannot be expressed as a
  store filter, so it scans every ready item in scope instead, in batches of 500, before paging and
  counting in memory, the same way an unindexable text search already does.
- A `kestrel.config` module entry accepts `defaults: { from, values }`: values a host supplies on the
  consumer's behalf. Boot merges `config` over them (plain objects key by key, everything else
  replaced whole) before parsing, and an invalid result names the defaults' source.
  `ConfigVariable` gains an optional `source`: a path only the defaults carry reports
  `status: "default"` with `source` set to `from`, and a path `config` sets stays `set`. The insights
  manifest schema lists `source`. `ConfigDefaults` and `effectiveModuleConfig()` are exported.
  `kestrel-upgrade` rules read the merged config of each entry.
- `StepDescription.narrows` (`NarrowsDeclaration`: the answer's `shape` and, per audience label, the
  member paths it keeps) declares a step that only removes members of `result`; boot accepts it as
  the declaration of the `result` write; under `validateOutput` the answer after it must be a
  member-wise subset of the answer it received. The insights
  manifest schema describes it.
- `authz-roles`' `./impl` exports `fieldSet`, `answersOf`, `anonymousPipelines` and
  `fieldGrantProblems`.
- The OpenAPI extension `x-kestrel-answers` on a 200 maps each audience label to its component, or
  for a file operation to the response headers the audience receives.
- `kestrel-upgrade` rules `pipelines/field-step`, `authz/field-grant-unknown`,
  `responses/anonymous-fields` and `responses/thrown-error-text`; `pipelines/media-serve` creates its
  serve pipelines ending with `authz.fields:mediaFile?shape=file`.
- `references-default`: a target can be `{ media: true }`, the ready files of the `media@1` provider
  (`optional: [media@1]`; setup fails naming the target when no module provides it). A file counts as
  existing exactly while `media@1` reports it as ready. `examples/minimal` uses it for its `media`
  target instead of `{ collection: "media_items" }`; `{ collection }` stays for a consumer's own
  collections and must not name another module's.
- `@michaelthielemann/kestrel-contracts/mediaType`: `parseMediaType`, `mediaTypeEssence` and
  `canonicalMediaType` (a declared content type that is exactly one media type, as its lower-cased
  `type/subtype` and a `text/*` type's charset, else `null`), `publicFormOf` (the `Content-Type` and
  extension a stored type is published with), `mediaTypeMatches` and `mediaTypeAllowed` (the
  `allowedTypes`/`deniedTypes` pattern rule: `*` and `*/*` match every type, `type/*` a top-level type,
  `type/*+suffix` every subtype of a top-level type that ends in `+suffix` (`*/*+suffix` of every
  top-level type), any other pattern one type, case and parameters ignored) and `EXTENSION_BY_TYPE`, shared by
  `media-default`, `images-default` and any client that checks a type before uploading.
- `@michaelthielemann/kestrel-contracts/media`: the `media@1` contract (`MediaFiles`: `file`, `files`,
  `load`, `scan`, `count`), read access to the ready files a media provider stores. Only a ready file is
  ever visible — all its bytes stored, its removal not begun — and readiness is the provider's alone.
  `scan` and `count` take a `MediaFilter` (`types`, `excludeTypes` as `allowedTypes`-style patterns,
  `createdSince`); `scan` pages with a cursor that resumes in another process and stays exact when
  files come and go between pages. Its suite `media.contract.test` (`mediaContractTests`), which
  also pins that no answer comes from a cache kept across calls, and the in-memory fake
  `testing/fakeMedia` (`createFakeMedia`, with `addPending`/`markReady` for a file not ready yet) come
  with it.
- `@michaelthielemann/kestrel-contracts/persistence.owned`: `ownedPersistence(db, owner, collections)`,
  a `persistence@1` view that reaches only the named collections and throws a wiring error naming the
  owner for any other, before the store is asked.
- `@michaelthielemann/kestrel-contracts/content-locale`: `satisfiesFilter`, `publishedLocale` and
  `narrowListTranslations` — the shared rule behind the two entries above, for any module that
  builds a public view on top of `content@1`. `satisfiesFilter` decides membership through
  `content.list` itself, so a `Condition` entry (`{ in: [...] }`, `{ ne: ... }`, …) is evaluated
  with the store's own semantics instead of being reimplemented, and never turns into a false
  negative or a thrown error at request time — including when `filter` names a field the type does
  not declare (an internal link to a type outside the filter's model, such as a settings singleton
  with no `status` field, is simply unserved: `resolveLinks` marks it broken, the same as before),
  and when `id` is missing on a multi type, which is `false` rather than "does any document pass".
  `narrowListTranslations` chunks its `in` list at 500 ids, so a page larger than that sends several
  bounded queries per locale instead of one unbounded one. `publishedLocale` reads with `content@1`'s
  own `fallback: true` once more at the default locale too when `fallback` is requested there, so
  `_locales` (the per-field origin map) still comes back the same as a direct `content@1` read would.
- `core`: `resolveResultSchema` (`@michaelthielemann/kestrel/schema`) reports every shape a
  pipeline's `result` can end in: the folded `output`, then each step's distinct `terminalOutput`,
  as one `anyOf`; `kestrel-openapi` publishes a route's 200 through it.
- `insights`: the manifest schema describes `terminalOutput` and `atomicSafe` (the latter was
  missed when `atomicSafe` was introduced). Its schema-valued step-description members are now open
  objects (`{ type: "object", additionalProperties: true }`) instead of a bare `{ type: "object" }`,
  so generated types read them as `{ [key: string]: unknown }`.
- `authz-roles`: the factory step `authz.validateRoles:<path>` reads an array of role names at
  `payload.<path>` and rejects it with 400 `VALIDATION` (unknown names in `details.unknown`) unless
  every entry is a configured role name; an absent value passes. It writes nothing and needs no
  attached instance. `examples/minimal`'s `createUser` and `updateUser` pipelines now run
  `authz.validateRoles:roles` right after `authz.require:users.manage`, so a role name typo no
  longer creates or updates a user silently. A pipeline that omits the step still boots and works
  unchanged — it simply does not validate role names.
- A step may now declare a trailing `?` in `reads`, not only in `writes`: an optional read does not
  require the key to be available at boot, either from an earlier step or from the trigger. Boot
  still rejects a pipeline where a *later* step writes that key, since the read would then always
  see nothing — the same `checkDataflow`/`KestrelBootError` mechanism as an undeclared or
  unsatisfied read, naming the pipeline, the reading step, the writing step and the key.
  `revisions.record` declares `revisionParent?` and `revisions.reportRestore` declares
  `restoreReport?`, closing a gap where both read a context key no `describe()` named.
- `core`: `boot()` returns non-fatal conditions as `kestrel.warnings: BootWarning[]`, in addition to
  logging them through `logger.warn`. `BootWarning` is a discriminated union on `code`; a future
  minor release may add further codes, so code reading `kestrel.warnings` must handle one it does
  not recognize. Two codes ship: `unemitted-event`, for an event trigger whose event no pipeline
  emits via `events.emit` and no module declares in `emits`; and `unwritten-optional-read`, for an
  optional read (`"key?"`) whose key no registered step writes and no trigger provides — almost
  always a typo in the key — naming the pipeline, the step and the key.
- `authn-multi`: the factory step `authn.verifyUser:<path>` looks up the user id at `payload.<path>`
  — a plain path, no fallback between locations — rejects an unknown or inactive one (404
  `NOT_FOUND` / 400 `VALIDATION`), and writes the canonical `{ id, name }` to a new context key,
  `verifiedUser`; a given name, if any, is never trusted. Absent or `null` writes `null`. It
  verifies a user reference generically: `authn.verifyUser:reassignTo` reads `payload.reassignTo`,
  `authn.verifyUser:result.reassignTo` reads `payload.result.reassignTo` (an event hand-over
  shape), and its `input` schema follows the path. It does not check the caller, so an HTTP
  pipeline needs its own `authn.requireUser` and `authz.require` in front of it.
- `Deps` gains `bootStartedAt?: number`, the epoch ms `boot()` captured at its very start, before
  any module's `setup()` ran, and shared by every module's `setup()` call in this boot. Optional,
  so a `Deps` built outside `boot()` still type-checks. `replication-sqlite` and `backup-blobstore`
  declare `before: [persistence@1]` and use this field to judge whether their database or backed-up
  file was created during the current boot (see "Changed" below).
- New package `@michaelthielemann/kestrel-events-direct`: inline event delivery, split out of
  `events-inmemory`. Requires `events@1`, provides the event trigger hook and `events.emit`.
- `@michaelthielemann/kestrel-contracts` gains `defineStepSet`/`stepSets`
  (`contracts/stepSet.ts`): a declared step set names a role (e.g. `events.delivery`), the step
  prefix it governs and the exact steps every provider of that role registers. `AUTHN_STEPS` and
  the new `EVENT_DELIVERY_STEPS` (`events.emit`, `events.relay`, `events.readDeliveryStatus`) are
  collected in `STEP_SETS`. The generated
  README step tables and the new `docs/step-portability.md` mark every step as portable (a set
  member), beside (under a governed prefix but not a member) or none.
- `@michaelthielemann/kestrel-contracts` gains `EventIdentity`, `EventEnvelope`,
  `withEventIdentity` and the shared `eventDeliveryStepTests` suite (`events.envelope.ts`,
  `events.steps.contract.test.ts`), so `events-direct` and `events-queue` produce and verify the
  same `events.emit` envelope from one implementation.
- `core`: new `boot({ validateOutput })` (default off) and `testing/runPipeline` (always on)
  validate `ctx.result` after every step that writes it against the pipeline's output schema
  folded up to that point (`@michaelthielemann/kestrel/schema`'s new `resolveOutputSchema`,
  subpath-only), failing with the step name and the JSON path on a mismatch. A step whose write is
  declared optional (`result?`) and left `ctx.result` unchanged is skipped. `validateOutput`
  defaults to off, so production pays nothing for it unless a deployment opts in.
- `authz-roles`: two new steps. `authz.describePipelineAccess` writes `result.pipelineAccess`, one
  entry per booted pipeline: `granted` when the caller passes every `authz.require:<perm>` step of
  that pipeline, `denied` when it fails one, `unknown` when the pipeline has none. The decision is
  the one `authz.require` makes, including the `anonymous` grants when the context has no identity,
  so a client can hide what it may not run without a copy of the role table; the answer lists every
  booted pipeline, so the step belongs behind `authn.requireUser`. `authz.listRoles` writes
  `result.roles`, the configured role names in config order; it performs no check of its own and is
  meant to sit behind an `authz.require:<perm>` step, so only callers who may already manage the
  instance learn the role table. `examples/minimal` has a `listRoles` pipeline (`GET /roles`, behind
  `authz.require:users.manage`). `./impl` also exports `requiredPermissions` and `PipelineVerdict`.
- `core`: a module can declare a synchronous `health(instance)` hook, with no I/O, that reads its
  own state instead of the outcome of a call: `{ ok: true, note? }` or
  `{ ok: false, reason, restartRequired }`. `kestrel.health()` aggregates every declaring module
  into `{ ok, restartRequired, modules }`, reachable on the booted `Kestrel` and through
  `Introspection` in `attach()`. A hook that throws lists its module as
  `{ ok: false, reason: "health() threw", restartRequired: false }` and logs the error once per
  module; `kestrel.health()` itself never throws. `persistence-sqlite` reports the store unusable, with
  `restartRequired: true`, once a rollback has failed and left a transaction open, a group's or the
  one `createMany` runs for its own transaction outside a group; contention is never reported. A `createMany` whose `ROLLBACK`
  fails answers that unusable state's `Err(TRANSIENT)` itself, or rethrows the wiring error it
  rolled back for. Every call, group, `checkpoint()` and `snapshot()` already waiting for its turn
  when a rollback fails answers the same `TRANSIENT` instead of running on the connection.
  `replication-sqlite` reports a prepared restore as `{ ok: true, note }`, since the instance
  keeps serving until a host restarts it to apply the restore.
- `images-default`: `images.attach` also adds `variantCounts: { done, pending, error, failed }` to a
  media item or list, tallying the effective sizes owned by `images-default`'s own eligibility rule
  (an image, not SVG, not GIF) and size list: a size with no row yet, or a `done` row whose spec is
  outdated, counts as `pending`; a row for a size nobody declares any more is ignored. All zero for a
  non-eligible item, the same as an empty `variants[]`. Declared `required` in `attach`'s
  `extendsItems`, next to `variants`.
- Every event delivery module registers `events.readDeliveryStatus`, answering `{ dead, scope,
  since, lastDeadAt }`: the deliveries the module gave up on. `events/queue` counts its dead-letter
  rows across every process (`scope: "store"`); `events/direct` counts the failed deliveries of the
  process that answers, since it started (`scope: "process"`). `EVENT_DELIVERY_STEPS` lists it next
  to `events.emit` and `events.relay`. A failed delivery never makes `health()` report the instance
  unhealthy.
- `core`: `checkBoot(input, { setup })` (root export) runs every check `boot()` runs and returns
  every problem as data instead of throwing at the first one: `errors: BootProblem[]` (`errors[0]`
  is what `boot()` throws), `warnings: BootWarning[]`, and `notChecked` for a module or pipeline a
  problem it depends on made impossible to check safely. `setup` has no default —
  `setup()`/`attach()`/`teardown()` reach whatever storage the selected modules' config names — and
  is `"none"` (no module code beyond `configSchema`), `"all"`, or `{ only: [...] }` naming the config
  `use` entries allowed to run. `KestrelBootError` gains a `readonly code: BootErrorCode`; codes are
  covered by semver from 6.0.0, `reason` and every message text are not. Per-item loaders
  (`loadModule`, `pipelineFiles`, `loadPipelineFile`) let a caller load a project file by file and
  keep going after one failure.
- A new package, `@michaelthielemann/kestrel-upgrade` (bin `kestrel-upgrade`, commands `check`,
  `fix`, `data`), finds the 5.8 -> 6.0 breaks a project meets, previews a mechanical fix for the
  ones it can edit, asks about the ones a person must decide, offers switching event delivery to
  the queue where the project can support it, and reads a database copy for the checks only stored
  data answers. `fix` shows a unified diff per file and asks `y`/`n`/`d` before writing; without a
  terminal, `--write` needs `--yes` or is refused. Questions are answered over a real
  `node:readline` prompt, from `--answers <file>`, or from `--yes`'s defaults — a question with no
  safe default stays open regardless, and an answer that does not match a closed set of choices is
  rejected rather than passed through. It never installs, commits, pushes or reaches the network;
  see `docs/upgrading.md`. It exports a sandbox helper (`@michaelthielemann/kestrel-upgrade/sandbox`)
  that composes with `checkBoot()` for a CI gate, and a plugin API
  (`@michaelthielemann/kestrel-upgrade/plugin`) a host CLI registers its own project loader and
  rules through instead of shipping a second copy of the engine.
- `kestrel-upgrade`'s plugin API: `UpgradePlugin.load(root, scratch, cache)` returns `LoadResult`
  (`{ project?, issues }`), the same shape the built-in loader has, so a partial load failure surfaces
  as a `load/failed` finding instead of losing the rest of the project; `cache` is one `Map` shared by
  every `load()` call within a single `check`/`fix` invocation, so an expensive prepare step runs once
  per invocation, not once per re-ask round or edit preview. `UpgradePlugin.rules` merges into the
  built-in rules; an id colliding with a built-in one is a load error naming both, and that rule is
  dropped from the merge. `UpgradePlugin.sandbox` adds sandbox config rewrites keyed by a module-list
  entry's full `use` string, in any package scope or as a local path; a key the built-in table
  already rewrites is a load error naming the plugin and the key, and the built-in rewrite stays in
  force; a key that matches no module-list entry is a `sandbox/unmatched-entry` warning naming it.
  `sandboxBootInput`'s `entries` option takes the same keys and throws on a colliding one; its
  result's `unmatched` lists the keys that matched nothing.
  `PLUGIN_API_VERSION` (`1`) names the plugin API version, covering every type `./plugin` exports
  (`UpgradePlugin`, `LoadResult`, `LoadedProject`, `SwitchEditsResult`, `Rule` and its `needs`
  values, the rule contexts, `Finding`/`Edit` and the rest); a later addition to any of them is
  optional and raises it, and it never resets across majors. `createRuleContext(project,
  overrides?)` builds a `RuleContext` with defaults for a plugin's own rule tests.
  `locateSteps`/`locateModelFields` locate a pipeline's step array or a content
  type's fields object literal directly, for a project layout the built-in search does not recognize —
  additive, not a replacement: an empty result (or `undefined` from `locateModelFields`) falls back to
  the exact built-in search for that target, so a locator only answers for the layouts it actually
  recognizes. `dataModel?(root)` supplies the typed content model
  (`DataContentModel`/`DataContentType`/`DataContentField`) the `data` command's underscore-field
  counter needs for a project layout where it cannot be read from a `content-default` module's config;
  `check`/`fix` also derives `LoadedProject.contentModel` from it when `load()` did not set the field
  directly, and `DataContentModel.file` (falling back to `LoadedProject.configFile`) is where a
  verified-zero-count rename is spliced in. `switchEdits?(ctx, relayPipelines)` supplies
  `offer/event-queue`'s switch (edits as the all-or-nothing parts `combineEditParts` takes, plus
  deployment markers) for a project layout where events-direct is not a `kestrel.config.ts` module-list
  entry; the built-in rule always runs its own gates first (an open event-payload or emits finding, the
  serverless markers) and only asks the hook for the edits and any extra markers, adding them to its own
  rather than replacing them. Once the switch's edits are known (built-in or a plugin's), one boot
  preview of that full set is the sole authority on whether the switch actually happened — with or
  without a plugin: the offer blocks unless the booted module list shows events-queue and not
  events-direct, naming the plugin's own `switchEdits` when one supplied it. A literal
  `"...events-direct"` string, in any quote style and found by walking the parsed AST so a comment or a
  partial match never counts, decides nothing on its own; it only improves the blocker's message, naming
  the file and site to edit, so a module list built by a helper function or an imported constant is
  checked exactly the same way. `verifyEdits(edits, { pipelines })` is the
  diffed, higher-level form of the lower-level `previewBoot`: it folds a boot-preview error diff together
  with whether every named pipeline was actually checked, so a rule cannot mistake an unchecked pipeline
  for a verified one; a preview never applies an edit whose target lies outside its own scratch copy,
  even through a symlink (a package inside the copy's own linked `node_modules`, say), refusing and
  reporting a `preview/edit-refused` finding naming the path and the reason instead of a path escaping
  back onto the real project — a package a switch's own edits add but that is not installed yet stays on
  its own existing "install it" line, never this finding, since the preview genuinely reloaded. A hook
  that throws (`dataModel`, so far) surfaces as a `plugin/hook-failed` error finding naming the plugin
  and the hook, in `check`/`fix` and in `data`, instead of being silently swallowed. `AskFix.closedChoices:
  true` marks a question's `choices` as the complete, exhaustive answer set; only then is an answer
  validated against it, rejected rather than passed through when it does not match — a rejected
  `--answers` value exits `fix` with 2, naming the id and the value, on every `fix` run, `--write` or
  not, the same as an unknown id; a rejected TTY answer is asked again — a question whose `choices` are
  only a default or example is never validated, since the rule parses the raw answer itself.
  `pipelines/verified-user`'s path question is one such closed set: choosing "other" or "split
  manually" now goes manual (pick the path by hand) instead of re-asking the same question forever.
  `LoadedProject.pipelineFiles`
  is a list of `{ file, pipelines }`, more than one name per entry for a layout keeping several
  pipelines in one file, so a rule that walks every pipeline file reports at most once per file. A
  plugin's own `load()` (a config import, a prepare step) runs unconditionally, before any consent
  question — `--run-setup` only ever gates a module's own `setup()`. `--data-report`'s parsed content
  lands in the separate `LoadedProject.dataReport`, so a plugin's own `load()`-stored `data` survives a
  `data`-report run. The edit, verify and all-or-nothing combine primitives (`applyEdits`,
  `verifiesAfterEdit`, `combineEditParts`), the AST reading primitives a locator is written with,
  `insertPipelineStep`, `insertStepAfterEmitOutsideGroup` (and `emitStepIsLocatable`),
  `renameContentField`, `replaceModuleListEntry`, `insertTriggers`/`insertTrigger`,
  `createPipelineFile`/`newPipelineFileContent` and `swapPipelineSteps` are published from a
  `@michaelthielemann/kestrel-upgrade/codemods` export, so a plugin's own rule or locator never needs a
  second copy of this engine's edit machinery.
- `kestrel-upgrade` gains rules for the `media`/`images`/`delivery-static`/`authz-roles` change:
  `modules/delivery-media` auto-migrates `delivery-static`'s removed `media` option to `publicCopy` on
  `media-default`/`images-default` and a `reservedPaths` entry on `delivery-static`, falling back to
  manual when `reservedPaths` already has entries it cannot safely merge into;
  `modules/media-public-path` auto-fixes (warning) `images-default`'s `publicPath` not matching
  `media-default`'s; `pipelines/media-serve` scaffolds `serveMediaFile.ts`/`serveImageVariant.ts` and
  their HTTP triggers (auto) when the project has a pipelines directory to create them in, and reports
  (manual) an `authz-roles` `anonymous` list missing `media.read` for a `publicCopy` that needs it;
  `runtime/authz-anonymous-floor` reports (no fix) that a signed-in caller now also holds whatever
  `authz-roles`'s `anonymous` list grants; `imports/removed-export` reports (manual) custom code
  importing `rewriteMedia`, `MediaMatch`, `MediaConfig` or `contentTypeByExtension` from
  `kestrel-delivery-static/impl`, or calling the removed `migrateKeys`; `pipelines/media-repair`
  scaffolds `repairPublicMedia.ts`/`syncPublicMedia.ts` and their admin/cron triggers (auto) when
  `publicCopy` is set and neither `media.syncPublic` nor `images.syncPublic` runs anywhere;
  `pipelines/images-resume-cron` reports (manual) images-default configured without a cron-triggered
  `images.resume`; `pipelines/media-delete-order` auto-swaps `images.remove`/`images.removeMany` run
  before the `media.remove`/`media.removeFolder` they depend on, and reports (info) a
  `media.removeFolder` missing `events.emit:media.deleted` afterwards; `runtime/anonymous-media-list`
  reports (info) an anonymous `media.read` grant while `anonymousList` stays at its `"ids"` default;
  `responses/binary-cache-control` reports (info) a local module mentioning `cache-control` near a
  binary step result; `pipelines/images-plan` reports (manual) a pipeline calling `images.plan`
  directly, since the right replacement depends on delivery mode and lane adoption;
  `modules/images-media-option` removes (auto) `images-default`'s removed `media` option, an error for
  `media_items` and a warning for another collection whose owner must provide `media@1` now;
  `modules/references-media-target` turns (auto, warning) a `references-default` target on
  `media_items` into `{ media: true }` when `media-default` is configured, and reports (info) a target on
  any other collection; `events/images-variants-changed` reports (info) a pipeline on `media.updated`
  that does not also listen to `images.variantsChanged`.
  `types/breaking-signatures` and `responses/breaking-step-shapes` are extended for `Media`/`Images`'s own shape
  changes and the `media.*`/`images.*` steps affected. Three `data` command checks:
  `data/media-layout` (error) runs the detection of the storage migrations `media-default` and
  `images-default` export under `./storage` and names the pending migration and
  `kestrel upgrade migrate`, for data their `setup()` now refuses (a warning when the installed
  release has no `./storage` export); `data/site-media-leftovers` (warning, manual) names the entries still sitting
  under the 5.x delivery-static media export directory other than the `<id>/` directories of stored
  items, where `media.syncPublic` writes its public copies; `data/blobstore-tmp-suffix` (info) lists stored
  filesystem-blobstore keys already ending in the suffix 6.0.0 reserves for its own atomic writes. An
  edit can also create a brand-new file (a `create` edit, refused if the path already exists, or if a
  second edit races to create the same one) — how `pipelines/media-serve` and `pipelines/media-repair`
  scaffold their pipeline files. See `docs/upgrading.md`.

- `events-queue` coalesces: an event whose data carries a string `coalesceKey` is queued at most
  once per subscribed pipeline and key while an earlier row of that key has not started; a claim,
  by the worker, a lane's own loop or the relay, clears the key so a fresh event with the same key
  can be enqueued again once that row is running. A key found on some other, non-pending row (for
  example one a pre-6.0 process claimed without knowing the column) is cleared and the row written,
  instead of the event being silently dropped. When a row fails, only the newest pending row of its
  key is kept and the others are marked `done` (superseded) instead of being retried or
  dead-lettered, so repeated requests for the same work during an outage do not pile up retries and
  dead letters. Rows keep their key in a new `originKey` column, which no claim clears.
- `events-queue` runs named lanes: `lanes: { "<lane>": ["<pipeline>", …] }` gives each lane its own
  worker loop; a lane naming a pipeline the booted manifest does not know, or one no event trigger
  runs, fails boot at `attach()`, naming the lane and the pipeline. Each lane's loop claims and
  runs one row at a time, retrying at once rather than waiting `pollMs` when it loses a claim race
  to another process; a claim that instead fails outright (a persistence error) is logged and waits
  `pollMs`, never spinning. A due row of one lane never
  waits for a row of another lane or of the main loop (the implicit lane for every pipeline `lanes`
  does not name), and the relay never claims a lane row. Each lane's claim also reclaims that
  lane's own expired locks, so a crashed process's row is retried by its own lane without waiting
  for the main loop. The main loop re-scans, at most every 30 seconds in every process and again at
  once in the process that served it right after `events.retryDead`, for a lane it does not know of
  still holding a row, and starts that lane's loop; a lane found this way keeps its loop across that
  process's own later `stopWorker`/`startWorker` pairs too, so a lane dropped from the config (or a
  retried dead row of one) never strands its rows.
  `events.readQueueStatus` reports every lane this process currently knows of — configured, or
  found holding a row — with `pending`, `running` and `oldestPendingAt` under `lanes`.
- `events-queue` delays a pipeline's rows: `delayMs: { "<pipeline>": <ms> }` writes the rows of that
  pipeline, at `enqueue` and at fan-out, with `availableAt` that many milliseconds later. With
  `coalesceKey` this is a fixed window: an event with the same key joins the pending row without
  moving it, and the row runs once when the window ends. A delayed pipeline is never relayed and is
  reported `queued`. `attach()` rejects an entry naming an unknown pipeline or one no event trigger
  runs, and a delayed pipeline that an array `relayPipelines` also names. The README states that
  coalescing keeps the first event's payload.
- **Published outputs are refreshed when what they show changes.** `delivery-static` records, per
  output and locale, what its render read — the paths `site.resolveLinks` answered, and every read
  the renderer made through this instance in the same process — and `delivery.markDependents:<type>`
  marks every published output that read a changed document, a list the store now puts the document
  in, or a link whose path or published state changed; outputs whose dependencies are unknown are
  marked by every change, drafts never. Marked outputs are rendered at once and never inside the
  marking request: with `dependencies.render: "events"` as one `delivery.outputStale` job per output
  through `events@1` (`delivery.republishOutput`, coalesced by the queue), with `"background"`
  (default) by the module's own loop in the process that marked them. Renders time out after
  `dependencies.renderTimeoutSeconds`; a failed re-render keeps the previous output and is retried
  after `dependencies.backoffSeconds`, up to `dependencies.maxAttempts`. Every change and every
  removal of a path's files is numbered by a sequence in `delivery_state` and recorded in
  `delivery_changes` (the last 10 000 are kept); a render, in any process, that read something a
  change numbered after its start touched, or that wrote a path whose files were removed meanwhile,
  marks its output again once it has committed. No clock is compared.
  `delivery.markAll:<type>`
  marks every output of a type, `delivery.checkBuild` marks everything once per new `payload.build`
  and stores the build only after marking succeeded, `delivery.resumeStale` releases expired claims,
  removes tombstones and orphaned dependency sets and re-raises marks left behind,
  `delivery.retryStale` retries failed re-renders, and `delivery.readStaleStatus` answers
  `{ stale, failed, rendering, unknown, oldestStaleAt, abandoned }`. `readStatus` rows and `_delivery`
  gain `stale`, `staleSince`, `staleFailed`, `staleError` and `dependencies`. With `"events"`, boot
  fails unless triggers run `delivery.republishOutput` on `delivery.outputStale` and
  `delivery.exportIndexes` on `delivery.indexesStale` (plus `delivery.exportLlmsFull` on
  `delivery.llmsStale` with `llms.full`), and under `events-direct`.
- `delivery-static` writes `sitemap.xml` and `robots.txt` next to `llms.txt`.
  `delivery.exportIndexes` writes sitemap.xml, robots.txt and llms.txt from the database alone;
  `delivery.exportLlmsFull` writes llms-full.txt from the stored HTML. Both list every output that
  serves a file — `live`, or `error` with a path, so a renderer outage empties nothing — re-checked
  against its published document (read in batches of up to 50 documents per type and locale, with a turn
  of the event loop between two reads, so an export over a large site does not hold up requests and
  saves), without `noindex` pages, one entry per URL (the `live` row first),
  sorted by URL; while published documents exist but none has a rendered output, sitemap.xml and
  llms.txt are left as they are and robots.txt is still written. sitemap.xml has absolute `<loc>`s,
  `<lastmod>` from the document's `updatedAt` for `live` outputs, and `hreflang` alternates with
  `x-default` across a document's locales; while no page is listed there is no sitemap.xml, since
  the sitemaps.org schema needs at least one `<url>`. robots.txt takes `robots.policy` (`allow` or `disallow`;
  unset: `allow` under `NODE_ENV=production`, otherwise `disallow`, with a boot warning),
  `robots.extra` lines and a `Sitemap:` line when a sitemap.xml is written. With `sitemap: false` or
  without `siteUrl` there is no sitemap, one that still holds what an earlier export wrote is removed
  and one of the site's own stays; without `siteUrl` boot warns. Without `llms.full` an llms-full.txt
  is removed only while it holds what an export wrote. Unchanged files are not written again within a process.
  llms-full.txt is encoded, hashed and assembled in pieces of a few hundred kilobytes with a turn of the event loop
  between two pieces, so a file of many megabytes does not hold up requests and saves either.
  The result gains `_indexes: { entries }` or `_llmsFull: { entries }`, and
  `delivery.readStaleStatus` answers `exports: { indexes, llmsFull }` with each export's last `at`,
  `entries`, `error` and `skipped` (no list written because no output is rendered yet).
  `robots: false` leaves robots.txt to the site; a `siteUrl` with a base path warns at boot, since
  crawlers read robots.txt only at the host's root. `normalizeSiteUrl` and `pageUrl` from the dependency-free subpath
  `kestrel-delivery-static/site-url` give the URL form the sitemap uses, for a canonical link that
  must match it, also in page code that runs in the browser.
- `delivery.requestIndexes` asks for those exports without running them: coalesced
  `delivery.indexesStale` (`coalesceKey: "indexes"`) and, with `llms.full`, `delivery.llmsStale`
  events with `"events"`; with `"background"`, the loop exports the index files
  `dependencies.indexesDelayMs` (default 1000) after the first request, before its next batch of
  re-renders, retries a failed export with `dependencies.backoffSeconds` without holding up the
  renders (a new request still exports after its own window), and exports llms-full.txt once no
  render is due and no index window is open, letting a due index export run between the pages it
  reads. A re-render asks for llms-full.txt every
  time and for the index files only when the output's path changed or it started or stopped serving
  a file. `delivery.resumeStale` asks for the index files on every run and for llms-full.txt while
  its last export failed.
- `delivery.checkBuild` also renders everything again after a database restore with an unchanged
  build. The new steps `replication.checkRestored` (replication-sqlite) and `backup.checkRestored`
  (backup-blobstore) add `result._databaseRestoredAt`: the start of the boot that wrote the latest
  reported restore of the file, read from the `<file>.restored-at` sidecar, which gains
  `"reported": true` for such a restore, or `null`; put the one whose `file` is the database directly
  before `delivery.checkBuild` in the boot pipeline, since a step in between that writes `result`
  drops the member. Without one before it, no later step in that pipeline may write `result`: boot
  fails with `optional-read-order` for `["delivery.checkBuild", "delivery.resumeStale"]`. No trigger
  runs that pipeline at boot; the host runs it once after `start()` with
  `kestrel.run(name, { trigger: { kind: "event", name: "boot" }, payload: { build } })`, and without
  that run nothing is detected, exported at boot or removed as orphaned. A prepared restore (`replication.prepareRestore`, `backup.restore`) and
  backup-blobstore's restore of a missing file under `restoreOnStart` are reported, so on an
  ephemeral disk with backup-blobstore every start renders everything again. Both modules write the
  sidecar atomically before the restored file is moved into place. The check handles each value once
  and stores it in `delivery_state` last, so a restore whose boot stopped before the check or whose
  marking failed is handled by the next start, and logs a warning. replication-sqlite's rebuild of a
  missing file under `restoreOnStart`, unless the generation it restores from was placed with
  `origin.json` (replication-sqlite README, "Replica layout"), and a database file copied into place by
  hand are no restore here; run `delivery.markAll` for every delivered type after one. The result gains `restored`.
  `kestrel upgrade` reports a pipeline that runs `delivery.checkBuild` without a `checkRestored` step
  directly before it, offering the step of either module only when its `file` is the
  `persistence-sqlite` file (`delivery/restore-check`).
- `delivery.resumeStale` removes, once per database that held status rows at setup, page files under
  `prefix` at paths no status row has (left behind by older versions after a failed render and a slug
  change; listed under Breaking), logging each; it waits while outputs are marked or rendering, while
  no output is `live` or a published document has no `live` output, and until `delivery.checkBuild`
  ran in the process, gives up a run during which a page started to render, removes only
  paths a run at least `claimTtlSeconds` after the first still finds unowned, checking each one again
  right before its removal, removes nothing when more paths look orphaned than status rows own, and leaves the
  root page, renderer assets, media copies, `reservedPaths` and the paths at and below a directory
  that holds a robots.txt, sitemap.xml or llms.txt (another site below `prefix`) alone. A failure of this removal is
  logged and retried on the next run without failing the recovery pass. The result gains `orphans`.
- `@michaelthielemann/kestrel/reads`: `observeReads`, `noteRead` and `unobserved`, one read scope per
  async context kept on `globalThis`; `noteRead` keeps a plain JSON copy of what it is given, and only
  while a scope is open. `content-default` notes the documents, single types and lists it
  answers, `media-default` the media items, `site-default` the resolved document or missed slug
  lookup and one path per resolved link; `redirects-default`'s lookup is not noted.
- The `site@1` contract tests check that a `kestrel:` reference held by any field, also one the model
  does not declare, resolves; a third-party `site@1` provider has to pass that case too.
- `examples/minimal` re-renders the pages that show a changed page, the settings or a media item in
  the background (`pageDependents`, `settingsDependents`, `mediaDependents`, `resumeStalePages`);
  `setSettings` writes inside an atomic group and emits `settings.updated`, and `publishPage`,
  `unpublishPage` and `settingsDependents` request `llms.txt` instead of exporting it in the request.
- `@michaelthielemann/kestrel-upgrade`'s plugin API gains `Rule.needs: "source"` and the
  `SourceRuleContext` such a rule declares itself with (`root`, `scratch`, `readFile`, `answers` — no
  loaded project, boot check or preview, both exported from the root entry alongside `Rule` and
  `RuleContext`): it runs whether or not the project itself loaded this round, so the built-in
  `deps/kestrel-range`, `deps/pre-install` and `types/breaking-signatures` — now on this path — still
  find and fix or report what never needed the project, even when a plugin's own `load()` failed or
  the installed config throws on import; the report still carries the load failure as its own finding
  alongside them, and `report.tiers.source` is `"failed"`, not `"not-run"`, when this happens.
  `fix --write` applies a source rule's edit the same as any other, and both its own "run pnpm
  install..." line and its dry-run's no-preview fallback point at running `check` again once it is
  installed. A rule's own `check()` throwing — its own bug, or a `needs: "source"` rule reaching into
  a project it was never given — becomes a `plugin/hook-failed` finding naming the rule instead of
  aborting the run for every other one. Every rule without `needs` keeps running only once the
  project loaded, exactly as before.
- `kestrel-upgrade`: `KESTREL_UPGRADE_FORCE_MAJOR=6` in the environment opens `check`/`fix`'s load and
  boot tiers against a build whose own `package.json` does not report major `6` yet — testing a build
  from this branch before it is published, say — the same way a real 6.0.0 install would. A CLI/
  environment escape hatch only: `RunUpgradeCliOptions`, `UpgradePlugin` and `Rule` gain nothing.
- `site-default` routed mode: config `routes` (per type `slugField`, `home`, `liveWhen`,
  `labelField`), `prefixPrimary` and `reservedPaths`; `{}` behaves as before. A routed type's public
  path is unique per locale across all routed types; a save that takes a held path answers `CONFLICT`
  naming path, locale and occupant, a reserved path or a leading locale code `VALIDATION` on the slug
  field. New steps `site.indexPath:<t>` (last in a routed write's atomic group), `site.announcePaths`
  (right after it), `site.resumePaths`, `site.planRebuild`/`site.applyRebuild`, `site.previewPath:<t>`
  and `site.attachPaths:<t>`; `site.resolve` answers carry `_paths`. The module raises
  `site.pathsMoved` with `{ moves: [{ type, id, locale, from, to, seq }] }` after every run that
  changed a reachable path. Routed mode needs `persistence@1` and `events@1` (now `optional` for the
  module) and stores `site_docs`, `site_paths`, `site_runs` and `site_meta`; boot fails when a
  pipeline writes a routed type without the index steps, or reads it with another `home` or
  `slugField`.
- `redirects-default` automatic redirects: `redirects.recordMoves` applies `site.pathsMoved` moves.
  An old path answers 301 to its document's current path in `redirects.lookup`, `redirects.export` and
  `redirects.render`, with no chains; the outcome does not depend on the order, repetition or replay
  of the moves, and two documents swapping paths in one run leave both paths unredirected. Editor rules
  take precedence and come first in `redirects.json`; an automatic redirect whose target an editor
  rule matches is skipped and logged, and `redirects.validate` rejects an editor rule whose target is
  an automatic redirect's source. `redirects.listAuto` and `redirects.removeAuto` (a removed automatic
  redirect stays removed when the move that created it is replayed).
- `delivery-static`: `delivery.markMoved` runs on `site.pathsMoved` and marks the moved documents'
  own outputs and every output linking to one of them at an old path; the re-render stores each at
  its new path and removes the old files. A moved document's own outputs are found by their stored
  status rows, so the pages a 5.x release delivered move with a renamed parent or mount as well.
  `site-default`'s `./impl` exports `createSitePaths`.
- `examples/minimal` routes its pages through `site-default`: page writes end their atomic group with
  `site.indexPath:pages` followed by `site.announcePaths`, `site.pathsMoved` feeds automatic
  redirects and re-renders, `resumePaths` runs every minute, and `rebuildPathsAfterMigrations` runs
  on `migrations.applied`. New routes `POST /admin/paths/rebuild`, `POST /admin/pages/path-preview`,
  `GET /admin/redirects/auto` and `DELETE /admin/redirects/auto/*path`; page answers carry `_paths`,
  and `pages.slug` is no longer `unique`.
- `site-default` subpages: `routes.<t>.parentField` (a non-localized `ref` to the same type, on the
  `mountTarget` type, default `pages`) prefixes a document's path with its parent's, per locale. A
  cycle, a chain deeper than `maxDepth` (default 16), a missing parent and the home page as parent
  are field errors; deleting a page with subpages is a `CONFLICT`. Renaming or re-parenting moves every
  subpage. A save that would change more than `maxCascade` rows (documents × locales, default 1000) is
  rejected with a field error naming the key. A published subpage stays reachable under a parent that
  is not published, with the parent's slug as a segment. New step `site.readTree:<t>`;
  `site.previewPath` takes `parent` and reports `exposesParentSlug`. A routed type with a parent
  field and a `unique` slug fails setup. `examples/minimal` gains `pages.parent` and
  `GET /admin/pages/tree`.
- `site-default` mounted collections: `routes.<t>.mount: true` with `mounts: { type, field }` places a
  collection under the page the stored assignment names, or at the top level without one. New steps
  `site.indexMounts` (last in the atomic group of a write to the mounts type, followed by
  `site.announcePaths`; boot fails otherwise) and `site.route:<t>` (ends the run with
  `{ route: { type } }` for a reachable document of another routed type). The mount page cannot be
  removed while it holds a collection.
- `site.readTree` answers each document's per-locale `live` state next to its paths.
- `kestrel-upgrade fix --write` applies findings that only appear after earlier edits in the same
  run, for at most five passes; a finding already handled is not applied again. An `--answers` id no
  pass asked is ignored with a warning on stderr instead of exiting 2. With `--json`, `fix --write`
  prints the report of every pass, including findings the last pass's edits brought up.
- `kestrel-upgrade` rules `site/routed-slug-unique` (removes `unique` from a routed type's slug
  field), `site/path-wiring`, `site/path-events`, `redirects/requires-persistence` and
  `imports/redirects-impl`.
- A step can set response headers: `Context.responseHeaders` (declared in the step's `writes`) goes
  out with the HTTP response of a successful run, beneath the mandatory headers, and `RunResult`
  carries it as `headers`. `UnsupportedMediaType` is exported next to `BodyTooLarge`.
- `@michaelthielemann/kestrel-contracts/helpers/session`: `requestToken`, `sessionCookie`,
  `clearedSessionCookie`, `crossOriginRefusal` and `SESSION_COOKIE`, shared by the authn modules. The
  shared `authn@1` step suite checks the session cookie and the same-origin rule, and its fixture
  takes the module's `sessionTtlSeconds`.
- `authn/multi` records when a session's password was last checked and adds
  `authn.requireRecentAuth:<seconds>`, which answers `403 REAUTH_REQUIRED` (with
  `details.maxAgeSeconds`) when that is longer ago than the window, and `authn.confirmPassword`, which
  checks the caller's password and renews the time. `changePassword` renews it for the session that
  made the change.
- `RunEndEvent` carries `details` (for a failure), `ip` and `identityId`; the `events.emit` envelope
  carries `ip`. `audit-persistence` stores `ip` on every entry, takes the event's `id` into `params.id`,
  and records security entries on its own: `auth.failed` for a failed login or password check (with the
  attempted username), `access.denied` for a 403 and `access.rateLimited` for a 429, each with the client
  address, pipeline, step and code; denied and rate-limited entries at most once a minute per address,
  identity, pipeline and step, with `params.suppressed`. New config `securityEvents` (default `true`) and
  `failedSteps`. `authn.login` answers a failed login with `details.username`; a username or email over
  320 characters is refused with 400 at every login and at `mfa.startSetup`.
- `ratelimit-memory` buckets take a `key` — `ip` (default), `username` (the body field `field` names,
  `username` or `email`, normalized and kept as a digest; a name over 320 characters is refused with 400)
  or `identity` (the signed-in user) — an optional `maxBlockSeconds` that doubles the block after each
  further exceeded window up to that bound, and `counts: "failures"`, which counts only runs that fail
  after the check and clears the key on a success; it holds each attempt while it runs, so parallel
  requests get no more than `limit` through. An `ip` bucket counts an IPv6
  address by its /64 and an IPv4-mapped address as its IPv4 address. `clientKey` and `usernameKey` are
  exported.
- Known devices at sign-in: a `ratelimit-memory` `username` bucket takes `knownDevices`, a budget of its
  own for each device holding a valid device cookie for the account it names, counted in place of the
  account's, so a third party who blocks an account for unknown devices no longer locks its owner out.
  The new step `ratelimit.rememberDevice:<bucket>`, after the login, hands out that cookie:
  `__Host-kestrel_device`, `HttpOnly`, `Secure`, `SameSite=Strict`, bound to the exact name of the
  signed-in account (only when the body field of the bucket names it), signed with
  HMAC-SHA-256 under the new module config `deviceCookies` (`secretKey`, `previousSecretKeys`,
  `maxAgeSeconds` default 30 days, `secure`). A device that uses up its budget, a cookie for another
  account or an expired one counts against the account as before. The check leaves `knownDevice` on the
  context (a `Context` augmentation in `@michaelthielemann/kestrel-contracts/knownDevice`), and
  `mfa.check` neither counts nor applies its lock for such a request.
- `Context.responseCookies` (a `string[]`): further `set-cookie` values a step adds to a successful HTTP
  response, each sent as a header of its own after the one in `responseHeaders`. It reaches `RunResult`
  as `cookies` and `HttpResponse` as `cookies`; the core HTTP server and `kestrel-h3` send them.
- New package `@michaelthielemann/kestrel-mfa-totp` (module `mfa/totp`): a second factor for any `authn@1`
  module — time-based one-time codes (RFC 6238) with ten single-use recovery codes of 125 bits, kept as
  keyed digests, the secret sealed with AES-256-GCM under a configured key, each code accepted once, and
  the factor locked after ten wrong codes in a row, each counted before it is checked (429, for longer
  each time; `maxFailures`, `lockSeconds`). A reset answers a one-time enrollment code that setting up
  the new factor requires (`requireEnrollmentCode` extends that to accounts that never had one, once any
  account has a confirmed factor). `previousSecretKeys` keeps factors working across a key change; a
  factor no key opens answers codes as wrong instead of failing the login. Steps `mfa.check` (after
  `authn.login`; 401 `SECOND_FACTOR_REQUIRED` / `SECOND_FACTOR_SETUP_REQUIRED`, ending the session the
  login opened), `mfa.startSetup`, `mfa.reset`, `mfa.forget` and `mfa.listEnrolled`; config `issuer`,
  `secretKey`, `previousSecretKeys`, `enforce`, `recoveryCodes`, `maxFailures`, `lockSeconds`, `requireEnrollmentCode`.
  `authn-multi` adds `authn.endSessions`, and both authn modules accept a `code` in the login body for
  such a step.
- A trash for `media/default`. `media.trash` and `media.trashFolder` take items out of the library
  (list, search, folder counts, `media.get`, download, `media.serve`, export, public copy) and free
  their names, `media.restore` brings them back with the same id, key, `path`, folder and texts (as
  `<stem>-<n>.<ext>` when the name was taken meanwhile, listed in `renamed`), and `media.listTrash`
  lists them with `trashedAt` and `expiresAt`. A purge is a selection — `media.selectTrash`,
  `media.selectAllTrash` or `media.selectExpiredTrash` — followed by `media.purge`, which deletes for
  good. The steps that take `body.ids` accept 1 to 200 and answer per id with
  `{ ids, skipped: [{ id, reason }] }`; `media.trash` and `media.restore` put every id that is in the
  target state afterwards into `ids` and name the ones that already were in `unchanged`, and
  `media.trashFolder` answers `{ path, ids, unchanged }` the same way for its subtree, also once the
  folder is gone, so a repeated request reaches the steps after them again. New config `trashRetentionDays` (default 30). A trashed item
  stays ready for `media@1` until it is purged, so modules reading media through it keep what they
  derived; `media.remove` and `media.removeFolder` stay final deletes (see Breaking for the type
  changes). `media.trash`, `media.trashFolder` and `media.restore` also answer `trashVersions`, each item's
  trash version, which rises with every move into or out of the trash. A repeated purge finishes an
  item whose purge stopped halfway. `media.syncPublic` reads an item again before it removes its copy.
- `images/default` gains `images.hideMany` and `images.showMany` (on `result.ids`) and the collection
  `images_hidden`: a hidden item's variants are not served, exported, attached or copied publicly
  until it is shown again, while its rows and stored variants stay. Neither step raises
  `images.variantsChanged`. Both read `result.trashVersions` as well, so when a trash and a restore of the
  same item overlap, the move that happened last decides whether its variants are hidden. Both leave
  a request on the item before they set or lift the mark, so a hide or show whose public copies were
  not all removed or written is finished by `images.resume`. `Images` gains `hide`, `show` and
  `hidden`.
- `references/default` gains `references.dropReferenced:<target>`: it keeps the unreferenced ids in
  `result.ids` and adds each referenced one to `result.skipped` as `{ id, reason: "referenced" }`, so a
  purge leaves files a page still uses in the trash and reports them.
- `kestrel upgrade`'s `pipelines/media-delete-order` also checks that `media.purge` runs before
  `images.removeMany`.
- `examples/minimal` wires the trash: `GET /media/trash`, `POST /media/trash`,
  `POST /media/trash/folders/*path`, `POST /media/trash/restore`, `POST /media/trash/purge`,
  `POST /media/trash/empty` and a nightly `purgeExpiredMedia`; `media.trashed` and `media.restored`
  mark the pages that show a medium. `DELETE /media/:id` stays a final delete.
- `images/default`: **focus and crop.** New step `images.setFraming` (`params.id`, payload
  `{ focus?, crops? }`) replaces an item's framing: one focus rectangle and optional manual crops
  keyed by reduced aspect ratio (`"16:9"`), normalised to 0..1 on the original after its EXIF
  orientation, stored in the new collection `images_framing`. It answers `VALIDATION` for an invalid
  framing and `NOT_FOUND` for an item that is unknown, not ready, without variants or hidden. Only
  `cover` sizes are cut by it: from the manual crop of their ratio, else the largest rectangle of the
  ratio centred on the focus, else from the centre as without a framing; `inside` sizes never render
  again because of it. A size whose cut changes is planned again at the same path with its new
  dimensions (never enlarged), and the old variant is served until the new render is there; then the
  item raises `images.variantsChanged`, as it does at once when the focus changes. Placing,
  rendering and writing the public copies of one item run under a lease on the item in the new
  collection `images_items`, held by one process at a time: a call that finds the item held by
  another process stores what it was asked to (a framing, for instance), leaves a request and
  returns, and the holder places and renders the item again before it lets go, so the rows end on
  the stored framing and `?v=` changes only once new bytes are at the path. A request left after the holder let go
  is served by `images.resume` once `staleAfterMs` has passed, except that `images.showMany` takes
  the item itself then and writes its public copies. An `images.setFraming` that fails after it
  stored the framing, also because it could not leave its request, places and renders the item in
  the background; `images.resume` takes over a lease whose holder stopped once it
  has run out and serves a request left open. `variantCounts` counts a row rendered with another
  crop than the stored framing gives its size as `pending`.
  `images.attach` adds `focus` and `framing: { focus, crops, width, height, ratios: [{ key, sizes,
  manual, fits, crop }] }` to each item, `width` and `height` being the original's oriented
  dimensions. Ratio keys are exact, so sizes with nearly the same ratio get separate
  keys. A framing survives trash and restore and is deleted with the item's variants;
  `images_variants` gains `crop`, `renderedCrop`, `renders`, `originalWidth` and `originalHeight`. The new subpath
  `@michaelthielemann/kestrel-images-default/framing` imports nothing and exports the crop rules this
  module renders with (`ratioKey`, `centredCrop`, `cropForRatio`, `effectiveCrop`, `focusFits`,
  `parseFraming`, `formatCrop`, `parseCrop`), so an editor in the browser previews
  exactly the server's cut.
- `examples/minimal` wires `PUT /media/:id/framing` to `setMediaFraming` (`images.setFraming`, then
  `images.generate`, answering the item as `GET /media/:id` does, behind `media.write`) and grants
  `focus` to anonymous media reads; `kestrel upgrade` proposes `focus` in the anonymous media grant
  when `images.attach` runs.
- `images/default`: every entry of `variants[]` that `images.attach` lists carries `crop`, the part
  of the oriented original that the bytes at its `path` show, as `{ left, top, width, height }` in
  the form of `framing.ratios[].crop`, or `null` for the whole image (an `inside` size), the centred
  cut of the size's ratio, or a path without a finished render. It is the crop of the last finished
  render at the path, not the planned one. Two `done` entries with the same
  aspect ratio and an equal `crop` show the same picture, up to cuts that differ by a few pixels
  across the smaller one since the ratio test compares rounded dimensions, so a `srcset` combines
  only such entries.
  A cut whose edges each lie within one pixel of the centred cut counts as the centre:
  `cropForRatio` and `effectiveCrop` return `null` for it, it renders as the centred cut, and
  `framing.ratios[].crop` and `variants[].crop` list it as `null`, while `framing.ratios[].manual`
  still says whether a manual crop is stored. `images.syncPublic` gives a variant path a new `?v=`
  when it rewrites a public copy of another byte size, and renders a variant again whose key holds
  bytes of another size than its row records, as after a database restore. `examples/minimal` grants `variants[].crop`
  to anonymous media reads, and `kestrel upgrade` proposes it in the anonymous media grant when
  `images.attach` runs.
- `replication-sqlite`: `./wal` exports `walChecksum`, `walHeaderChecksum`, `FrameScanner` and the
  `WalChecksum` type; `createReplicationSqlite` takes an optional fourth argument,
  `ReplicationOptions` (`checkIntervalMs`, how often the WAL is compared with `checkpointBytes`
  between syncs).
- `replication-sqlite`: `ReplicationOptions` of `./impl` gains `copyBackBytes`, how many bytes of WAL frames
  not yet copied back into the database file a checkpoint leaves to a worker thread before it copies back
  the rest on the event loop's thread; 8 MiB by default. 0 leaves any such frames to a worker thread,
  `Infinity` none; a negative value or `NaN` makes `createReplicationSqlite` throw a `RangeError`.
- `blobstore-s3` has an `./admin` entry, `createS3Admin(config)`, for what `blobstore@1` does not
  offer. `listDetailed(prefix)` returns key, size, ETag (without quotes) and the server's
  modification time in milliseconds. `head(key)` returns the same for one key, or `Ok(null)`; a bucket
  that does not exist throws. `copy(from, to, { ifMatch? })` copies on the server with
  `MetadataDirective: "COPY"`, then reads the destination until it reports the source's size and the
  ETag the copy returned (an overwritten destination can look stale for a moment) and answers
  `VERIFY_FAILED` otherwise. With `ifMatch` it answers `PRECONDITION_FAILED` when the source no longer
  has that ETag. A store that enforces `x-amz-copy-source-if-match` writes nothing then, and its 412 is final;
  for a store that ignores the header or answers 501 or 400, the copy is made without the header, the
  ETag is compared before and after it, and a destination written from a changed source is removed
  again (`sourceCheck: "compare"` skips the header and suits a store that refuses every conditional
  request). Where the expected, the source's and the copy's ETag are plain content hashes, the ETag the
  copy reports is compared too, which catches an overwrite that reads of the source did not show yet. `details.reason`
  and `details.destinationRemoved` say what happened, and a `TRANSIENT` after the destination was
  written removes it and reports `destinationWritten` and `destinationRemoved`. Copying an object onto
  itself throws. A source above 5 GiB answers `PAYLOAD_TOO_LARGE`. `listDetailed` throws when a store
  reports a truncated page without a continuation token or repeats a token.
  `serverTime()` writes a probe object, lists until it shows and returns its `LastModified` with the
  skew against the local clock, because not every store sends a usable `Date` header; a probe it cannot
  delete afterwards does not fail the measurement, `leftover` names it.
  `probeCapabilities()` tests on scratch keys whether the store refuses a stale `If-None-Match: *`
  write, a stale `If-Match` write and a stale copy-source ETag and accepts the matching condition; a
  condition counts as supported only when both were seen, an ignored or rejected header or a store that
  refuses every conditional request reports `supported: false`. Every method answers `Result`:
  `TRANSIENT` after the SDK's retries, anything else, such as `AccessDenied`, throws. `blobstore@1` is
  unchanged.
- `blobstore-s3` takes `requestChecksumCalculation` (`WHEN_SUPPORTED` or `WHEN_REQUIRED`) in its
  config and passes it to the SDK. `WHEN_REQUIRED` stops the SDK from adding a checksum trailer to
  uploads, which some S3-compatible stores reject or ignore without verifying. Unset keeps the SDK
  default.
- `pnpm test:s3` runs every `packages/*/minio.test.ts` against the MinIO container, not only the one
  in `blobstore-s3`.
- `persistence@1`: `findMany` takes `withTotal` (type `FindManyOptions`, beside `FindOptions`). With
  `withTotal: false` the page has no `total` and the provider runs no count (`PageWithoutTotal`); the
  default and `true` count as before, so callers are unaffected. A caller that passes a
  boolean it only knows at run time gets `total?: number`. A custom `Persistence` provider or a
  wrapper that forwards `findMany` takes the new options and leaves `total` out when `withTotal` is
  `false`; `ownedPersistence` and `fakePersistence` do, and the contract suite checks it.
  `delivery/static`'s prefix scan passes `withTotal: false`.
- An atomic group that ran past `scopeTimeoutMs` answers `TRANSIENT` (503) with
  `details: { reason: "scope-timeout", pipeline }` in `persistence/sqlite` and in `fakePersistence`, so
  a client can tell it from the answer for a call that gave up waiting for the connection, which has
  no `reason`.
- A module may declare `quiesce(instance)`. `stop()` calls it first, synchronously, once, in reverse
  boot order, before the in-flight runs drain; a module stops starting work of its own there and
  lets started work finish. A hook that throws is logged and the shutdown goes on.
- `events-queue` quiesces at the start of `stop()`: the main loop, every lane and `events.relay`
  claim no further row, fan out nothing and scan for no lane, so no listener pipeline starts while
  the instance drains. A row already running finishes. Rows the main loop claimed in its batch but
  had not started go back to `pending`, unlocked, with their `attempts` and `coalesceKey` as before;
  a row whose `coalesceKey` a newer pending row took meanwhile goes back without it, and both rows
  are delivered.
  Everything left pending is delivered after the next start, or by another process on the same
  store. `emit` keeps writing rows meanwhile.
- `kestrel.config` takes `stepLog`: `"all"` (the default) writes one `step` log line per step,
  `"errors"` only for a step whose outcome is not `ok`, `"off"` none. Run observers, such as the ones
  of insights and audit, are unaffected in every mode, and the error lines for a thrown step or a
  failure with a cause are written as before. `runPipeline` from `@michaelthielemann/kestrel/runner`
  takes the same `stepLog` option.
- `kestrel status`, `kestrel backup`, `kestrel restore` and `kestrel update` run the matching commands of
  `@michaelthielemann/kestrel-ops` on the environments of `kestrel.environments.json`. The CLI does not
  depend on kestrel-ops and loads it only when one of them runs, from the project first, then from next to
  the CLI; without it they print how to install it and exit 2, and the other commands, `upgrade` included,
  never load kestrel-ops. `update` answers 2 while the installed kestrel-ops brings no update assistant,
  and 3 when a hard failure after the stop was rolled back automatically. `kestrel --help` lists the four commands; `kestrel update --help`
  lists `prepare`, `accept`, `rollback`, `status`, `resume`, `abort` and `cleanup`; `update prepare`, `bundle`,
  `deploy`, `verify` and `resume` pass the facts the project's host plugin returns from `ops()` to kestrel-ops, and
  the other `update` commands load no host plugin.
- The update assistant of `@michaelthielemann/kestrel-ops` (`runUpdate` from `./run`, `kestrel update`, and
  `node .kestrel-ops/run.mjs deploy` in a deploy job) moves a deployed environment with one instance to a new
  release. `update prepare` checks the environment read-only, plans the update on a copy of the newest replica
  generation (storage migrations of the release's module packages, the pending content migrations the host
  facts list in `contentMigrations`, their questions; the module packages also when a dependency of the project,
  such as a preset package, brings them along), rehearses the migrations on that copy without writing to
  the app's store, content migrations through a local start of the release, checks that no referenced original
  went missing, and writes a receipt with the version change and the plan hash into the backup location. `deploy` refuses a version change or a pending storage
  migration without a matching receipt, more than one instance, an active deployment and any earlier deploy run of
  the environment that is still open with exit 1 before anything changes, and with exit 2 a target that cannot
  check the release's readiness, a release that cannot clean the stored SVGs, which prepare refuses as well, a release
  configuration the target cannot apply (`UpdateTarget.checkReleaseConfiguration`, optional; prepare checks it
  without resolving the sources), and pending content migrations without `update.localBoot`; stages the release while the old one serves (a staging failure never stops the app); records
  the app's configuration, secret values only as salted fingerprints (also a plain value that contains one of the
  tool's credentials of 16 or more characters, or a shorter one as a token of its own, neither preceded nor followed
  by a letter, a digit, `_` or `-`, nor by a run of `.` and `/` with such a character beyond it, or as a URL's user
  or password; every other plain value, such as `kestrel-media`, `kestrel.example.net` or
  `https://kestrel.example.net/kestrel` for the access key `kestrel`, verbatim, so a rollback restores it, while
  `minioadmin.`, `s3://minioadmin` and `s3://kestrel` are fingerprints; a start command or health check endpoint
  that holds such a credential ends the deploy with exit 2 before it records anything, since a rollback restores
  both verbatim); stops the app and waits for the seal, except
  when the running versions name a runtime before 6, which writes none, or, with the running versions unknown, the
  stored data the pending storage migrations convert was written by a release before 6 (told by the modules' storage
  version rows and the oldest pending migration's `introducedIn`, not by `convertsFrom` alone); takes
  a verified cutover backup that records the running versions, pinned until `update cleanup` for a change of the
  major, unknown running versions or a pending storage migration, so no migration starts without one; migrates a copy
  of its database; promotes it, swaps the code and starts the release as one step; and verifies it with three
  outcomes, waiting up to `update.syncWindowSeconds` for the `applied.json` the release writes at its first sync
  and reading the instance and the crash events again once its waits ended: passed, failed (an automatic
  rollback to the cutover state, exit 3, or exit 1 when no previous release was left to start) or unverifiable (403, no
  connection, a release whose readiness still answers 503 with `state` or `code` `"booting"` when
  `update.readyTimeoutSeconds` ends, or a check that cannot read the store or the platform: the run halts with exit 1). Only after a
  passed verification are the older releases of the app deleted, the replaced one's code saved into the backup
  location first where the platform hands it out; a failed save does not keep it. When deleting them fails or is
  interrupted, the deploy ends with exit 1 because they can still start, `update resume` or `update accept`
  deletes them, and the gate of a later deploy refuses until they are. The saved code of earlier deploy runs that
  are closed and hold no pin is deleted then as well; a deploy whose credentials may not delete in the backup
  location leaves it with one warning naming its keys and still ends verified with exit 0, `update status` lists it
  (`savedCode`), and `backup prune` removes it once it is a day old (`savedCode` in its document). A
  hard failure after the stop and before the cutover backup is written starts the previous release again on the
  unchanged replica. A rollback promotes the cutover database again before any old release starts, copies back
  originals, replaces the delivery prefix and lists it again, restores the recorded configuration verbatim, starts
  the previous release and proves through `applied.json` or a marker row in its first snapshot (table
  `kestrel_ops_provenance`), within `update.syncWindowSeconds`, that it restored the cutover state; it reports the
  derived keys that differ from the
  cutover backup and releases the pin on it. Every rollback waits for the seal of the release it stops, the run's
  target versions once the new release started, whatever installation the target reports. `update rollback`, and
  `update abort` of a run whose new release started, stop the app first and take a verified safety backup of the
  stopped state; after `accept`, or once the
  stopped state holds what the new release wrote since its start, they show what would be lost and need the
  environment's name, and without it start the release again. A halted run whose verification fails again after
  its release wrote is held instead of rolled back automatically, and so is a deploy that `update resume` continues
  after a start an earlier process began; `update resume` of a run whose failed verification is recorded before its
  rollback began stops the app, asks when the release wrote and takes the safety backup as well; `update resume`
  of a rollback that already started the previous release on the promoted cutover state does not promote it again
  while the app runs that release, but waits for its readiness and verifies it again, and refuses with exit 1 and
  the release left running when that still fails; with the app stopped, and in `update rollback` and `update abort`
  of such a run, the stopped replica is compared with the generation that rollback promoted, and what the previous
  release wrote since is shown and needs the environment's name before a safety backup and the next promotion; a
  deploy (at its gate), `update rollback`, `update abort` and a resumed rollback refuse with exit 1 before they stop
  the app when this machine's clock is more than 30 s off the store's or the newest generation is stamped more than
  30 s ahead of it, since the promotion would refuse later; a rollback the check refuses with the app already
  stopped, such as one of a run whose new release never started, reads `rolling-back`, so `update resume` from a
  machine within the limit finishes it; the saved code
  of the release before a major change stays until `update cleanup`, so such a run rolls back across the major
  also after a later verified deploy, which then reads rolled back, while an unpinned superseded run is refused. The migration of the cutover copy downloads the cutover database again on every run, so a kill inside
  a content migration that is not idempotent is resumed from the same state; it refuses a migration the plan does
  not name, writes blobs to the app's store only as server-side copies or new keys and never over, or instead of,
  an existing key, cleans stored SVGs with the release's sanitize package, and applies content migrations through
  `update.localBoot`, a start of the release on the copy with exactly its configured environment and the host's
  `localBootEnv`, never a variable of the tool's own environment, and a build identity of its own. `update
  status` reads every update run of the environment from the backup location, so a deploy job's run shows on any
  machine, with the hosts it ran on, its state, the next command and the time and downtime of each step;
  `accept`, `rollback`, `resume`, `abort` and `cleanup` work on the newest deploy run that changed something (a
  later deploy the gate refused does not hide it) or the one `--run` names;
  `resume` refuses with exit 2 to continue a deploy from a process with another release than the run's (its
  versions or the content migrations of its host facts) and refuses a cutover plan that differs from the gate's.
  Every command but `status` takes the lock; `--json` prints `kestrel-ops/update-<command>@1`. The running
  versions are those the newest verified deploy put there, else those the target reports, else, in a deploy, the
  `versions.from` of the receipt its gate matched; a target's report never counts when it read the packages
  installed in the project the command runs from or inside a release directory of its own (`TargetFacts.packagesFrom`
  names the directory a target read them from), so `prepare` with the new release installed records them as
  unknown instead of as the new release's. With the running versions unknown, `prepare` warns that the deploy's stop
  will wait the whole `update.sealTimeoutSeconds` for a seal and names how to make the running runtime known,
  unless the stored data tells a release before 6.
  `kestrel.environments.json` takes an optional `update` block (`release.dir`, `localBoot`, the waits and
  `cleanupAfterDays`); its `readyTimeoutSeconds` bounds every start the tool makes, in a deploy and its
  verification, a rollback, an abort, `restore --backup` and `backup create --freeze`. `update bundle` writes `.kestrel-ops/` with the release's versions, the host facts, every
  target manifest the environments name and the module packages whose storage migrations a deploy runs;
  `run.mjs` hands `deploy`, `verify` and `update …` to `runUpdate`. `docs/operations.md` describes the flow.
- `kestrel-target-cloudfoundry` implements the update target of `kestrel-ops`: a preflight that reports
  instances, an active deployment, the health check type and whether `readyUrl` lets it check readiness, staging of the release while the app runs, reading
  and restoring the app's configuration, checking the release's manifest and its `vars` sources without changing the
  app, applying the release's manifest and making the staged droplet current
  while the app is stopped, a readiness probe whose 503 with `state` or `code` `"booting"` reads as a release still
  starting (`ReadyProbe` outcome `starting`), crash events, and listing, saving and deleting
  droplets and revisions. A droplet download that fails is tried three times before it is reported as failed; only
  a droplet of a container image counts as one whose bits the platform does not hand out.
- New package `@michaelthielemann/kestrel-target-cloudfoundry`: a `kestrel-ops` target for one app in a
  Cloud Foundry space, through the `cf` CLI. It reads state and instances through the v3 API and recognises
  a stopped app only with no instance in any state but `DOWN`. `status`, `backup create` (live or frozen)
  and `restore` into the environment end with exit 1 before anything is stopped or started while the app is scaled to
  more than one instance or to 0 instances, started or stopped, or while a deployment, such as a rolling
  push, is active; `backup list`, `verify`, `prune` and `restore --to local` never read the target. It acts
  only while cf targets the configured org and space and never names another app, so a static web server
  next to it in the same manifest is never touched; stop, start and the droplet change go to the app's guid
  through the v3 API, and `cf apply-manifest` and `cf logs` run only after `cf target` and the app's guid
  were read again. A stop waits until no instance shuts down any more, as a Cloud Controller with the
  `STOPPING` instance state reports it; when it sees no instance shut down, it waits `stopGraceSeconds`
  (default 15) after the stop request, covering the shutdown in which the replica is sealed. A stop, a start
  and the readiness wait repeat failed status reads, also a `cf curl` that ran out of time or ended by a
  signal, until their timeout; a stop whose request failed goes on once the app reads stopped, a failed stop
  says that the app may stay stopped, and a start whose request failed counts as done once the app reads
  started. A backup records the app's guid, droplet (null only when the app has none), newest revision and
  the names, never the values, of its environment variables, next to the installed versions of the
  packages the `package.json` in `dir` declares and the runtime packages they bring; without that file,
  none. `applyManifest()` reads the manifest as YAML 1.1 with merge keys, with dates and clock times kept as
  strings and integers kept digit for digit, as cf does, and applies only its version and the app's
  resolved entry through `cf apply-manifest --vars-file`, with the values in a 0600 file removed
  afterwards, also on failure, on exit and on SIGINT, SIGTERM or SIGHUP; no value is passed on a command
  line and `cf set-env` is never used. A placeholder without a source or with a dot, or an entry that
  scales the web process to another count than 1, ends with exit 2 before cf runs. cf runs with colored and
  trace output switched off.

- `redirects-default`: a rejected redirect rule carries a stable reason, so a client can show its own message.
  The `400` of `redirects.validate` (`PUT /redirects`) keeps its message, status and `code`, and its `details`
  become `{ row, field, reason, path? }`: `field` is `from`, `to` or `status`, `path` is the reserved prefix for
  `reserved-path` (for instance `/admin`) and the target for `automatic-redirect-loop`. `reason` is one of
  `blank`, `too-long`, `scheme-or-host`, `query-or-fragment`, `control-characters`, `backslash`,
  `dot-segments`, `adjacent-double-wildcards`, `too-many-wildcards`, `reserved-path` (all `from`);
  `blank`, `control-characters`, `backslash`, `protocol-relative`, `unsupported-scheme`, `invalid-url`,
  `embedded-credentials`, `placeholder-in-host`, `placeholder-out-of-range`, `placeholder-syntax`,
  `automatic-redirect-loop` (all `to`); `invalid-status` (`status`). A list that is not a list (`not-a-list`)
  or holds more than 1000 rules (`too-many-rules`) is rejected without `row` and `field`. Duplicate rules are
  not rejected. `redirects.export` and `POST /admin/publish-all/pages` report `redirects.skippedRules` next to
  `redirects.skipped`: the same rows, in the same order, as `{ row, field?, reason, path? }`, where each row
  beyond the 1000-rule limit is `{ row, reason: "too-many-rules" }`. The types `RedirectRuleReason`,
  `RedirectRuleField` and `RedirectRuleDetails`, the list `REDIRECT_RULE_REASONS` of every reason and the class
  `RedirectRuleError` are exported from `@michaelthielemann/kestrel-redirects-default/impl`. The `reason` of a
  `skippedRules` entry is declared as an enumeration of these values and `row` is required, in the manifest and
  in the OpenAPI description. A stored row whose `status` is neither text nor a number is skipped as
  `invalid-status` instead of making the list unreadable.
- `delivery-static`: `delivery.readIndexFile:<file>` answers one exported index file (`sitemap.xml`, `robots.txt`,
  `llms.txt` or `llms-full.txt`) as a binary result: the bytes stored at `<prefix><file>`, the content type the
  export writes it with (`application/xml; charset=utf-8` for sitemap.xml, `text/plain; charset=utf-8` for the
  others), the sha256 of the bytes as `ETag` and `Cache-Control: no-cache`. A file that is not there answers
  `NOT_FOUND` (404), a failed blob store read `TRANSIENT` (503). Any other argument fails boot with
  `step-argument`, so no request can name another key. The step checks no permission, since the files are public,
  and never starts an export. An origin without a static host in front answers `/sitemap.xml`, `/robots.txt`,
  `/llms.txt` and `/llms-full.txt` with it, byte for byte what the static host would serve.
  `@michaelthielemann/kestrel-delivery-static/impl` exports `INDEX_FILE_NAMES`, `INDEX_FILE_TYPES`,
  `isIndexFileName` and the types `IndexFile` and `IndexFileName`, and `Delivery` gains `readIndexFile(name)`.

### Changed

- `replication-sqlite`, `backup-blobstore`: a restore staged by `replication.prepareRestore` or `backup.restore`
  takes effect only when the process starts again on the same disk. On an ephemeral disk, such as Cloud Foundry,
  the next start is a new instance that never sees the staged file and comes back with the current data. The step
  summaries and the health note of a prepared restore say so, and `docs/operations.md` names
  `kestrel restore --backup` with backups taken on a schedule as the way to restore an app on such a host.
- `contracts`: the testing fake `fakePersistence` compares two strings without converting them to
  buffers unless one holds a surrogate, so filters and sorts over a few hundred rows run several times
  faster. The order stays the UTF-8 byte order that SQLite's binary collation uses.
- `kestrel-h3` answers a request body it could not read (closed connection, request timeout, other read
  error) itself with 400 or 408 and an `http` line, instead of rethrowing to the host's error handler,
  as the core server does.
- `media-default`: `media.list` without `limit` answers at most `defaultLimit` items (new config keys
  `maxLimit`, default 200, and `defaultLimit`, default `maxLimit`) with the full `total`, instead of the
  whole library; a `limit` above `maxLimit` answers 400, and a list by `ids` reads at most `maxLimit` of
  them (200 before).
- `content-default`: `content.list:<t>` without `limit` answers at most `defaultLimit` items (new config
  key, default `maxLimit`, 200 unless configured) instead of every match; `total` still counts every
  match. A client that relied on one unbounded page reads further pages with `offset`. `content@1`'s own
  `list()` is unchanged.
- `validate-jsonschema`: the HTML sanitizer keeps an element's `id` only when it starts with an ASCII
  letter and holds at most 64 ASCII letters, digits, `-` and `_`; any other `id` is dropped and the
  element kept. Stored content keeps such an id until its next save through `validate.sanitize`.
- `delivery-static`: a type's `home` is optional and has no default; without it the render passes no
  `home` to `site@1`, whose own rule applies (`site-default`: `"home"` for an unrouted type, the route's
  `home`, possibly none, for a routed one). A config that relied on the `"home"` default with a
  `site@1` provider using another default must set `home` explicitly.
- `site-default`: a routed type's rules take the route's `home` even when the route has none; the
  `"home"` default applies only to unrouted types.
- `delivery-static`: an output that is published but has no public path records the error
  `no public path` instead of `no <slugField>`.
- `core`: module code that throws while `boot()` registers or resolves steps is a `KestrelBootError`
  and, in `checkBoot()`, an entry in `errors`. A module's `steps()` that throws is `steps-threw` (a
  new `BootErrorCode`) and its `describe()` `describe-threw`, both naming the module; `checkBoot()`
  lists a pipeline using one of that module's steps in `notChecked`. A step factory that throws for
  a pipeline's argument is `step-argument`, and a factory step's `describe()` that throws for it
  `describe-threw`, unless either throws a `KestrelBootError` of its own, whose code is kept; both
  name the pipeline, the step and the module. `kestrel.steps.resolve()` throws only
  `KestrelBootError`. `content-default` refuses `content.get`/`content.list` combining a fixed
  filter with `fallback=true` with a `KestrelBootError` (`step-argument`).
- `media-default`: `media.reconcile` and `media.reconcileDelete` count a key as orphaned only when it
  has the module's own shape, `<prefix><id>/<name>`, and no item has that id, instead of every key
  under `prefix` without a row except a hard-coded `media-variants/`. `images-default`'s variants
  survive a deleting reconcile with its `prefix` nested under this module's (`media/variants/` under
  `media/`) or equal to it; a file directly under `prefix`, deeper than `<id>/<name>`, or under the id
  of an existing item is no longer reported.
- `media-default` provides `media@1`; `Media` extends `MediaFiles`. A delete ends the item's
  readiness before it removes any byte (`MediaStatus` gains `removing`): `media.serve` and
  `media.download` answer 404 during a delete instead of failing. A delete that stopped midway leaves
  the item invisible, its name free and its folder without it; every start of the module finishes
  such items, with or without `publicCopy`, and so does whatever meets one first (repeating the
  delete, an upload, rename or move to its name, a folder rename or delete, `media.update` of its id,
  `media.syncPublic`). `images-default` removes, when attached, the rows and private variants of every
  item `media@1` no longer reports as ready. Every reader of the module — `media.get`, `media.list`,
  `media.serve`, `media.download`, `media.syncPublic`, `media.export:<dir>` and `media@1` — asks one
  readiness rule, so `media.syncPublic` no longer treats an unknown status as ready and
  `media.export:<dir>` copies ready items only.
- `delivery-static` writes each status row with a version check, so a render that finishes after a
  newer write, an unpublish or a path change removes the files it wrote instead of keeping them, and
  marks its output again whenever that output is still served; an output live at a path whose files
  were just removed is marked again too. `delivery.unpublish`
  leaves a short-lived `deleted` row per locale, also for a locale that was never rendered, which
  `delivery.resumeStale` removes after `dependencies.claimTtlSeconds`; `readStatus`, `_delivery` and
  `llms.txt` never show it. A failed render keeps a previous `error` row's path, so its last live
  file is still tracked. New status rows get the id `<type>/<docId>/<locale>`; older rows keep theirs
  and gain `version: 0` at setup.
- `replication-sqlite`: `setup()` no longer silently skips restoring the database when the file
  already exists. When `restoreOnStart` is set and the file was not just restored from a pending
  marker or automatic restore in this same `setup()` call, `setup()` now checks whether the file
  was created during the current boot while the replica holds a restore point (judged against
  `Deps.bootStartedAt`, with a local fallback where the file system reports no birth time: whether
  any table holds a row) and fails naming the file and its `-wal`/`-shm` siblings if so, telling the operator to
  move them aside and start again — the shape of a misordered module list that would otherwise
  start from an empty database. A file just restored by `backup-blobstore` configured on the same
  file is recognized through a small sidecar file, `<file>.restored-at`, and skipped without either
  module naming the other. A birth time is treated as unavailable, not as a false alarm, both when
  the file system reports none and when it reports one identical to the change time (the signature
  of a file system that fakes birth time from change time). The blobstore is asked whether a
  restore point exists only for a file that already looks fresh (or whose birth time is
  unavailable); an old file is never checked against the blobstore at all, and a blobstore failure
  only fails the boot for a file that already looked fresh. Every other skip is now logged with its
  reason, where previously it was silent.
- `backup-blobstore`: `setup()` gets the same check as `replication-sqlite` — including the shared
  `<file>.restored-at` sidecar and the "move aside" wording — minus the row-count fallback, since
  the backed-up file is not necessarily SQLite; an unavailable birth time is only logged, not failed.
- `replication-sqlite`: teardown ships the frames committed since the last sync and then seals the
  generation. It no longer checkpoints, takes a due snapshot or prunes, so the time between a stop
  signal and the kill goes to the frames. A process that never synced and committed nothing writes
  nothing at teardown; one that never synced but committed takes the first snapshot at teardown, and that
  runs the passive checkpoint every snapshot runs before it reads.
- `replication-sqlite` names a new generation after the newest one the replica lists, one millisecond
  later where its own clock is behind, so a generation placed by a process whose clock runs ahead never
  sorts after this process's data. The snapshot's restore point keeps the time it was taken, so a restore
  to a point in time still finds it.
- `replication-sqlite`: the first sync after the first snapshot of a process writes a WAL segment even when
  nothing was committed since that snapshot, one holding the WAL header alone (one write per start), so the
  replica shows that the sync runs on an idle site. The segment counts towards `segments` of `sealed.json`
  like any other; applying it changes nothing, so a restore, also through `kestrel-ops` or by an earlier
  release, rebuilds the same database byte for byte. The verification of a `kestrel-ops` deploy, which needs a
  segment or a later snapshot of the release's own generation, therefore passes for a release on which nothing
  is written.
- A `reassignTo` value in `authn.verifyUser`'s request body or event hand-over no longer requires a
  `name` alongside `id`, and also accepts a bare user id string.
- `authn-single` and `authn-multi` share one behavioural test suite for the five steps both
  register (`login`, `identifyUser`, `requireUser`, `loadIdentity`, `logout`), also run against a
  new in-memory `authn@1` fake, so the three stay in lockstep.
- `revisions.read`/`restore`/`label` are now pinned to reject a revision id that belongs to another
  document or collection, and `images.serve`/`images.read` to never return another media item's
  variant for a matching size name.
- `persistence-sqlite`, `site-default`: `createOne`/`findOne`/`updateOne` now declare
  `output: { type: "object" }`; `site.resolveLinks` restates the `_links` field as its own
  `extendsOutput`, alongside `site.resolve`'s existing `output`.
- `openapi`: the fold that derives a pipeline's response schema from its steps' `describe().output`
  moved into `@michaelthielemann/kestrel/schema` (`resolveOutputSchema`, subpath-only); the
  generated OpenAPI document is unchanged except for one route's `required` array order (the
  `resolvePage` route in `examples/minimal`, now folded through a merge instead of passed through
  unchanged — same fields, alphabetical order).
- Every object schema in a step's `output`, `extendsOutput` or `extendsItems` now declares
  `required`, listing exactly the properties the step always returns. Responses are unchanged — the
  underlying data was always there — but the generated OpenAPI document now describes them
  precisely: a consumer's generated types stop marking an always-present field as optional (media
  item lists, folder listings, delivery, replication and link/reference reports, among others).
- `authn/single` and `authn/multi` check a password on the thread pool instead of blocking the event
  loop, and a login for an unknown or deactivated username derives a key against a throwaway hash of
  the same parameters, so it takes as long as one with a wrong password. Both packages export
  `verifyPasswordAsync`; `verifyPassword` is unchanged.
- `images-default`: `variants[].path` of a variant rendered again at a path that held bytes before
  (after a re-crop, a reset to the centre, a changed size or format, a repair by `images.resume`, or
  a size registered again after a prune) ends in `?v=<token>`. The token is a short hash of the row
  and a count raised once new bytes are at the path or its public copy (a render marked `done`
  after its bytes are at the path, a failed attempt whose bytes could not be taken back, or
  `images.syncPublic` rewriting a public copy of another byte size) and when `images.syncPublic`
  sets a variant pending again whose key holds bytes of another size than its row records, so it changes only then and
  never comes back for that path, also when a crop is set back to an earlier one or the framing is
  reset. The query appears from a row's second finished
  render on, or once `images.syncPublic` rewrote its public copy of another byte size; a row placed at a path that held bytes before starts its count at one, and a format
  change keeps the count, one more when it moves the row to a path that held bytes before, so only
  a row's first render, at a path that never held other bytes, keeps the plain path. Such a render
  raises `images.variantsChanged` for the item, so
  the pages that show it are published again with the new URL. The path, its public copy,
  `images.serve` and `images.export:<dir>` are unchanged, so a check that matches exported URLs to
  files strips the query.
- `images-default`: a request to generate an item while a render of it runs waits for that render and
  renders once more, instead of sharing the running render, which may have read the rows before the
  request. `images.resume` also places and renders items whose lease ran out, items with a request
  left open, items with a row of a declared size that already had a render at its path and was left
  `pending` for longer than `staleAfterMs`, items with a row left `planned` for longer than
  `staleAfterMs`, items with a row left in `error` for longer than `staleAfterMs`, items with a row
  of a declared size planned with another spec than the size now has and untouched for longer than
  `staleAfterMs` while no sync job runs (a size changed again while a sync job ran past the item),
  and items created in the last 24 hours without rows, taking one item from each of these in turn up to 200 per pass,
  and moves the rows it tried behind the others. A row that never had a render is left to the render
  queued for it; once that render has run and left a row in `error`, or ran out of time before the
  item's later sizes, `images.resume` renders the item again. A render that runs out of time on a
  size's last attempt goes on with the item's later sizes. A render whose public copy cannot be written, or
  whose check after writing it fails, puts the earlier bytes back at the private path and the public
  copy, so both paths keep the bytes they had under the row's current `?v=`. `close()` waits for an `images.resume` or a sync
  start under way, and neither starts the sync job again once it has begun; `images.resume` then
  answers `CONFLICT`. `images.remove` leaves a request on the item before its first delete, so one
  that fails partway after `media.remove` is finished by `images.resume`, which removes the rows,
  private variants and public copies of an item `media@1` no longer reports as ready. When leaving
  that request fails, `images.remove` still deletes everything and answers that error only when a
  delete fails too.
- `images-default` requires `sharp` ^0.35.5 (was ^0.35.4), which fixes a published advisory.
- `sanitize-svg` and `validate-jsonschema` require `sanitize-html` ^2.18.1 (was ^2.17.0), which fixes
  published advisories in its sanitizing. It declares Node.js >=22.12.0 and no longer depends on
  `deepmerge`.
- `kestrel-contracts` declares the optional peer `vitest` as `>=4` (was `>=3`); the shipped
  `*.contract.test.ts` files are exercised against vitest 4 only.
- `authn.updateUser` and `authn.deactivateUser` are `atomicSafe` like `authn.deleteUser`, and the
  example pipelines run all three inside an atomic group. The last-admin guard reads the other
  admins and then writes, so without a group two admins removing each other's permission at the same
  time could both succeed; with one the second request answers `LAST_ADMIN`. Pipelines of your own
  need the same `{ atomic: ["authn.deactivateUser"] }` entry.
- `examples/nginx-njs`: the base image is pinned by digest on the nginx 1.30 stable series, and the
  handler never redirects the paths in `RESERVED_PATHS` (default `/admin,/api,/media`), whatever the
  rule list holds.
- `persistence/sqlite` keeps up to 256 prepared statements per connection (least recently used first
  out) instead of preparing every call's SQL again, and binds `LIMIT` and `OFFSET` as parameters so
  pages of different sizes share one statement. A `findMany` whose page holds every match no longer
  runs a second `COUNT(*)`.
- Docs: the pipelines guide, the `events-queue` and `delivery-static` READMEs and the pages API table now describe how to answer a save before its page is rendered (a lane of its own for `publishPage`), what that decouples and what it does not. The API table no longer says the `publishPage` run always happens after the response.
- `audit-persistence`: a step of `failedSteps` that only asks for the next part of a sign-in after a correct
  password records `auth.secondFactorRequested` instead of `auth.failed`, with the same params (`pipeline`,
  `step`, `code`, `username` when the step reported one). That covers `SECOND_FACTOR_REQUIRED`,
  `SECOND_FACTOR_SETUP_REQUIRED` and an `ENROLLMENT_CODE_REQUIRED` for a request without an enrollment code, so a
  sign-in with a second factor leaves no `auth.failed` entry. A wrong code and a wrong enrollment code remain
  `auth.failed`.
- `mfa-totp`: the 403 `ENROLLMENT_CODE_REQUIRED` of `mfa.startSetup` carries `details.enrollmentCodeGiven`,
  `false` when the body held no enrollment code and `true` when it held a wrong one.
- `mfa-totp`: `mfa.check` ignores blanks and hyphens inside a time-based code, so a code typed as `123 456` or
  `123-456`, the way authenticator apps show it, passes and does not count towards the factor's lock.

### Fixed

- `replication-sqlite`: `replication.prepareRestore` writes the rebuilt image to `<file>.restore.part`, syncs it
  and renames it to `<file>.restore` only after it passed `quick_check`. A process killed, or a disk that filled,
  while the image was written left a partial `<file>.restore`, and the next start swapped it over the live
  database. A start removes a leftover `<file>.restore.part` without applying it. `restoreFromBlobs` of `./impl`
  writes every image this way, so `outFile` exists only once it passed the check.
- `blobstore-s3`: `timeoutMs` ends an attempt on a socket that stays idle that long. A store that accepted the
  connection and then sent nothing kept the call waiting until the operating system gave up on the connection,
  or forever behind a proxy that kept it open, so a replication sync and the seal at teardown hung without an
  error; such a call, and one whose response body stops arriving after the headers, now answers `TRANSIENT`
  after about `timeoutMs` per attempt, up to 3 s more for a `timeoutMs` of 6000 or more. A transfer that keeps
  moving, such as a large snapshot upload, is not cut off. `blobstore-s3` and `kestrel-ops` require
  `@aws-sdk/client-s3` 3.1165.0 or later: the request handler of earlier releases stops watching the socket once
  the headers arrive when the limit is 6000 ms or more, so a stalled body kept the call waiting. The client no longer logs a warning for a request that takes
  longer than `timeoutMs`. `kestrel-ops` builds its store client the same way, with 60 s; a store that answers a
  server-side copy only once it is done fails a copy that takes longer than that.
- `replication-sqlite`: a snapshot no longer stops the process. The snapshot that starts a generation (the
  first sync of a process, `replication.snapshot`, the periodic snapshot after `snapshotSeconds` and the
  first snapshot at teardown) read the database file and the whole WAL synchronously, held the WAL twice
  in memory and copied the image on every commit that changed the database size, so at a database of about
  100 MB the event loop stood still for seconds and the process grew by several times the database's size.
  The snapshot is now read asynchronously in chunks of 1 MiB into one buffer of the database's size, and
  only the frames that are not yet copied back into the database file are applied, under the module's read
  transaction as before; when the WAL file is `checkpointBytes` or larger, a worker thread copies the frames
  that read transaction sees back into the database file first, so the checkpoint the snapshot runs on the
  event loop's thread has next to nothing left to copy. A checkpoint that finds 8 MiB or more of frames not
  yet copied back, as after a snapshot that took a while to read and upload while other connections
  committed, takes its read transaction again at the end of the WAL and leaves those frames to a worker
  thread as well, before it copies back the rest on the event loop's thread. The worker takes the checkpoint
  lock before the event loop runs again, so the checkpoint SQLite runs by itself after a commit on the event
  loop's thread leaves the copy to it. The image is byte for byte the
  one written before, so the replica format is unchanged: earlier releases restore what this one writes,
  and the other way round. When a snapshot upload fails, its key is removed again, and while that removal
  fails, every later sync, snapshot, checkpoint and seal tries it again first and fails with `TRANSIENT`
  before it uploads anything, also before the first generation, so a restore never picks a generation whose
  process went on shipping frames into the one before it or uploaded a later snapshot.
- `replication-sqlite`: a restore applies the WAL segments into one image that grows in place, instead of
  copying the image at every commit that changes the database size, so restoring a generation of a growing
  database takes time in proportion to its segments. `applySegment` of `./wal` therefore writes into the
  image it is given while that has room, also when a segment shrinks the database or grows it within that
  room, and the image it returns can be a view on a larger buffer whose `buffer` holds bytes after the
  database's end; to keep the image given, pass a copy of it.
- `replication-sqlite`: the WAL grew without bound until the first generation of a process existed, because
  the module's read transaction kept SQLite from starting the WAL over, and the first snapshot then had to
  read it whole. The module now takes its read transaction when the first snapshot starts reading, so until
  then the checkpoints SQLite runs after a commit keep the WAL as short as without replication, also while
  write transactions stay open across awaits; for a writer that turned those off, the once-per-second check
  runs a passive checkpoint as well, and a restarting one, which holds the write lock while it copies, when
  the WAL still holds `checkpointBytes` of frames after it. A WAL of `checkpointBytes` or more that a
  process left behind when it ended without closing the database is copied back on a worker thread when
  the module opens the file, and `setup()` returns once that is done, before `persistence-sqlite` opens the
  file; `settled()` of the `Replication` interface of `./impl` resolves then. A seal before the
  first generation takes the first snapshot whenever another connection committed since the module opened
  the file, also when the WAL was truncated since.
- `replication-sqlite`: `stop()` no longer waits for a periodic snapshot, a checkpoint or a prune that a
  running sync has still to do. The module now declares `quiesce`: from the start of `stop()` a sync ships
  its frames but skips the checkpoint, the periodic snapshot and the prune, a periodic snapshot or
  `replication.snapshot` that is still listing the replica or reading ends without uploading anything (the
  latter answers `TRANSIENT`), so teardown ships the last frames into the generation before it and seals
  it, and a prune that is still listing the replica or removing a generation ends there. A checkpoint that
  is already running, between syncs or in a sync, ships the frames it has read and ends without copying
  anything back on the event loop's thread. The first snapshot of a process without a generation completes
  before teardown seals it. `quiesce()` of the `Replication` interface of `./impl` begins that stop.
- `blobstore-s3`: `put` hashes the body for the request signature itself, in slices of 1 MiB with the event
  loop running between them, and hands the SDK the hash; the SDK hashed it in one piece, which held the
  event loop for about 40 ms per 100 MB, and for about 140 ms on a CPU without SHA instructions. The
  request is the same.
- `site-default`: the `maxCascade` limit counts every language row of the page being saved, so a save is refused or accepted
  the same way whatever the clock reads. Before, a row of the saved page whose only change was its timestamp counted only
  when the clock had advanced since the page was last saved.
- `kestrel upgrade data` loads the module configs through the project's host plugin when
  `kestrel.config.ts` does not load by itself, the way `migrate` does, and loads the project once for
  all its checks, so `data/redirect-reserved-paths`, `data/site-media-leftovers`,
  `data/blobstore-tmp-suffix`, the underscore-field count and `data/translation-slug` also run in a project
  whose config imports what only the host resolves. A path the host plugin resolves inside its scratch copy
  of the project, such as a blobstore-filesystem root under the host's data directory, is read at the same
  place in the project. When the configs load neither way, `data/config-load-failed` is an error, with or
  without a host plugin, and names the cause and each check that did not run with the modules whose config
  it reads, instead of those checks reporting nothing.
- `kestrel upgrade data` reports `data/blobstore-scan-incomplete` when the blobstore-filesystem root does
  not exist (info, naming the resolved path), when it or the delivery-static media export directory cannot
  be read (warning, naming the cause), and when directories below the root could not be scanned (info, with
  their count), instead of `data/site-media-leftovers` and `data/blobstore-tmp-suffix` reporting nothing.
- `content/default` looks up type names, fields in a filter, a sort and written data by their own name, so
  `?sort=constructor` and `toString` answer `400` (unknown sort field) and a written field named like an
  `Object.prototype` member is reported as an unknown field instead of passing the check.
- The `sanitize-svg`, `media-default` and `images-default` READMEs recommend serving SVG with
  `Content-Security-Policy: default-src 'none'; sandbox`, which is what the Node origin sends.
- `images/default`: `images.prune` raises `images.variantsChanged` for every item it took a size
  from, also when a later write of the run fails, and `images.syncPublic` deletes the private render
  a retired path still holds after such a failure while it writes the original over its public copy.
- `insights`: a pipeline's `lastAt` and a recent failure's `at` are the whole-millisecond wall clock
  reading at the end of the run. They were the start time plus the measured duration, a fraction of a
  millisecond that could lie ahead of `Date.now()` and of the `generatedAt` of the same answer.
- `openapi`: a request body leaves out every property that a step with a closed `input`
  (`additionalProperties: false`) does not list, and every `required` entry among them, since that
  step answers `400` for it. `PUT /media/:id/framing` in `examples/minimal` documents only `focus`
  and `crops`.
- `describe()`, `kestrel describe` and the manifest overflowed the stack for a module config field
  whose schema refers to itself, through `z.lazy()` such as zod 4's `z.json()`, or as an object
  whose field is that object again behind a `z.lazy()` or a getter; the recursive reference now
  appears as an empty schema `{}`, and the variables stop at the first repeated object.
- `media-default`: `media.list` with a `q` containing `_` found no item, because the wildcard was
  dropped from the store's prefilter (`my_file` searched for `myfile`); a `q` with `_` or `%` now
  finds exactly the names that contain it. `q` also ignores case now (`Photo` finds `photo.jpg`); it
  was case-sensitive. `media.listTrash` searches the same way.
- `references-default`: a bare id inside a `json` field — a block's image or relation field such as
  `"a1b2"` or `["a1b2", "c3d4"]` — was never indexed, so `references.guard` let a media file or page
  be deleted while a block still used it. The new optional `schemas` config maps `"<type>.<field>"`
  to a JSON Schema (a path relative to the project root, or inline); strings at positions marked
  `"x-kestrel-ref": "<target>"` are indexed with `via: "body"`, including nested blocks and
  repeaters. `watch: true` re-reads a changed schema file. The index rebuilds itself at boot whenever
  targets, `ref`/`json` fields, locales or the walked part of a schema change (a hash kept in the new
  collection `references_meta`); the first boot after upgrading rebuilds once, and a failed rebuild
  fails the boot. `references.rebuild` stays for repairs.
- `validate-jsonschema`: `validate.sanitize` picks a `oneOf`/`anyOf` branch whose `type` is a list of
  names, follows `$ref` chains and keeps keywords written next to a `$ref`, so `format: "html"` there
  is sanitized. `@michaelthielemann/kestrel-contracts/helpers/json-schema` holds the schema resolution
  both walkers share.
- Config secrets are redacted everywhere a config value is emitted: a variable's `value` and
  `default` and the `default` of the config JSON Schema, which are JSON snapshots. Redaction reaches
  object fields, record values, array and tuple elements, and every member of a union or
  intersection. A value behind a `transform`, `preprocess` or `pipe` that contains anything secret
  is redacted whole. The JSON Schema leaves out the default of a credential-like key.
- An `invalid config` boot error reports a secret path by its validation code only and an enum
  mismatch by the expected values only; other messages have credential URLs redacted.
- `replication-sqlite`: where the file system reports no birth time, the restore-on-start skip check
  judged an existing database by whether it held any table, so a database whose schema another
  module had just created during this boot, with no rows in it, passed as real data and the restore
  over an intact replica was skipped silently. The check now looks at whether any table holds a
  row: an empty schema with a restore point in the replica fails the boot like any other fresh file.
- `delivery-static`: unpublish, a slug or locale change and the tombstone sweep derived the blob keys to remove
  from the format name (`html`, `pdf`, …) instead of the renderer's own `extension`, so a renderer whose extension
  differs from its format name left its files behind; `delivery.exportLlms`'s `llms-full.txt` made the same
  assumption reading a page's stored HTML back, so it silently skipped that page's body. Each status row now
  records the key its own `live` or `error` output wrote per format and every removal deletes exactly those, never
  re-derived, only ever within the path being cleaned up: a re-render that stops writing a key at the same path
  removes that key too, without recording a path change or marking its own output stale over its own cleanup, and a
  path or key another live or error output still owns is never touched. A row written before this change, or whose
  recorded keys no longer lie under its own path (an older process having moved it without knowing about them),
  derives its keys once, the same way removal always did, and remembers the result for the next removal. A render
  that wrote some of its keys before a later write, or its whole first write, failed no longer leaves those orphaned:
  they are removed the same way a losing render's files are. Recording a row's freshly derived keys now also
  compares the path they were derived for, so a render that lands back on a row's own recorded path right after an
  older process moved it can no longer overwrite that render's own, correct write with the stale derivation; the
  `llms-full.txt` read falls back the same way, deriving the page's key afresh when the recorded one does not lie
  under the page's own path. A transient failure checking ownership of a failed render's abandoned path is logged
  like every other cleanup here, not returned as the step's own result, since the status write it follows already
  succeeded.
- `authz-roles`: a caller whose role claim is `constructor`, `toString`, `valueOf`,
  `hasOwnProperty`, `__proto__` or another `Object.prototype` key no longer trips an inherited,
  non-array value and a 500; role lookups go through a `Map`, not a plain object index, in both
  `authz.can`/`authz.require` and `authz.describePipelineAccess`.
- `events-queue`: an instance with no event trigger anywhere in the manifest now installs an empty
  delivery table at `setup()` instead of leaving delivery uninstalled, so `events.emit` drops the
  event instead of writing a row with no pipeline that nothing could ever fan out or process.
- `kestrel-upgrade`: a scratch copy that failed partway through (copying a file, symlinking
  `node_modules`) leaked its own temp directory — it was already tracked for signal-based cleanup, but
  nothing removed it on a normal, non-signal failure. `createScratchCopy` now removes and untracks its
  own partial copy before rethrowing.
- `kestrel-upgrade`: `check`/`fix` remapped every finding's and edit's `file` from the scratch copy back
  to the project root unconditionally, corrupting a path that was never inside the scratch copy to
  begin with — `DataContentModel.file` (always a project-root path, since `dataModel(root)` only ever
  receives the real root) and a path reached through a symlinked `node_modules` package resolving
  outside it. For a project root that is not a sibling of the scratch dir at the same depth, the
  corrupted path made `verifyAndApply` find nothing to read, downgrading an otherwise-verified
  `model/underscore-field` rename to manual. Only a path that resolves (following symlinks) to inside
  the scratch dir is remapped now; every other path reaches the report unchanged.
- `kestrel-upgrade`: `offer/event-queue`'s unverified prompt named
  `@michaelthielemann/kestrel-events-queue may not be installed` for every non-boot-tier failure, even
  when the boot preview ran and succeeded but left one or more relay pipelines in `notChecked` (a
  module's own config breaking their check, say). It now names each such pipeline and its own
  `notChecked` reason instead, falling back to the install guidance only when the preview did not run
  at all.
- `kestrel-upgrade`: `fix` verified only that each finding's own edit still parsed after applying,
  never checking `applyEdits`'s `conflicted` result — two rules whose edits genuinely overlap, without
  one containing the other, could both report `auto` while only the earlier-processed one was actually
  written, the other silently dropped. A conflicted edit not absorbed by a wider, containing accepted
  edit (the intentional case, where one rule replaces a value inside a construct another rule replaces
  or deletes whole) now rejects the whole finding, downgrading it to manual and naming the rule it
  conflicts with instead of writing a partial result.
- `kestrel-upgrade`: a plugin's `detect()` throwing surfaces as a `load/failed` finding naming the
  plugin, and the `data` command's `kestrel.config.ts` existing but failing to load surfaces as
  `data/config-load-failed`; a project with no `kestrel.config.ts` at the given root is unaffected. A
  detected plugin with no `dataModel` hook whose own config needs its aliases to load reports
  `data/config-load-failed` as a warning naming the plugin, not an error implying the config itself is
  broken. `steps/undeclared-required`'s `"all"` answer for a step this cannot locate this way (a
  factory step, say) reports why, naming the step, instead of repeating the same question with no
  explanation.
- `kestrel-upgrade`: every finding's `docs` field is now an absolute URL into `docs/upgrading.md` on
  GitHub instead of a path relative to the repository; the installed package ships no `docs/` for a
  relative path to resolve against.
- `kestrel-upgrade`: every module-list edit (event delivery, `modules/delivery-media`,
  `modules/references-media-target`, `modules/media-public-path`, a field-grant write, the queue
  switch) fell back to manual for a config that writes `const modules = [...]` (or `export const
  modules = [...]`) and references it by `modules: modules` or the shorthand `modules`, instead of an
  inline `modules: [...]` literal. The module-list array is now resolved through that declaration too,
  found anywhere in the same file.
- `kestrel-upgrade`: `modules/delivery-media` carried the old `delivery-static` `media.publicPath`
  value forward into the new `reservedPaths`/`publicPath` verbatim, even when that value's first path
  segment was `api` or `admin` — a path many projects reserve for their own API or admin UI — producing
  a config that passes every check tier but a real boot then refuses. It now falls back to manual
  instead, naming the conflict, since it cannot see where a given project actually mounts either one.
- `kestrel-upgrade`: `localModuleFiles()` counted a project's own module by file extension alone, so a
  module resolved into `node_modules` (a nested package-manager store included) counted as the
  project's own too — `responses/binary-cache-control`, `steps/ctx-done-terminal-output` and
  `responses/thrown-error-text` could flag an installed package's own published code. All three now
  exclude anything reached through a `node_modules` segment, or outside the project root.
- `kestrel-upgrade`: `pipelines/images-plan` fired for a pipeline calling `images.plan` directly even
  when it was already correctly split into a plan-only pipeline and a separate one, triggered on
  `images.planned`, doing the generating half — the very shape its own suggestion recommends. It now
  stays quiet for that shape and still fires for an unsplit or incomplete one.
- `kestrel-upgrade`: `fix --write` printed nothing at all once every proposed edit failed to verify (or
  every write was declined, or no open finding had an edit to offer), instead of saying so; it now
  always reports what happened, naming the rejected finding and its own reason when that is why.
- `kestrel-upgrade`: without a plugin registered, a `kestrel.config.ts` that fails to load always
  suggested "fix the file so it loads", even for a project whose config only loads through a dependency
  that ships its own upgrade command. That dependency is now detected generically — its own
  `package.json` declares a `bin` and depends on `@michaelthielemann/kestrel-upgrade` itself — and the
  suggestion names its command instead; a plugin already registered keeps the generic suggestion.
- The h3 adapter enforces `maxBodyBytes` while reading, like the core server: a `Content-Length`
  over the limit answers 413 before any byte of the body is read, and a body without one stops being
  read once it passes the limit, instead of being buffered whole before the check. The core server
  also answers 413 to an oversized `Content-Length` up front. Both use the new export
  `readRequestBody`.
- `kestrel upgrade`: the scratch copy of a git project applies the same secret, database and size filters
  as the copy of a project without git. A tracked `.env*` file, database file or file over 10 MB no longer lands in the
  temporary directory, a file name with non-ASCII characters is copied, and a file that git lists but
  the working tree no longer has no longer stops the run.
- `persistence/sqlite` and `fakePersistence` look fields up by their own name, so a sort or filter on a
  name `Object.prototype` defines (`constructor`, `toString`) is an unknown field like any other.
  `persistence/sqlite` no longer reads a filter value whose only key is such a name as an operator; it is
  an equality value. `createOne` and `createMany` store `null` for an omitted field named like an
  `Object.prototype` member instead of reading the inherited value (a boolean field became `true`, a
  string or json field failed the insert).
- `blobstore-filesystem`: `list(prefix)` reads only the part of the directory tree that can hold keys with that
  prefix, instead of walking and stating every file of the store and filtering afterwards. Its cost follows the
  number of matching keys rather than the size of the whole store, which shortens every caller that lists a narrow
  prefix, such as the replica listing in `replication-sqlite` on a store with many objects. The result and its
  order are unchanged. A broken symlink or an unreadable directory outside that part of the tree no longer makes
  the listing fail.
- `site-default`: `site.previewPath` (`POST /admin/pages/path-preview`) answers `reason: null` for a free, valid
  path. `reason` names only a problem of the path itself: invalid, taken, or a page above without a slug in the
  locale. For a page not saved yet, and for a stored page whose saved status is not published in the locale, it
  answered `"not published in this locale"`, although the status the caller is editing may be published.
  `reachable` keeps its meaning: `true` only for a free, valid path of a stored page that is live in the locale.
- `ratelimit-memory`: with a bucket that has `knownDevices`, the boot reports no `unwritten-optional-read` warning
  (in `kestrel.warnings` and `kestrel check`) for the `knownDevice` that `mfa.check` reads; `ratelimit.check` on
  that bucket writes it. Without such a bucket the warning stays, since nothing writes `knownDevice` then.
- `images-default`: `images.plan` and `images.generate` accept an event envelope whose `id` is `null`. An upload
  of several files in one request raises `media.uploaded` with `id: null` and the new items in `ids`; both steps
  refused that envelope with `VALIDATION` (`$.id expected string, got null`), so with direct delivery the upload
  answered with an error in `_events` and no variants were rendered, and with `events-queue` the delivery went to
  the dead-letter and the items were placed and rendered only by the next `images.resume`. The same applies to
  `images.planned` raised after such an upload.
- `images-default`: `images.retryFailed` (`POST /admin/images/retry-failed`) leaves the sizes of an original that
  cannot be decoded `failed` with `cannot decode` and `attempts: 0`, and does not count them in `variants` and
  `media`. It set them back to `pending`, so they failed every attempt again, with an error about the content
  type or the width instead of `cannot decode`, until they were `failed` once more after `maxAttempts`.
- `delivery-static`: a render that fails in `delivery.publish`, on save or in `delivery.publishAll` (a renderer
  error, a timeout, a reserved path, a blob write the store refuses), is retried like a failed re-render instead
  of staying in `state: "error"` unmarked, retried by nothing and missing from the stale counts. Its output is
  marked with the failure as its first attempt: the status row and `_delivery` report `stale: true` and the cause
  in `staleError`, `delivery.readStaleStatus` counts it under `stale` and, after `dependencies.maxAttempts` failed
  attempts, under `failed`, where `delivery.retryStale` picks it up. With `dependencies.render: "background"` the
  loop renders it again after the first `dependencies.backoffSeconds`; with `"events"`, `delivery.resumeStale`
  raises its job once that backoff has passed, as for any mark it finds due. An output that already carried a
  mark keeps it, with its attempts, and an output without a public path is not marked.
- `media-default`: an upload whose `provenance` starts with `{` but is not valid JSON answers 400 `VALIDATION`
  instead of 500 `INTERNAL`, and stores nothing.
- `redirects-default`: `redirects.validate` refuses editor rules that redirect in a loop with the new reason
  `redirect-loop` (`field: "to"`, `path` the target), at the row whose target closes the loop: a rule whose
  target is its own source, also with a trailing slash, query or fragment added (`/a` → `/a/`), a wildcard rule
  that matches its own target (`/blog/**` → `/blog/$1`), rules that point at each other, and a chain that grows
  on every hop or passes more than 20 redirects. The message names the paths and rows of
  the loop, for instance `Row 3: "To" /a leads back to /a, a redirect loop: /a → /b → /a (rows 1, 3)`. Such a
  list was saved and answered every visitor of the path with a redirect loop. `automatic-redirect-loop` also
  catches a target that reaches the source of an automatic redirect with a trailing slash, query or fragment,
  and its `path` is that source. The check matches each path a chain reaches once and stops after a fixed
  amount of matching work: a list that needs more is refused as a whole with the new reason `too-complex`
  (`details` is `{ reason }`); a list of 1000 wildcard rules under `/` with chains of 20 redirects is checked
  in a fraction of a second. `REDIRECT_RULE_REASONS` and the `reason` enum of the published schema list
  `redirect-loop` and `too-complex`.
- `redirects-default`: the scheme of an absolute redirect target is compiled in lower case: a rule with
  `HTTPS://Example.org/x` answers `https://Example.org/x` in `redirects.lookup`, `redirects.render` and
  `redirects.json`; host and path stay as written, and so does the stored list. A consumer that tells an
  absolute target by `http:` or `https:` recognises it, where it treated it as a path before.
- `audit-persistence`, `authn-multi`: deleting a user removes their login name from the logged sign-in
  attempts. `authn.deleteUser` answers `{ ok: true, username, reassignTo }`, `username` being the deleted
  user's login name, so `events.emit:user.deleted?with=result` carries it as `result.username`; in a run
  started by an event, `audit.anonymize` drops the `username` param of every entry that holds that name
  (`auth.failed`, `auth.secondFactorRequested`), compared in the form the entry keeps, besides the identity
  id and the params holding the user id. `Audit.anonymize` takes the name as an optional second argument.
  Those entries kept the name until retention removed them. A run from an HTTP route, such as the repair
  route behind `authn.requireAbsentUser`, still works by id only.
- `authn-multi`: `authn.endSessions` refuses the caller's own id with 400 `VALIDATION` and ends no session. A
  pipeline that resets a second factor runs it before `mfa.reset`, which refuses the caller's own factor, so
  such a refused request ended every session of the caller, the one that sent it included.
- Docs: `site-default`, `content-default` and the pages API describe a translation published with its own slug
  but without its own title in a model without `completeWhen`: `site.resolve` serves it, and static delivery
  renders it, with the default locale's title (`_locales.title`) and `_translations[locale]: false`, so a
  renderer decides by the answer of `site.resolve` whether a path is served, not by `_translations`;
  `completeWhen` refuses such a save.
- Docs: `media-default`'s README (section "What keeps its metadata") and the upgrading guide say which stored
  files keep their EXIF and GPS data — originals stored by 5.x or with `stripImageMetadata: false`, AVIF,
  HEIC, HEIF, TIFF and other types, and JPEG or PNG files that cannot be read to their end, whose variants
  carry the original's bytes when sharp cannot decode them — how to find them with `exiftool`, how to publish
  a cleaned copy and which `deniedTypes` entries keep the uncleaned types out.
- Docs: `sanitize-svg`'s README and the upgrading guide say that the cleaning drops `style` attributes and
  `<style>` elements, so a logo that sets its colours through CSS loses them, and how to export one with
  presentation attributes.

## 5.8.2 – 2026-09-27

Not published. These fixes ship in 6.0.0.

### Fixed

- `replication-sqlite`: the replica could miss transactions. A sync uploaded the new WAL frames and
  then checkpointed; frames committed while the upload was running were copied into the database
  file and cut from the WAL without being shipped. Depending on whether later transactions rewrote
  the same pages, a restore to a point after that sync either failed `quick_check` or succeeded with
  those transactions missing. The local database was never affected. A checkpoint now holds the
  database write lock on a second connection while it reads the remaining committed frames and runs
  `wal_checkpoint(PASSIVE)`, and ships those frames right after, so no writer in any thread or
  process can commit in between. The first sync after the restart that applies this update starts a
  new generation. Restore points in generations written by earlier versions may lack transactions;
  restore from a generation started by this version where possible.
- `replication-sqlite`: `replication.sync` read the whole WAL file into memory on every run and
  blocked the event loop for the read. It now reads from where the last run stopped, asynchronously
  in 1 MiB chunks, ships segments of about 4 MiB, and ships only frames whose salts and checksum
  continue the WAL's checksum chain.
- `replication-sqlite`: the WAL grew with everything written between two syncs. The module now
  checks the WAL every second and ships and checkpoints once it holds `checkpointBytes` of frames.
  The WAL file is reused from its start instead of being truncated to zero bytes, and the module
  opens a second connection to the database for the checkpoint lock.
- `replication-sqlite`: `replication.sync` runs never overlap. A call made before the running one
  has started reading returns its result; a later call runs once more after it, so the sync at
  teardown still ships every frame committed before shutdown.

## 5.8.1 – 2026-09-22

### Fixed

- `replication-sqlite`: every restore of a generation with at least one WAL segment produced a
  database that failed with `database disk image is malformed`. The snapshot was written with
  `VACUUM INTO`, which renumbers pages, while the segments carry WAL frames addressed by the live
  file's page numbers. The snapshot is now the main database file with the committed WAL frames
  applied on top, so it shares the page layout of the frames shipped after it. A restore now opens
  the rebuilt file and runs `PRAGMA quick_check` before handing it over; a failure is
  `Err(TRANSIENT)` naming the generation and the point restored, and leaves no file behind.
  Replicas written by earlier versions cannot be restored: purge the prefix so the next
  `replication.sync` starts a fresh generation.

## 5.8.0 – 2026-09-20

### Added

- Deleting a user now decides what happens to what they wrote. `authn.deleteUser` takes an optional
  `reassignTo` (an existing, active user, not the deleted one; 400/404 otherwise, and the user stays),
  answers `{ ok: true, reassignTo: { id, name } | null }` and travels in the `user.deleted` payload
  when the event is emitted with `?with=result`.
- New step `revisions.reassignAuthor` in `revisions-default`: it rewrites the author of every
  revision of one user, either to another user or, without a target, to the anonymous author
  `{ id: null, name: null }`; content, snapshots, count and order stay untouched. The capability sits
  on the module instance, not in `revisions@1` — that contract is published and therefore frozen, so
  it grows the way `authn/multi` offers user administration beside `authn@1`.
- New steps `audit.anonymize` (clears `identityId` and every param naming one user; the event and its
  time stay, and an entry is never moved to another user) and `audit.prune` with the new config key
  `retentionDays` in `audit-persistence`.
- `examples/minimal` wires both: two pipelines on the event `user.deleted`
  (`reassignRevisionAuthor`, `anonymizeAuditUser`), the admin routes
  `POST /admin/users/:id/revisions/reassign` and `POST /admin/users/:id/audit/anonymize` to re-run a
  failed one (both steps are idempotent), a nightly `pruneAudit` cron and `retentionDays: 365`.
  `docs/api.md` gained a "Personal data" section listing what is stored where and how it disappears.

### Changed

- `content-default`: the README now states how a consumer-defined field type reaches the backend —
  declared as the `content/default` type it is stored as, its value shape enforced by a `validate@1`
  provider through `validate.check:<type>.<field>` before `content.create/update/set`, which answers
  `VALIDATION` (400) with `details.fields` naming the field, localized fields included. The module
  keeps its closed field type set; no config or contract change was needed. Tests cover the boot of
  such a resolved model, the rejection of a model that still names the custom type, and valid,
  invalid, localized, absent and `null` values.
- Engines: every package (and the root workspace) now requires Node `>=22.18.0`, the true
  minimum — `.ts` config and pipeline files are loaded through Node's type stripping, which is
  unflagged only from 22.18 onward; `node:sqlite` alone only needed 22.13.
- `revisions@1` `record`: a `save` whose snapshot and status are identical (deep, key-order-independent)
  to the current head's is no longer recorded; the call succeeds and returns the head's summary
  instead. A `restore` is always recorded, and so is the first save after one, since its parent is
  not the head. A skipped (oversized) snapshot never counts as identical, on either side. Both
  `revisions-default` and `testing/fakeRevisions` implement this, and the contract test suite covers
  it.

### Fixed

- `examples/minimal` now documents and tests its bootstrap `admin` password (`kestrel-demo`,
  the same demo password `examples/embedded` documents) instead of shipping an undocumented
  scrypt hash nobody could log in with.

## 5.7.0 – 2026-09-19

### Added

- New contract `revisions@1` (`@michaelthielemann/kestrel-contracts/revisions`) with a contract test
  suite and the in-memory `testing/fakeRevisions` for other packages' tests: an append-only history
  per collection, document and locale. `record` appends a full snapshot and moves the head and
  answers `NOT_FOUND` for a `parentId` outside that history, `list`
  pages it newest first without snapshots and names the head, `read` adds the snapshot, `label`
  names a revision, `prune` applies retention and `remove` drops a document's or one locale's
  history. Importing the contract puts `revisionParent` on the context: the revision the next
  `record` of that run branches from, and `restoreReport` (`RestoreReport`): what a restore of that
  run had to leave out.
- New module `revisions/default` (`@michaelthielemann/kestrel-revisions-default`) providing
  `revisions@1` on `persistence@1`, with `content@1` optional for the default locale. Branching
  follows from `parentId` alone: a save's parent is the head, a save made by a restore is the
  restored revision, which forks the line there — switching branches is restoring that branch's tip
  and saving again. Deliberately no merge. Steps `revisions.record:<collection>` (after
  `content.create`/`content.update`, reads the saved document from the result),
  `revisions.restore:<collection>` (puts the snapshot into `body` and `payload` so the existing
  update chain validates, sanitizes, saves, indexes and publishes it), `revisions.list`,
  `revisions.read`, `revisions.label`, `revisions.prune` (cron), `revisions.remove` and
  `revisions.removeTranslation`.
- `revisions/default` survives a content model that moved on since a snapshot was taken.
  `revisions.restore:<collection>` reads the current field set from the optional `content@1`
  dependency's `model()` and leaves snapshot fields the model no longer has out of the body instead
  of failing the write; fields the model gained after the snapshot stay at their current value. The
  new step `revisions.reportRestore` adds the outcome to the finished result as
  `restore: { revisionId, dropped, missing }`, and `revisions.read` returns the same analysis next to
  the snapshot, so a UI can warn before a restore rather than after. Without `content@1`, or for a
  collection the model does not describe, the snapshot goes over unchanged as before and no report is
  written. Nested structures stay the validator's business: a restored body that fails
  `validate.check:<c>.body` still answers 400 with the validator's own details, and a removed block
  type is a case for a content migration, not for restore.
- `revisions/default` retention: `keep` (50) newest per document and locale plus every revision that
  was ever live (`statusField`/`liveStatuses`), every labelled one, the head, every branch tip and
  every branch point; survivors are re-parented onto their nearest surviving ancestor, so a
  `parentId` chain never breaks. `pruneOnWrite` (true) prunes the written group on every save, the
  `revisions.prune` step does the whole store. A snapshot beyond `maxSnapshotBytes` (1 MiB) is
  recorded as `skipped: true` with a `warn` log line and no content — the save never fails for it,
  only restoring such a revision does (409).
- `examples/minimal`: `GET /admin/pages/:id/revisions`, `GET …/:revisionId`,
  `POST …/:revisionId/restore`, `PATCH …/:revisionId` (label) and a nightly `pruneRevisions` cron;
  listing and reading need `pages.manage`, restoring and labelling `pages.write`. `createPage` and
  `updatePage` record right after the content step, `deletePage` and `deletePageTranslation` drop
  the history with the document or the translation. Restoring emits `page.restored`.

## 5.6.0 – 2026-09-19

### Added

- `images/default`: config `renderTimeoutMs` (default 30000). A render that does not return within
  it is given up on and counts as a normal failed attempt with the error text `render timed out
  after <n>ms`. Previously a hung-but-alive render kept its entry in the in-flight map for good:
  the attempt was never counted, the variant never reached `failed`, and the sync job stopped at
  that image. sharp offers no way to abort a render, so the timed-out render is left to settle in
  the background and its result is dropped rather than written over the recorded failure.
- `images/default`: step `images.retryFailed` (`POST /admin/images/retry-failed` in
  `examples/minimal`, behind `images.manage`). It sets every variant that gave up after
  `maxAttempts` back to `pending` with `attempts: 0` — all of them, or one media item's via
  `params.id`/`payload.id` — and then does the work: one item is regenerated right away
  (`job: null`), all of them start a sync job at the first media item, because a paused job's
  cursor may already have passed the affected ones. Answers `{ variants, media, job }`, `404` for
  an unknown id. Until now only redefining a size or deleting the media item lifted the quarantine.
- `images/default`: `images.readStatus` additionally reports `failed: { variants, recent }` — the
  number of variants that gave up across all sizes (the per-size counts only cover declared sizes)
  and the twenty most recent ones with `mediaId`, `size`, `attempts`, `error` and `updatedAt`, so
  an admin UI can show why they failed. Additive; the per-size `variants` counts are unchanged.

- `core`: every `ConfigVariable` in the manifest (`kestrel.describe()`, `insights.readManifest`)
  carries `value` — the effective value, i.e. what the config sets, otherwise the default, `null`
  when `status` is `missing` — and `redacted`. The value is a JSON snapshot: functions, class
  instances and Buffers become type labels, a `Date` its ISO string, strings beyond 200 characters,
  arrays beyond 20 items and objects beyond 20 keys are truncated with a marker, and nesting deeper
  than five levels or a cycle reads `"[object]"` / `"[circular]"`. Both fields are additive; the
  contract stays `insights@1`.
- `core`: a redacted variable reports `value: null`, `redacted: true` and no `default`. Redaction
  follows the schema (`.describe("secret")`, which now also emits `writeOnly: true` into the
  generated JSON Schema, plus `format: "password"` and `x-secret: true` for a hand-written one), the
  key name (`password`, `secret`, `token`, `credential`, `authorization`, `passphrase`, `salt`,
  `dsn`, connection strings, and `key`/`keys` qualified by `api`, `access`, `private`, `signing`, …;
  a bare `key` stays visible, and numbers and booleans are never redacted by name), a value that is
  a URL carrying `user:password@`, and any redacted ancestor. The same net runs inside a shown
  value, where a nested credential key reads `"[redacted]"`.
- `insights`: `insights.readManifest` declares `value` and `redacted` on a config variable in its
  output schema. The route stays admin-only — the example pipelines guard it with
  `authn.requireUser` and `authz.require:insights.read`.
- `scripts/workspace.test.ts`: walks every package's config schema and fails when a key that reads
  like a credential is not marked secret in the schema.

## 5.5.0 – 2026-09-19

### Breaking

- `examples/minimal`: `DELETE /users/:id` deletes the user for good instead of deactivating them;
  deactivating moved to `POST /users/:id/deactivate`, the counterpart of `POST /users/:id/activate`.
  A consumer that wired `DELETE` to `deactivateUser` keeps its own mapping — the routes live in
  `kestrel.config.ts`, not in the module.

### Added

- `authn-multi`: the steps `authn.updateUser` (`params.id`, body `{ username?, roles? }`, answers the
  user) and `authn.deleteUser` (`params.id`, answers `{ ok: true }`), plus the methods `updateUser`
  and `deleteUser` on the module's `AuthnMulti` interface. A username stays unique (409 `CONFLICT`),
  roles are free non-empty strings, a role change and a deactivation end that user's sessions, a
  delete removes their sessions with them, and nobody can delete themselves (400).
- `authn-multi`: the config `adminPermission` (default `users.manage`) and an optional `authz@1`
  dependency guard the last admin: deactivating, deleting or taking the permission away from the
  last active user who holds it answers 409 `LAST_ADMIN`. Without an authz module nobody is known
  to be an admin and the guard stays silent.
- `examples/minimal`: the pipelines `updateUser` (`PATCH /users/:id`, emits `user.updated`) and
  `deleteUser` (`DELETE /users/:id`, emits `user.deleted`).
- `core`: `RunEndEvent` carries `message` for a run that ended with a status of 400 or above —
  the text the caller received, truncated at 500 characters and never a stack. An unexpected
  `throw` contributes `"<pipeline>/<step>: unexpected <ErrorName>"` only; its own text and stack
  stay in the log.
- `insights`: `stats().recentFailures` is a ring buffer of the last failed runs, newest first,
  with `{ at, runId, pipeline, trigger: { kind, name }, status, ms, code?, step?, message? }`. Its
  size is the new module config `recentFailures` (default 50, `0` turns it off). `insights@1`
  gains the field on `Stats` and the step `insights.readStats` declares it in its output schema.

## 5.4.0 – 2026-09-18

### Breaking

- `core`: the runner checks every successful step against its `describe().writes`, in every
  environment. A changed top-level context key that is not the root of a declared path, or a
  declared path without `?` that is missing afterwards, ends the run as 500 `INTERNAL`
  (`step "<name>" writes "<key>" without declaring it` / `step "<name>" declares writes "<path>"
  but did not write it (declare "<path>?" for a conditional write)`) with the stack in the log and
  `step` in the error body. Module authors mark conditional writes with `?`. Shipped fixes:
  `validate.sanitize` and `validate.sanitizeHtml` (`payload.<field>?`), `redirects.lookup`
  (`result?`), `images.attach` (`result.variants?`).
- `core`: a factory step's `describe(arg)` is called once at registration with the placeholder
  argument `<arg>`; a throw is a `KestrelBootError` naming step and cause instead of a manifest
  entry with `description: null`. `StepManifest.description` is never `null` any more
  (`kestrel.describe()`, `insights.readManifest`).
- `core` (testing): stand-in steps in `testing/runPipeline` register with `writes: ["result?"]`;
  a stand-in that seeds another context key declares it through the new `writes` option.
- `media-default`: `media_items.key` is declared `unique`. Two concurrent uploads of the same
  filename into the same folder end as one item and one `CONFLICT` (409, `details: { collection:
  "media_items", field: "key" }`) instead of two rows over one blob. Migration: existing rows with
  duplicate keys make `ensureCollection` throw at boot naming the key; find them beforehand with
  `SELECT "key", COUNT(*) AS n FROM "media_items" WHERE "key" IS NOT NULL GROUP BY "key" HAVING n > 1;`
  and delete or re-key the surplus rows.
- `media-default`: uploading the same folder, filename and bytes again answers 200 with the item
  that is already stored instead of 409; `media.upload` then ends the pipeline itself, so a
  following `events.emit:media.uploaded` does not run, and for several files in one request `ids`
  lists only the newly stored items. `Media.upload()` on `…/impl` returns `Result<{ item, created }>`.
- `core`: `ConfigVariable.required` is true only when neither the variable nor any ancestor is
  optional or defaulted; the generated config tables and `examples/minimal/manifest.json` change
  accordingly.

### Added

- `core`: modules may declare `emits: readonly string[]` for events they emit from a contract
  method instead of an `events.emit` step; the manifest lists it as `ModuleManifest.emits`.
  `migrations-default` declares `emits: ["migrations.applied"]`. Boot logs a warning (no abort)
  for an event trigger whose event no pipeline emits via `events.emit:<name>` and no module
  declares in `emits`.
- `events-queue` (new package `@michaelthielemann/kestrel-events-queue`, module `events/queue`,
  provides `events@1`, requires `persistence@1`, config all optional: `pollMs` 500, `batch` 20,
  `maxAttempts` 5, `backoffSeconds` `[5, 30, 120, 600]`, `lockTtlSeconds` 300, `retentionDays`
  7): `emit` persists the event in `events_queue` and returns, an in-process worker runs the
  listener pipelines afterwards with retry, backoff and dead-letter; expired locks are reclaimed
  after `lockTtlSeconds`. Steps `events.emit:<name>` (fails 503 `TRANSIENT` when the row cannot
  be written), `events.readQueueStatus`, `events.listDead` (`?limit`), `events.retryDead:all`,
  `events.retryDead:one` (`params.id`), `events.purgeDone`. Alternative to `events-inmemory`,
  never both; delivery is at least once, listener pipelines must be idempotent. The `events@1`
  contract test does not apply to it (it asserts synchronous delivery).
- `media-default`: step `media.listFolderItems`. `media.folderItems` stays registered as a
  deprecated alias with the same behaviour and goes away in the next major version;
  `examples/minimal` uses the new name.
- docs: `pnpm docs:generate` and `docs:check` also write and verify the package table in the
  root `README.md` from every `packages/*/package.json`.
- `core`: `ConfigVariable.status: "set" | "default" | "missing"` (type `ConfigStatus`) next to the
  unchanged boolean `set`; `default` reports the effective default, including one a defaulted
  ancestor supplies. `insights.readManifest`'s schema requires `status`.
- `media-default`: the README documents the three key families (`media/<folder>/<file>` originals,
  `media-variants/<id>/<size>.webp` variants from `images/default`, `site/media/<folder>/<file>.<size>.webp`
  copies published by `delivery-static`) and the idempotent upload.

### Fixed

- `openapi`: the CLI only tolerates a missing `package.json` (`ENOENT`); any other read error
  throws.
- `images-default`: the `whenIdle()` test hook keeps no module-level state.
- `replication-sqlite`: the teardown log says that pending WAL frames stay in the local WAL and
  ship on the next sync.
- core test suite: `describe.scan` fails a `module.ts` it cannot parse instead of skipping it,
  lists the three step-less modules explicitly, and follows helper chains of any depth to
  `ctx.payload`.
- `media-default`: `media.remove` deletes the blob only when no other row points at that key.
- `insights`/`core`: the manifest no longer shows the child of an optional or defaulted config
  object as required and not set.

### Changed

- Lint: `@typescript-eslint/no-unsafe-type-assertion` is an error in every package (tests
  included), so a narrowing `as T` on an `unknown` value can no longer bypass `boundaryCast`. The
  405 assertions across the workspace became typed generics, type guards, narrowing through
  existing checks or `boundaryCast<T>(value, boundary)` at a genuine untyped source (sqlite rows,
  S3 responses, JSON, ajv output, host objects); `core` shares one `isRecord` guard. No
  consumer-visible behaviour change: no new throws on reachable paths, no changed messages or
  return values.

## 5.3.0 – 2026-09-11

- `core`: `kestrel.describe()` answers the static manifest of the booted instance — modules
  with `use`, package version, contracts, config schema (JSON Schema derived from the Zod
  schema) and config variables (path, type, required, default, secret, set; never a value),
  steps with owner, factory flag and description, pipelines with resolved steps, triggers.
  `kestrel.observe(observer)` registers a `RunObserver` (`runStart`, `runEnd`, `stepStart`,
  `stepEnd` with duration, status and outcome) the runner feeds independently of the logger.
  New module lifecycle hook `attach(instance, { describe, observe })`, called once at the end
  of boot; a returned function runs on `stop()`. Config fields holding credentials are marked
  `.describe("secret")` (`authn-multi`, `authn-single`, `blobstore-s3`) so the manifest shows no
  default for them. The core's version in the manifest comes from a `VERSION` constant, so an
  embedded (bundled) instance reports the released number.
- `contracts`: `insights@1` (`manifest()`, `stats()`).
- `insights-default` (new package `@michaelthielemann/kestrel-insights`, config `{}`): provides
  `insights@1`; steps `insights.readManifest` and `insights.readStats` (count, failed = every
  non-ok outcome, errors = 5xx, nearest-rank p50/p95 ms over the last 1000 samples per pipeline
  and per step spec, active runs, uptime, event-triggered runs per event name; `ratelimit`
  stays `[]`). `examples/minimal` wires `GET /admin/insights/manifest` and
  `GET /admin/insights/stats` behind `authz.require:insights.read`.
- `content-default`: step `content.describeModel` answers the parsed model (`locales`,
  `defaultLocale`, `types`); `examples/minimal` serves it as `GET /admin/content/model` to every
  logged-in user.
- `pnpm docs:generate` writes a generated section (config variables, steps, the example's
  pipelines) between `kestrel-docs` markers into every module README and
  `examples/minimal/manifest.json`; `pnpm docs:check` fails CI on drift.
- `images-default`: sharp `^0.35.4` (libvips and libheif advisories).

## 5.2.0 – 2026-09-09

### Breaking

- `core`: `describe().input` and `describe().query` are enforced in production. Before every
  step the runner validates `ctx.body` against `input` and the declared query parameters against
  `query` (on a coerced copy: `"10"` → 10, `"true"` → true, one value → array where declared;
  undeclared query parameters are ignored); a mismatch answers `VALIDATION` 400 with `step` and
  `details.problems` instead of reaching the step (before: dev-only, 500 `INTERNAL`; never in
  production). Body schemas of the shipped modules are closed (`additionalProperties: false`)
  unless a step deliberately takes open objects, so unknown body fields are now rejected.
  `boot({ dev })` and `RunOptions.validateInput` are gone. The `Context` gains `body` and `query`
  (the HTTP body and query separately; `payload` stays their merge); `ContextInput` takes both.
  Module authors: every step that reads `ctx.payload` must declare `input`/`query` — a static
  test in the core's suite fails otherwise — and `testing/runPipeline` runs real steps with
  `modules: [{ module, instance }]`.
- `core`: the package exports a curated list of subpaths instead of `./*`: `.`, `./cast`,
  `./catalogue`, `./context`, `./dataflow`, `./defineConfig`, `./defineContract`,
  `./defineModule`, `./definePipeline`, `./errors`, `./load`, `./logger`, `./result`, `./runner`,
  `./schema`, `./testing/runPipeline`. No longer importable: `./boot` (use `boot` from the root),
  `./cli`, `./registry`, `./sort`, `./triggers/*` and every test file. ESLint now also guards
  `core` (no contract, module or host framework), `contracts` (only the core) and `h3` (no contract
  or module).

- `events@1`: a handler receives a shallowly frozen copy of the emitted data, so one handler can
  no longer change what the next one sees; assigning to it throws inside the handler. Rule 3
  (submodules emit no events) now names its one exception, `migrations.applied`, and the reason.
## 5.1.0 – 2026-09-08

- **breaking** `blobstore@1` is a byte store: `put(key, data, { contentType? })` takes the bytes and
  an optional content-type hint (stored as object metadata by `blobstore-s3`, ignored by
  `blobstore-filesystem`), `get` returns `Uint8Array | null`, `list` returns `{ key, size }`; the
  `Blob` type is gone. The module owning an object knows its type: media from `media_items`,
  images from the variant row's format, delivery from the file extension. `blobstore-filesystem`
  writes no `.meta.json` sidecars any more; the ones earlier versions left under its root are
  ignored by `list` and can be deleted once with `find <root> -name '*.meta.json' -delete`; keys
  ending in `.meta.json` stay rejected.
- `replication-sqlite`: `replication.snapshot` and `replication.prepareRestore` called before the
  first sync of a process no longer ship WAL segments into a `gen/null/` generation (the frames are
  covered by the snapshot the call takes); `replication.listPoints`, retention and restore ignore
  objects under a generation that is not a timestamp, so stray `gen/null/` segments written by
  earlier versions are invisible — delete them from the blobstore by hand.
## 5.0.3 – 2026-09-07

- `core`: `http.proxyHops` (default 1) and `http.trustedHeader`. With `trustProxy` the client address
  is now the `X-Forwarded-For` entry counted `proxyHops` from the right (the end proxies append to)
  instead of the spoofable left end, and a chain shorter than `proxyHops` yields no address; a
  `trustedHeader` names the client outright and a missing header yields no address. Without an
  address `http.allow` refuses the request and `ctx.ip` is absent. `clientIp(req, options)` takes an
  options object (the boolean form still works).
- `h3`: new handler options `proxyHops` and `trustedHeader` next to `trustProxy`;
  `createKestrelHandler` now derives `ctx.ip` through the core's `clientIp()` with the same
  precedence (trusted header, then the `X-Forwarded-For` entry `proxyHops` from the right, then
  the socket peer) instead of h3's left-most `X-Forwarded-For` entry. Behind a proxy that appends
  to the chain, `ratelimit.check` therefore buckets per real client again.
- `ratelimit-memory`: a request without a derivable client address is counted in one shared key
  `"unknown"` per bucket (documented; the behaviour itself is unchanged).

## 5.0.2 – 2026-09-07

5.0.1 was tagged but never published to npm; this release carries both changes.

- `core`: `http.allow` — a list of IPv4/IPv6 addresses or CIDR ranges the standalone HTTP server
  answers at all; every other client gets `403 forbidden` before routing (health and CORS preflight
  included). Empty or absent keeps the server open; the peer address is the socket's, or the first
  `X-Forwarded-For` entry with `http.trustProxy`; IPv4-mapped IPv6 peers are checked as IPv4. An
  entry that is neither an address nor a CIDR range is a boot error naming the entry.
- `validate-jsonschema`: a `schemas` entry may be the JSON Schema object itself instead of a file
  path, so a bundled build needs no schema files on disk. Inline schemas compile, sanitize and
  report exactly like file schemas; `watch` applies to files only.

## 5.0.0 – 2026-09-07

5.0.0 is a rewrite that replaces the 4.x line of `@michaelthielemann/kestrel` with
a new package set (`@michaelthielemann/kestrel*`, one version for all). There is no upgrade path
from 4.x; the model, config and API are new.

- `persistence@1`: a schema field may be declared as `{ type, unique: true }` (plain field types
  stay valid). `persistence-sqlite` backs it with a `UNIQUE INDEX` per field, so two concurrent
  writes with the same value can no longer both succeed; the second answers `CONFLICT` with
  `details: { collection, field }` (`createOne`, `createMany`, `updateOne`, `updateMany`).
  `ensureCollection` throws when existing rows already share a value, naming collection, field,
  value and count. `fakePersistence` mirrors both. `content-default` declares every `unique` model
  field per locale column and reports the constraint as the same field validation error as its
  pre-check; `authn-multi` declares `username` unique.
- **breaking** `core`: expected failures are values. New `@michaelthielemann/kestrel/result` exports
  `Result<T, E>` (`Ok`/`Err`) with `ok`, `err`, `isOk`, `isErr`, `match`, `unwrapOr`. A step is now
  `(ctx: Context) => Promise<Result<Context, KestrelError>>`: success is `return ok(ctx)` or
  `return ok({ ...ctx, result })`, failure is `return ctx.fail(...)`. A `throw` from a step is a bug
  and becomes a 500 `INTERNAL` as before.
- **breaking** `core`: one error model in `@michaelthielemann/kestrel/errors`.
  `KestrelError { code, status, message, retryable, details?, cause? }`, the core code list
  (`VALIDATION`, `NOT_FOUND`, `CONFLICT`, `FORBIDDEN`, `UNAUTHENTICATED`, `RATE_LIMITED`,
  `DANGLING_REF`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED`, `TRANSIENT`, `INTERNAL`), the single
  code → status table `STATUS_OF`, and the builders `failure(code, message, options?)` /
  `customFailure(code, status, message, options?)` (for codes a contract declares itself) plus the
  guard `isKestrelError`. `TRANSIENT` and `RATE_LIMITED` are the retryable codes.
- **breaking** `core`: `ctx.fail(status, message, details?)` becomes
  `ctx.fail(code, message, details?)` — the status comes from `STATUS_OF`, there is no status
  parameter. `ctx.fail(error)` passes a contract's `KestrelError` through unchanged
  (`if (isErr(r)) return ctx.fail(r.error)`). Both return an `Err` instead of throwing; `ctx.done`
  returns an `Ok` instead of throwing.
- **breaking** `core`: `PipelineFailure` and `PipelineDone` are removed. Nothing carries a failure
  as an exception any more, so the runner's only `catch` is the bug handler. A step returning
  anything but a `Result<Context>` is a 500 `INTERNAL` naming the step.
- **breaking** `core`: `RunResult` and the HTTP error body gain `code` and `retryable`; a failure
  reports `{ status, error, code, retryable, step, details? }`. A `KestrelError.cause` is logged,
  never serialized into the response. `StepLog.outcome` changes from `fail(<status>)` to
  `fail(<code>)`.
- **breaking** `core`: the HTTP error body is now `{ error, code, retryable, runId, step?, details? }`
  — `code` and `retryable` are always present. `buildResponse` sets a `Retry-After` header on a
  retryable 429 or 503, from `details.retryAfterSeconds` when it is a positive integer, else `1`.
  `errorResponse(status, error, requestId?)` (edge errors raised before a pipeline runs: unknown
  route, oversized or unparsable body) now assigns a fixed `code` by status
  (400 → `VALIDATION`, 404 → `NOT_FOUND`, 413 → `PAYLOAD_TOO_LARGE`, 500 → `INTERNAL`) and
  `retryable: false`.
- **breaking** `openapi`: the generated `Error` schema gains `code: { type: "string" }` and
  `retryable: { type: "boolean" }`, and `required` becomes `["error", "code", "retryable", "runId"]`
  to match the runtime error body. Every operation now defaults a `503` response alongside the
  existing `500` (any step can fail with `TRANSIENT`), and a `429` or `503` response documents a
  `Retry-After` header. `examples/minimal/openapi.json` is regenerated: it now documents the per-code statuses
  declared by the modules (`409` on `POST /pages` and `POST /users`, `413`/`415` on
  `POST /media`).
- **breaking** `core`: `describe()` is mandatory for every module that registers steps.
  `defineModule` requires a `describe` next to `steps` and `StepDescriptions<T>` demands an entry
  for every step key (a description function for a `stepFactory`, a plain object otherwise);
  `StepRegistry.register` refuses a step without a description, and `ResolvedStep.description` is
  no longer optional.
- **breaking** `core`: `StepDescription.summary` is required and every step declares
  `reads: ContextPath[]` and `writes: ContextPath[]` (either may be `[]`). A path is a context key
  optionally followed by dotted sub-keys (`^[a-zA-Z][A-Za-z0-9]*(\.[A-Za-z0-9_-]+)*\??$`); the
  trailing `?` marks a conditional write and is rejected in `reads`. `register` validates the
  grammar and names module and step in the `KestrelBootError`.
- **breaking** `core`: `boot()` checks the dataflow of every pipeline. Starting from the context keys
  a trigger fills (`payload`, `headers`, `files`, `ip`, `params`, plus the route params every http
  trigger of that pipeline binds), each step's `reads` must be covered by an earlier step's `writes`;
  an optional write (`identity?`) never satisfies a read, a write of `result` covers `result.<key>`
  and vice versa, and a plain `result` write replaces earlier `result.<key>` writes. A `params.<name>`
  read is rejected in a cron-only pipeline and in one whose http routes do not bind that param, and
  accepted under an event trigger (the envelope's params are opaque). `payload.*` reads are never
  checked. A violation is a `KestrelBootError` naming the pipeline, the step, the path and the earlier
  writes. New export `checkDataflow` from `@michaelthielemann/kestrel/dataflow`.
- **breaking** `contracts`: every async contract method returns `Promise<Result<T, E>>` instead of
  resolving with the value or rejecting. Absence stays inside the `Ok` (`Result<T | null, E>`);
  `throw` is reserved for wiring bugs (unknown collection/field/type/format, invalid key,
  `create` on a single type, `set` on a multi type, `id` in a persistence schema). Sync methods
  (`model`, `validate`, `pathOf`, `formats`, `targets`, `check`, `on`) are unchanged, and
  `validate@1` and `events@1` are unchanged as a whole.
- **breaking** `contracts`: each contract declares its error union — `PersistenceError`
  (`CONFLICT | NOT_FOUND | TRANSIENT`), `BlobstoreError` (`NOT_FOUND | TRANSIENT`), `ContentError`
  (`VALIDATION | NOT_FOUND | CONFLICT | TRANSIENT`), `AuthnError` / `AuthzError` / `SiteError`
  (`TRANSIENT`), `RendererError` (`TRANSIENT | RENDER_FAILED`), `MigrationsError`
  (`CONFLICT | TRANSIENT | MIGRATION_FAILED`). The two contract-specific codes come with the
  factories `renderFailed(message, cause?)` and
  `migrationFailed(message, { migration, document, locale?, problems? })`, both status 500; an
  implementation may return fewer codes than its union, never more. New
  `@michaelthielemann/kestrel-contracts/errors` re-exports `KestrelError`, `CoreCode`, `failure`,
  `customFailure`, `Result`, `ok`, `err`, `isErr` so a contract file needs one import path.
- **breaking** `contracts`: status changes carried by the new codes — a duplicate persistence id is
  `CONFLICT` (409) instead of a thrown 500, `updateOne` on a missing id is `NOT_FOUND` (404)
  instead of a throw, `blobstore.move` from a missing key is `NOT_FOUND`, and `content.get` /
  `content.list` with an unknown locale is `VALIDATION` (400) instead of a thrown 500.
- **breaking** `contracts`: the contract test suites assert failures as `Err` values. New
  `@michaelthielemann/kestrel-contracts/testing/result` exports `expectOk(result)` and
  `expectErr(result, code)`; `rejects.toThrow` is left only for the wiring bugs listed above.
  `createFakePersistence()` returns `Result`s and gains `failNext("TRANSIENT" | "CONFLICT")`, which
  makes the next call answer `Err` without touching the store, so a module test can pin that a step
  propagates a transient contract failure.
- **breaking** `persistence/sqlite`: the ten `persistence@1` methods return a `Result`. A single
  `run()` helper wraps every `node:sqlite` call: `SQLITE_BUSY`/`SQLITE_LOCKED` after the
  `busy_timeout` (primary result code 5 or 6, masked out of the extended `errcode`) becomes
  `Err(TRANSIENT)` — 503, retryable, `details.retryAfterSeconds: 1` — instead of a thrown 500, and
  `UNIQUE constraint failed` becomes `Err(CONFLICT)` (409), so `createOne` with an id that already
  exists reports a conflict instead of a generic `Error`. `updateOne` on a missing id is
  `Err(NOT_FOUND)` (404) instead of a throw, `deleteOne` on one stays `Ok`. Everything else — unknown
  collection, unknown field, `id` in a schema, a non-string for a string column — still throws.
  `createMany` keeps `BEGIN`/`COMMIT`/`ROLLBACK` around the loop and returns the first `Err`.
  Pragmas and `busyTimeoutMs` are unchanged.
- **breaking** `persistence/sqlite`: the seven steps return `Result` and carry a `describe()` entry
  with `summary`, `reads` and `writes`. `persistence.updateOne:<c>` and `persistence.deleteOne:<c>`
  answer `VALIDATION` for a missing `params.id`, `persistence.findOne:<c>` answers `NOT_FOUND`, and
  every step passes a contract failure through unchanged, so a locked database is a retryable 503.
  `persistence.checkpoint` and `persistence.snapshot:<file>` map a busy database to `TRANSIENT`
  too; the three maintenance calls on the module instance (`checkpoint`, `snapshot`, `close`) keep
  their synchronous, non-contract shape.
- **breaking** `blobstore-filesystem`: `put`/`get`/`remove`/`move`/`list` return `Result` per
  `blobstore@1`. `EBUSY`, `EAGAIN`, `EMFILE` and `ENFILE` from the underlying filesystem call become
  `Err(TRANSIENT)` instead of a thrown error; `ENOENT` on `get`/`remove` stays inside the `Ok`
  (`null` / `void`), and on `move` (source missing) is `Err(NOT_FOUND)`. Any other filesystem error,
  and an invalid or root-escaping key, still throws — those are bugs, not expected failures.
- **breaking** `blobstore-s3`: implements `blobstore@1`'s `Result` signatures. `move` from a missing
  source is `Err(NOT_FOUND)` instead of a throw. Once the SDK's own `maxAttempts` are spent,
  `put`/`get`/`remove`/`move`/`list` answer `Err(TRANSIENT)` for `$metadata.httpStatusCode` ≥ 500 or
  429, `$retryable`, an error `name` of `TimeoutError`/`NetworkingError`/`AbortError`, or a Node
  `code` of `ECONNRESET`/`ECONNREFUSED`/`ETIMEDOUT`/`EPIPE`/`EAI_AGAIN`; everything else (an invalid
  key, `AccessDenied`, a misconfigured bucket) still throws.
- **breaking** `renderer-plain`: `render` now returns `Result<RenderOutput, RendererError>` per the `renderer@1`
  contract; the module never returns `Err`, an unknown format still throws (wiring).
- **breaking** `validate-jsonschema`: `validate.check:<type>.<field>` returns `ctx.fail("VALIDATION",
  message, details)` instead of `ctx.fail(400, message)`; `details.problems` carries the same
  `{ path, message }[]` the error message text is built from, and each problem at the field's root
  (`path: "/"`) is duplicated into `details.fields` as `{ field, message }` so a client can map it
  like a `content@1` field error. `validate.sanitize`/`validate.sanitizeHtml`/`validate.check`
  declare `reads`/`writes` in `describe()`. `validate@1` itself is unchanged (still sync).
- **breaking** `events-inmemory`: the `events.emit` step returns `ok(ctx)` and gets a `describe()` entry. A failing
  handler pipeline run is logged with its `code` and `retryable` alongside the existing `status` and
  `error`.
- **breaking** `content/default`: the nine `content@1` methods return a `Result`. The three error
  classes exported from `./impl` — `ContentValidationError`, `ContentQueryError` and
  `ContentTranslationError` — are deleted. A field-level failure is `Err(VALIDATION)` carrying the
  unchanged message text (`pages: slug must be unique, "home" exists`) and
  `details.fields: FieldError[]`; an unknown `locale` option on `get`/`list`/`create`/`set`/`update`
  is `Err(VALIDATION)` (400) instead of a thrown 500 and an unknown `sort` field is `Err(VALIDATION)`
  too; `update` of a missing id and `removeTranslation` of a missing document or translation are
  `Err(NOT_FOUND)`, removing the last translation is `Err(CONFLICT)` (409, as before), and a
  persistence id collision on `create` is `Err(CONFLICT)`. Wiring bugs still throw: unknown type,
  `get` of a multi type without an id, `create` on a single type, `set` on a multi type, a filter on
  an unknown field, and a model the type check rejects; a failing `ensureCollection` during setup is
  a boot error.
- **breaking** `content/default`: the eight steps return `Result` and every one has a `describe()`
  entry with `summary`, `reads` and `writes` — `content.get:<t>` reads `params.id` only for a multi
  type, `content.update:<t>`, `content.remove:<t>` and `content.removeTranslation:<t>` read
  `params.id`, and every step but `content.validate:<t>` writes `result`. `ctx.fail(400, …)` becomes
  `ctx.fail("VALIDATION", …)` and the contract's failures are passed through unchanged, so a busy
  database is a retryable 503 on every step. `content.update:<t>` no longer pre-reads the document
  with `content.get` (the contract answers `NOT_FOUND` itself), which saves one read per update.
- **breaking** `authn-single`: `login`/`resolve`/`logout` implement `authn@1`'s `Result` signatures
  (never `Err` in practice — the module holds sessions in memory only, but the type matches the
  contract). `authn.login` and `authn.requireUser` answer `ctx.fail("UNAUTHENTICATED", ...)` (401)
  instead of `ctx.fail(401, ...)`. `authn.loadIdentity` and `authn.logout` declare
  `reads: ["identity"]` / `reads: ["token"]`, so boot's dataflow check requires a pipeline to run
  `authn.requireUser` first, and they keep answering `ctx.fail("UNAUTHENTICATED", ...)` (401) when
  identity or token is missing anyway — the same behaviour as `authn/multi`. Every step gets a
  `describe()` entry with `reads`/`writes`.
- **breaking** `authn/multi`: `login`/`resolve`/`logout` return `Result` per `authn@1` (wrong
  credentials are `Ok(null)`, never an `Err`); a `CONFLICT` from a random session-token collision on
  `login` is a bug and is rethrown as an `Error` instead of surfacing to the caller.
  `createUser`/`listUsers`/`getUser`/`setPassword`/`changePassword`/`setActive`/`cleanupSessions`
  also return `Result` and gain `VALIDATION`/`CONFLICT`/`NOT_FOUND`/`TRANSIENT`; `AuthnRejected` and
  `AuthnNotFound` are deleted. A duplicate username is `Err(CONFLICT)` (409) instead of a 400 — a
  breaking status change. `ensureCollection`/bootstrap failures during `setup()` are boot errors.
- **breaking** `authn/multi`: the thirteen steps return `Result` and every one has a `describe()`
  entry with `summary`, `reads` and `writes`; the `rejecting(ctx, status, fn)` helper is deleted, so
  every failure code is now decided in `impl.ts` instead of being flattened to one status per step.
  `authn.getUser`/`setPassword`/`deactivateUser`/`activateUser` read `params.id` — boot's dataflow
  check now proves every route binds it, so the old defensive "missing id" branch is a thrown bug
  path in those four steps instead of a response code (`authn.deactivateUser` keeps its own
  "cannot deactivate yourself" as `VALIDATION`). `authn.setPassword` no longer double-reports a
  missing password as part of a combined "id and password" message. Every contract-backed step
  passes a `TRANSIENT` persistence failure through unchanged, so a busy database is a retryable 503.
- **breaking** `authz-roles`: `can` implements `authz@1`'s `Result<boolean, AuthzError>` signature
  (always `Ok` — the module is config-only). `authz.require:<permission>` answers
  `ctx.fail("UNAUTHENTICATED", ...)` (401, no identity and `canAnonymous` denies it) or
  `ctx.fail("FORBIDDEN", ...)` (403, identity lacks the permission) instead of bare-status
  `ctx.fail`; `describe()` gains `reads: []`/`writes: []` (the peek at `identity` is optional
  consumption, not a declared read).
- **breaking** `ratelimit-memory`: `ratelimit.check:<bucket>` fails `Err(RATE_LIMITED)` (429) instead
  of `ctx.fail(429, …)`; `details.retryAfterSeconds` feeds the `Retry-After` header. `ratelimit.sweep`
  returns `ok({ ...ctx, result })`. Both steps get a `describe()` `reads`/`writes` entry.
- **breaking** `sanitize-svg`: `sanitize.svg` fails `Err(PAYLOAD_TOO_LARGE)` (413, was 400) for an
  oversize file and `Err(VALIDATION)` (400) for malformed markup instead of a bare `ctx.fail(400,
  …)`; on success it returns `ok({ ...ctx, files })`. `describe()` gains `reads: ["files"]` /
  `writes: ["files"]` and an `errors` map keyed by the new statuses.
- **breaking** `audit-persistence`: `Audit.record` returns `Result<void, PersistenceError>` instead
  of resolving silently; the `audit.record` step passes a persistence failure through
  (`ctx.fail(r.error)`), so a locked database now answers a retryable 503 instead of throwing
  through the pipeline as an unhandled rejection. New mandatory `describe()` entry
  (`reads: ["payload"]`, `writes: []`) — the module previously had none.
- **breaking** `site/default`: `resolve` and `resolveLinks` implement `site@1`'s `Result` signatures
  (`SiteError = KestrelError<"TRANSIENT">`); `resolve` answers `Ok(null)` for an unresolvable path
  (unchanged), and both propagate a `content@1` `TRANSIENT` failure — any other `content@1` code
  reaching them would be a bug and throws instead. `pathOf` stays synchronous. The two steps declare
  `describe().reads`/`writes` (`site.resolve:<t>` reads `params.path`, `site.resolveLinks:<t>` reads
  and writes `result`) and `site.resolve:<t>` answers `ctx.fail("NOT_FOUND", …)` instead of the old
  `ctx.fail(404, …)`; `site.resolveLinks:<t>` no longer tolerates a missing `result` (the dataflow
  check now guarantees an earlier step wrote it) and throws if one reaches it anyway.
- **breaking** `media/default`: every asynchronous method of the `Media` instance exported from
  `./impl` returns a `Result`, and the helpers `parseProvenance`, `safeFolder` and `checkPlainText`
  (renamed from `assertPlainText`) do the same. The error classes `MediaRejected` and `MediaConflict`
  are deleted: an invalid folder, provenance, locale or text is `Err(VALIDATION)`, a disallowed
  content type `Err(UNSUPPORTED)`, a file over `maxBytes` `Err(PAYLOAD_TOO_LARGE)`, a taken filename,
  a folder that already exists, a folder moved into itself and a non-empty folder without
  `recursive` are `Err(CONFLICT)`; every blobstore and persistence failure is passed through
  unchanged, so a busy database is a retryable 503 on every step. The message texts are unchanged.
  `migrateKeys` still never fails as a whole: an item whose blob or row operation fails is counted as
  `skipped` and logged. A failing `ensureCollection` or status backfill during `setup()` is a boot
  error, as is a failing `migrateKeys`.
- **breaking** `media/default`: `media.upload` answers `415 UNSUPPORTED` for a disallowed content
  type and `413 PAYLOAD_TOO_LARGE` for a file over `maxBytes` (both 400 before), and a taken filename
  is `409 CONFLICT` via the error model instead of the deleted `mapping()` helper. In a multi-file
  request the per-file entries in `errors` gain `code` next to `status`; a `TRANSIENT` blobstore or
  database failure is no longer a per-file entry (and no longer a thrown 500) but fails the whole
  request with 503.
- **breaking** `media/default`: the fourteen steps return `Result` and every one has a `describe()`
  entry with `summary`, `reads` and `writes` — `media.get`, `media.update`, `media.download` and
  `media.remove` read `params.id`, `media.renameFolder`, `media.folderItems` and `media.removeFolder`
  read `params.path`, `media.upload` reads `files`, and all fourteen write `result`.
  `ctx.fail(400/404/409, …)` becomes `ctx.fail("VALIDATION"/"NOT_FOUND"/"CONFLICT", …)`. An unknown
  `?locale=` on `media.list` is now a 400 even when the result would have been empty.
- **breaking** `references-default`: the seven `References` methods (`missing`, `index`, `unindex`,
  `referrers`, `scan`, `report`, `rebuild`) return a `Result`; only an unknown type or target still
  throws. `references.check:<type>` fails `Err(DANGLING_REF)` (400) instead of `ctx.fail(400, …)`,
  carrying `details.fields: FieldError[]` and `details.refs: [{ field, to, id }]`; the message text
  is unchanged. `references.guard:<target>` and `references.guardAll:<target>` fail `Err(CONFLICT)`
  (409, as before) with the referrer list in `details` (`referrers` / `referenced`); the message
  text the admin parses into a referrer list is unchanged. `references.index:<type>` declares
  `reads: ["result.id"]` in `describe()` instead of falling back to `params.id` and answering a
  bare 500 when neither is set — the boot dataflow check now proves every pipeline supplies it, and
  a missing id at runtime throws (a wiring bug, not an expected failure). `references.guardAll:<target>`
  gets the same treatment for `reads: ["result.ids"]`. Every step passes a contract failure through
  unchanged, so a busy database is a retryable 503 on every step. Every step gets a `describe()`
  entry with `summary`, `reads` and `writes`, including `references.index:<type>` and
  `references.unindex:<type>`, which previously had none.
- **breaking** `links-default`: the five `Links` methods (`extract`, `unextract`, `check`, `report`,
  `rebuild`) return a `Result`; only an unknown type still throws. A probed URL's own
  `ok`/`status`/`error` stays data on the index row, never a step failure — only a persistence
  failure while reading or writing the index fails a step. `links.extract:<type>` declares
  `reads: ["result.id"]` in `describe()` instead of falling back to `params.id` and answering a
  bare 500 when neither is set — the boot dataflow check now proves every pipeline supplies it, and
  a missing id at runtime throws (a wiring bug). `links.unextract:<type>` keeps its `ctx.fail(400,
  "missing id")` check as `Err(VALIDATION)`. Every step passes a contract failure through unchanged,
  so a busy database is a retryable 503 on every step; `describe()` gains `reads`/`writes` on every
  step.
- **breaking** `images/default`: every asynchronous method of the `Images` instance exported from
  `./impl` returns a `Result` (only `sizes()` and `publicPath()` stay plain, they read in-process
  state). The error classes `SizesRejected`, `SizesConflict` (`./sizes`) and `ImagesBusy` (`./impl`)
  are deleted: an empty or malformed registry, a prune name that is still declared or has no
  variants are `Err(VALIDATION)`, a registered size colliding with a config size and a start while a
  fresh job runs or the instance is shutting down are `Err(CONFLICT)`, and every persistence or
  blobstore failure is passed through unchanged, so a busy database is a retryable 503 on every
  step. `mergeSizes` returns `Result<SizeRow[], KestrelError<"CONFLICT">>` instead of throwing. The
  message texts are unchanged (they keep the `images: ` prefix the deleted `mapping()` helper used
  to add). A failing `ensureCollection` or the initial job read during `setup()` is a boot error.
- **breaking** `images/default`: the twelve steps return `Result` and every one has a `describe()`
  entry with `summary`, `reads` and `writes` — `images.remove` reads `params.id`, `images.serve`
  reads `params.id` and `params.file`, `images.removeMany` reads `result.ids`, `images.attach` reads
  `result` and writes `result.variants`, `images.export:<dir>` writes `result.variants`, and the
  remaining steps write `result`. `ctx.fail(400/404/409, …)` becomes
  `ctx.fail("VALIDATION"/"NOT_FOUND"/"CONFLICT", …)`; the wiring guards of `images.removeMany`
  ("no ids in result") and `images.attach` ("no media item(s) in result") are thrown bugs instead of
  a 500 response, because boot's dataflow check now proves an earlier step wrote them. A failed
  variant is still a 404 naming the attempt count, and a pending one still serves the original with
  `x-kestrel-variant: pending`.
- **breaking** `backup/blobstore`: `backup()`, `prepareRestore()` and `versions()` on the `Backup`
  instance exported from `./impl` return a `Result`; a missing backup key is `Err(NOT_FOUND)`
  (`no backup at <key>`) instead of the old `{ prepared: false, key, size: 0, file }` shape, and
  every blobstore failure is passed through unchanged, so a transient blobstore outage is a
  retryable 503 instead of an uncaught rejection. `restoreWhenMissing()` (called from `setup()`) and
  `applyPendingRestore()` still throw on a real failure — that stays a boot error.
- **breaking** `backup/blobstore`: the three steps (`backup.run`, `backup.restore`,
  `backup.listVersions`) return `Result` and every one has a `describe()` entry with `summary`,
  `reads` and `writes`. `backup.restore` keeps answering `VALIDATION` (400) for an unknown version
  and `NOT_FOUND` (404) for a missing backup key, both now carrying `code`/`retryable` through the
  error model instead of a bare status.
- **breaking** `replication/sqlite`: `sync()`, `snapshot()`, `points()` and `prepareRestore()` on the
  `Replication` instance, and the exported `restoreFromBlobs()`, return a `Result`; a restore point
  with no snapshot before it, or naming an unknown `generation`, is `Err(NOT_FOUND)` instead of a
  thrown `Error`, and every blobstore failure is passed through unchanged, so a transient blobstore
  outage is a retryable 503 instead of an uncaught rejection. `restoreOnStart` in `setup()` still
  throws on a real (non-`NOT_FOUND`) failure — that stays a boot error. The direct `node:sqlite`
  handling (`DatabaseSync`, checkpoints, WAL parsing in `wal.ts`) is unchanged.
- **breaking** `replication/sqlite`: the five steps return `Result` and every one has a `describe()`
  entry with `summary`, `reads` and `writes`. `replication.prepareRestore` now answers `VALIDATION`
  for an `at` payload value that does not parse as a number or an ISO-8601 date (silently ignored
  before) and `NOT_FOUND` for an unknown restore point, both carrying `code`/`retryable` instead of
  the bare `404` it threw before.
- **breaking** `redirects/default`: `Redirects.lookup`/`export`/`render` return `Result<…,
  KestrelError<"TRANSIENT">>`; a `content@1` or `blobstore@1` failure propagates as `TRANSIENT`
  (any other code reaching them would be a bug and throws instead), so a busy database or a down
  blobstore is a retryable 503 instead of the old thrown 500 — `redirects.export`'s
  "redirects.json was not written – try again" is now `TRANSIENT` (503) rather than a plain 500.
  `RedirectRuleError` stays an internal exception thrown at rule-compile time; `redirects.validate`
  still catches it, now as `ctx.fail("VALIDATION", …, { row })` (the row number parsed from the
  message, when present) instead of `ctx.fail(400, …)`. `redirects.lookup`'s `ctx.done(...)` returns
  an `Ok` marked with the `DONE` symbol instead of throwing `PipelineDone`. All four steps
  (`validate`, `lookup`, `export`, `render`) declare `describe().reads`/`writes` per the step
  catalogue.
- **breaking** `delivery/static`: `delivery.exportLlms` answers `503` with code `TRANSIENT`
  (retryable, `Retry-After`) instead of `500` when `llms.txt` could not be written; the message
  ("llms.txt was not written – try again") is unchanged. `delivery.publish:<type>` no longer falls
  back to `params.id` and no longer answers `500 "no document id in result or params"`: it declares
  `reads: ["result.id"]`, which the boot dataflow check proves, and throws if it runs without one
  anyway. `delivery.unpublish:<type>` and `delivery.readStatus:<type>` answer
  `ctx.fail("VALIDATION", "missing id")` instead of `ctx.fail(400, …)`. Every step declares
  `reads`/`writes` (`delivery.exportLlms` writes `result.llms`), and a transient failure of
  `persistence@1`, `blobstore@1`, `content@1` or `site@1` reaches the caller as a retryable 503
  instead of a 500.
- **breaking** `delivery/static`: the `Delivery` API behind the steps (`delivery-static/impl.ts`)
  returns `Result<T, KestrelError<"TRANSIENT">>` from `publish`, `unpublish`, `status`, `publishAll`
  and `exportLlms`; any other code from a dependency is a wiring bug and throws. A `renderer@1`
  `Err` (`RENDER_FAILED` or `TRANSIENT`) is recorded on the status row as `state: "error"` with its
  message and the remaining locales are still published — the behaviour a thrown render error had
  before.
- **breaking** `migrations/default`: `list`/`check`/`apply` return a `Result` per `migrations@1`.
  The `MigrationFailed` and `MigrationsBusy` classes are gone: a second `apply()` while one is in
  flight is `Err(failure("CONFLICT", "migrations: apply is running"))`, a migration whose `up`
  throws, whose patch a `validate@1` schema rejects, or whose write `content@1` rejects is
  `Err(migrationFailed(message, { migration, document, locale?, problems? }))` (500, unchanged
  message text), and a transient ledger or `content@1` failure propagates as `TRANSIENT` (503,
  retryable) instead of the old thrown 500 — any other `content@1` or `persistence@1` code reaching
  the module would be a wiring bug and throws. `runBoot` is unchanged from the outside: mode
  `"check"` still fails boot listing what is pending, mode `"apply"` now fails boot with the
  message of the `Err` that `apply()` returned.
- **breaking** `migrations/default`: both steps return `Result` and declare their dataflow —
  `migrations.list` and `migrations.apply` read nothing and write `result`; `migrations.apply`
  passes the contract's error through (`ctx.fail(r.error)`) instead of catching typed exceptions,
  so its statuses stay 409 and 500 but now carry `code` and `retryable`.
- `core`: new `@michaelthielemann/kestrel/cast` with `boundaryCast<T>(value, boundary)`
  (`"json" | "ast" | "dom" | "host"`) — the one sanctioned double cast at an untyped boundary.
- `core`: new `boot({ dev })`, default `process.env.NODE_ENV !== "production"`. In dev mode the runner
  validates `ctx.payload` against `describe().input` (with `describe().query` merged into its
  properties) before every step; a mismatch is a 500 `INTERNAL` naming the step, the pipeline and the
  failing path, logged with outcome `error`. Production never runs it. The validator is
  `validateSchema(schema, value)` in the new `@michaelthielemann/kestrel/schema` — the JSON Schema
  subset the shipped `describe()` blocks use (`type` incl. `integer` and array form, `properties`,
  `required`, `additionalProperties`, `items`, `enum`, `const`, `oneOf`, `anyOf`, `pattern`,
  `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`), no new dependency.
  `runPipeline(pipeline, input, logger, options?)` takes `{ validateInput }`, off by default.
- `core`: step names are a compile-time catalogue. `ModuleDefinition<Name, Steps>` carries its
  module name and step map in the type, `StepsOf<M>` / `StepCatalogue<Modules>` turn a module list
  into the union of the step names it registers (factories as `` `prefix.step:${string}` ``), and
  `pipelineDefiner<Known>()` returns a `definePipeline` bound to that union, so a misspelled or
  unloaded step in a pipeline file is a `tsc` error instead of a boot error.
  `PipelineDefinition<S>` is generic over the step name type and defaults to `string`.
- `content/default`: `validate()` reports an unknown `locale` option as the field error
  `{ field: "locale", message: 'unknown locale "…"' }` instead of throwing, so `content.validate:<t>`
  answers 400 with `details.fields` instead of a 500.
- `images/default`: a blobstore failure while writing one variant is recorded on that variant row
  (state `error`/`failed` with the message) exactly like a render failure, instead of aborting the
  whole `generate` call; a failure while reading the original still fails the call. Inside the sync
  job a persistence failure is recorded on the job row (`state: "error"`) and logged, as a thrown
  error already was.
- `examples/minimal`, `examples/embedded`: new `modules.ts` per example exports the `as const`
  module list, `KnownStep` (`StepCatalogue<typeof modules>`) and a `definePipeline` bound to it via
  `pipelineDefiner`; every pipeline file imports `definePipeline` from `./modules.ts` instead of
  `@michaelthielemann/kestrel/definePipeline`, so a misspelled step name is now a `tsc` error
  naming the closest match instead of a boot failure.
- `scripts/smoke-consumer.sh`: the generated consumer config used a literal `$1` as the
  `authn/single` `passwordHash`, which bash expanded inside the unquoted heredoc and aborted the
  script under `set -u`. The hash is now generated with `hashPassword("smoke")` before the heredoc.
- **breaking** `core`: `Context` gains a readonly `runId` (set by the runner, never settable from a
  payload or header) and an optional `requestId` taken from an incoming `x-request-id` header of
  short printable ASCII. Anything constructing a `Context` literal (test fakes) must supply `runId`.
- **breaking** `core`: `buildResponse(status, body, meta, extraInline)` takes `{ runId?, requestId? }`
  instead of a bare run id. New export `errorResponse(status, error, requestId?)` — the one shape for
  errors raised before a pipeline runs; the h3 adapter uses it instead of its own copy.
- `core`: `ctx.fail(status, message, details?)` accepts a plain object; `RunResult` and the HTTP error
  body gain `step` (the step the failure or throw happened in) and `details`. The body is now
  `{ error, runId, step?, details? }`; the `"<pipeline>/<step>: <message>"` text of a thrown error is
  unchanged. `content/default` passes `details: { fields: FieldError[] }` on a validation failure, so
  a client can map errors to fields without parsing text.
- `core`: `ContextInput` gains `parentRunId`, logged in every `step` line of the run. `events/inmemory`
  puts the emitting `runId` into the envelope and passes it as `parentRunId` when it starts a handler
  pipeline; cron runs have no parent. The `x-request-id` of a request appears in the `http` log line
  and is echoed as a response header by the core server and the h3 adapter alike.
- `core`: new `http.timeouts` config (`requestMs` 30000, `headersMs` 10000, `keepAliveMs` 5000) sets
  `server.requestTimeout`, `server.headersTimeout` and `server.keepAliveTimeout`.
- **breaking** `core`: `stop(options?: { timeoutMs })` resolves with `{ drained }`. It now closes the
  listener first, waits for in-flight runs and for connections still sending a request or receiving a
  response (deadline `timeoutMs` or the new top-level config `shutdownTimeoutMs`, default 30000),
  then drops the remaining connections, stops cron/event triggers and tears the modules down —
  requests in flight at SIGTERM are served instead of cut. The `kestrel` binary exits 1 when the
  deadline is hit and registers `unhandledRejection`/`uncaughtException` handlers that log through the
  logger, attempt a 5 s `stop()` and exit 1.
- `core`: a cron entry whose pipeline is still running from the previous tick is not started again;
  the tick logs a `warn` line naming the pipeline. `Logger` gains an optional `warn` method
  (implemented by `consoleLogger`/`silentLogger`, `logWarn(logger, …)` falls back to `info`).
- `audit/persistence`: entries store the envelope's `eventId` and a redelivered event with a known id
  is skipped. `persistence@1` has no unique constraint, so the check is a read before the write and
  two concurrent deliveries can still both pass it.
- `media-default`: `media_items` gains `status` (`uploading` | `ready` | `failed`) and `checksum`
  (sha256 of the uploaded bytes, hex). `media.upload` writes the row first, then the blob, then
  flips the row to `ready`; a failing blob write leaves `status: "failed"` and rethrows, and a later
  upload of the same name replaces that row instead of colliding with it. `media.get` and
  `media.download` 404 for anything not `ready`, `media.list` (including `?ids=`) filters it out.
  `media.remove` deletes the row before the blob and only logs a failing blob delete. A rename moves
  the blob back when the row update fails. Both fields are additive: existing rows read as
  `checksum: null` and `status: "ready"`.
- `media-default`: new step `media.reconcile` — compares the blobs under the configured prefix with
  the `media_items` keys and returns `{ blobsWithoutRow, rowsWithoutBlob }`; `payload.delete: true`
  deletes the orphan blobs (never rows), keys under `media-variants/` are left to `images-default`.
  No trigger is wired; consumers should call it from a cron pipeline. The companion step
  `media.reconcileDelete` always deletes, so a pipeline can offer the report and the cleanup as two
  routes without trusting a request flag (a step is either a plain step or a `stepFactory`, so
  `media.reconcile` cannot carry an optional argument).
- **breaking** `media-default`: an upload without `provenance` is recorded as `{ origin: "unknown" }`
  instead of `{ origin: "human" }`, and rows written before the field read as `unknown` too — a
  missing declaration is not evidence that a human made the file, which is the wrong default for AI
  labelling. `origin` accepts `human | ai | mixed | unknown`. `media.download` sets
  `X-Content-Provenance` for every origin but `human`, so such items now carry
  `X-Content-Provenance: unknown`. Callers that mean "a human uploaded this" must send it.
- **breaking** `images-default`: sizes declared in code are no longer persisted. Config/default sizes
  are rebuilt from the config at every boot and registered sizes live in the process that took them,
  rebuilt by every `images.register` call; `images_sizes` rows written by earlier versions are
  deleted once at setup with a log line naming the count. A host that registers sizes must register
  them at boot (`kestrel.run("registerImageSizesBoot", …)`), otherwise the instance only knows the
  config/default sizes after a restart. `images.listSizes` still returns the merged view with
  `source`. `images.readStatus` now reports as `orphaned` the sizes that still have variants but are
  no longer declared (instead of leftover registered rows), and `images.prune` deletes those
  variants; pruning a still-declared size or a name without variants is a 400.
- `examples/minimal`: `createPage`/`updatePage` check the body against its schema again after
  `validate.sanitize:pages.body`, so what is stored is schema-valid; the first `validate.check` stays
  in front of the sanitize step, which needs a schema-valid structure to walk.
- **breaking** `images-default`: a variant is retried at most `maxAttempts` times (config, default 5).
  The last failure sets `state: "failed"` instead of `"error"`; sync and resume skip those rows, and
  `images.readStatus` reports `variants.failed` next to `done`/`pending`/`error`. `images.serve`
  404s for a failed variant instead of serving the original in its place, naming the size, the
  attempt count and the last error; a `pending` variant still falls back to the original, now with
  the header `x-kestrel-variant: pending` instead of `fallback`. Changing a size definition lifts the
  quarantine and restores the full attempt budget. A persistence error while recording a failed sync
  job is now logged instead of swallowed.
- Engines: every package requires Node `>=22.13.0` — `node:sqlite` (persistence-sqlite) runs unflagged
  only from that version; earlier 22.x needs `--experimental-sqlite`.
- **breaking** `content@1`: new method `removeTranslation(type, id, locale)` — every provider must
  implement it. `content-default` nulls every localized field of that locale (non-localized fields stay)
  and returns the document in the default locale; unknown locale → `ContentValidationError`, missing
  document or translation → `ContentTranslationError` 404, the last remaining translation → 409 (the
  default locale may be removed while another translation exists). Step
  `content.removeTranslation:<type>` (locale from the route param or `?locale=`) maps these to
  400/404/409. `examples/minimal`: `DELETE /pages/:id/translations/:locale` → `deletePageTranslation`
  (index, extract, publish, llms export, event `page.translationRemoved`).
- `delivery-static`: new step `delivery.exportLlms` and config `llms` (`siteUrl`, `full`, `settings`,
  `titleField`, `seoField`, `headings`; defaults to enabled with paths only, a missing settings type
  leaves only the fallback header) writing `<prefix>llms.txt` (always) and `<prefix>llms-full.txt`
  (`full: true`, needs the `html` format; the stored HTML restricted to `<main>` is converted with
  turndown) from the live publish status rows, skipping `seo.noindex`; the step adds
  `llms: { entries, full }` to the result. `examples/minimal` gains `settings.description`, `pages.seo`
  and the step in `createPage`/`updatePage`/`deletePage`/`setSettings`/`publishAllPages`.
- New module `migrations-default` (`migrations@1`): consumer content migrations `{ id, collection,
  up }` applied once per document and stored locale, validated against the model and — when a
  `validate@1` provider is loaded — the consumer's JSON schemas, recorded in `content_migrations`
  only after success; boot mode `apply` | `check` (boot refuses with the pending list) | `off`;
  steps `migrations.list` / `migrations.apply` (`payload.dry`); one `migrations.applied` event per
  run, never a per-document `<type>.updated`. Helpers export `./helpers`: `defineMigration`,
  `mapBlocks`, `renameBlock`, `renameProp`, `omit`.
- New contract `validate@1` (`targets`, `check`), provided by `validate-jsonschema`.
- `core`: `defineModule({ optional: [CONTRACT] })` orders a module after that provider when one is
  loaded; `deps.find(CONTRACT)` returns the instance or `undefined`.
- `references-default`: a document referencing itself no longer counts as a referrer — `referrers`,
  `referrersMany`, `guard` and `guardAll` ignore self-references, so a page whose link points to
  itself can be deleted.
- `validate-jsonschema`: a failed `{ type: "null" }` branch of a nullable union is no longer reported
  when a deeper problem under the same path explains the failure (the admin used to show "must be
  null" on a repeater container next to the real row error).
- `contracts/testing`: `fakePersistence` mirrors SQLite semantics — reads null-fill schema fields
  absent from the stored document, and a field outside the schema throws (filters, sort, create,
  update) instead of silently matching nothing; the persistence contract test covers both against
  the fake and `persistence-sqlite`.
- `validate-jsonschema`: a discriminated `oneOf` (all branches tagged by `properties.type.const`) no
  longer lets non-object values (`null`, strings, numbers, arrays) pass — ajv's `discriminator` only
  constrains objects, so `withDiscriminators` now also pins `type: "object"` on the union node (and
  leaves a union whose declared type is not `object` untouched).
- `content-default`: `content.get:<single>` answers 200 with an empty document (every model field `null`, `_translations` all
  `false` when locales exist, `_locales: {}` with `?fallback=true`) while the singleton was never set;
  The empty document goes through the step's fixed filter like any other, so
  `content.get:settings?status=published` still answers 404 until something is published; 404 stays for multi types. OpenAPI no longer lists 404 for single-kind `get` steps.
- **breaking**: a step that takes an argument (`content.get:pages`) must be wrapped in
  `stepFactory()` from `@michaelthielemann/kestrel/context`. A `Step` and a `StepFactory` are both
  one-argument functions, so the registry could not tell them apart and called a plain step with the
  argument string to find out. Resolving a step now fails at boot when a factory is used without an
  argument or a plain step with one, and never calls the step to decide. Every shipped module is
  wrapped; third-party modules with factory steps must be updated.
- `core`: boot rejects a config whose `modules` entries are out of order with the loaded modules
  (only when an entry demonstrably names a different loaded module), a module that provides a
  contract but registers its steps under another prefix, and two http triggers that resolve to the
  same route pattern (`GET /pages/:id` and `GET /pages/:slug`). The per-module "requires X which is
  not registered" check is gone; `sortModules` already refuses a missing provider and orders
  providers first.
- `core`: `matchRoute` picks the most specific route (literal before `:param` before `*rest`)
  regardless of registration order, and no longer throws on a malformed percent-escape; an encoded
  `/` in a wildcard tail no longer matches. Router-level responses (health, 400, 404, 413, 500) and
  CORS preflights carry `x-kestrel-run-id` and the mandatory security headers, and a binary result's
  own headers can add to but no longer overwrite them. `content-disposition` follows RFC 6266 with
  an ASCII fallback plus `filename*` for non-ASCII names. Same for the h3 adapter.
- `authz-roles`, `backup-blobstore`, `ratelimit-memory`, `replication-sqlite`,
  `validate-jsonschema`: the instance no longer reaches its steps through a module-level variable,
  so a second `boot()` in the same process no longer takes over the first one's steps. `authz@1`
  implementations from `authz-roles` expose `canAnonymous`.
- `contracts`: `fakePersistence` mirrors SQLite storage semantics (typed columns, ASCII-only `LIKE`
  folding, binary string collation, nulls first ascending, structural json comparison), and the
  persistence contract test pins them for every implementation.
- `examples/minimal`: `GET /pages/:id` only serves published pages, `GET /admin/pages/:id`
  (`pages.manage`) serves any; `createPage`/`updatePage` validate before sanitizing so an
  over-nested payload is rejected before the recursive sanitizer walks it.
- `core`: event triggers are contributed by modules, not wired by the core. `defineModule` accepts
  `triggers: { event(instance, entries, run, logger) }`; boot collects the modules offering the hook
  and calls it in `start()` with the configured event entries, pushing the returned stop function
  onto the shutdown list. Boot no longer looks up `events@1` by name (and no longer casts it): event
  triggers without such a module fail at boot with "event triggers need a module that provides an
  event trigger hook", two modules offering the hook fail naming both, and a module providing its own
  `events@1` with different method names now fails at boot instead of throwing in `start()`.
  `events-inmemory` provides the hook. `EventEntry`, `ModuleTriggers` and `Runner` are exported from
  `@michaelthielemann/kestrel`.

- `media-default`: `media.upload` now processes every file of a multipart request, not just the
  first. Exactly one file keeps today's response (the item, unchanged); two or more return
  `{ items: MediaItem[], errors: [{ filename, status, message }], ids: string[] }` — a rejected
  (400) or conflicting (409) file is recorded in `errors` and does not stop the others (partial
  success, 200). `events.emit:<name>` now also puts `result.ids` on the envelope as `ids` (`id`
  stays `null` for a bulk result). `images.generate` accepts `payload.ids` (from a bulk
  `media.uploaded` event) and generates variants for each, skipping unknown ids.
- **breaking**: repeated query parameters (`?tag=a&tag=b`) now arrive in `ctx.payload` as
  `string[]` instead of collapsing onto the last value; a single occurrence still arrives as
  `string`. Core and the h3 adapter parse identically (`parseQuery`, exported from `@michaelthielemann/kestrel`).
  Steps that expect a scalar read it through the new `first(value)` helper from
  `@michaelthielemann/kestrel/context`.

- `examples/embedded` (and `examples/h3`, which mounts the same config): `createPage` now runs
  `authn.requireUser` + `authz.require:pages.write` like the canonical example in
  `docs/PIPELINES.md`. The config loads `authn-single` (user `editor`, password `kestrel-demo`)
  and `authz-roles`, and a `login` pipeline on `POST /login` hands out the token.

- `examples/minimal`: `setSettings` validates `navigation` against the new
  `schemas/settings.navigation.json` (list of `{ label, path, children? }`, no other properties,
  400 with path and reason). `media-default` now validates `alt`, `title` and `description` as plain
  text (max 2000 characters, no control characters except tab and newline, 400
  `media/default: <field> must be plain text (max 2000 chars)`) instead of running them through the
  HTML allowlist, which would have rewritten legitimate text such as `5 < 6`.

- `core`: boot refuses `http.inlineTypes` containing `image/svg+xml` when no module registers the
  step `sanitize.svg` – inline SVG delivery is now tied to the sanitizer the docs assume
 .

- **breaking**: `events.emit:<name>` now sends `{ event, at, identity, params, id }` instead of
  `{ event, at, identity, params, result }`. `id` is derived from `ctx.result.id` →
  `ctx.result.document.id` → `ctx.params.id` → `null`; `result` is included only with the step
  argument `events.emit:<name>?with=result`. `images.generate` now reads the media id
  from `payload.id` only (the `payload.result.id` fallback is gone).

- `core`: JSON log lines from `consoleLogger` (`step`, `info`, `error`) now start with `time` — a
  local ISO 8601 timestamp with milliseconds and UTC offset.

- `core`: the context is now shallowly frozen between steps (`createContext` and after each step in
  `runPipeline`). A step that mutates a context field in place now throws a `TypeError` and fails the
  pipeline with status 500 instead of silently mutating shared state; `{ ...ctx, result }` and
  `return ctx` keep working as before. `payload`, `params`, `headers`, `files`, and `result` contents
  stay mutable.

- **breaking**: renamed read-only steps to verbs and prefixed module collections with their module
  segment. No data migration — existing deployments regenerate the collections and get
  regenerated (`publishAll` for delivery status, boot registration + `images.sync` for the image
  registry/variants).

  | Kind | Old | New |
  |---|---|---|
  | Step | `delivery.status` | `delivery.readStatus` |
  | Step | `images.sizes` | `images.listSizes` |
  | Step | `images.status` | `images.readStatus` |
  | Step | `media.folders` | `media.listFolders` |
  | Step | `replication.points` | `replication.listPoints` |
  | Step | `replication.status` | `replication.readStatus` |
  | Step | `backup.versions` | `backup.listVersions` |
  | Collection | `publish_status` | `delivery_publish_status` |
  | Collection | `image_sizes` | `images_sizes` |
  | Collection | `image_variants` | `images_variants` |
  | Collection | `image_jobs` | `images_jobs` |

First shape of the system:

- core: contracts via `defineContract`, boot check, pipeline runner, HTTP/event/cron triggers,
  multipart uploads and binary results, `kestrel` CLI
- contracts: persistence@1, authn@1, authz@1, blobstore@1, events@1, content@1 (i18n, enum, ref, completeWhen), site@1, renderer@1
- core: /health, X-Kestrel-Run-Id, nosniff/no-store on every response, access log, client ip with trustProxy
- core: `ctx.done(result)` ends a pipeline early with status 200 (counterpart of `ctx.fail`)
- modules: events-inmemory, persistence-sqlite, authn-single, authn-multi, authz-roles, ratelimit-memory, content-default,
  references-default, links-default, blobstore-filesystem, blobstore-s3, media-default, backup-blobstore,
  audit-persistence
- kestrel-openapi: OpenAPI 3.1 from triggers, pipelines and step descriptions (`describe()` in defineModule)
- sanitize-svg + core http.inlineTypes: sanitized SVG uploads served inline
- validate-jsonschema: payload fields against JSON Schema files (ajv); HTML sanitizing at format:"html" positions (sanitize-html); `watch` reloads changed schema files without restart
- replication-sqlite: Litestream-style continuous replication (snapshots + WAL segments), PITR, retention
- delivery-static + renderer-plain: static delivery with publish status per locale
- media-default: provenance (human/ai/mixed) per item, X-Content-Provenance on download
- adapter kestrel-h3: HTTP triggers as an h3 event handler for Nuxt/Nitro (`examples/h3`)
- embedded mode: `http: null`, `kestrel.triggers` + `matchRoute` for host frameworks (`examples/embedded`)
- example consumer under `examples/minimal`
- core: modules receive `deps.logger`; optional `teardown()` runs on `kestrel.stop()` in reverse boot order; boot failures after setup tear down already-constructed modules
- redirects-default: admin-managed redirect rules; `redirects.lookup` in site resolution, `redirects.json` exported to the blobstore for an edge proxy
- blobstore@1: `move(from, to)` (filesystem rename, S3 copy+delete)
- media-default: persistent folders (create/rename/delete routes), blob keys `media/<folder>/<filename>`
  (`prefix` config) so the filesystem blobstore mirrors the library without colliding with replication
  snapshots, the static site or `redirects.json`; one-off key migration on boot, resumable after an
  interrupted move; references.guardAll step; `GET /media/folders` no longer reports a `""` entry for
  items in the root
- blobstore-filesystem: `move`/`remove` prune directories they empty (the root stays);
  blobstore-s3: `CopySource` keeps its slashes and percent-encodes the segments
- media-default: `media.list` with `recursive: true` matches the exact subtree of `folder` via a range
  scan instead of a LIKE prefix, so sibling folders like `2026x` or `2026-alt` no longer match `2026`
- blobstore-s3: `pnpm test:s3` runs the `blobstore@1` contract test against MinIO in Podman
- kestrel-openapi: `StepDescription.extendsOutput` merges a step's additions into the output schema of the
  preceding step instead of replacing it (`redirects.export` now shows `redirects` on
  `POST /admin/publish-all/pages` and `PUT /redirects`)
- images-default: image variants (size registry, generation on upload, resumable sync job, prune,
  attach/serve/export) on top of `media-default`, WebP only, original untouched
- delivery-static: optional `media` config copies referenced originals and `done` variants into the
  site export (`<prefix><target><folder>/<filename>[.<size>.<ext>]`) and rewrites their URLs in the
  rendered output; unresolved references are logged and left untouched; a resolved reference whose
  blob is missing, or a media row with an unsafe folder/filename, fails the publish instead of
  writing a broken or escaping path; the URL match is now segment-bounded (`/file-x` no longer matches `/file`)
- references-default: `references.referrersMany:<target>` step and `GET /admin/references/to/<target>?ids=a,b,c`
  routes batch up to 200 referrer lookups in one request, alongside the existing single-id routes
- references-default: internal links inside `json` fields (block trees) are indexed alongside `ref`
  fields — every `kestrel:<type>:<id>` and `{ type: "internal", collection, id }` per locale, mapped
  through the configured targets; each index row and every `referrers`/`referrersMany`/`report` entry
  carries `via: "field" | "body"`, so `references.guard`/`guardAll` now refuse deleting media or pages
  that are only used in a block; `INTERNAL_REF`/`collectInternalRefs` moved to `kestrel-contracts/links`
- **breaking** site@1 + site-default: the website vocabulary leaves `content@1`, which is now generic
  document CRUD. `SiteRules`, `LinkTarget` and `resolveLinks` are gone from `content@1` (`LinkTarget`
  now lives in `kestrel-contracts/links`); path ↔ document resolution, `pathOf` and the rewriting of
  `kestrel:<type>:<id>` are the new contract `site@1`, provided by `site-default`. The steps
  `content.resolve:<t>` and `content.resolveLinks:<t>` are renamed to `site.resolve:<t>` and
  `site.resolveLinks:<t>`, and configs that resolve site paths must activate
  `@michaelthielemann/kestrel-site-default` after `content-default`. `delivery-static` requires
  `site@1` in addition. The HTTP surface is unchanged.
- contracts: the query vocabulary (`Filter`, `Condition`, `FindOptions`, `Page`) moved to its own
  `kestrel-contracts/query`, shared by `persistence@1`, `content@1`, `site@1`; `content@1` no longer
  imports from `persistence.ts`; `kestrel-contracts/persistence` still re-exports the same names
- events@1: `emit` is documented as synchronous and now aggregates handler errors into an
  `AggregateError` instead of stopping at the first one; the `events.emit:<name>` step logs a
  listener failure instead of failing the emitting pipeline
- docs: submodule template allows flat helper files; README rule by content
- `persistence-sqlite`: every connection now also sets `PRAGMA busy_timeout` (new optional config
  `busyTimeoutMs`, default 5000 — a locked database makes the caller wait instead of failing at once
  with `SQLITE_BUSY`), `PRAGMA foreign_keys = ON` and `PRAGMA synchronous = NORMAL` next to the WAL
  mode it already used. The README documents the pragmas and states the one-process assumption
  (`replication-sqlite`'s second connection in the same process is supported, a second process on
  the same file is not).
- **breaking** `backup-blobstore`: `backup.restore` no longer writes over the open database. It
  downloads the blob to `<file>.restore-pending` and writes the marker `<file>.restore-marker`; the
  module's `setup()` swaps both in on the next start (removing `<file>`, `-wal` and `-shm` first) and
  logs `applied pending restore`. A marker without a staged file is dropped. The step result is now
  `{ key, size, file, pending: true, appliedOnRestart: true }` instead of `{ restored, key, size }` —
  callers must restart the process for a restore to take effect. `Backup.restore()` is replaced by
  `prepareRestore()` (stage) and `restoreWhenMissing()` (the boot path for `restoreOnStart`).
- `blobstore-s3`: the S3 client is configured with explicit timeouts and a retry limit instead of the
  SDK defaults — new config `timeoutMs` (default 10000, used as both `connectionTimeout` and
  `requestTimeout`) and `maxAttempts` (default 3).
- `delivery-static`, `images-default`: the module's `Config` type is derived from `configSchema`
  (`z.output`) instead of a hand-written interface cast with `as unknown as`. Since `llms` carries a
  schema default it is always present, `delivery.exportLlms` no longer has an "llms is not
  configured" path.
- `content-default`: `content.list:<t>` validates its query parameters — `limit` and `offset` must be
  integers (`limit` >= 1, `offset` >= 0), `limit` at most the new config `maxLimit` (default 200),
  and an unknown `sort` field now throws `ContentQueryError` (exported from `./impl`) instead of a
  generic `Error`. All four cases fail the run with 400 instead of being silently dropped or
  answering 500; the OpenAPI query schema carries `maximum: maxLimit`.
- `openapi`: the `Error` component schema documents the optional `step` and `details` fields the HTTP
  error body can carry.
