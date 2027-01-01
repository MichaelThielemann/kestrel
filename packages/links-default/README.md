# links/default
External link checking for content. `links.extract:<type>` after `content.create/update` (and
`links.unextract:<type>` after remove) indexes every `http(s)` URL found in `text`, `richtext` and
`json` fields (per locale) into `links_index`. `links.check` (cron) probes each due URL once
(HEAD, GET on 405/501; timeout, concurrency and recheck interval from config) and stores
`ok`/`status`/`error`/`checkedAt` on all entries of that URL. `links.report` lists broken ones
(optional `type` filter), `links.rebuild` refills the index from all content.
A URL longer than 2048 characters (`MAX_URL_LENGTH`) is not indexed. Each document stores at most `maxLinksPerDocument` links (default 1000, counted over all fields and
locales, one per field, locale and URL). A document with more gets one additional row whose `url` is
the first link left out and whose `error` is `LINK_LIMIT_ERROR`; it shows up in `links.report` and is
never requested. Scanning stops at the limit, so the cost of `links.extract` does not grow with the
size of the text.

`links.check` walks the index in batches of 100 rows and yields to the event loop between batches, so
other requests are served while a run is in progress. Each URL is requested at most once per run, and
the result is written to every due row with that URL. A run takes the links that were never checked
first and then those whose last check is oldest. A run ends when `checkBudgetSeconds` (default
3600) have passed; no new URL is requested after that, and the rows it did not reach stay due for the
next run. `urls` in the summary counts the URLs requested or refused in this run.

A probed URL's own `ok`/`status`/`error` (whether the *target* answered) is data, not a step
failure — only a failure to read or write the index itself (a busy database) fails the step.
Outbound requests are a SSRF surface. With `allowPrivate: false` (the default) a check sends a request
only to an `http(s)` URL whose host is a globally reachable address:

- A hostname is compared without trailing dots and case (`localhost.`, `LOCALHOST`), and `localhost`,
  `*.localhost`, `*.local`, `*.localdomain`, `*.internal` and `*.home.arpa` are refused by name.
- A hostname is resolved first (every address, `dns.lookup`); if any address is in a blocked range the
  URL is not requested, and the connection goes to the address that passed the check, so a second
  resolution to another address cannot take its place. With several addresses (IPv6 and IPv4) the
  connection tries them in resolution order and falls back to the next when one cannot be reached; a
  connection that fails at once ends the check with that error, never the process.
- Blocked ranges are the IANA special-purpose ranges that are not globally reachable: IPv4 `0/8`,
  `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.88.99/24`,
  `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, multicast `224/4` and `240/4` including
  broadcast; IPv6 `::/96` (unspecified, loopback, IPv4-compatible), `::ffff:0:0:0/96`, `64:ff9b:1::/48`,
  `100::/64`, `2001::/23`, `2001:db8::/32`, `3fff::/20`, `5f00::/16`, `fc00::/7`, `fe80::/10`,
  `fec0::/10` and multicast `ff00::/8`. An IPv4 address embedded in an IPv4-mapped (`::ffff:0:0/96`),
  NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`) address is checked against the IPv4 list.
- Redirects are followed by hand, at most 5 hops; every hop passes the same checks before it is
  requested. A hop that fails them ends the check with that error (`private address`), more hops end it
  with `too many redirects`.

A URL refused this way is stored with `ok: false`, `status: null` and the reason in `error`, and counts
as `skipped` in the `links.check` summary when the reason applies to the URL itself.
Every method returns a `Result`: a failure is an `Err(KestrelError)`, never an exception. Only
wiring bugs throw (unknown type).

`links.rebuild` compares the index with every document while the server answers, and gives requests their turn about every
10 ms. The index is never empty meanwhile: the rows of a document stay until it is compared, a link that is still in it keeps
the result of its last check, and what a save writes at the same moment wins. At the end the rows of documents that no longer
exist are removed. Several processes on one store may rebuild and save at the same time: each removes only rows older than
the content it has read and looks again until its own are the only ones, so no link is missing, outdated or stored twice.
This does not hold beside a process of an earlier release: its rebuild removes the links of content types it does not know.
Run `links.rebuild` once after the last of them has ended.
A save has to run its content write and `links.extract` in one atomic group. Two calls run one after the other. A call that fails or a process that ends halfway leaves every row
it did not reach as it was; call the step again. On a busy machine it took about 2 s
with 2,000 entries, 5 to 8 s with 10,000 and 10 s with 50,000.

| Step | reads | writes | codes |
|---|---|---|---|
| `links.extract:<type>` | `result.id` | – | TRANSIENT |
| `links.unextract:<type>` | `params.id` | – | VALIDATION (missing id), TRANSIENT |
| `links.check` | – | `result` | TRANSIENT |
| `links.reportScope` | `identity?` (with `reportVerb`) | `result` | TRANSIENT |
| `links.report` | `identity?` (with `reportVerb`) | `result` | VALIDATION (unknown `?type=`), TRANSIENT |
| `links.rebuild` | – | `result` | TRANSIENT |

`links.report` lists the rows of every collection of the content model; rows left in the index by a type the model
no longer declares are not listed. With `reportVerb` (for example `"manage"`) it keeps
only the rows whose collection the caller may `<fromType>.<reportVerb>`: it asks the module that provides
`authz@1` once for each collection in the report, keeps no row when the pipeline has no identity, and fails with
the error `can` answers. With `reportVerb` set and no module providing `authz@1`, setup fails. The pipeline's own
`authz.require` step still decides who may call the report at all; `links.rebuild` stays one global operation.

`links.reportScope` answers `{ filtered, unchecked, lastCheckedAt }` for `ctx.identity`, by the rule `links.report`
filters with. `filtered` is `true` when there is no identity or when the caller may not `<type>.<reportVerb>` one of the
collections of the content model, whether or not that collection has a row to report at the moment. It is `false`
without `reportVerb`. An error of `can` fails the step.

`links.report` lists broken links only, so an empty report does not say that every link was checked. The other two
fields say how far `links.check` has got, over the collections the report covers for the caller. Without `reportVerb`
that is the whole index, so a pipeline that answers them needs the `authz.require` step of the one that answers the report:

- `unchecked`: the number of rows of the index that no check has reached yet. A row is one link as `links.report` lists
  it, one per document, field, locale and URL. A link is unchecked from the save that indexes it (every
  `links.extract` of a document starts its links anew) until a run reaches it; a run that ends at `checkBudgetSeconds`
  leaves the rest unchecked. A client can tell that every indexed link was checked only when this is 0 and
  `lastCheckedAt` is set: 0 with `lastCheckedAt: null` means that no link is indexed, because there is none or because
  the index of existing content was never built (`links.rebuild`).
- `lastCheckedAt`: the newest `checkedAt` of those rows, in milliseconds since the epoch, or `null` when none has one:
  the index is empty, no run has reached a link, or every checked document was saved since. It is not the time of the
  last run: a run that finds nothing due records nothing. Nor does it say how old the other results are.

A link whose request failed, by a timeout or an error status such as 503, counts as checked: `links.report` lists it.
So does a link refused as `private address`. The row of a document over `maxLinksPerDocument` is not counted in
`unchecked`; `links.report` lists it. Without a schedule for `links.check` every indexed link stays unchecked.

Not included: link rewriting, retries before reporting, robots.txt.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-links-default` – module `links/default`: provides no contract; requires `content@1`, `persistence@2`; optional `authz@1`.

| Config | Type | Required | Default |
|---|---|---|---|
| `timeoutMs` | integer | no | `10000` |
| `concurrency` | integer | no | `4` |
| `recheckAfterSeconds` | integer | no | `21600` |
| `userAgent` | string | no | `"kestrel-links/0.1 (+link check)"` |
| `allowPrivate` | boolean | no | `false` |
| `maxLinksPerDocument` | integer | no | `1000` |
| `checkBudgetSeconds` | integer | no | `3600` |
| `reportVerb` | string | no | – |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `links.extract:<arg>` | Index external links of <arg> | `result.id` | – | – | – | – | – | yes |
| `links.unextract:<arg>` | Drop indexed links of <arg> | `params.id` | – | – | – | 400 missing id | – | yes |
| `links.check` | Check due links | – | `result` | – | { urls: number, checked: number, broken: number, skipped: number, … } | – | – | no |
| `links.report` | Broken links; with reportVerb only those of collections the caller may <fromType>.<reportVerb> | – | `result` | ?type: string | object[] | 400 unknown type | – | yes |
| `links.reportScope` | Whether links.report leaves rows out for the caller (filtered), how many of the caller's links no check has reached (unchecked) and when one was last checked (lastCheckedAt) | – | `result` | – | { filtered: boolean, unchecked: number, lastCheckedAt: number \| null, … } | – | – | yes |
| `links.rebuild` | Rebuild the link index | – | `result` | – | { documents: number, entries: number, … } | – | – | no |

Pipelines in `examples/minimal` using these steps:

- **brokenLinks** (GET /admin/links/broken): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.manage` → **`links.report`**
- **checkLinks** (cron 0 3 * * *): **`links.check`**
- **createPage** (POST /pages): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → `validate.check:pages.body` → `validate.sanitize:pages.body` → `validate.check:pages.body` → [ `references.check:pages` → `content.complete:pages?status=published&initial=draft&origin=new` → `content.create:pages` → `revisions.record:pages` → `references.index:pages` → **`links.extract:pages`** → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.created` → `events.relay`
- **deletePage** (DELETE /pages/:id): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.delete` → [ `references.guard:pages` → `content.remove:pages` → `revisions.remove:pages` → `references.unindex:pages` → **`links.unextract:pages`** → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.deleted` → `events.relay`
- **deletePageTranslation** (DELETE /pages/:id/translations/:locale): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.delete` → [ `content.removeTranslation:pages` → `revisions.removeTranslation:pages` → `references.index:pages` → **`links.extract:pages`** → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.translationRemoved` → `events.relay`
- **rebuildLinks** (POST /admin/links/rebuild): `authn.requireUser` → `authz.requireRole` → `authz.require:system.manage` → **`links.rebuild`**
- **rebuildLinksAfterMigrations** (event migrations.applied): **`links.rebuild`**
- **restorePageRevision** (POST /admin/pages/:id/revisions/:revisionId/restore): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → `revisions.restore:pages` → `migrations.upgrade:pages` → `validate.check:pages.body?origin=revision` → `validate.sanitize:pages.body?origin=revision` → `validate.check:pages.body?origin=revision` → [ `references.check:pages?origin=revision` → `content.complete:pages?status=published&initial=draft&origin=revision` → `content.update:pages` → `revisions.record:pages` → `references.index:pages` → **`links.extract:pages`** → `site.indexPath:pages?origin=revision` ] → `site.announcePaths` → `revisions.reportRestore` → `events.emit:page.restored` → `events.relay`
- **updatePage** (PATCH /pages/:id): `authn.requireUser` → `authz.requireRole` → `authz.require:pages.write` → `validate.check:pages.body` → `validate.sanitize:pages.body` → `validate.check:pages.body` → [ `references.check:pages` → `content.complete:pages?status=published&initial=draft` → `content.update:pages` → `revisions.record:pages` → `references.index:pages` → **`links.extract:pages`** → `site.indexPath:pages` ] → `site.announcePaths` → `events.emit:page.updated` → `events.relay`

<!-- kestrel-docs:end -->

## Instance state
The module keeps nothing but instance state in its table: every row comes from other stored data, the configuration or
the build, and is written again after a start on an earlier state. `LINKS_INSTANCE_STATE` names the table with what is
in it. The definition of the module declares the same list, so the rollback of an update discards such rows without a
question.
