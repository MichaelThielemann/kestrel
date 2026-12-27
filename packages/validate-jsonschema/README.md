# validate/jsonschema
Provides `validate@1` and `completeness@1`. Validates one payload field against a JSON Schema (draft 2020-12, `ajv` +
`ajv-formats`) and finds the required places inside a value that hold nothing.
Config: `schemas: { "pages.body": "./schemas/blocks.json", "settings.navigation": { type: "array", … } }` —
a string is a path resolved against `deps.root` (the directory of the loaded `kestrel.config`; an
absolute path also works), an object is the JSON Schema itself (for bundled builds that carry no
schema files). Both forms compile, sanitize and report identically. Schemas are read and
compiled at boot – unreadable or invalid files and invalid inline schemas stop the boot. With
`watch: true`, each schema *file* is watched (`fs.watch`, debounced ~100ms; inline schemas have nothing to
watch) and reloaded on change: a broken update (unreadable,
invalid JSON, or a schema ajv rejects) is reported through the Kestrel logger at level `error`
and the previous, still-working schema stays in effect – a broken schema file never stops the process.
A failed read is retried once after a short delay, because an editor or git write can leave the file
briefly truncated between the change event and the final content; reloads of one target run on a
promise chain of their own, so a slow reload from an earlier event cannot overwrite the result of a
later one that already finished.
Recommended on for standalone dev (`pnpm start`), off in production. Step `validate.check:<type>.<field>` before `content.create/update`: `VALIDATION` (400) with
`details.problems` (`<path> <message>` per problem, same text also in the error message) and, for
each problem at the field's root (`path: "/"`), a matching `details.fields` entry
(`{ field, message }`); a property the schema does not allow (`additionalProperties: false`) is also listed in
`details.unknownProperties` (`{ path, property }`: `path` is the object that carries it, `/` for the root, in the form of
a problem's `path`; a key that only an `anyOf` branch or a branch of an undiscriminated `oneOf` refused is not listed), so a client need not read the message text; `problems` and `unknownProperties` list at most 100 entries, and where a value has more problems, `details.problemsTotal` and the message say how many, or with `details.problemsTotalIsAtLeast` at least how many, for a value with more problems than are read; a long name is cut in the middle there; an absent or `null` field passes (required-ness is the content
model's job). The schema itself belongs to the frontend (pagebuilder block library): one file,
used by the editor for UX and by Kestrel for enforcement.
In a schema of your own, `uniqueItems` over objects compares every entry with every other, and a recursive `anyOf`, or a
recursive `oneOf` whose branches no `type` const tells apart, can double the work with every level of the value; bound
such a list with `maxItems`, or leave these out.
Besides the formats of `ajv-formats` the check knows `html` (accepts any string, marks the positions
`validate.sanitize` rewrites) and `timezone` (a string that names an IANA time zone as the running Node's
`Intl.DateTimeFormat` accepts it, aliases included, a UTC offset such as `+02:00` and a name spelled in another case than `Europe/Berlin` refused).
Every keyword is evaluated on every path that runs the step without `origin=trash`, so a bound in a schema (`maxLength`, `minimum`,
`maximum`, `maxItems`) also holds when a revision is restored and when a derived import or check pipeline of
`transfer-default` writes an entry: a stored value above the bound is refused with the target (`pages.score`) in
the message and, for a problem at the field's root, in `details.fields`, never skipped silently. The import report
marks such an entry `invalid` in the check pass and names the field in its failure.
A restore from the trash undoes a delete, so there `validate.check:<type>.<field>?origin=trash` passes a value outside a
bound of its schema. The bounds are `minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`,
`exclusiveMaximum`, `multipleOf`, `minItems`, `maxItems`, `minProperties`, `maxProperties`, `x-kestrel-decimals` and the rules of
`x-kestrel-rules`, at any depth, and `integer` accepts any number.

The options of a choice refuse nothing there either. An `enum` of single values is a choice where it is the whole field
(alone, or as the `items` of its list, in both cases also beside a `null` branch) or where it carries
`x-kestrel-choice: true`, which says that these are the options of an input and no structural marker:

```json
{ "type": "object", "properties": { "tone": { "type": "string", "enum": ["light", "dark"], "x-kestrel-choice": true } } }
```

The type of the value is still judged, taken from `type` or else from the listed values. The step notes where a value that
is not offered stands, and `content.dropTrash` names it in the answer as `_unoffered`. Boot refuses the mark without an
`enum` beside it, under `if`, `not`, `contains` or `propertyNames`, and in a branch of `anyOf` or `oneOf` that another
branch, `null` aside, is not kept apart from by the type or by a `const` or unmarked `enum` of a member both require.

A condition can depend on the options, so the marks of a schema count only where every condition in it asks for nothing a
restore judges: each `then`, `else` and `dependentSchemas` holds only filled places and bounds, there is no `not` outside
an `if`, no union a `pattern` helps to tell apart, and every `$ref` is a JSON pointer. An `if` that reads `type` alone, as in
`{ "properties": { "type": { "const": "card" } } }`, may ask for anything, as long as no `type` in the schema is a choice itself: it says the
same whatever option is stored. Otherwise every option is judged, and `kestrel check` names the place (`choice-mark`).

Everything else refuses as in a save: another type, a missing property, every other `enum`,
`const`, `pattern`, `format`, `uniqueItems`, `x-kestrel-ascending`, `maxDepth` and `maxNodes`. A bound inside `if`, `not`,
`contains` or `propertyNames` decides which rule applies and counts as before, and so does one in a `$defs` entry such a
keyword refers to. So do the bounds in a union of `anyOf` or `oneOf` whose branches neither a type nor a `const` or `enum`
of a member they require tells apart, `null` aside, and `kestrel check` names it (`bound-in-union`). The
restored value is stored content like any other: the next save that carries the field is judged by its bounds and options.
Boot refuses `origin=trash` in a pipeline without `content.loadTrash:<type>` before it, and any other argument; it warns
(`trash-entry-refused`) about a `validate.check` behind that step without it.

What the schema does not declare any more refuses nothing in a restore: a block of a type that is gone, or a member that
was taken out of a block, a row or a slot. The step judges the value without these parts, names a problem where it stands in
the stored value, and leaves the value as it is, so the entry comes back whole. `content.dropTrash` names the parts in the
answer as `_undeclared`. With `validate.check:<type>.<field>?origin=revision` the same holds for an older version, whose
bounds, rules and choices are judged as in a save; `revisions.reportRestore` names the parts there. Boot refuses
`origin=revision` in a pipeline without `revisions.restore:<type>` before it, and warns (`undeclared-in-version`) about a
`validate.check` or `validate.sanitize` behind that step without it. An unknown block at a place of `prefixItems` still
refuses, since the entries behind it would move to schemas that are not theirs. A value over `maxDepth` or `maxNodes` does as well.

A schema that wraps its type in `anyOf` with a `null` branch reports the problem of the null branch (`must be null`) next to the real one; write
`"type": ["string", "null"]` to get one problem per violation.
A `oneOf` that more than one alternative matches is a problem of its own at the path of the value, `does not match the
schema: more than one alternative of oneOf matches`.
A condition reports what `then` or `else` refuses and nothing for the `if` itself. A minimum that spares the empty value is
therefore one problem, `must NOT have fewer than 2 items`, for a list with one entry:

```json
{ "type": ["array", "null"], "maxItems": 5, "if": { "minItems": 1 }, "then": { "minItems": 2 } }
```

`validate.check` also corrects. A string whose schema says `"x-kestrel-address"` holds a part of the address of a link:
`"url"`, `"email"`, `"tel"` or `"hash"` (an anchor); any other value stops the boot, and so does the mark at a place the
module does not read, such as `then`. For a schema with the mark the step first removes, at those strings, control
characters wherever they stand (tab and line break included), white space at both edges and the `#` in front of an
anchor, then judges the corrected value: `" javascript:x"` is corrected and still refused by its `pattern`. Nothing else
is changed, neither letter case nor the Unicode form. The mark is for the members of a link object, one with a `type`:
an address that is empty is left out of it, without an entry in `_corrected` when it was sent as `""`, and a link of
which only `type` then stays is stored as `null`, so a required link with an address of spaces is refused. An object
without `type` keeps the member, as `""`. The step notes each correction for the answer of the write (`_corrected`); `origin=trash` corrects nothing, `origin=revision` nothing in a part the schema does not declare, and a schema
without the mark is only judged, as before. The function is `correctLinkAddress` of
`@michaelthielemann/kestrel-contracts/helpers/identifiers`, which a browser can load as well.

```json
{ "type": "object", "properties": { "type": { "type": "string" }, "url": { "type": "string", "x-kestrel-address": "url" } } }
```

A schema of your own, such as the one of a navigation, is corrected only where it carries the mark.

`validate.sanitize:<type>.<field>` rewrites strings at schema positions marked `format: "html"`
through an allowlist (`HTML_ALLOWLIST` in `sanitize.ts`: text/list/table tags, `a[href|title|target|rel]`,
`img[src|alt|…]`, `ol[start|type]` with a whole number of at most nine digits and one of `1`, `a`, `A`, `i`, `I`, `id`/`class`/`lang`/`dir` on every element, schemes http/https/mailto/tel/kestrel,
`data-kestrel-broken` on links; everything else is dropped; the lists and the rules below live in
`@michaelthielemann/kestrel-contracts/helpers/html-allowlist`, which a renderer in a browser can use as well).
The `href` of each `a` is corrected as the `url` part of a link field is: control characters and white space at its
edges go, everything else stays as typed, and an `href` nothing is left of is dropped while the text stays. The entry of
the text in `_corrected` names that with `edge-white-space` or `control-characters`, one entry for a text however many of
its links were corrected.
A link `target` other than `_self` (any case) gets `rel="noopener noreferrer"`, `opener` is removed from `rel`,
`data:` is kept only in `img[src]`, and an `href` or `src` starting with `//` or a backslash pair is dropped. An `id` is kept only when it starts with an
ASCII letter and holds at most 64 ASCII letters, digits, `-` and `_`, so stored content never takes an id
starting with `_` or a digit; the element itself stays) – run it between two `validate.check`: the first one makes sure of the structure, the second one judges what is stored. `validate.sanitizeHtml:<field>` does the same for a
whole string field (richtext content fields). Both name each text they took an element, an attribute or an address out of in `_corrected` of the answer, by
the names of what is gone (see [Removed markup](../../docs/api.md#removed-markup)); a text that is only spelled another way is not named.
A text with more than 512 elements inside each other is refused by both with 400 and `details.reason` `markup-too-deep`, the
one that brings the field over 1,000 `<iframe>` elements and pieces of text directly in them with `frames-too-complex`, the one whose formatting stays open around too many blocks with `formatting-too-complex`, and so are they by `validate.check` where a rule has to read it (see [Nesting limit](../../docs/api.md#nesting-limit)). With `origin=trash` the
refusal says that the entry stays in the trash and names no fix, because no step changes what the trash holds. `oneOf` unions whose branches carry `properties.type.const` (block libraries) are turned into ajv
discriminators at load time: only the matching branch is validated, an unknown `type` yields one
problem. Not included: `$ref` to remote schemas.

The sanitizer looks for `format: "html"` through `properties`, `patternProperties`, `additionalProperties`, `prefixItems`,
`items`, every member of `allOf`, every branch of `oneOf` and `anyOf` the value can match, and a `$ref` by JSON Pointer or
`$anchor`. It cleans a string when one of the schemas that judge it says `format: "html"`. A branch is left out only when its
`type`, or a `const` or `enum` of one of its `properties`, contradicts the value; an object without that member is therefore
cleaned by the branch as well. A part of the value that fits no branch at all is cleaned by every branch whose `type` it has.
The branches are told apart by the value as it is after cleaning. `format: "html"` anywhere else stops the boot with target,
place, keyword and what to change: under `if`, `then`, `else`, `not`, `contains`, `dependentSchemas`, `propertyNames`, `unevaluatedProperties`,
`unevaluatedItems` and every keyword this module does not know, and with it a `$ref` by address, a `$dynamicRef`, a `$ref`
that leads nowhere and one in a part with an `$id` that is named `properties`, `patternProperties`, `enum`, `dependencies` or
`definitions`. State it beside the condition instead, which then only says what else holds:

```json
{ "type": "object", "properties": { "text": { "type": "string", "format": "html" } }, "if": { "required": ["title"] }, "then": { "required": ["text"] } }
```

Where one branch of a union takes a string as HTML and the value matches another one, for which the same string is plain
text, the string is cleaned, which changes plain text such as `a <b`. The boot and `kestrel check` report such a union
(`html-or-plain-text`) with both places, one finding for each place with the mark. Plain text is a string a schema of the
matching branch, or one beside the union, names without the mark, also without a `type`; a member none of them names is
left out. A `const` or an `enum` under one property, such as `type`, that the branches require tells them apart. The check
ends after a million steps, which only a schema with very many combinations of branches reaches, and says so in a finding.
`uncleanTexts(schema, value)` of `./impl` lists the texts of a stored value that lose something when they are cleaned, and
with the reason in `refused` those that are not cleaned because they are over one of these limits. In a
value that no longer fits the schema, such as one saved before an `enum` was narrowed, it looks in every branch the value may
have been saved for.

### Fields no pipeline cleans

The mark in a schema cleans nothing by itself, the step does, and only where a value has the shape of the schema: a list
where the schema has a text passes the cleaning as it was sent, and only `validate.check` refuses it. The boot therefore
refuses a pipeline that stores a field with `format: "html"` in its schema unless both run before the step that writes:

- `validate.sanitize:<type>.<field>` or, where the schema or the step that writes takes a text only, `validate.sanitizeHtml:<field>`;
- `validate.check:<type>.<field>`, in front of the cleaning or behind it, best both. None is needed when the step that writes
  takes a text only, as `content-default` does for every field type but `json`, and refuses the rest itself: `validate.sanitizeHtml`
  cleans every text, and so does `validate.sanitize` when the schema marks the text itself. So a `richtext` field that a form
  shows as an object or a text, `anyOf: [{ type: "object", … }, { type: "string", format: "html" }]`, needs one of the two and no
  check. Without the mark on the text, `validate.sanitize` leaves a text as it was sent, `validate.check` lets it through, and
  only `validate.sanitizeHtml` counts. A working copy stores the field as it was sent, an object included: `revisions.saveCopy` needs
  `validate.sanitize` and the check, and `validate.sanitizeHtml` as well for a `richtext` field without that mark. A `text` field
  with such a schema needs no step: its text is plain and stored as it was sent, and no object reaches it.

The message names the collection, the field, the pipeline, the steps to add and their place:

```ts
steps: ["authn.requireUser", "authz.require:pages.write",
        "validate.check:pages.body", "validate.sanitize:pages.body", "validate.check:pages.body",
        "content.update:pages"]
```

The place is behind the step that brings the entry. When that step is in an atomic group with the write, as in
`{ atomic: ["revisions.restore:pages", "content.update:pages"] }`, the steps go into the group as well: they are
`atomicSafe`. Everywhere else they belong in front of the group, since a group holds the write lock of the store while it runs.
In a restore from the trash the check is `validate.check:<type>.<field>?origin=trash`, and the step is
`validate.sanitize:<type>.<field>?origin=trash` or `validate.sanitizeHtml:<field>?origin=trash`, which clean as ever and
keep the addresses of links as the trash holds them. A part of the value the schema does not declare any more, such as a block
whose type is gone, also stays as the trash holds it: only the schemas of its neighbours could say which of its texts are
HTML, and a plain text such as `a <b` would lose its end. Boot refuses `origin=trash` without `content.loadTrash` before it,
and warns (`stored-addresses-corrected`) about a step that cleans what the trash holds without it. For an older version
`validate.sanitize:<type>.<field>?origin=revision` leaves these parts as they are too and corrects the addresses of all others.

In front of `content.requireRestorable`, `validate.findUnrestorable:<type>` looks for what these two steps would refuse of the
entry, so that one question names all of it and `?omitFields=` brings the entry back without it: every text in HTML that cannot
be cleaned, and every part of a value its schema refuses, such as a text where it has a number (`value-mismatch`), each by its
place. A part that what stands around it needs, such as a required member of a block, is named with that, and an item of a list with `prefixItems` with the list. The field is named instead when its
schema refuses all of it, refuses it without these parts too, or refuses more than 100 of them. `?html=<field>,<field>` names the fields that hold a text in HTML as a whole, which are those a
`validate.sanitizeHtml` behind it cleans; the boot fails for another list. It refuses nothing itself, and a value over `maxDepth`
or `maxNodes` is not looked into, so `validate.check` still refuses it. Without the step such an entry is refused with the reason and stays
in the trash:

```ts
steps: [
  "content.loadTrash:pages?kind=document",
  "validate.findUnrestorable:pages?html=intro",
  "content.requireRestorable:pages",
  "validate.check:pages.body?origin=trash", "validate.sanitize:pages.body?origin=trash", "validate.sanitizeHtml:intro?origin=trash",
  { atomic: ["content.createWithId:pages?origin=trash", "content.dropTrash:pages"] },
]
```

Where the HTML comes from a system you trust, or a step of your own cleans it, state the field with the reason:

```ts
{ use: "@michaelthielemann/kestrel-validate-jsonschema",
  config: { schemas: { "pages.embed": "./schemas/embed.json" }, rawHtml: { "pages.embed": "written by our own form builder only" } } }
```

`rawHtml` lifts the refusal and nothing else. A pipeline that runs the step keeps cleaning the field, so an import without
the step and an editor's save with it store different HTML: what was stored raw is cleaned, and the change is in the entry,
at the next save through a pipeline with the step, whose answer names what was taken out in `_corrected`. A write that stores HTML raw reports nothing about it, so the site cleans or
escapes the field where it outputs it. The boot and `kestrel check` list every stated field with its reason and the
pipelines that store it raw (`raw-html`), a warning that ends `kestrel check --fail-on warning` with an error. The boot refuses an empty reason, a field without a schema and one whose schema
marks no HTML.

The check reads what the steps declare. It reports a pipeline (`html-not-cleaned`) instead of refusing it where that leaves
the answer open:

- a step before the write declares `payload.<field>`, or a part of it such as `payload.<field>.html`, in its `writes`, so it may
  clean the field;
- a step behind the check or the cleaning writes the field, a part of it or the whole `payload` again. For a step of your own
  `payload?` counts too; a step that comes with Kestrel and declares `payload?` puts no HTML in;
- the step that stores takes any field, such as `revisions.saveCopy`. The preview of the working copy shows the HTML as
  it was sent; publishing the copy is a write of its own and is judged as one.

A step of your own that declares only `payload` or `payload?` does not count as cleaning. Declare `payload.<field>`, or state
the field. A pipeline a cron starts, or an event a Kestrel package raises, is left out as long as no step in it writes
`payload` or the field, since neither hands over an entry. With `watch: true` a reloaded schema that newly marks a field is judged at the next start.

What the check does not see:

- **Migrations.** An `up` of `migrations-default` writes through `content@1`, at the start and in `migrations.apply`. The start
  and the result name each `richtext` field a migration wrote, see its README.
- **A module of your own that calls `content@1` directly.** Such a module cleans the HTML itself, or its site escapes it.
- **Bringing back a backup or a replica.** The database comes back as it was, with the HTML it held.
- **A program that hands an entry to `kestrel.run`** for a pipeline only a cron or an event of Kestrel starts. The pipeline is
  left out, since its trigger brings none, and stores the entry as it was handed over.

`kestrel upgrade data --db <copy of the database>` lists stored HTML that cleaning would change, however it got there. It
leaves out the fields in `rawHtml`.

### Keywords of Kestrel

A custom keyword `x-kestrel-…` of the wrong form stops the boot wherever the schema can judge a value. A `$defs` entry that no
`$ref` names is not looked at. A `pattern` that does not compile and a wrong keyword of JSON Schema itself, such as
`"maxLength": -1`, stop the boot there as well.

Custom keyword `x-kestrel-ascending` (always registered): on an object schema, `"x-kestrel-ascending": ["from", "to"]`
requires for each adjacent pair of the listed properties that the later value is not smaller than the earlier one,
when both are finite numbers (numeric order) or both are strings (UTF-16 code unit order, so `"08:30"` < `"17:00"`).
A missing or `null` value, or values of different types, are not compared; `type` and `required` own those cases.
The problem has the path of the later property (`/to`) and the message `must not be smaller than "from"`. The list
needs at least two property names, all strings, or the schema fails to compile.

Custom keyword `x-kestrel-decimals` (always registered): on a number schema, `"x-kestrel-decimals": 2` refuses a number with
more than two decimal places, with the message `must have at most 2 decimal places`. No number is rounded. Use it in place
of `"multipleOf": 0.01`, which refuses values such as 0.07 and 19.99, because the division is done in binary. The value is a
whole number from 0 to 100. Any other value stops the boot, and so does the keyword on a node without `"type": "number"` (or
a list of types that holds it) or beside a `$ref`. A form can judge with the same function, `withinDecimals` in
`@michaelthielemann/kestrel-contracts/helpers/field-bounds`, and count a text as `minLength` and `maxLength` do with
`textLength` there.

### Rules on a string value

`"x-kestrel-rules": ["noEmptyContent", "email"]` on a string schema says which existing input is allowed. The list holds at
least one rule, each once: a name of the table or `{ "pattern": "<RE2 syntax>" }`, several of which may be listed. An unknown
name, a rule twice or any other form stops the boot, and so does the keyword on a node without `"type": "string"` (or a
list of types that holds it) or beside a `$ref`. Each broken rule is one problem
at the path of the value, with a fixed sentence that names it. A rule never judges an empty value (`""`), so clearing a
field always passes it, and no rule changes the value. `null` beside a string in `anyOf` has no rule.

| Rule | Allows |
|---|---|
| `noEmptyContent` | at least one character without the Unicode property `White_Space`. With `"format": "html"` next to it: text outside tags and comments that holds such a character, or an `img` element; `&nbsp;` and references to white space count as white space |
| `email` | exactly one address, a valid e-mail address as the WHATWG HTML standard defines it. Spaces around it make it invalid |
| `url` | an absolute address that starts with `http://` or `https://` and that the WHATWG URL parser accepts. Any white space or control character makes it invalid. Relative paths, `mailto:`, `javascript:`, `data:` and every other scheme are refused |

A rule judges what a write carries, not what is stored. A value from before the rule and one a restore from the trash brings
back can break it, so `url` or a pattern rule does not make a stored value safe to output: a site that writes it into a link
or an attribute checks it there again.

A pattern rule allows a value that holds a match of the pattern; anchor it with `^` and `$` to judge the whole value. Its
sentence names its place in the list (`rule pattern, place 2 in the list`); a project's own explanation of the pattern stays
in the form that shows the field. A node with a pattern rule needs `maxLength` beside it, and a value above it is matched
against no pattern: matching takes linear time, so the bound decides how long one request can take. A pattern that does not
compile and a missing `maxLength` stop the boot with target, place and cause.

```json
{ "type": "string", "maxLength": 6, "x-kestrel-rules": [{ "pattern": "^[A-Z]{2}[0-9]{4}$" }] }
```

Characters without width, such as U+200B, are not white space and count as content. `email` accepts ASCII only: an address
with an umlaut or another non-ASCII letter is refused, in the part before the `@` as well as in the domain; write such a
domain in its punycode form (`xn--…`).

At a schema node with `"format": "html"` the rules judge the value as `validate.sanitize` would leave it, so a value that
holds only what the sanitizer drops is empty; elsewhere they judge the value itself. `email` and `url` read the markup as
part of the value, so they belong on plain strings. No rule judges a value that `maxLength` beside it refuses.

Like the other keywords, the rules apply to every write that runs `validate.check`: restoring a version, an import and a
migration that writes the field refuse stored content that breaks a rule. A restore from the trash does not judge rules,
with `origin=trash` on its `validate.check`; the next save that carries the field does.
Before you set a rule on a field that has content, run `kestrel upgrade data`, which reports what the checks of a host
package find in stored values, and fix those values; kestrel's own data checks do not judge these rules.

The rules and their sentences are exported by `@michaelthielemann/kestrel-contracts/helpers/value-rules`
(`brokenValueRules`, `valueRuleSentence`, `patternRuleSentence`, `valueRuleOfSentence`), which a browser can use as well;
pass it `matchesPattern` of the subpath `patterns` for pattern rules, which it leaves unjudged without a matcher.
`@michaelthielemann/kestrel-contracts/testing/valueRuleCases` lists cases to run another check of the same rules against.

### Patterns

`pattern` and `patternProperties` of every schema in the config, and the pattern rules above, are run by [re2js](https://github.com/le0pard/re2js), the RE2 syntax, and not by JavaScript's `RegExp`, which can
take minutes for a short value with a pattern such as `(a+)+$`. A pattern that does not compile stops the boot with
schema, place and cause, also one behind a `$ref`. The formats of `ajv-formats` are not affected.
`@michaelthielemann/kestrel-validate-jsonschema/patterns`
(`compilePattern`, `matchesPattern`, `PatternError`, `schemaPatterns`, `unfollowedRefs`) is the same engine for a browser; it imports nothing but re2js.

| In a pattern | RE2, as used here | JavaScript `RegExp` |
|---|---|---|
| lookahead and lookbehind `(?=…)`, `(?<=…)`, `(?!…)` | do not compile | supported |
| back references `\1`, `\k<name>` | do not compile | supported |
| `\u00e9` | does not compile: write the character itself, in a JSON or JavaScript string `\u00e9` with one backslash | the character |
| repeat counts above 1000, also nested ones such as `(a{100}){100}` | do not compile | supported |
| `\s`, `\S` | tab, line feed, form feed, carriage return and space only: write `[\t\n\v\f\r\p{Z}<U+FEFF>]` for what JavaScript matches | every Unicode white space |
| `.` | every character but the line feed | also not `\r`, U+2028 and U+2029 |
| `\p{Letter}`, `\p{General_Category=L}` | do not compile: write `\p{L}` | the category |
| `\p{Script=Greek}` | does not compile: write the characters as ranges of a class (`\p{Greek}` does not compile in JavaScript) | the script |
| other properties such as `\p{Emoji}` | do not compile: write the characters as ranges | the property |
| `[^]` | does not compile: write `[\p{L}\P{L}]` | any character |
| `\cJ` | does not compile: write `\x0a` | a control character |
| `[\b]` | does not compile: write `[\x08]` | backspace |

`<U+FEFF>` stands for that character itself, written `\uFEFF` in a JSON or JavaScript string; these forms mean the same to
both engines.

### Values a schema no longer declares

`withoutUndeclared()` of `completeness@1` answers a stored value without the parts its schema does not declare, which is what
`content.dropUndeclared` of `content-default` and `delivery-static` give to visitors. Left out are the entries of a list
whose `type` no branch of the union has, and members no schema for their place knows where `additionalProperties` is `false`.
A block with `hidden: true` is left out as a whole where `hidden` is such a member. An object closed by
`unevaluatedProperties: false` alone counts as open: `check()` refuses a member it does not declare, and `withoutUndeclared()`
keeps it. A value that breaks another rule, an `enum`, a `maxLength` or a `maxItems`, stays as it is.
A value above `maxDepth`, `maxNodes` or 512 levels is not looked into; the answer is `{ unread: { cause, fix } }` with the
limit and what the value has.

`undeclared()` names the same parts by their place instead, and how many hidden blocks lose their mark with them.
`validate.check` refuses a value that holds one. Its message says how many there are, that they have to be left out, and that
the save then asks for `dropUndeclared` where the stored entry holds them.

### Places that must be filled before content goes live

JSON Schema's `required` asks for a member at every write, and an empty text passes it. Two keywords say what must be
filled when content goes live. `check()` and the steps `validate.check` and `validate.sanitize` ignore them, so a draft
with such a gap is stored; `gaps()` of `completeness@1` reads nothing else of the schema.

- `"x-kestrel-filled": ["title", "from"]` on an object schema: each named member must hold a value. A missing member,
  `null`, `""` and `[]` hold none; `false`, `0` and blank text do. The keyword applies wherever the schema does: in
  the entries of a list, behind a `$ref`, in the matching branch of a union by `type`, and in the `then` or `else` of
  a condition. The list names at least one member, each once. Do not use it inside `if`; under `not`, `propertyNames`,
  `contentSchema` or a keyword this module does not know it stops the boot, as `x-kestrel-filled-unless` does.
- `"x-kestrel-filled-unless": { … }` on an object schema: an object that matches the given schema has no gaps, and
  nothing below it has, at any depth. One part of the schema that says so is enough, also an alternative the value does
  not match. `{ "properties": { "archived": { "const": true } }, "required": ["archived"] }`
  exempts every object marked `archived: true`. Without `required` an object lacking the member matches as well.

```json
{
  "type": "array",
  "items": {
    "type": "object",
    "properties": { "title": { "type": "string" }, "rows": { "type": "array", "items": { "x-kestrel-filled": ["label"] } } },
    "x-kestrel-filled": ["title"]
  }
}
```

`gaps("notes.body", [{ "title": "", "rows": [{ "label": "a" }, {}] }], 50)` answers
`{ paths: ["/0/title", "/0/rows/1/label"], total: 2 }`. In an `anyOf`, or a `oneOf` that is no union by `type`, a value
that matches one alternative and fills its places has no gap; any other value is answered with the gaps of every
alternative. A value that fills the alternative it is meant for and breaks another rule of it, such as `maxLength`, is
therefore given the empty places of the others. A union by `type` has no such answer, since only the branch of the
value's `type` is looked at. A field whose schema has no `x-kestrel-filled` never has a gap. A value over `maxDepth` or `maxNodes` is one gap with the path `""`.
A keyword of the wrong form stops the boot like any invalid schema.

### Texts that may be `null`

`withoutEmptyTexts()` of `completeness@1` replaces the empty texts inside a value by `null`; `content-default` asks for it before
it stores a JSON field. It finds the schemas that judge a text the way the sanitizer does, through `$ref`, `allOf` and the
branches of `anyOf` and `oneOf` the value can match. The text becomes `null` where all of them let it be `null` and one says
that it is a string, as `{ "type": ["string", "null"] }` or a union of `string` and `null` does. A text declared as
`"string"` alone stays `""`, and so does one with an `enum`, a `const`, `x-kestrel-ref` or a `format` other than `html`, and
one whose schema names no type. Where a value matches several branches of a union and one of them refuses `null` for the
text, it stays `""` too; tell such branches apart by a `const`, such as one for `type`. A text in a part the schema does not
declare, such as a block whose type is gone, stays as well, so that a restore gives it back as it was.
A text that a condition around it reads stays `""` where the condition answers `""` and `null` differently: an `if`, a
`contains` or `x-kestrel-filled-unless` of an object or a list the text stands in, at any depth. `{ "const": "" }`,
`{ "not": { "const": "" } }` and a `pattern` or `minLength` without `"type": "string"`, which `null` passes, do;
`{ "const": "wide" }` and a condition that asks whether the member is filled,
`{ "not": { "anyOf": [{ "type": "null" }, { "const": "" }] } }`, do not. A text also stays where nothing can tell how it is read:
behind a `$ref` the validator cannot follow, in a `const` that is the whole object, beside `uniqueItems` or
`x-kestrel-ascending` of a condition. Write the condition so that both answer alike, and the text becomes `null` at the next
save of the entry; the start converts the stored texts of a JSON field once, not again after a change of its schema.

A value that was valid stays valid, and one a restore from the trash accepts, over a bound or with an option that is not
offered any more, stays one it accepts: where a rule beside the type refuses `null` at one of the places, such as `not` or
`then`, the whole value is answered as it is, with all its empty texts, and so is one over `maxDepth` or `maxNodes`. A
value that no longer fits its schema is read in every branch it may have been saved for.

The JSON Pointers to all values of one field may be 8,000,000 characters long together, and more in proportion where
`maxNodes` is raised over `20000`. Ordinary content stays far below it; long member names, which only a schema with free
keys allows, reach it. Such a value counts everywhere like one over `maxNodes`, and `validate.sanitize`, which refuses a
value over `maxDepth` or `maxNodes` too, stores nothing of it.

A value within these limits can break its schema millions of times, when every entry of a long list lacks 100 required
members or fits none of the branches of an `anyOf`. A check holds the first 20,000 problems and counts the rest, so its
memory stays the same, and reads at most 4,000,000 characters of them. The problems at the root of the value, up to 1,000,
and every option that is not offered any more are held behind them too. `check()` then ends its list with the number of
problems there are at least.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-validate-jsonschema` – module `validate/jsonschema`: provides `validate@1`, `completeness@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `schemas` | record | yes | – |
| `maxDepth` | integer | no | `32` |
| `maxNodes` | integer | no | `20000` |
| `watch` | boolean | no | `false` |
| `rawHtml` | record | no | `{}` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `validate.sanitize:<arg>` | Sanitize HTML at format:"html" positions of payload field <arg> | – | `payload.<arg>?`, `corrections?` | object | – | 400 a text with more than 512 elements inside each other, or a field with more than 1,000 `<iframe>` elements and pieces of text in them, or with formatting around so many blocks that a browser would build more than 20,000 elements for it (`details.reason` `markup-too-deep`, `frames-too-complex`, `formatting-too-complex`), or a value over `maxDepth` or `maxNodes`, or with paths too long together | – | yes |
| `validate.sanitizeHtml:<arg>` | Sanitize the HTML payload field <arg> | – | `payload.<arg>?`, `corrections?` | object | – | 400 a text with more than 512 elements inside each other, or a field with more than 1,000 `<iframe>` elements and pieces of text in them, or with formatting around so many blocks that a browser would build more than 20,000 elements for it (`details.reason` `markup-too-deep`, `frames-too-complex`, `formatting-too-complex`) | – | yes |
| `validate.findUnrestorable:<arg>` | Add to restoreOmissions what the steps behind it would refuse of the <arg> entry content.loadTrash put into the payload: each text in HTML that cleaning refuses and each part its schema refuses, or the whole field when it cannot do without them, so that content.requireRestorable asks about all of them at once | `restoreOmissions?` | `restoreOmissions?` | object | – | – | – | yes |
| `validate.check:<arg>` | Validate payload field <arg> against its JSON Schema | – | – | object | – | 400 schema violation (path and message per problem, and the properties the schema does not allow) | – | yes |

Pipelines in `examples/minimal` using these steps:

- **createPage** (POST /pages): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → **`validate.check:pages.body`** → **`validate.sanitize:pages.body`** → **`validate.check:pages.body`** → [ `references.check:pages` → `content.complete:pages?status=published&initial=draft&origin=new` → `content.create:pages` → `revisions.record:pages` → `references.index:pages` → `links.extract:pages` → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.created` → `events.relay`
- **restorePageRevision** (POST /admin/pages/:id/revisions/:revisionId/restore): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → `revisions.restore:pages` → `migrations.upgrade:pages` → **`validate.check:pages.body?origin=revision`** → **`validate.sanitize:pages.body?origin=revision`** → **`validate.check:pages.body?origin=revision`** → [ `references.check:pages?origin=revision` → `content.complete:pages?status=published&initial=draft&origin=revision` → `content.update:pages` → `revisions.record:pages` → `references.index:pages` → `links.extract:pages` → `site.indexPath:pages?origin=revision` ] → `site.announcePaths` → `revisions.reportRestore` → `events.emit:page.restored` → `events.relay`
- **setRedirects** (PUT /redirects): `authn.requireUser` → `authz.requireRole` → `authz.require:redirects.write` → **`validate.check:redirects.rules`** → `redirects.validate` → `content.set:redirects` → `delivery.deliveredPaths` → `redirects.export`
- **setSettings** (PUT /settings): `authn.requireUser` → `authz.requireRole` → `authz.require:settings.write` → **`validate.check:settings.navigation`** → [ `content.complete:settings` → `content.set:settings` ] → `events.emit:settings.updated` → `events.relay`
- **updatePage** (PATCH /pages/:id): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → **`validate.check:pages.body`** → **`validate.sanitize:pages.body`** → **`validate.check:pages.body`** → [ `references.check:pages` → `content.complete:pages?status=published&initial=draft` → `content.update:pages` → `revisions.record:pages` → `references.index:pages` → `links.extract:pages` → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.updated` → `events.relay`

<!-- kestrel-docs:end -->
