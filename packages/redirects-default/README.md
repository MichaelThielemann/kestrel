# redirects/default
Admin-managed redirects, plus automatic redirects for documents that moved: the `redirects` singleton
(`rules: json`, list of `{ from, to, status }`, order = priority) is compiled into wildcard rules.
`from` uses `*` (one segment) / `**` (one or more), `to` is a path or an `http(s)` URL with `$1…`; `status`
301 (default) | 302 | 307 | 308. Config: `type` (`redirects`), `field` (`rules`), `prefix` (blobstore prefix,
same as delivery-static), `key` (`redirects.json`), `reservedPaths` (see below). Requires `content@1`, `blobstore@1` and `persistence@2`
(own collections, reached through no other module's contract); optional: `events@1`, for `redirects.requestRefresh`.
Steps: `redirects.validate` before `content.set` (`VALIDATION`, `details { row, field, reason, path?, fields }`, message `Row N: …`, also for
an editor rule that would redirect into an existing automatic redirect and for rules that redirect in a loop;
`fields` is `[{ field, path, message }]`: the list field (config `field`) and the JSON Pointer to the refused value,
such as `/rules/1/to`, or to the list, `/rules`, when it is rejected as a whole); `redirects.recordMoves` applies
`site.pathsMoved` moves to the automatic-redirect state; `redirects.lookup` in the site pipeline before
`site.resolve` – on a hit (editor or automatic) the pipeline ends with `{ redirect: { to, status } }`;
`redirects.export` after save and in publish-all writes `<prefix>redirects.json` (`[{ from, pattern,
target, status, maxAge? }]`, editor rules first then automatic ones, `[]` when empty; broken legacy rows are skipped and
logged); `redirects.requestRefresh` and `redirects.skipCurrent` write the same file in the background, once for many
moves (see Writing redirects.json in the background); `redirects.render` serves the same list from the DB; `redirects.listAuto` and `redirects.removeAuto`
back the admin view of automatic redirects; `redirects.match` tells an admin which editor rule would redirect which request paths (see Matching).
Not included: query matching/forwarding, regex authoring, the edge handler itself (see `../../examples/nginx-njs`).

## How a rule compiles

Editors never write a regex. `from` is a path with `*` (one segment) or `**` (one or more)
wildcards, and `to` references them positionally as `$1`, `$2`, … in authored order. The exported list is
`{ from, pattern, target, status }` for every rule, `maxAge` besides on an automatic redirect, and nothing else, so a consumer such as the njs handler
needs no per-item shape check. `from` is the canonical form (leading slash, no trailing slash); `pattern`
is the same rule as an anchored regex source, for consumers that match with a regex engine.

A `from` holds at most 8 wildcards and 512 characters; a longer one is rejected with the row number.
A list holds at most 1000 rules (`MAX_RULES`): saving more fails with `VALIDATION`, and publishing a
stored longer list keeps the first 1000 and logs the rest as skipped.

## How long a redirect may be kept

A browser may keep a 301 without `Cache-Control` for good. A page that is moved and later moved back would then send
it to and fro between the redirect it kept and the new one. An automatic redirect therefore carries `maxAge`, in
`redirects.json`, in `redirects.render` and in the answer of `redirects.lookup`: the seconds of `autoMaxAge`, 3600 by
default. `autoMaxAge: 0` lets a browser keep nothing, `false` leaves `maxAge` out. The redirects of editor rules carry
none. A browser that kept a redirect can still go to and fro for up to `autoMaxAge` seconds after the page moved back, an
hour by default; set `autoMaxAge` lower to shorten that.

The host that answers the redirect sends it: where a rule or the answer has `maxAge`, add
`Cache-Control: private, max-age=<maxAge>` to the response, and add no such header otherwise. It is `private`, because a
shared cache in front, such as nginx with `proxy_cache_valid`, otherwise keeps the redirect for every visitor for that
long instead of its own short time, and a page that moves back then loops for all of them. `../../examples/nginx-njs`
does so; a front end that redirects with what `redirects.lookup` answered, a CDN rule or another proxy has to do the same.

## Corrected addresses

`redirects.validate` stores `from` and `to` in the form they are applied in: without control characters, without white
space at the edges, with a slash at the start of an address inside the site and without one at the end of `from`. A `to`
with a scheme or a leading `//` gets no slash, so a refused target stays refused. An address of slashes and white space
only is refused and not made `/`, the home page, unless it was sent as `/`. Letters keep their case and their
Unicode form, because a `from` has to match what a browser asks for. The checks below judge the corrected value.

The step notes each correction, and the write behind it (`content.set`) names them in `_corrected`, `path` being the row
and the field, such as `/rules/1/from`, the first 50 one by one; see [api.md](../../docs/api.md#corrected-values). A pipeline whose write does not
answer them boots with the warning `corrections-not-answered`.

The check pass of an import runs `redirects.correct` in the place of `redirects.validate`: it corrects the rules of the file
the same way, except an address the stored list holds at the same place as sent, and refuses none. A list that repeats the
stored one is `unchanged`, and a rule no save takes is refused when the import writes it.

Rules stored before 7.0 are not rewritten and are published as before: white space and slashes at the edges are left out,
and a rule with a control character is skipped and logged. They are stored corrected with the next save of the list.

## Rejection reasons

A rejected rule is answered with `400`, `code: "VALIDATION"` and the English message
`redirects: Row N: …`. `details` repeats the facts in a form a client can switch on, so it can show a
localized message: `{ row, field, reason, path? }`, to which the step adds `fields`. `row` is the 1-based position in the list, `field` is
`from`, `to` or `status`, `reason` is one of the values below and `path` the offending path where there is one.

| Field | `reason` | Rejected when | `path` |
|---|---|---|---|
| `from` | `blank` | empty, or not a string | |
| `from` | `only-slashes` | consists of slashes and white space only and is not `/`; only on a save | |
| `from` | `too-long` | longer than 512 characters | |
| `from` | `scheme-or-host` | starts with a scheme or `//` | |
| `from` | `query-or-fragment` | contains `?` or `#` | |
| `from` | `control-characters` | contains a control character; only for a stored rule, a save removes it | |
| `from` | `backslash` | contains a backslash | |
| `from` | `dot-segments` | has a `..` segment | |
| `from` | `adjacent-double-wildcards` | two `**` with only a separator between them | |
| `from` | `too-many-wildcards` | more than 8 wildcards | |
| `from` | `reserved-path` | can match a path of `reservedPaths` | the reserved prefix, e.g. `/admin` |
| `to` | `blank` | empty, or not a string | |
| `to` | `only-slashes` | consists of slashes and white space only and is not `/`; only on a save | |
| `to` | `control-characters` | contains a control character; only for a stored rule, a save removes it | |
| `to` | `backslash` | contains a backslash | |
| `to` | `protocol-relative` | starts with `//` | |
| `to` | `unsupported-scheme` | a scheme other than `http` or `https` | |
| `to` | `invalid-url` | an `http(s)` URL that does not parse | |
| `to` | `embedded-credentials` | an URL with a user name or password | |
| `to` | `placeholder-in-host` | `$1`, `$2`, … in the host of an absolute URL | |
| `to` | `placeholder-out-of-range` | `$n` with `n` beyond the wildcards of `from` | |
| `to` | `placeholder-syntax` | a placeholder written as `${1}` | |
| `to` | `automatic-redirect-loop` | points at the source of an automatic redirect, also with a trailing slash, query or fragment | the source of the automatic redirect |
| `to` | `redirect-loop` | following the editor rules from a source comes back to a path already passed, or takes more than 20 redirects | the target |
| `status` | `invalid-status` | not 301, 302, 307 or 308 | |

An absolute target keeps its host and path as written, and its scheme is compiled in lower case: a rule
saved with `HTTPS://example.org/x` answers `https://example.org/x` in `redirects.lookup`,
`redirects.render` and `redirects.json`, while the stored list keeps the letter case the editor typed.

## Redirect loops

`redirects.validate` follows the editor rules the way `redirects.lookup` does, starting at the source of
every rule, with `sample` standing for each wildcard: first match first, `$n` filled in, a path target
taken without its query, fragment and trailing slash, an absolute URL ending the chain. A list in which
such a chain comes back to a path it has already passed is refused with `redirect-loop`, at the row
whose target closes the loop, and the message names the paths and the rows:

```text
Row 3: "To" /a leads back to /a, a redirect loop: /a → /b → /a (rows 1, 3)
```

That covers a rule whose target is its own source (`/a` → `/a`), a target that only adds a trailing slash
or a query (`/a` → `/a/`), a wildcard rule that matches its own target (`/blog/**` → `/blog/$1`) and rules
that point at each other, also through several rows. A chain that keeps growing (`/news/**` →
`/news/archive/$1`) or passes more than 20 redirects is refused the same way, since browsers stop
following after about as many. Only the sample path is followed, so a loop that only a particular
capture reaches is not found. Rows that a stored list holds already are not checked when it is
published; the next save checks the whole list.

Each path a chain reaches is matched against the rules once, and a chain already followed from an
earlier source is not followed again. The check stops after a fixed amount of matching work: a list
that needs more, for instance hundreds of wildcard rules that come close to every one of many long
targets, is refused as a whole with `too-complex`. A list of 1000 wildcard rules under `/` with chains
of 20 redirects stays well below that limit and is checked in a fraction of a second.

A list that is not a list (`not-a-list`), holds more than 1000 rules (`too-many-rules`) or is too complex
to check for redirect loops (`too-complex`) is rejected as a whole: `details` is `{ reason, fields }` without `row` and `field`. Duplicate rules are not rejected: the first
match wins. The first failing check of a row is reported. The rows are looked through for `only-slashes` before anything else. A row is checked in this order: `from` blank, the form of `to` and its placeholders, the other checks of `from` including reserved paths, then the status; a rule that fails more than one check is reported with the field of the first one in that order.

`redirects.export` reports each row it leaves out when publishing: as a line in `skipped` and as an
entry of `skippedRules` with the same `{ row, field?, reason, path? }` structure, in the same order. A row
beyond the 1000-rule limit is `{ row, reason: "too-many-rules" }` there.

The types `RedirectRuleReason`, `RedirectRuleField` and `RedirectRuleDetails`, the list
`REDIRECT_RULE_REASONS` of every reason and the class `RedirectRuleError` are exported from `@michaelthielemann/kestrel-redirects-default/impl`.

## Reserved paths

`reservedPaths` (default `["/admin", "/api", "/media"]`) lists path prefixes the application serves
itself. A `from` that can match one of them, the path itself or anything below it, is refused with
`Row N: "From" can match the reserved path /admin …`: that covers `/admin`, `/admin/x`, `/admin/*`, and
also a wildcard such as `/*` or `/**/login` that reaches `/admin/login`. A wildcard in the first
segment is refused even when the rest of the path is fixed: `/*/old-page`, the usual shape of a rule for
every language prefix, can reach `/admin/old-page`, so write one rule per prefix (`/de/old-page`,
`/en/old-page`). `/administration` shares
characters with `/admin` but not a path segment, so it stays allowed. Entries are absolute paths without
a trailing slash, as in `delivery-static`; pass the mounts of your own project, for instance the prefix
the API sits under.

A rule stored under a reserved path before the list was set, or after it grew, is not an error when
publishing: `redirects.lookup`, `redirects.export` and `redirects.render` leave it out and log the row,
like any other row they cannot honour. An automatic redirect whose old path lies at a reserved path, for
instance a page that moved away from `/admin`, is left out as well: `redirects.export` and
`redirects.render` log it, `redirects.lookup` answers without it and without a log line. It still
appears in the list of automatic redirects, but never takes effect. The edge handler in `../../examples/nginx-njs` takes the same list
in `RESERVED_PATHS` and never redirects those paths.

## Matching

`redirects.lookup` matches `from` directly, without a regex: a linear pass over the request path per
rule, so the cost of a lookup grows with the path length and the number of rules, never with how the
wildcards of a rule can be split. `*` takes as much of the segment as it can, `**` as little as it can,
and a trailing slash on the request is tolerated; the captures are exactly those of `pattern`. A request
path longer than 2048 characters matches no rule and falls through to the page lookup. The njs handler in
`../../examples/nginx-njs` uses the same algorithm.

`redirects.match` lets an admin ask the server which editor rule redirects a request path, so that a client does not
copy the matching, the canonical form of a `from` or the reserved paths, for example to warn that a new source
covers a page that is reachable. It reads `payload.paths`, a list of at most 1000 strings, and answers
`{ matches, skippedRules }`: `matches` has one entry per path, in the order given, `{ path, rule }`, with `rule` being
`null` or `{ row, from, to, status }` of the first rule that `redirects.lookup` would apply, `row` being its 1-based
position in the list it came from and `to` its target with the `$n` unfilled. A path is read as `redirects.lookup`
reads it: a missing leading slash is added, a query is dropped and a trailing slash is tolerated; it is not
canonicalised any further, so a path with a locale prefix is matched as written. Without more input it checks the
stored rules; with `payload.rules` (the same rows `redirects.validate` takes, such as a list not saved yet) it checks
those instead. Either list is compiled as the published list is: a row under a reserved path or one that cannot be
read matches nothing, and `skippedRules` names it as `redirects.export` does. Automatic redirects are not looked at. Rules
in the payload that are not a list answer `VALIDATION`; stored ones that are not a list match nothing, as for the lookup.
The step checks no permission itself, as no step of this module does: put `authz.require:redirects.read` in front of it,
the permission that lists the redirect settings.

`redirects.coveredPaths` answers `{ paths }`: those of `payload.paths`, or without it of `result.paths`, that a
stored editor rule redirects, matched as by `redirects.match`. The limit of 1000 paths applies to `payload.paths` only, so
a pipeline step before it can hand over any number.

`pattern` in a backtracking regex engine gives the same result, but several wildcards in one segment
(`/p/*-*-*`) can take time polynomial in the path length on a path that almost matches. An edge that
matches `pattern` bounds the request path length itself, or matches `from` as described above.

`${1}` is rejected: it compiles clean and then ships verbatim in every `Location`, a rule that
silently 404s. A bare `$` is left alone — it is a legal path character, only `$` followed by digits
is reserved. Two `**` with only a separator between them are rejected as well: they match the same
thing through every split point, which is quadratic on a long path.

## Automatic redirects

Whenever a document's public path changes, the module raising `site.pathsMoved` reports every affected
`{ type, id, locale, from, to, seq }`. This module keeps two facts per document and per path: where a
document currently lives, and what the newest known state of a given path is (still redirecting somewhere,
live content, or removed). A path never redirects through another path – `lookup`, `export` and `render`
always resolve to a document's *current* location, so a chain of renames answers with one hop, not several.

The state is rebuilt from `seq`, a run-global, increasing sequence number, so it does not matter in which
order moves arrive, whether a move is delivered twice, or whether an old event is replayed after something
newer has happened: only the higher `seq` wins. Two documents swapping paths in the same run (both moves
carry the same `seq`) leaves neither path redirected – the destination of a move wins a tie, so each path
ends up live for whichever document claims it last, and never lands on a document mid-swap. A move whose
`to` is `null` ends every redirect to that document, since a redirect is only reported while the document
still has a known destination path.

Moves are recorded one delivery at a time within the process, so two runs delivering moves at once end
in the same state as in either order.

An editor rule takes precedence over an automatic redirect at the same path, in `lookup` and in the
`redirects.json` order (editor rules first). Saving an editor rule that redirects into a path an automatic
redirect currently owns is rejected by `redirects.validate` – that combination would otherwise send a
visitor through two hops. Symmetrically, `lookup`, `export` and `render` skip an automatic redirect whose own
target an editor rule already matches, rather than answer a redirect into a redirect.

`redirects.listAuto` lists every automatic redirect, `to` being the current address of the page. `leftOut` says that the
published list does not hold it, and why; `rule` is then the `from` of the editor rule in the way, where there is one:

| `leftOut` | Cause | Ends |
|---|---|---|
| `wildcard` | the old address contains `*`, which the published list would read as a wildcard | no; `lookup` answers it all the same |
| `reserved-path` | the old address is at one of the `reservedPaths`, which the server answers itself | no |
| `rule-on-from` | an editor rule redirects the old address | once the rule is changed or removed |
| `rule-on-to` | an editor rule redirects the current address of the page | once the rule is changed or removed |

`export` and `render` log the redirects they leave out, one line per cause with the first 20 of them. A redirect without
`leftOut`, `waiting` and `leadsTo` (see `waitForDelivery` below) is published and leads to `to`; no redirect has more than one of the three.

An admin can retire one automatic redirect with `redirects.removeAuto` without touching the underlying
content: the path is marked as removed, keeping the `seq` it had. Replaying the move that produced it does
not restore it – only a genuinely newer move away from that path can.

## Writing redirects.json in the background

An export writes the whole list. With `redirects.export` right after `redirects.recordMoves`, every moved
page writes it once, so an import of a thousand pages writes a list that grows to a thousand rules a
thousand times. Two pipelines write it once for many moves:

```ts
definePipeline({ name: "pathsMovedRedirects", steps: ["redirects.recordMoves", "redirects.requestRefresh"] });
definePipeline({ name: "refreshRedirects", steps: ["redirects.skipCurrent", "redirects.export"] });
```

```ts
{ event: "site.pathsMoved", pipeline: "pathsMovedRedirects" },
{ event: "redirects.stale", pipeline: "refreshRedirects" },
{ cron: "*/5 * * * *", pipeline: "refreshRedirects" },
```

- `redirects.requestRefresh` raises `redirects.stale` with `coalesceKey: "redirects"`. `events-queue` keeps one
  waiting run for all requests; `delayMs: { refreshRedirects: 1000 }` in its config holds that run back for a second,
  so all moves of that second share one file. `redirects.json`, and with it the edge, then follows a moved page
  about one second after the save. `redirects.lookup` and `redirects.render` read the database and follow at once.
- `redirects.skipCurrent` ends the pipeline while the file is up to date, so a new page, which has no former path,
  writes nothing. Without a queue nothing is held back, and every real change of the list writes the file.
- The cron makes up for a request that was lost: `events-direct` holds requests in memory only, and the process can
  end between the recorded move and the export. With the queue the request is a stored row and runs after the restart.
- To act on every change of the list, put the step between the two, such as
  `["redirects.skipCurrent", "events.emit:redirects.autoRecorded", "redirects.export"]`. A process that ends in
  between runs both again; after the export the file would be up to date and the event would never go out.
  A listener that runs before the export still finds the old file, so it reads the redirects from the database,
  as `redirects.lookup` and `redirects.coveredPaths` do.
- For the same reason the step goes on although the file is up to date: on the first check of a process, after a run
  that ended between the check and the export, when another pipeline with `redirects.export` wrote the change, and
  when an automatic redirect came and went since the last run. Of that last case a process knows only the moves it
  recorded itself; a list that differs it notices whichever process changed it.

A pipeline with `redirects.requestRefresh` stops the boot when no module provides `events@1` or no trigger on
`redirects.stale` runs a pipeline with `redirects.export`. Without a cron on such a pipeline the boot warns
(`redirects-recovery`). Exports of one process run one after the other, so an older list never replaces a newer one.

## Redirects wait for the delivered page

An automatic redirect is recorded when the address changes; the static file at the new address comes with the render
after it. A host that answers from the stored files and `redirects.json` would send visitors to an address without a page
in between, and for as long as the render fails. With `waitForDelivery: true` the published list redirects an old address
only to one the delivery serves the page at. Until the render at the new address succeeds, the last stored version goes on
answering where it lies, and the addresses the page had before lead there:

```ts
{ use: "@michaelthielemann/kestrel-redirects-default", config: { waitForDelivery: true } }
```

```ts
definePipeline({ name: "refreshRedirects", steps: ["delivery.deliveredPaths", "redirects.skipCurrent", "redirects.export"] });
definePipeline({ name: "renderRedirects", steps: ["delivery.deliveredPaths", "redirects.render"] });
```

```ts
{ event: "delivery.pathsChanged", pipeline: "refreshRedirects" },
```

- `delivery.deliveredPaths` of `delivery-static` writes the context field `deliveredPaths`, a function that says where the
  files of a page lie at that moment. It runs in front of every `redirects.export`, `redirects.skipCurrent`,
  `redirects.render` and `redirects.listAuto`, or the boot stops: otherwise the list would change with the pipeline that
  wrote it last, and the one for editors would name redirects that are not published. A step of
  your own that writes the field does as well. The boot also stops when a pipeline runs the step and the setting is off.
- `delivery.pathsChanged` is raised once a page is served at another address, and the pipeline on it writes the file.
  Keep the pipeline on `redirects.stale` and on the cron too.
- The rules of editors apply at once, and so does a redirect to a page of a type or a language that is not delivered.
- When the delivery cannot say where the pages lie, the steps answer 503 and `redirects.json` stays as it is.
- An automatic redirect whose target would be redirected by another one waits as well, so that two pages that swapped their
  addresses do not lead to each other.
- An export and `redirects.render` log how many redirects wait, with the first 20 of them.
- `redirects.listAuto` names in `waiting` why the published list does not hold a redirect yet: `not-delivered` (the page is not
  delivered at any address), `still-answered` (the old address still answers with the last version of the page) or
  `target-redirected` (the address the page is delivered at is itself redirected, by another automatic redirect or by an
  editor rule). Each ends once the page is delivered at its current address. `leadsTo` is the address the list leads it to while the page is
  delivered at an earlier one than `to`.
- `redirects.lookup` and `redirects.validate` do not wait: a server that renders on request has the page at the new address as
  soon as it is saved.
- The delivery removes the file at the old address with the render, and the list follows with the next run of its
  pipeline, so a static host answers 404 at the old address in between, for about a second.

A site with `delivery-static` that records moves without the setting boots with the warning `redirects-before-delivery`,
which `kestrel check` lists as well.

## Security of a capture

A capture comes from the request, not from the editor, so the checks that ran over the authored
literal say nothing about what it holds; the capture class is the guard instead. It excludes a
backslash, because every browser resolves `Location: /\host` as a host.

A `$n` placeholder inside an absolute target's **host** is rejected outright: with
`https://neu.example.com$1`, a request for `/blog/.evil.com` would produce
`https://neu.example.com.evil.com`. The capture classes cannot prevent that — the hazard is where
`$n` sits, not what it holds.

A stored `rules` field that is neither absent nor a list is a broken container, not a bad row:
`redirects.lookup` fails open on it, so a live site keeps resolving pages instead of answering 500
on every request.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-redirects-default` – module `redirects/default`: provides no contract; requires `content@1`, `blobstore@1`, `persistence@2`; optional `events@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `type` | string | no | `"redirects"` |
| `field` | string | no | `"rules"` |
| `prefix` | string | no | `""` |
| `key` | string | no | `"redirects.json"` |
| `reservedPaths` | array | no | `["/admin","/api","/media"]` |
| `waitForDelivery` | boolean | no | `false` |
| `autoMaxAge` | union | no | `3600` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `redirects.correct` | Correct the from and to of the redirect rules in the payload as redirects.validate does, except those the stored list holds at the same place as sent, so that a comparison with the stored list finds a real change only; refuses nothing and notes nothing. For the check pass of an import | – | `payload?` | object | – | 503 the stored list could not be read | – | no |
| `redirects.validate` | Correct the from and to of the redirect rules in the payload (control characters, white space at the edges, the slash at the start and at the end), note each correction for the answer of the write, and compile the rules; VALIDATION names the offending row, also for a rule that redirects into an active automatic redirect and for rules that redirect in a loop | – | `payload?`, `corrections?` | { rules?: object[] } | – | 400 Row N: <reason>; details carries { row, field, reason, path?, fields }, fields naming the list field and the JSON Pointer to the value refused | – | no |
| `redirects.recordMoves` | Apply site.pathsMoved moves to the automatic-redirect state: per document the highest seq wins, a tie inside one run favours the destination path | `payload` | `result.autoRedirects` | { moves?: object[], … } | { autoRedirects: object, … } | 400 payload.moves is missing or malformed | – | no |
| `redirects.lookup` | End the pipeline with { redirect: { to, status, maxAge? } } on an editor rule or an automatic redirect (a moved document's old path); maxAge is on automatic ones only; pass through otherwise | `params.path` | `result?` | – | – (ends: { redirect: object }) | – | – | no |
| `redirects.match` | Answer { matches, skippedRules }: per path in payload.paths the editor rule that redirects it, or null; tests the rules in the payload when it carries them, the stored rules otherwise, and applies the reserved paths, the skipped rows and the matching of redirects.lookup | `payload` | `result` | { paths: string[], rules?: object[] } | { matches: object[], skippedRules: object[], … } | 400 payload.paths is missing, not a list of strings or longer than 1000; the rules in the payload are not a list | – | no |
| `redirects.coveredPaths` | Answer the paths a stored editor rule redirects, out of payload.paths or else out of result.paths, as result.paths; matches as redirects.match does | `payload`, `result.paths?` | `result` | { paths?: string[], … } | { paths: string[], … } | 400 neither payload.paths nor result.paths is a list of strings, or payload.paths is longer than 1000 | – | no |
| `redirects.export` | Write redirects.json to the blobstore: editor rules first, then automatic ones (adds `redirects: { rules, skipped, skippedRules }` to the result); with waitForDelivery an automatic redirect leads to the address its page is delivered at, and stays out while there is none or it is the old one | `deliveredPaths?` | `result.redirects` | – | { redirects: object, … } | 503 the stored rules, the automatic redirects or the delivered addresses could not be read, or the file could not be written; the file stays as it is | – | no |
| `redirects.requestRefresh` | Ask for an export of redirects.json: raises redirects.stale; requests that wait in a queue become one run | – | – | – | – | 503 the request could not be stored | – | no |
| `redirects.skipCurrent` | End the pipeline with { skipped: "current" } while redirects.json holds the list an export would write, so no later step runs, events.emit included; goes on when the file is missing or differs, on the first check of a process, when an automatic redirect changed since the last run with redirects.export after this step, and when another run exported the change | `deliveredPaths?` | `result?` | – | – (ends: { skipped: "current" }) | 503 redirects.json, the automatic redirects or the delivered addresses could not be read | – | no |
| `redirects.render` | The compiled redirect list (same content as redirects.json) | `deliveredPaths?` | `result` | – | object[] | 503 the stored rules, the automatic redirects or the delivered addresses could not be read | – | no |
| `redirects.listAuto` | Automatic redirects (a moved document's old path, sorted by from); each names in `leftOut` why the published list does not hold it, with the editor rule in the way as `rule`, and with waitForDelivery in `waiting` why the list does not hold it yet, or in `leadsTo` where the list leads it while its page is delivered at an earlier address than `to` | `deliveredPaths?` | `result` | – | object[] | 503 the stored rules, the automatic redirects or the delivered addresses could not be read | – | no |
| `redirects.removeAuto` | Turn the automatic redirect at params.path into a removed tombstone; a replay of the move that created it cannot restore it | `params.path` | – | – | – | 400 missing path; 404 no automatic redirect at that path | – | no |

Pipelines in `examples/minimal` using these steps:

- **listAutoRedirects** (GET /admin/redirects/auto): `authn.requireUser` → `authz.requireRole` → `authz.require:redirects.read` → `delivery.deliveredPaths` → **`redirects.listAuto`**
- **pathsMovedRedirects** (event site.pathsMoved): **`redirects.recordMoves`** → **`redirects.requestRefresh`**
- **publishAllPages** (POST /admin/publish-all/pages): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.manage` → `delivery.publishAll:pages` → `delivery.deliveredPaths` → **`redirects.export`** → `delivery.requestIndexes`
- **refreshRedirects** (event redirects.stale, event delivery.pathsChanged, cron */5 * * * *): `delivery.deliveredPaths` → **`redirects.skipCurrent`** → **`redirects.export`**
- **removeAutoRedirect** (DELETE /admin/redirects/auto/*path): `authn.requireUser` → `authz.requireRole` → `authz.require:redirects.write` → **`redirects.removeAuto`** → `delivery.deliveredPaths` → **`redirects.export`**
- **renderRedirects** (GET /redirects.json): `delivery.deliveredPaths` → **`redirects.render`** → `authz.fields:redirectRules?shape=array`
- **resolvePage** (GET /site/*path): `authn.identifyUser` → `authz.require:pages.read` → **`redirects.lookup`** → `site.resolve:pages?home=home&status=published&fallback=true` → `site.omitHiddenBlocks:pages?field=body` → `content.dropUndeclared:pages` → `site.resolveLinks:pages?home=home&status=published&fallback=true` → `authz.fields:pages?shape=item`
- **setRedirects** (PUT /redirects): `authn.requireUser` → `authz.requireRole` → `authz.require:redirects.write` → `validate.check:redirects.rules` → **`redirects.validate`** → `content.set:redirects` → `delivery.deliveredPaths` → **`redirects.export`**

<!-- kestrel-docs:end -->

## Blob areas

`blobAreas(config)` names the parts of the blob store the module writes, each with what its files are to a backup. A
host collects them in `blobAreas` of its `ops` hook, so `kestrel backup`, `restore` and `update` know them without an
entry in `kestrel.environments.json`. It reads only the settings that place files,
so it also answers for a configuration that lacks a value only the server has.

| Prefix | Role | Files |
|---|---|---|
| `prefix` + `key` | `delivery` | the published redirect list |
