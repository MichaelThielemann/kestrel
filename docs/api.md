# Kestrel HTTP API (example instance `examples/minimal`)

This file is the interface for frontend projects. It describes what the example configuration of
Kestrel exposes over HTTP. A consumer can wire paths and pipelines differently in its own
`kestrel.config.ts` — the response formats and rules stay the same.

Local base URL: `http://127.0.0.1:4000` (the frontend runs on 3000). The CORS origin is configured
as `http://localhost:3000`.

## Machine-readable: `openapi.json`

The authoritative description lives as OpenAPI 3.1 in
[`../examples/minimal/openapi.json`](../examples/minimal/openapi.json) (generated with
`pnpm --filter kestrel-example-minimal openapi`; regenerate and commit it on every change to the
config or the pipelines). It carries, per endpoint, path/query parameters, request body (JSON or
multipart), response schema, error statuses and bearer security; the content model's fields are
derived from it. For clients/types: `openapi-typescript` or a generator of your choice. The tables
below are the readable short form of the same information.

## Two ways: HTTP or embedded

This API is available over HTTP (a standalone instance, `pnpm start`, port 4000) **and** embedded
in Nuxt — same pipelines, same responses, no round trip. Everything from "Ground rules" onward
applies to both; embedded, `status`/`result` correspond to the HTTP status/body.

### Embedding in Nuxt 4 (Nitro, h3 v1)

```
pnpm add @michaelthielemann/kestrel @michaelthielemann/kestrel-h3 \
  @michaelthielemann/kestrel-events-inmemory @michaelthielemann/kestrel-events-direct \
  @michaelthielemann/kestrel-persistence-sqlite \
  @michaelthielemann/kestrel-authn-multi @michaelthielemann/kestrel-authz-roles \
  @michaelthielemann/kestrel-content-default @michaelthielemann/kestrel-site-default   # … depending on the config
```

Copy `kestrel.config.ts` and `pipelines/` from [`../examples/minimal`](../examples/minimal), and
set `http: null` in the config (Nuxt is the server). Then:

```ts
// server/plugins/kestrel.ts – boots once per process
import { boot, localStartRequested, writeBootReport } from "@michaelthielemann/kestrel";
import { createKestrelHandler } from "@michaelthielemann/kestrel-h3";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import persistenceSqlite from "@michaelthielemann/kestrel-persistence-sqlite";
import authnMulti from "@michaelthielemann/kestrel-authn-multi";
import authzRoles from "@michaelthielemann/kestrel-authz-roles";
import contentDefault from "@michaelthielemann/kestrel-content-default";
import siteDefault from "@michaelthielemann/kestrel-site-default";
import config from "~~/kestrel.config";
import login from "~~/pipelines/login";
import resolvePage from "~~/pipelines/resolvePage";
// … import every pipeline statically (no dynamic loading in the bundle)

export const kestrel = await boot({
  config,
  modules: {                               // keyed by the `use` of each config.modules entry
    "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
    "@michaelthielemann/kestrel-events-direct": eventsDirect,
    "@michaelthielemann/kestrel-persistence-sqlite": persistenceSqlite,
    "@michaelthielemann/kestrel-authn-multi": authnMulti,
    "@michaelthielemann/kestrel-authz-roles": authzRoles,
    "@michaelthielemann/kestrel-content-default": contentDefault,
    "@michaelthielemann/kestrel-site-default": siteDefault,
  },
  pipelines: [login, resolvePage /* … */],
  localStart: localStartRequested(),       // kestrel update starts the release on a copy of the data
});
writeBootReport(kestrel);                  // what kestrel update reads of that start
// event and cron triggers; no HTTP because of http: null
await kestrel.start().catch(async (error: unknown) => {
  await kestrel.stop();                    // the modules are set up: tear them down before the process ends
  throw error;
});
export const kestrelHandler = createKestrelHandler(kestrel, { mountPath: "/api", trustProxy: false });
export default defineNitroPlugin(() => {});

// server/api/[...].ts – all Kestrel triggers under /api
import { kestrelHandler } from "../plugins/kestrel";
export default kestrelHandler;
```

A `boot()` that rejects leaves nothing to stop: it tears down the modules it had set up itself. `stop()` limits the
drain and not the shutdown as a whole, so a host that has to end within a time sets a limit of its own around it.

After this, `/api/login`, `/api/site/*path`, `/api/pages`, … exist exactly as in the table below,
just with the `/api` prefix. In server code it also works without the handler, directly:

```ts
const res = await kestrel.run("resolvePage", { trigger: { kind: "http", name: "ssr" }, params: { path: "en/kontakt" }, headers: {} });
// res.status 200 → res.result is the document or { redirect: { to, status } }; 404 → res.error
```

Treat `res.result` as read-only and copy it before changing it: the answer `authz.fields` cuts is frozen, so the
same code that works for an administrator throws a `TypeError` for a restricted role or an anonymous caller.

Notes: `node:sqlite` needs Node ≥ 22 (no edge runtime). With `http: null` the host serves its own
health route, answered from `kestrel.health()`, and handles CORS: the h3 adapter sets no
`access-control-*` header and answers no preflight, so an `OPTIONS` request ends as 404 `no route`
unless a trigger declares `OPTIONS`. A host that is read from another origin answers `OPTIONS` itself,
before the request reaches `createKestrelHandler` (for Nitro, a middleware under `server/middleware/`
limited to the mount path), with 204 and the headers of the core server's `corsOrigin`:
`access-control-allow-origin` set to the request's `Origin` when it is on a fixed list (hence
`vary: origin`), `access-control-allow-methods` `GET, POST, PUT, PATCH, DELETE, OPTIONS`,
`access-control-allow-headers` `Content-Type, Authorization, X-Request-Id`,
`access-control-expose-headers` `X-Kestrel-Run-Id, X-Request-Id, Retry-After` and
`access-control-max-age` `600`. The same middleware sets the origin, expose and vary headers on the
other answers; the adapter only adds the headers of Kestrel's response. Never answer `*` to a call
that carries `Authorization`. Serving the API from the same origin, for instance behind a reverse
proxy, needs none of this. Rate limiting per IP behind a proxy needs `trustProxy: true` or `trustedHeader`, and the proxy's address in `trustedProxies` unless it connects over loopback. A runnable example
without Nuxt: [`../examples/h3`](../examples/h3).

## Ground rules

- **JSON in, JSON out.** Bodies are JSON objects (`content-type: application/json`, or any
  `application/*+json`), and so are responses; exceptions: file downloads (raw bytes) and multipart
  uploads. A non-empty body of any other type, or without a type, is refused with `415 UNSUPPORTED`
  before it is read and before a pipeline runs.
- **Query parameters** land in the payload just like body fields (`?locale=en&limit=10`), with one
  exception: a query parameter that names a member of a step's body schema (`?roles=admin`,
  `?dry=true`) answers `400 VALIDATION`, so that a field the body schema checks reaches the step
  only through the body. `locale` on a write may be sent in either place.
- **Every step validates its input.** Before a step runs, the body is checked against the
  step's declared JSON Schema and the declared query parameters against their types (query
  strings are read as `integer`/`number`/`boolean`/arrays where the declaration says so:
  `?limit=10` passes, `?limit=abc` fails). Undeclared body fields are rejected by the steps that
  declare a closed schema (most of them). Query parameters that neither the step's `query` nor its
  body schema names are ignored (the content write steps leave such a key, say a cache buster `?_=1`, out of
  the document); one the body schema names answers 400, as above. A violation
  answers `400 VALIDATION` with `step` and `details.problems: [{ path: "$.field", message }]`
  — the same shape `validate.check` uses — before anything is written; a key a closed schema refuses is also named in
  `details.unknownProperties: [{ path, property }]`, with `path` the object that carries it (`$` for the body). The check runs after
  authentication and authorization, so a missing login still answers 401.
- **Errors** always look like
  `{ "error": "<text>", "code": "<CODE>", "retryable": boolean, "runId": "<uuid>", "step"?: "<step>", "details"?: { … } }`.
  `code` is stable and machine-readable — the frontend should branch on it, not on `error` (the
  text can change). A step that throws (a bug) answers `INTERNAL` with
  `error: "<pipeline>/<step>: unexpected <ErrorName>"`; its message and stack are in the server log
  under the answer's `runId`. A failure outside every step answers
  `error: "cause unknown; search the server log for <runId>"`, except for an answer that
  [nests too deep](#json-depth) to be written as JSON, which names the field. The status follows unambiguously from `code`:

  | Code | Status | Meaning |
  |---|---|---|
  | `VALIDATION` | 400 | invalid input (field name in the text or in `details.fields`; schema violations in `details.problems`) |
  | `DANGLING_REF` | 400 | a `ref` field points to a target that doesn't exist (`details.fields`, `details.refs`); ids inside a `json` field are not checked on save, see [references](../packages/references-default/README.md) |
  | `MEDIA_TYPE_NOT_ACCEPTED` | 400 | a referenced media file has a type its field does not accept (`details.fields`, `details.refs`), see [references](../packages/references-default/README.md) |
  | `UNAUTHENTICATED` | 401 | not logged in or the token is invalid |
  | `FORBIDDEN` | 403 | missing permission |
  | `NOT_FOUND` | 404 | not found |
  | `CONFLICT` | 409 | conflict (referenced, name/id already taken, last translation, …) |
  | `PAYLOAD_TOO_LARGE` | 413 | body or file too large |
  | `UNSUPPORTED` | 415 | file/content type not allowed |
  | `RATE_LIMITED` | 429 | too many requests (`details.retryAfterSeconds`) |
  | `INTERNAL` | 500 | internal error (a bug) |
  | `TRANSIENT` | 503 | could not be carried out for a reason outside the request; `retryable` says whether a repetition can help |

  `retryable: true` (only for `RATE_LIMITED` and `TRANSIENT`) means: the same request may be
  retried after a short wait; the response then also carries the header `Retry-After` (seconds —
  `details.retryAfterSeconds` if it's a positive integer, otherwise `1`). A `TRANSIENT` with
  `retryable: false`, such as a full disk, fails again until somebody changes something on the server. `step` is the name of the
  step the error originated in (absent only for errors before the pipeline starts: unknown route,
  an unreadable or too-large body — there `code` follows from the status
  alone: 400 → `VALIDATION`, 404 → `NOT_FOUND`, 413 → `PAYLOAD_TOO_LARGE`, 500 → `INTERNAL`, all with
  `retryable: false`, and 408 and 503 → `TRANSIENT` with `retryable: true`).
  `details` is an optional object the step attaches; typical shapes: validation errors from
  `content@1` deliver `{ "fields": [{ "field": "title", "message": "required" }] }`,
  so the frontend can attach errors to fields without parsing text (what a `path` in such an entry holds depends on the
  refusing step: `redirects.validate` gives a JSON Pointer into the sent body, such as `/rules/1/to`, the path refusals
  of `site-default` give a public address); a dangling reference
  (`DANGLING_REF`) additionally delivers `{ "refs": [{ "field", "to", "id" }] }`; a body rejected by
  `validate.check` delivers `{ "problems": [{ "path", "message" }] }` and also duplicates one
  problem at the field root into `fields`; an atomic group that ran past `scopeTimeoutMs` answers
  `TRANSIENT` with `{ "reason": "scope-timeout", "pipeline": "<name>" }`, whereas a call that gave up
  waiting for the database connection answers `TRANSIENT` without a `reason`. A request whose body does not
  fit beside those of the other requests answers `TRANSIENT` with
  `{ "reason": "body-budget", "pot": "files", "retryAfterSeconds": 5 }` before anything has run, so a client
  sends the same request again after that time; `pot` is `json` when the room for JSON bodies and form fields is
  used up, and `files` when that for uploads is.
- **Every response** carries `X-Kestrel-Run-Id` (for support/logs), `X-Content-Type-Options:
  nosniff` and `Cache-Control: no-store`, except where a file response sets its own caching: the
  public media file at `/media/:id/:name` is `immutable`. If the caller sends `X-Request-Id` (short
  printable ASCII, max. 200 characters), that value appears in the log of every line of the run and
  is returned as `X-Request-Id`; anything else is discarded.
- **Auth**: send the token from `POST /login` as `Authorization: Bearer <token>`. A browser can
  rely on the `__Host-kestrel_token` cookie instead, which the login response sets itself (`HttpOnly`,
  `Secure`, `SameSite=Strict`, `Path=/`, `Max-Age` = the session lifetime) and logout removes; page
  script never sees it. A `POST`, `PUT`, `PATCH` or `DELETE` authenticated by that cookie must come
  from the same origin — `Sec-Fetch-Site: same-origin`, or an `Origin` whose host is the request's
  `Host` — or it is answered `403 FORBIDDEN`; a bearer request is not checked. Sessions expire after
  24 h.
- **Permissions**: anonymous callers may read (`pages.read`, `settings.read`, `media.read`), and so
  may every signed-in caller, whatever its role; anything that writes needs a login and a role. An
  account without a configured role may only read its own identity (`GET /me`) and sign out; every
  other route behind a login answers it 403, and listing the media library needs `media.list`. Roles: `admin` (everything), `editor`
  (`pages.*`, `media.*`, `images.read`, `settings.read`, `redirects.*`).
- **Data for visitors**: a public site rendered to static files by `delivery-static` takes what visitors see
  from that export by default. A site may also forward single read paths of this API to visitors through its
  host; each forwarded path is then public, and the host should limit its request rate. This API has no API
  keys for other systems.
- **What an anonymous caller receives**: the fields `anonymousFields` grants, cut by the last step of
  every public read (`authz.fields`). A document comes without `createdAt` and `updatedAt`; a media
  item without `folder`, `createdAt`, `updatedAt`, `available`, `variantCounts` and `framing` (it
  keeps `focus`), and each variant without `bytes` and `state`; a file answer keeps `cache-control`, `x-content-provenance` and
  `x-kestrel-variant` of the headers its step sets. A signed-in caller with a role receives the whole
  answer; one whose roles are all unknown to the config receives the anonymous one. The
  OpenAPI document describes both: `#/components/schemas/<operationId>` and
  `#/components/schemas/<operationId>.anonymous`, named per audience in the 200's
  `x-kestrel-answers`.
- **Languages**: the model has `locales: ["de", "en"]`, `defaultLocale: "de"`. `?locale=en` on read
  returns **only** English values, a missing translation = `null`. On write, `locale` (query or
  body) sets only that language. Non-localized fields apply to every language. A `?locale=` outside
  `locales` is 400 (`VALIDATION`), not 500 — for both reading and writing.
- <a id="empty-texts"></a>**Empty texts**: an empty text is stored and answered as `null`, in a text field and in a block or
  a row whose schema lets the text be `null`; white space alone and `[]` stay. `null` is accepted wherever `""` is, so a
  client can send back what it read. In a further language, one other than the default language, an emptied localized text
  stays `""`. A page shows nothing for both. The difference counts only for a read that asks for the default language, such
  as a data file with `fallback: true`: it leaves `""` empty and fills `null`. One more kind keeps reading as `""`: a field whose `""` a declared condition such as `{ ne: "intern" }`
  tells from `null`. No notice names the change.
  After a change of `defaultLocale`, a text that was emptied while its language was the default one is `null` in what is a
  further language now, so a read that asks for the default language shows the text of the new one there, where 6.x showed
  nothing; `kestrel check --db` on a copy of the data names these fields beforehand.
- <a id="corrected-values"></a>**Corrected values**: a user name, a role name, the `from` and `to` of a redirect and a
  folder name are stored without control characters and without white space at their edges, and a file name in the form
  its address takes, in which a control character inside the name leaves a `-`. A text is stored as it was sent, other
  than U+0000 and a surrogate without its partner, which no text column holds: they are removed from a text field and
  from every text inside a JSON field. HTML and SVG are cleaned by an allowlist. The answer of the write holds the stored
  value, and names what was changed in `_corrected`, which is absent when nothing was:

  ```json
  "_corrected": {
    "corrections": [
      { "path": "/rules/1/from", "written": "/a", "changes": ["edge-white-space"] },
      { "path": "/rules/1/to", "written": "/b", "changes": ["control-characters", "address-form"], "removed": ["U+0007"] }
    ],
    "total": 2
  }
  ```

  Every write that corrects a value answers this form. `corrections` holds the first 50 in the order of the sent body, one
  for each corrected value, and `total` is the exact number of all; a client that shows the list says how many it leaves out
  when `total` is greater. `path` is a JSON Pointer into the sent body; an uploaded file has `/files/<n>` and its name
  `/files/<n>/filename`, with `n` the place of the file in the request, from 0, also when only one is sent. It is exact up
  to 1024 characters. A longer one, which takes long member names, has its first and last 512 with `…` between them: at
  1025 characters it leads nowhere, and its start still names the field. `written` is the
  stored value; it is absent when that is longer than 1024 characters and when `changes` holds `disallowed-markup`, and the
  document in the answer then holds it. `changes` holds one or more of
  `edge-white-space`, `control-characters`, `unicode-form` (a name was put in Unicode NFC), `address-form` (a slash
  added at the start or removed at the end of an address inside the site, an empty part of a folder name removed, or a
  file name put in letters, marks and digits, `.`, `_` and `-`, `ä`, `ö`, `ü`, `ß`, `æ`, `œ`, `ø` and `ł` spelled out and other accents of Latin letters dropped, with the extension of
  its type) and `shortened` (a part of a file name was lost: what it has over 200 bytes in that form was cut off in front
  of its extension) and `disallowed-markup` (cleaning took something out of HTML or
  SVG, see [below](#removed-markup)). Most uploads have an `address-form`; an upload of several
  files names those that lost markup first and the shortened ones after them. `removed` names the control characters that were removed, each once and at most
  16, and is there exactly when `changes` holds `control-characters`. In a name, a file name or an address these are
  U+0000 to U+001F with tab and line break, U+007F to U+009F, U+FFFE, U+FFFF and a surrogate without its partner, in a
  text only U+0000 and such a surrogate, which is named by its number, such as `U+D83D`. A value nothing is left of is
  refused like an empty one, apart from a part of a link address: `url`, `email`, `tel` or `hash` of a link, where the
  schema marks it, loses control characters, white space at its edges and, for an anchor, the `#` in front
  (`address-form`), and nothing else. A part that is then empty is left out of the link, an object with a `type`, and
  answered with `"written": ""`; a part that was sent as `""` is left out without an entry, since nothing typed is lost;
  a link of which only `type` stays is `null`. A link sent without any address is accepted as it is, as far as the schema
  of the field allows it. In a text with HTML, the `href` of a link loses control characters and white space at its edges
  the same way, and one that nothing is left of is dropped with the text kept; the correction of the text then has these
  changes, with `written` unless cleaning also took something out. A password is never corrected. No read answers the member, and a client does not send it
  back: a closed body schema refuses it with 400. The report of an import names the same first 50 per entry and then the
  number of all, see [Corrected names and addresses](../packages/transfer-default/README.md#corrected-names). A bulk job
  answers nobody while it runs: `bulk.job` names per entry in `corrected` the place and the kind of what its run corrected,
  with the names of removed markup and without the value, and for one restored from the trash its document, see the
  [README of `bulk-default`](../packages/bulk-default/README.md).
- <a id="removed-markup"></a>**Removed markup**: when cleaning takes an element, an attribute or an address out of HTML or
  SVG, the correction of that text or file has the change `disallowed-markup` and a `markup`, which names what is gone and
  never what it held:

  ```json
  {
    "path": "/body/3/props/body",
    "changes": ["disallowed-markup"],
    "markup": { "removed": [{ "element": "script", "count": 1 }, { "element": "a", "attribute": "href", "count": 2 }], "total": 3 }
  }
  ```

  An entry without `attribute` counts elements that were taken out, one with it counts attributes of elements that stay; an
  address that is not allowed is an attribute, `href` or `src`. `removed` holds the first 16 names, `total` is the number of
  all elements and attributes. The names come from what was sent: one has at most 64 characters, and `?` stands for each that is not an ASCII
  letter, a digit, `:`, `.`, `_` or `-`; escape them like any other text. The text inside a removed element stays, other
  than that of `script`, `style`, `textarea`, `option` and `xmp`, and in SVG also of `foreignObject`. A tag that is not
  closed at the end of a text, as in `<a href="/x>link</a>`, counts as a removed element, and everything from it on is gone.
  Another spelling of the same HTML is no correction, such as `<br/>` for `<br>`, other quotes, an empty `class=""` or the
  `rel` a link gets, and neither are comments.
- <a id="length-limits"></a>**Length limits**: each kind of value has one greatest length on every way that writes it. The
  numbers are in `LENGTH_LIMITS` of `@michaelthielemann/kestrel-contracts/helpers/length-limits`, which a browser can load
  as well:

  | Value | Characters |
  |---|---|
  | name of an account, name of a role an account is given | 200 |
  | media folder, the whole path with its slashes | 1024 |
  | name of a file at a rename, without the folders before it | 255 |
  | AI tool and model of a file or a text | 200 |
  | alternative text, title and description of a file | 2000 |
  | name of a version | 200 |
  | one-time code | 64 |
  | slug (`SLUG_MAX_LENGTH`) | 255 |

  A length counts characters as `maxLength` of a JSON Schema does (`textLength` of `helpers/field-bounds`), so an emoji
  is one. A name and a folder are judged in the form they are stored in, after the correction above. The name of a file
  at a rename is judged without its control characters. A longer value is refused with 400 and never cut, except for the
  name of an uploaded file, which is shortened and named in `_corrected`. For a name, a role, a folder, a file name,
  the texts of a file and its AI tool and model, `details` holds `reason: "too-long"`, the `field` and the `limit`, and the
  description of the operation declares the number as `x-kestrel-max-length` and not as `maxLength`, because the text
  that is sent may be longer than the one that is stored. The number for a file name stands in the words of its
  description, because only the last part of a sent path counts. The others are declared as `maxLength`. What is stored
  already is not judged: an account with a longer name or role and a longer folder stay usable. Only an export fails on
  them, and names every one. The name at a sign-in takes 320 characters, so that such an account can sign in.
- <a id="nesting-limit"></a>**Nesting limit**: at most 512 elements of a text in HTML, and of an SVG file, may stand inside
  each other (`MARKUP_DEPTH_LIMIT` of `@michaelthielemann/kestrel-contracts/helpers/markup`, a fixed number). A parser takes
  longer for each tag the deeper it stands, so 1 MiB of `<b>` kept a server busy for about 20 seconds. What counts is what
  the parser has open at a time: elements that cleaning takes out count as well, and a `<p>`, `<li>` or `<td>` that ends
  because the next one starts does not. A deeper text or file is refused with 400 and never cut:

  ```json
  { "reason": "markup-too-deep", "field": "body", "path": "/body/3/props/body", "depth": 513, "limit": 512 }
  ```

  `depth` is the first level that was not read, so it is always one more than `limit`, however deep the text goes.

  The texts in HTML of one field may also have at most 1,000 `<iframe>` elements and pieces of text directly in them together
  (`MARKUP_FRAME_LIMIT`). Cleaning takes these elements out and keeps what stands in them, which it cleans on its own for each
  piece; inside `<svg>` every `<` is one. The text that goes over the limit is refused with `reason` `frames-too-complex` and
  `limit` 1000, without `depth`. An SVG file has no such limit, because the text in its `<iframe>` elements is dropped.

  The formatting that is open at the start of each block, added up over all blocks of the texts of one field, may come to at
  most 20,000 elements (`MARKUP_FORMATTING_LIMIT`). When a paragraph ends inside of formatting, a browser builds that
  formatting again in each block after it, so 72 KiB with 500 `<b id="…">` in a paragraph and `<p>x</p>` after them became 4
  million elements, for which the tab of a visitor stood still for half a minute. `<b>`, `<strong>`, `<em>`, `<i>`, `<u>`,
  `<s>`, `<small>`, `<code>` and the like count, of those that are alike three at most, and a link counts once. Formatting
  inside its paragraph is open at no start of a block and adds nothing, however long the text is; one `<b>` around all of a
  text adds 1 for each block. The text that goes over the limit is refused with `reason` `formatting-too-complex` and `limit`
  20000. Take the formatting out from around the paragraphs and set it inside each one.

  An import names such an entry in its check already, with the reason in `failure`. The API answers with what is stored already
  as before, but a site that reads its texts to the same limits shows the page without them. `kestrel upgrade data` lists them (`data/deep-html`); a write that carries the text is refused, and so is one that
  puts the entry live where a rule of the field has to read it (`details.locale` names the language then). An entry in the
  trash with such a text cannot be brought back; the refusal then says that the text keeps the entry in the trash.
- <a id="json-depth"></a>**Depth of a JSON field**: at most 512 lists and objects may stand inside each other in the value of a
  `json` field (`JSON_DEPTH_LIMIT` of `@michaelthielemann/kestrel-contracts/helpers/json-depth`, a fixed number), the outermost
  counted as the first. Every step that reads a stored value gets through one of that depth. A deeper value is refused
  with 400 on every way that writes it, a working copy and a restore included, and nothing is stored:

  ```json
  { "reason": "value-too-deep", "field": "seo", "limit": 512 }
  ```

  A field with a schema in `validate-jsonschema` has the tighter `maxDepth` of that module, 32 by default. A transfer file takes
  the same 512, so an export of any value a write takes can be imported. A value that was stored deeper before is read as long as it can be. Where one cannot, the answer
  is a 500 with the `id` and the `field` in `details`, and with the `reason` `value-too-deep`, or `answer-too-deep` when only the
  JSON of the answer cannot be written; saving the entry with another value in that field ends it. An export with such an
  entry fails and names the entry and the field. `kestrel upgrade data` lists such values (`data/deep-json`).
- **Timestamps** are milliseconds since epoch (`createdAt`, `updatedAt`). `date` fields likewise; on
  write, a string is also accepted when it is an ISO-8601 date-time ending in `Z` or `±hh:mm` (`2024-05-01T10:00:00Z`)
  or a date alone (`2024-05-01`), which is read as midnight UTC, with at most 64 characters. Every other string is 400 (`VALIDATION`), since it
  would depend on the server's time zone. The answer always holds milliseconds, also for a date that was sent as a string,
  and the offset of that string is not kept: `2024-05-01T10:00:00+02:00` is stored as the same instant as
  `2024-05-01T08:00:00Z`. Inside a `json` field, such as the blocks of a page and their rows, a date is
  the number of milliseconds: no string is turned into one there.
- **Health**: `GET /health` → `{ "ok": boolean, "restartRequired": boolean }`, no auth; 503 once a
  module reports `restartRequired`, otherwise 200. While a module works in the background, also
  `"progress": [{ "what": "reference index", "percent": 48 }]`, with `"failed": true` after a failed attempt.

### Zero-Trust

Every input is validated in the backend — type, shape, an allowlist of permitted fields, otherwise
400 with the field name. After that, two paths diverge:

- **HTML-capable fields** (pagebuilder blocks, SVG uploads) are additionally sanitized against an
  allowlist: `validate.sanitize` at positions with `format: "html"`, `validate.sanitizeHtml` for
  whole rich-text fields, `sanitize.svg` for SVG. The answer names [what was removed](#removed-markup).
- **Plain-text fields** (e.g. `alt`/`title`/`description`, navigation labels) are only validated —
  length, no control characters, allowed structure — and escaped on output. They are deliberately
  *not* sanitized: an HTML sanitizer would corrupt legitimate text such as `5 < 6`.

The rules live in the backend, not in the editor. The frontend also escapes on output — the backend
never relies on that.

## Auth

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/login` | `{ username, password }` | `{ token, identity: { id, claims: { username, roles } } }`; 401 on wrong credentials; 429 after 5 requests per minute per address: every request to `/login` counts, successful ones too (the `login` bucket of `ratelimit-memory` in `examples/minimal`) |
| POST | `/logout` | – | `{ ok: true }` |
| GET | `/me` | – | `{ id, claims: { username, roles } }` |
| POST | `/me/password` | `{ currentPassword, newPassword }` | `{ ok: true }`; ends every other session; 429 after 5 wrong passwords in 5 minutes, counted together with `/me/confirm-password` per account |
| POST | `/me/confirm-password` | `{ password }` | `{ ok: true }`; marks the session as freshly authenticated for the routes that answer 403 `REAUTH_REQUIRED`; 400 on a wrong password, 429 after 5 wrong passwords in 5 minutes |

**Optional precondition: the account a page was loaded for.** A client may send the request header
`x-kestrel-account` with the `id` that `GET /me` answered when the page was loaded, percent-encoded as by
`encodeURIComponent` (an account name may hold what a header cannot carry); a value that is not validly encoded counts
as another account. Every route behind `authn.identifyUser` or `authn.requireUser` then runs only for a session of that
account. A session of another account answers `409 CONFLICT` with `details.reason` `otherAccount` and
`retryable: false`, and does not count as activity of that session. A request with the header and no valid session
answers `401`, also on a route that anonymous callers may use. The check runs after the same-origin check of a cookie
request. An absent or empty header changes nothing, and the header only ever refuses a request. No answer names an
account. A browser client takes the name (`ACCOUNT_HEADER`), the encoding (`accountHeaderValue(id)`) and the reason
(`OTHER_ACCOUNT_REASON`) from `@michaelthielemann/kestrel-contracts/helpers/session-headers`.
The CORS answer does not allow the header, so a
client from another origin cannot send it. With `authn-single` the id is the login name, so a proxy that logs request
headers then logs login names; leave this header out of such a log.

## Users (permission `users.manage`, i.e. admin)

Every route below that changes a user or its password (create, update, set password, deactivate, activate, delete and `POST /admin/users/:id/audit/anonymize`) also needs a recent password check: 403 `REAUTH_REQUIRED` when the session's password was last checked, at login or through `POST /me/confirm-password`, more than 300 seconds ago. `POST /admin/replication/restore` answers the same way.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/users` | – | `[{ id, username, roles, active, createdAt, _changeable }]`; `_changeable` says whether the caller may change the account (see below) |
| GET | `/roles` | – | `{ roles, grantableRoles }`, the configured role names in config order and those of them the caller may give to an account – gated by `users.manage` like the rest of user management, not by every authenticated caller |
| POST | `/users` | `{ username, password, roles? }` | user, with [`_corrected`](#corrected-values) when its name or a role was corrected; 409 (`CONFLICT`) on a duplicate, 400 (`VALIDATION`) on a password that's too short |
| GET | `/users/:id` | – | user |
| PATCH | `/users/:id` | `{ username?, roles? }` | user, with [`_corrected`](#corrected-values) as above; 400 (`VALIDATION`) without either field, 409 (`CONFLICT`) on a duplicate name, 409 (`LAST_ADMIN`) when the last admin would lose the permission, 409 (`LAST_GRANTOR`) when nobody could give a role any more; a role change ends that user's sessions |
| PUT | `/users/:id/password` | `{ password }` | `{ ok: true }`; ends that user's sessions |
| POST | `/users/:id/deactivate` | – | `{ ok: true }`; ends that user's sessions; 400 for self, 409 (`LAST_ADMIN`) for the last admin, 409 (`LAST_GRANTOR`) for the last account that can give a role |
| POST | `/users/:id/activate` | – | `{ ok: true }` |
| DELETE | `/users/:id` | `{ reassignTo? }` | deletes the user and their sessions (`{ ok: true, username, reassignTo: { id, name } \| null }`, `username` being the deleted user's login name); 400 for self or an unusable target, 404 for an unknown target, 409 (`LAST_ADMIN`) for the last admin, 409 (`LAST_GRANTOR`) for the last account that can give a role |
| POST | `/admin/users/:id/revisions/reassign` | `{ reassignTo: string \| { id } \| null }` | re-runs the author reassignment for a deleted user: `{ from, to, revisions }`; 400 (`VALIDATION`) when `:id` is not a user id (a UUID); 409 (`CONFLICT`) when `:id` still names a user, active or not; a successful run is recorded as the audit entry `user.revisionsReassignRetried`; `reassignTo` names the target's id only — it is looked up and must be an existing, active user (400/404 otherwise); a name is never sent or trusted, the response and the stored author always carry the target's current username |
| POST | `/admin/users/:id/workflow/reassign` | `{ reassignTo: string \| { id } \| null }` | re-runs the workflow actor reassignment for a deleted user: `{ from, to, workflow }`, `workflow` counting the history and schedule rows changed; the same checks as the revisions route (400 for an `:id` that is no user id, 409 while `:id` still names a user, `reassignTo` must name an existing, active user); without a `reassignTo` the rows are anonymised |
| POST | `/admin/users/:id/audit/anonymize` | – | re-runs the audit anonymisation for a deleted user by id: `{ entries }` (the login name in logged sign-in attempts goes only with the `user.deleted` event); 400 (`VALIDATION`) when `:id` is not a user id (a UUID); 409 (`CONFLICT`) when `:id` still names a user, active or not; a successful run is recorded as the audit entry `user.auditAnonymizeRetried` |
| GET | `/admin/inbox` | – | the signed-in user's own messages that have not expired, newest first: `{ items: [{ id, type, params, createdAt, read }], total, unread }`; query `limit` (1–100, default 20), `offset`; any signed-in role, never another user's messages (`inbox-default`) |
| GET | `/admin/inbox/unread` | – | `{ unread }` for the signed-in user |
| POST | `/admin/inbox/read` | `{ ids }` (1–200 message ids) or `{ all: true }` | marks the caller's messages read: `{ changed, unread }`; 400 (`VALIDATION`) for neither or both, ids of other users' messages change nothing |
| POST | `/admin/inbox/remove` | `{ ids }` or `{ all: true }` | removes the caller's messages at once and for good; only the id of the event and the expiry stay, so that a repeated event stores nothing: `{ removed, unread }`; 400 as above |
| GET | `/admin/audit` | – | the audit trail, permission `audit.read` (admin through `*`, not editor): `{ items: [{ id, eventId, event, at, identityId, ip, params }], total }`, newest first; query `event` (exact name), `identityId`, `from` and `to` (milliseconds since the epoch, both included), `limit` (1–200, default 50), `offset`; 400 (`VALIDATION`) on any other value |

The username is the identity — a user has no e-mail field. Roles are free strings; which ones
exist is the authz configuration's business (`authz.roles` in `kestrel.config.ts`). `LAST_ADMIN`
(409) protects the last active user who still holds `users.manage` (`authn.adminPermission`):
they can neither be deactivated, nor deleted, nor stripped of the role that grants it. `LAST_GRANTOR`
(409) does the same for the last active user who can give one of the configured roles, which `details.roles` names. Password
hashes never appear in responses.

Nobody changes an account that has a right they lack: every route above that changes a user, its password, its
sessions or its second factor answers 403 (`FORBIDDEN`) with `details.reason` `account-beyond-rights`, and a role that grants
more than the caller has is refused with `role-beyond-rights` and `details.roles`, for the caller's own account too. The
refusal does not name the right. `_changeable` and `grantableRoles` tell a client beforehand what will be accepted.
See "Accounts with more rights" in the `authn-multi` README.

Deleting removes the user row and their sessions and then, through the `user.deleted` event, takes
care of what they authored — see [Personal data](#personal-data). `reassignTo` is the id of the
user their revisions move to; it must exist, be active and not be the deleted user themselves
(400/404 otherwise, and the user is *not* deleted). Without it the author reference is anonymised.
The response repeats the resolved target with the username it had at that moment, which is what the
event payload carries too.

## Content

### Model of the example instance

```
settings (single):  title (text, required, localized), description (text, localized – blockquote in llms.txt),
                    navigation (json, localized – list of {label, path, children?})
pages (multi):      slug (slug, required, localized; the public path is unique), title (text, required, localized),
                    body (json, localized – pagebuilder blocks),
                    status (enum draft|finished|published, required, **localized** – publication per language),
                    hero (ref → media), seo (json, localized – { title?, description?, noindex? }),
                    parent (ref → pages – the page this one is a subpage of)
news (multi):       title (text, required, localized), body (text, localized),
                    status (enum draft|published, required, localized – changed only by a workflow transition)
redirects (single): rules (json, list of {from, to, status}, order = priority)
```

`body` is checked against the JSON Schema of the block library (the example instance's is
[`../examples/minimal/schemas/blocks.json`](../examples/minimal/schemas/blocks.json); body = an
array of blocks `{ id, type, props, slots?, hidden? }`). A block with `hidden: true` stays stored and in
`/admin/pages`, but `/site/*`, `/pages`, `/pages/:id` and the static pages leave it out with its subtree
(`site.omitHiddenBlocks:pages?field=body` in `resolvePage`, `listPages` and `readPage`, `omitHiddenBlocks: ["body"]`
in `delivery-static`; see [contracts.md](contracts.md#content-is-configuration-not-modules)). What the block library no longer
declares, a block of a type that is gone or a member taken out of one, stays stored too, and the same answers and pages leave it
out (`content.dropUndeclared:pages`, for `/settings` `content.dropUndeclared:settings`; see
[pipelines.md](pipelines.md#content-the-site-no-longer-declares)); an entry with a value too large to look for it answers 404 with
`details.reason` `value-too-large`. A violation answers `400 pages.body: /0 must have
required property 'type'` (path + message per problem); a body deeper than 32 levels or larger
than 20,000 nodes also answers 400. If `body` is missing from the payload or is `null`,
`validate.check` checks nothing — the step only validates a field that is present, required-field
checking is the content model's job. Schema paths in the `validate-jsonschema` config resolve
against `deps.root` (the directory of the loaded `kestrel.config`, default `process.cwd()`); the
preset therefore always passes absolute paths.

**HTML is sanitized on write.** Save order is `validate.check`, then `validate.sanitize`, then
`validate.check` again: an invalid body is rejected before anything is sanitized, and the
sanitized body is checked against the schema again before saving. Sanitizing runs on strings at
schema positions with `format: "html"` (the rich-text fields of the block library) — the response
contains the sanitized HTML and names in `_corrected` each text something [was removed](#removed-markup) from. A pipeline that stores such a field without the check and the step stops the start, unless `rawHtml` of
`validate-jsonschema` states the field with a reason; its HTML is then stored as it was sent.

Allowed by the sanitizer: text/list/table tags (`p br hr h1–h6 blockquote pre code em strong b i u
s sub sup small mark ul ol li dl dt dd figure figcaption table thead tbody tfoot tr th td caption
span div`), `a[href title target rel data-kestrel-broken]` (every `target` except `_self`, in any
case, gets `rel="noopener noreferrer"`, and `opener` is removed from `rel`), `img[src alt title width height loading]`, `th`/`td[colspan
rowspan]`, `ol[start type]` with a whole number of at most nine digits and one of `1 a A i I`, `id class lang dir` on any tag, and the schemes `http https mailto tel kestrel` (`data` only
in `img[src]`; a link starting with `//` or a backslash pair is removed). An address with white space in front of its first
colon, such as `Prices 2024: List.pdf`, has no scheme and stays; that white space is stored as a percent code
(`Prices%202024: List.pdf`), and so are a soft hyphen or a zero-width character there and `<!--` anywhere in an address;
the address leads to the same place. Everything else — `script`, `iframe`, `style`, event handlers, `javascript:` — is
removed. The list and these rules live in
[`../packages/contracts/src/helpers/html-allowlist.ts`](../packages/contracts/src/helpers/html-allowlist.ts)
(`@michaelthielemann/kestrel-contracts/helpers/html-allowlist`), which has no imports and is meant for
the code that renders the HTML as well; `validate-jsonschema` builds `HTML_ALLOWLIST` from it.
`status = published` can only be set for a language once that language's localized required fields
(`slug`, `title`) are present — otherwise `400 pages: status cannot be "published" for en: slug,
title missing` (model rule `completeWhen`). A save of a page or a news item that is published in the saved language, or of
the settings, is refused with 400 while a required field is empty, also with `""` or inside a block: `details` is
`{ reason: "incomplete", locale, gaps: [{ locale, paths, total }], total }`, `paths` holding JSON Pointers such as
`/title` or `/body/0/props/heading`, and nothing is written. Drafts are saved with gaps, and a hidden block has none (step
`content.complete`). Documents always carry `id`, and `createdAt` and
`updatedAt` for a signed-in caller, and, for models with languages, `_translations: { de: true, en: false }`, which says in which
languages the document exists. It exists in one that was saved, as soon as the required fields that are no texts, such as
`slug`, are set there; a required text, such as `title`, may be empty, also when only an empty one was ever sent. A language
nobody saved a text in, or that was removed, is `false`. What a language still lacks is what the step `content.complete`
names, not `_translations`. `slug` matches
`^[a-z0-9]+(-[a-z0-9]+)*$` and has at most 255 characters. On write, `id`, `createdAt` and `updatedAt` are forbidden (400).
`PATCH /pages/:id`, `DELETE /pages/:id/translations/:locale`, `PUT /settings` and `PUT /redirects` take
`?expectedUpdatedAt=<updatedAt as read>`: when the document changed since, the answer is 409 with
`details: { reason: "stale", updatedAt }` and nothing is written (`updatedAt: null` for settings or
redirects never saved). The value covers the whole document, every language and field. Without it the
last write wins. `PATCH /media/:id` takes it the same way, with the `updatedAt` of the media item. When a save of `body` or `navigation` would delete stored parts the block library no longer declares, the answer is
409 with `details: { reason: "undeclared", places: [{ path, kind, name }], total, unhidden }` and nothing is written; the same
request with `?dropUndeclared=<total>` deletes them, and `_droppedUndeclared` of the answer says how many. This goes for
`PATCH /pages/:id`, `PUT /settings`, `PUT /redirects` and the restore of a revision (see
[pipelines.md](pipelines.md#content-the-site-no-longer-declares)).

### Site resolution (public, for the frontend router)

`GET /site/*path` (step `site.resolve:pages`, module `site-default`) → exactly one document, a
redirect hit (below), or 404. Only `status = published` **in the requested language** (status is localized: EN is only
delivered once EN itself is `published`); a language that is not published is never replaced by
another one. The document holds the values of that language and those all languages share: a localized field without a
value there is `null`, whatever the default language holds, `seo` with its `noindex` included. `_translations` reports only the languages
that are themselves `published` and in which the document exists. A language published with its own
slug in which no title was ever entered (possible only in a model without `completeWhen` and with
`requireTranslatedFields: false`) is served without a title and with `_translations[locale]: true`. A frontend renders what `/site/*path`
answers and does not turn such a document into a 404. A project that wants the default language's values in the empty
fields adds `fallback=true` to `site.resolve` and `fallback: true` to `delivery-static`: they come from there while the
default language is itself `published`, and `_locales` names the origin per field, e.g. `{ "title": "en", "seo": "de" }`.
The slug is never taken from another language.
Static delivery (`delivery.publish`) derives its published document the same way, so the export and
the live API never disagree.
A page with a `parent` lives below it: `/ueber-uns/team`, `/en/about-us/team`; below a page without a slug in a language it
has no path in that language. A subpage stays reachable while its
parent is not published (the parent itself answers 404), so the parent's slug is visible as a segment;
`parent` is not in the anonymous field grant. A save is refused (`400`, `details.fields[].reason`) when it
would give a page with subpages or a mounted collection the home slug (`homeHasSubpages`,
`homeHoldsMount`) or move pages deeper than `maxDepth` (`tooDeep`); the reasons are listed in the
[`site-default` README](../packages/site-default/README.md). Renaming or moving a page moves all its subpages, and
each old path redirects.
The document carries `_paths: { de: "/kontakt", en: "/en/contact" }`: its public path in every
language, `null` where it is not published or another page holds the path; the language switcher
needs no further request. Paths come from `site-default`'s routed mode: a path belongs to exactly
one page per language. A language without its own slug has no path (`_paths.en: null`). When a page's path changes (slug renamed, translation removed, taken over), the old path
answers `{ redirect: { to: "<new path>", status: 301, maxAge: 3600 } }` from then on, and `redirects.json` lists
it after the editor's rules. `maxAge` is what a host sends as `Cache-Control: private, max-age` with this redirect (see
`autoMaxAge` of `redirects-default`); a redirect of an editor rule has none. An old path under `reservedPaths` of `redirects-default` (`/admin`, `/api`
and `/media` by default) gets no automatic redirect: `redirects.lookup`, `redirects.export` and
`redirects.render` leave it out. With `waitForDelivery` of `redirects-default`, `redirects.json` leads an old path to where the
static files of the page lie, and not to its new one before they do; the route itself redirects at once.
When a redirect rule matches, the route responds with `{ redirect: { to, status } }` instead of a
document — even if a page exists at that path. `redirects.lookup` runs only after
`authz.require:pages.read`; if `anonymous` lacks the `pages.read` permission on a deployment, logged
-out visitors get 403 there instead of the redirect.

| Path | Meaning |
|---|---|
| `/site/` | Home page (`slug = home`), default language |
| `/site/kontakt` | Slug `kontakt`, default language (no prefix) |
| `/site/en` | Home page in English |
| `/site/en/contact` | Slug `contact` in English; the German slug is found only below `/site/` |
| anything else | 404 |

Mode `prefixPrimary=true` (a step argument in `resolvePage`, not active in the example instance):
then `/site/de` and `/site/de/kontakt` are also addresses of the primary language, and `/site/` and
`/site/kontakt` respond 404.

For Nuxt: a catch-all route → `GET /site/<route.path>`.

**Internal links** are resolved along the way (step `site.resolveLinks:pages`):
`kestrel:pages:<id>` in rich text/JSON becomes the public path of the target page in the requested
language (`/impressum`, `/en/imprint`, home page `/`); link objects
`{ type: "internal", collection: "pages", id }` get a `path`. If the target isn't published in that
language, or has no slug of its own there: `href="#" data-kestrel-broken="pages:<id>"`, or `broken: true`. The document
additionally carries `_links: { "<id>": { path, locale } | { broken: true } }` and `_locale` (the
effective language). The frontend needs no URL rule and no individual lookups. The renderer in
static delivery (`delivery.publish`) gets the same resolution — static HTML and `/site/*` contain
identical paths.

### Pages

| Method | Path | Body / Query | Response |
|---|---|---|---|
| GET | `/pages` | `?locale=&limit=&offset=&sort=-updatedAt` | `{ items: [...], total }` – published only, each item with `_paths` (anonymous callers too); `sort=-updatedAt` also orders an anonymous caller's list, whose items carry no `updatedAt` |
| GET | `/admin/pages` | same as above | every status (permission `pages.manage`) |
| GET | `/admin/pages/:id` | `?locale=` | document, every status, with `_paths` for every language that has a valid path, drafts included (permission `pages.manage`; `/admin/pages` carries the same per item) |
| POST | `/admin/pages/path-preview` | `{ id?, locale?, slug }` | `{ path, reachable, reason, reasonDetail, conflict, shadows, exposesParentSlug }` – the path a save would give, before saving; `reason` names only a problem of the path (invalid, taken, a page above without a slug) and is `null` for a free, valid path, `reasonDetail` gives it as `{ code, segment?, reservedPath? }` (`code` one of `taken`, `reserved`, `locale`, `parentWithoutSlug`, `parentMissing`; `segment` the locale code that starts the path, `reservedPath` the reserved path it lies under) or `null`, while `reachable` also needs the stored page to be published in that language, so it is `false` for a page not saved yet (`pages.write`) |
| GET | `/admin/pages/tree` | – | `[{ id, parent, label, paths }]` – every page with its parent and valid paths per language (`pages.manage`) |
| POST | `/admin/paths/rebuild` | – | `{ indexed, conflicts }` – recomputes every page path from the stored pages; also runs after migrations (`pages.manage`) |
| GET | `/pages/:id` | `?locale=` | document (strict, no fallback) with `_paths` – published only, otherwise 404 |
| POST | `/pages` | fields (+ `locale`) | `{ …document, _events }` – the saved document plus `_events` reporting the triggered `publishPage` run (static delivery per language; the run only requests `llms.txt`, `sitemap.xml` and `robots.txt`, which are written afterwards and never inside the request), which runs before the response is sent unless `events-queue` does not relay `publishPage` (its own lane, left out of an array `relayPipelines`, a delay, `relayMs: 0`, or a `relayMs` budget that runs out before the row is claimed), in which case `_events.status` is `"pending"` and the render is picked up after the request, not before (see `events.relay` in the pipelines guide); 400 with a field name on a validation error, e.g. `pages: hero references media/<id> which does not exist` or a slug whose path is reserved (`/media`) or starts with a language code; 409 when another page holds the path, naming path, language and occupant (`details.conflicts: [{ path, locale, type, id, label, moving }]`, `details.fields` on `slug` or `parent`); a field error of a taken, reserved or language-code path carries `reason` (`taken`, `reserved`, `locale`), `path`, `locale` and, for `locale`, `segment` (the language code) or, for `reserved`, `reservedPath`; 400 on `parent` for a cycle, a missing parent or the home page; 400 when the save would move more than `maxCascade` (1000) paths |
| PATCH | `/pages/:id` | partial fields (+ `locale`) | `{ …document, _events }` as with POST |
| DELETE | `/pages/:id/translations/:locale` | – | `{ …document in the default language, _events }` – deletes only this translation, see below (`pages.delete`) |
| POST | `/pages/:id/presence` | – | `{ present: ["name", …] }` – marks the caller as having the page open for 90 seconds and lists the names of the others who have it open, never the caller's own and no times; held in the memory of one process only (`presence-memory`, `pages.write`) |
| DELETE | `/pages/:id/presence` | – | `{ ok: true }` – ends the caller's presence on the page at once (`pages.write`); `POST /logout` ends all of it |
| DELETE | `/pages/:id` | – | `{ ok: true, _events }`; 409 with `details.reason` `referenced` if other documents reference it, see [Deleting what is used](#deleting-what-is-used), and 409 if it still has subpages (no 409 on `PATCH`, only on `DELETE`) |

`sort` is a field name, a leading `-` means descending; an unknown field → 400 (`unknown sort field
…`), and so is a field an anonymous caller does not receive: a caller kept to a field grant sorts
only by a field it receives whole, or by `id`, `createdAt` and `updatedAt`, even where the answer
leaves the two timestamps out. A name such as `constructor` is an unknown field. A pipeline can restrict `sort` to a list with the step argument
`content.list:pages?sortable=title,date` (fields of the type or the system fields `id`, `createdAt`, `updatedAt`, each only when listed); any other `sort` → 400, and the
`sort` parameter of the OpenAPI document lists the allowed values, `title` and `-title`. The step argument
`content.list:pages?filter=status,qty` lets a request filter by those fields (not `richtext` or `json`; also `id`, `createdAt`, `updatedAt` when listed):
`?status=x` or `?status[eq]=x` equals, `?status[in]=a,b` is one of, `?qty[gte]=5` and `?qty[lte]=5` bound a number, date or timestamp; a boolean takes `eq` only, and one field takes one operator.
A value the field's schema rejects → 400 with `details.problems`; otherwise 400 with `details.reason` `invalid-filter-value`, `unsupported-filter-operator` or
`conflicting-filter-operators` and `details.field`. A parameter for a field the argument does not list is ignored, and a fixed filter of the argument cannot be overridden.
Put `authz.fields:<resource>?shape=list` after `content.list` in a pipeline a caller kept to a field grant reaches: a filter by a field the grant does not name whole → 400 with `details.reason` `unreadable-field`.

A caller kept to a field grant changes only the fields it receives whole (`authz.keepFields:<resource>` in the write
pipelines). It leaves the others out of a `POST`, `PATCH` or `PUT`, also as `null`: they keep their value, and a request that sends one → 400 with `details.reason`
`kept-field` and the names in `details.fields`. A write such a field stands in the way of → 400 with `kept-required` (a
required one is empty), `kept-invalid` (its stored value is refused) or `kept-undeclared` (the write would delete content in it that the site no longer declares), without a name. The answer to a restore of a
version then has `restore.notice` with `code` `kept-fields`. An earlier version, a working copy, the trash, a workflow
status and a path preview come to such a caller without the fields it does not see, with `notice` whose `code` is
`withheld-fields`; that says nothing about what they hold. A version and a working copy have no `bytes` then. An export it starts of a collection it sees in part fails with
the reason `withheld-fields`.

`limit` and `offset` must be integers (`limit` ≥ 1, `offset` ≥ 0); an invalid value or a
`limit` above the ceiling (`maxLimit` in the `content/default` config, default 200) → 400. Without
`limit`, the list returns at most `defaultLimit` items (`content/default` config, default `maxLimit`);
`total` counts every match, so page through with `offset`. Write calls need `pages.write`, deletion needs `pages.delete`
(deleting a single translation removes stored content for good, so it needs `pages.delete` as well).

`GET /pages` and `GET /pages/:id` carry a fixed filter (`status=published`) in their step argument;
`_translations` on their response is narrowed to the languages that are themselves `published` too,
the same rule `GET /site/*path` follows — a language whose required fields are all present but is
itself a draft still reports `false`. `GET /admin/pages` and `GET /admin/pages/:id` carry no fixed
filter, so their `_translations` reports plain field completeness, every status included. A step
argument may never combine a fixed filter with `?fallback=true`; boot refuses it, naming the step.

**Deleting a translation.** `DELETE /pages/:id/translations/:locale` empties only that language:
all localized fields of that language become `null` and `_translations[locale]` becomes `false`;
non-localized fields are untouched. A language that was only begun, and has no `slug` yet for example, can be deleted
as well. It answers 400 for an unknown language, 404 if the document is missing or nothing was saved in the
language, and 409 (`… is the last translation – remove the document`) for the last
remaining translation, whatever other language was only begun — even the default language can be
deleted as long as another one remains, though its URL then answers 404. Afterwards `references.index`, `links.extract` and
`delivery.publish` (which removes the static file for that language) run, `llms.txt` is rewritten in
the background, and the event `page.translationRemoved` fires with the language in `params.locale`.

### Page revisions

Every `POST /pages` and `PATCH /pages/:id` records a full snapshot of what was saved, per language.
Restoring is a new save: it runs the same chain as `PATCH`, so validation, sanitizing, the reference
index, static delivery and `llms.txt` all behave exactly as on a normal edit — a restored page that
carries the status `published` is republished immediately, and one that carries a draft status takes a
published language offline and removes its delivered files. Listing and reading a
revision need `pages.manage`, restoring and labelling need `pages.write` (a restore *is* a write).

| Method | Path | Body / Query | Response |
|---|---|---|---|
| GET | `/admin/pages/:id/revisions` | `?locale=&limit=&offset=` | `{ items: [Revision], total, head }` – newest first, without `snapshot`; `head` is the revision the next save will hang off (`pages.manage`) |
| GET | `/admin/pages/:id/revisions/:revisionId` | – | one `Revision` plus `snapshot` (the saved fields, `null` when the revision was skipped) and `restore` (see below); 404 for an unknown revision (`pages.manage`) |
| POST | `/admin/pages/:id/revisions/:revisionId/restore` | – | `{ …document, restore, _events }` – the shape `PATCH /pages/:id` returns plus `restore`; 404 for an unknown revision, 409 when the revision carries no snapshot, and every 400 a normal save can produce (`pages.write`); event `page.restored` |
| PATCH | `/admin/pages/:id/revisions/:revisionId` | `{ label: string \| null }` | the `Revision` – names a revision so retention keeps it forever; `null` or an empty string clears the name (`pages.write`) |

`Revision`: `{ id, collection, documentId, locale, parentId, createdAt, author: { id, name },
kind: "save" | "restore", label, status, live, bytes, skipped }`. `bytes` is missing for a caller kept to a field grant.
`author.name` is the username at
save time, so a later rename does not rewrite history. **Both `author.id` and `author.name` can be
`null`**: that is the anonymous author a user deletion leaves behind, and a client has to render it
(e.g. as "deleted user") instead of assuming a name. `status` is the value of the document's
`status` field then, `live` says whether that counted as published.

**The tree.** `parentId` is the whole structure: a normal save points at the head, a save made by a
restore points at the restored revision — that is where the history forks. Switching to another
branch is the same gesture as going back: restore that branch's tip and save. There are no merges
(see the module README for why), and no separate branch id is needed to draw the tree.

**After a model change.** A restore does not fail because the content model moved on. `restore:
{ revisionId, dropped: string[], missing: string[] }` says what it could not carry over: `dropped`
are snapshot fields the model no longer has — the restore leaves them out of the write — and
`missing` are fields the model gained after the snapshot, which the restore cannot revert and leaves
at their current value. Both arrays are usually empty; the same object already comes with
`GET …/revisions/:revisionId`, so a UI can warn before restoring instead of after. Whatever lives
*inside* a field stays the validator's: a restored `body` whose blocks no longer match the schema
answers 400 with the validator's own problem list, and a block type that was removed is fixed by a
content migration, not by a restore.

**Retention.** A nightly cron keeps, per page and language, the newest 50 plus every revision that
was ever live, every labelled one, the head, every branch tip and every branch point; removed
revisions hand their children to their nearest surviving ancestor, so the chain never breaks. A
snapshot beyond 1 MiB is recorded as `skipped: true` without content — the save still succeeds, only
restoring that revision answers 409.

### News with a publish workflow

`news` runs the `default` template of `workflow-default`: its `status` is a state machine with the
transitions `publish` (draft → published) and `unpublish` (published → draft), each a route of its own
that needs `news.publish`. Editors hold `news.read`, `news.manage`, `news.write` and `news.delete`, not `news.publish`:
they write drafts, the admin publishes. A save may not change `status` (409 with `details: { reason:
"transition-required", state }`); a new document and a new translation start as `draft`. Removing a
published translation is refused (409, `reason: "live"`) until it is unpublished. Every route takes
`?locale=` (default `de`); the status is kept per language.

| Method | Path | Body / Query | Response |
|---|---|---|---|
| GET | `/admin/news` | `?locale=&limit=&offset=` | `{ items, total }` (`news.read`) |
| POST | `/admin/news` | fields (+ `locale`); `status` may only be `draft` or left out | `{ …document, _events }` (`news.write`); event `news.created` |
| GET | `/admin/news/:id` | `?locale=` | the document (`news.read`) |
| PATCH | `/admin/news/:id` | partial fields (+ `locale`) | `{ …document, _events }` (`news.write`); 409 when `status` would change; event `news.updated` |
| DELETE | `/admin/news/:id` | – | `{ ok: true, _events }`; history and schedules go with it (`news.delete`); event `news.deleted` |
| DELETE | `/admin/news/:id/translations/:locale` | – | `{ …document in the default language, _events }`; 409 while the translation is published (`news.delete`); event `news.translationRemoved` |
| POST | `/admin/news/:id/transitions/publish` | `{ comment? }`, `?locale=&expectedUpdatedAt=` | `{ …document, _workflow, _events }`, `_workflow` being the history entry written (`news.publish`); 400 with `reason` `comment-not-taken` for a comment that is not empty, since the transitions of the example take none; 409 with `reason` `stale`, `state` (the transition does not start here) or `blocked` with a `code` (`incomplete`: a required place is empty, named per locale in `details.details.gaps`); event `news.updated` |
| POST | `/admin/news/:id/transitions/unpublish` | as above | as above |
| GET | `/admin/news/:id/workflow` | `?locale=` | `{ collection, documentId, locale, state, options: [{ transition, to, blocked }], schedules }` – the transitions the state allows, each with the reason it is blocked or `null` (`news.manage`) |
| GET | `/admin/news/:id/workflow/history` | `?locale=&limit=&offset=` | `{ items: [{ transition, from, to, actor, scheduledBy, comment, at, … }], total }`, newest first (`news.manage`) |
| PUT | `/admin/news/:id/transitions/publish/schedule` | `{ at }` (milliseconds since the epoch, in the future), `?locale=` | the schedule `{ id, transition, at, by, createdAt, state: "pending", blocked: null, … }`, replacing an earlier plan of the same transition (`news.publish`); 409 when the transition will not start from the state the document is in by then |
| DELETE | `/admin/news/:id/transitions/publish/schedule` | `?locale=` | `{ removed }` (`news.publish`) |
| PUT / DELETE | `/admin/news/:id/transitions/unpublish/schedule` | as above | as above |

A planned transition runs from the cron pipeline `emitDueTransitions` (every minute) through the event
`workflow.due` and the pipeline `runScheduledNewsTransition`: the actor is `{ id: null, name: "schedule" }`,
`scheduledBy` the person who planned it, and the revision it records names the author `schedule`. A
schedule that can no longer run stays in `schedules` with `state: "missed"` and `blocked: { code }`
(`gone`, `state`, a condition's code, or `late` for a publish more than a day overdue) until it is
removed. An unpublish runs however late. Within a minute the same cron pipeline raises `workflow.missed`
for it, and the pipeline `inboxNewsMissed` puts one message into the inbox of the person who planned it, or of the
account that took over their entries: type `workflow.missed`, `params` with `collection`, `id`, `locale`, `transition`,
`plannedAt`, `blocked.code` and, where the reason has them, `blocked.details.locale`, `blocked.details.total` and
`blocked.details.latenessSeconds`, each under that flat name. Nobody gets one when the plan was removed or made anew
before, or when that account is deactivated or lacks `news.manage`. When the event arrives after the account was deleted
and before `reassignWorkflowActor` ran, nobody gets one either, not even the account that takes over the entries.

### Settings (single)

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/settings` | `?locale=` | document; as long as it was never set: 200 with an empty document (every field `null`, `_translations` all `false`). If the step carries a fixed filter (`content.get:settings?status=published`), it also applies to the empty document → 404 |
| PUT | `/settings` | every field (+ `locale`) | `{ …document, _events }` – replaces the language entirely (`settings.write`) and emits `settings.updated`; every published page that shows the settings is re-rendered in the background, and `llms.txt` (its title/description come from this document) is rewritten after them |

`navigation` is checked against a JSON Schema: a list of `{ label, path, children? }`, both
non-empty strings, no other fields — otherwise 400 with path and reason
(`settings.navigation: /0 unexpected property "onclick"`). `label` is plain text, not HTML. `path` is stored without
control characters and without white space at its edges, and [`_corrected`](#corrected-values) names it when that changed
something.

### Redirects (single)

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/redirects` | – | document; as long as it was never set: 200 with an empty document (`redirects.read`) |
| PUT | `/redirects` | `{ rules: [{ from, to, status? }] }` | document with the rules as stored, and [`_corrected`](#corrected-values) for each `from` and `to` that was corrected; writes `redirects.json` to the blob store (`redirects.write`); 400 `redirects: Row N: …` on an invalid rule, also on a `from` that can match a reserved path (`/admin`, `/api` and `/media` by default, `reservedPaths` of `redirects-default`); `details` is `{ row, field, reason, path?, fields }`, `fields` being `[{ field, path, message }]` with `field` the list field of `redirects-default` (`rules`) and `path` the JSON Pointer to the refused value (`/rules/1/to`); `details.field` is one of `from`, `to`, `status` and `reason` a stable code (for a reserved path `reserved-path` with `path` the reserved prefix, e.g. `/admin`), a rejected list as a whole carries `{ reason, fields }` only, `path` being `/rules`; the codes are listed in the `redirects-default` README. Where the pipeline runs `validate.check:redirects.rules` before `redirects.validate`, as in `examples/minimal`, a malformed rule (a missing or empty `from` or `to`, a `status` outside the enumeration, a body that is not a list) is refused by that step first, with `details.problems` and without `row`, `field` or `reason`; the structured `details` come from `redirects.validate` for everything the schema lets through, such as `reserved-path`, placeholders, the URL form of `to` and redirect loops |
| GET | `/redirects.json` | – | `[{ from, pattern, target, status, maxAge? }]`, `maxAge` on automatic redirects only – public, same content as the file in the blob store; editor rules first, then the automatic redirects of moved pages |
| GET | `/admin/redirects/auto` | – | `[{ from, to, type, docId, locale, seq, waiting?, leadsTo? }]` – automatic redirects, sorted by `from`; `waiting` names why the published list leaves one out (`not-delivered`, `still-answered`, `target-redirected`), `leadsTo` the address one leads to while its page is delivered at an earlier one than `to` (`redirects.read`) |
| DELETE | `/admin/redirects/auto/*path` | – | removes the automatic redirect at that path (a later move of a page away from that path creates a new one) and rewrites `redirects.json` (`redirects.write`); 404 when there is none |

`from` uses `*` (one segment) / `**` (one or more segments), `to` is a path or an https URL with
`$1…`; `status` is 301 (default) | 302 | 307 | 308. List order = priority when several rules match.

An editor rule whose `to` is the source of an automatic redirect is rejected (`Row N: …`), and an
automatic redirect whose target an editor rule matches is left out of `redirects.json`.

`GET /redirects.json` is deliberately public: the rules are observable through browser behavior
anyway, `redirects.read` only protects the editor view.

## Media

Every file has exactly one public URL, `/media/<id>/<name>`, and the API returns it as `path` on
every item. `<name>` is fixed at upload — it never changes on rename or move — so a client never
builds a media URL from an id; it always reads `path` from the response.

| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/media` | `multipart/form-data`: repeatable `file` field, optional `folder`, optional `provenance` | one file or several, see below (`media.write`); [`_corrected`](#corrected-values) names a corrected `folder` once, also for several files |
| GET | `/media/folders` | – | `[{ folder, count }]` – every folder, including empty ones (persisted in `media_folders`) and implicit parent folders (the client builds the prefix tree; `folder` is a label). The root is not a folder: files without a folder don't create a `""` entry (`media.read`, signed in) |
| POST | `/media/folders` | `{ path }` | `{ folder, count }` – creates the folder (idempotent), including implicit parent folders (`media.write`); `count` is the number of files already there (0 for a new folder, otherwise the existing count); [`_corrected`](#corrected-values) names a corrected `path` |
| PATCH | `/media/folders/*path` | `{ path }` | `{ folder, moved }` – renames or moves the folder; a metadata-only change: no blob moves, and no file's `path` changes (`media.write`); 404 if the folder doesn't exist, 409 on a target conflict; [`_corrected`](#corrected-values) names a corrected `path` of the body, the one in the address is taken as sent |
| DELETE | `/media/folders/*path` | `?recursive=true` | `{ ok: true, removed, ids }` – deletes a folder (`media.delete`); 409 if it isn't empty (without `recursive`); 409 if one of the contained files is referenced (nothing gets deleted), see [Deleting what is used](#deleting-what-is-used); `ids` lists the removed items, for a step after it (e.g. removing their image variants) |
| GET | `/media/trash` | `?q=&texts=&limit=&offset=&locale=` | `{ items, total }` – the trashed items, and those whose delete was begun and is not finished, most recently trashed first; each item has the fields of `GET /media/:id` with `path: null`, plus `trashedAt` and `expiresAt` (`media.write`); an item whose delete was begun and is not finished also has `deleteStarted: true` (absent otherwise), its file may be gone and it cannot be restored; no `variants[]`, since a trashed item's variants are not served |
| POST | `/media/trash` | `{ ids }` (1–200) | `{ ids, unchanged, skipped: [{ id, reason }] }` – moves the items to the trash (`media.delete`); `ids` lists every requested item that is in the trash afterwards, `unchanged` the ones among them that already were, and `reason` is `not_found`; raises `media.trashed` with `ids`. A store failure for one item does not stop the others: an item that is trashed but whose public copy stayed is also in `copyFailed: [{ id, message }]`, one that could not be moved stays as it was and is in `failed: [{ id, message }]` instead of `ids` (both lists are absent when empty), and only when no item was trashed and one failed does the request answer with the error. Sending the same request again after a failure is safe, finishes the copies and withdraws the variants of every item in `ids`. A referenced item may be trashed: the server does not refuse it, so a client asks first (`GET /admin/references/to/media?ids=`) |
| POST | `/media/trash/folders/*path` | – | `{ path, ids, unchanged }` – moves every file in the folder and its subfolders to the trash, deletes failed and abandoned uploads in them and removes those folders (`media.delete`); an upload still under way keeps its folder listed until it ends; files of the subtree already in the trash are in `ids` too and listed in `unchanged`, so the same request can be repeated after a failure, also once the folder is gone; 404 if there is neither a folder nor a trashed file at the path; raises `media.trashed` |
| POST | `/media/trash/restore` | `{ ids }` (1–200) | `{ ids, unchanged, skipped, renamed: [{ id, from, to }] }` – brings the items back with the same `id`, `path`, folder and texts, and their variants (`media.write`); an item whose name was taken meanwhile comes back as `<stem>-<n>.<ext>` and is listed in `renamed`; `ids` lists every requested item that is in the library afterwards, `unchanged` the ones among them that already were, and `reason` is `not_found`, or `delete_started` for an item whose delete has begun, so that its file may be gone; raises `media.restored` with `ids`. Like the trash request it names an item whose public copy was not written in `copyFailed` and one that could not be brought back in `failed`. Sending the same request again after a failure is safe, writes the copies and serves the variants of every item in `ids` again |
| POST | `/media/trash/purge` | `{ ids }` (1–200) | `{ ids, skipped }` – deletes the trashed items for good, with their files and variants (`media.delete`); an item a page still references stays in the trash with `reason: "referenced"` and `total`, the number of documents that use it, unless `breakReferences: { "<id>": <total> }` in the body agrees, an id not in the trash is skipped as `not_trashed` or `not_found`; raises `media.deleted` with the deleted `ids`. An item whose delete was not finished, because the store refused it for example, is in `failed: [{ id, message }]` instead of `ids` (absent when empty) and stays in the listing of the trash, and the same request sent again tries it again; only when no item was deleted and one failed does the request answer with the error |
| POST | `/media/trash/empty` | – | `{ ids, skipped }` – like `/media/trash/purge` for every item `GET /media/trash` lists (`media.delete`) |
| GET | `/media` | `?folder=&recursive=true&q=&texts=&sort=&limit=&offset=` | `{ items, total }`; `folder` matches exactly, with `recursive=true` the exact subtree (`2026` → `2026` and `2026/…`, not `2026x` or `2026-alt`); `q` = substring match on `filename`, ignoring case, and with `texts=true` also on `alt`, `title` and `description` in every stored language (a caller kept to a field grant that does not name all three whole → 400, as for `sort`; `GET /media/trash` takes `texts` too); `folder` and `type` need `folder` and `contentType` in such a grant, or → 400; `sort` = `createdAt`, `filename`, `size`, a leading `-` = descending (default `-createdAt`), and a `sort` on a field a caller kept to a field grant does not receive whole → 400, `createdAt` and `updatedAt` excepted; every item also carries `variants[]`, and for a signed-in caller `available`, see [Image variants](#image-variants). Without a signed-in caller and without `ids`, 401 (`UNAUTHENTICATED`) — anonymous callers read media by id only |
| GET | `/media?ids=a,b,c` | – | `{ items, total }` – exactly these items in the requested order (missing ones are skipped, max. 200); other parameters ignored, except that a `sort` an anonymous caller may not use → 400 as above; this form is anonymous |
| GET | `/media/:id` | `?locale=` | metadata incl. `path` (the file's one public URL), `updatedAt` (signed-in callers only), `width`/`height` (from the file header for PNG/JPEG/GIF/WebP, otherwise `null`), `alt`/`title`/`description` for the requested language (`null` if not set; default language `de`), `available` (signed-in callers only) and `variants[]` (see [Image variants](#image-variants)); anonymous, with the public fields |
| GET | `/media/:id/file` | – | raw bytes by id, with the `Content-Type` the file is published with (its stored `type/subtype` when listed, else `application/octet-stream`, see below), always `Cache-Control: no-store`; images (incl. sanitized SVG)/audio/video `inline`, otherwise `attachment`; header `X-Content-Provenance: ai|mixed|unknown` when `provenance.origin` ≠ `human` (`media.read`, `identifyUser`) |
| GET | `/media/:id/:name` | – | the file at its one public URL; `:name` must be the exact name it was uploaded under, else 404; `Cache-Control: public, max-age=31536000, immutable`; anonymous (`media.read`, `identifyUser`), and so open to every signed-in caller as well |
| GET | `/media/:id/variants/:file` | – | image variant, `:file` = `<size>.<ext>` (e.g. `thumb.webp`), see [Image variants](#image-variants); anonymous, like `/media/:id/:name` |
| PATCH | `/media/:id` | `{ filename?, folder?, provenance?, locale?, alt?, title?, description?, textOrigin? }` | metadata (`media.write`); a metadata-only change: renaming or moving never touches the blob or `path`, 409 on a name clash within the folder (`details.field: "location"`); text fields apply to `locale` (body or query, default `de`), `null` or `""` clears that language's text; `?expectedUpdatedAt=` refuses the change with 409 (`details.reason: "stale"`) when the item changed since it was read; `textOrigin` gives the origin of a text sent in the same request (see below); `updatedAt` advances on every PATCH |
| PUT | `/media/:id/framing` | `{ focus?, crops? }` | the media item like `GET /media/:id`, with its new `focus` and `framing`; replaces the item's focus and manual crops, see [Focus and crop](#focus-and-crop); while another picture renders, the changed variants are still `pending` in the answer (`media.write`); 400 for an invalid focus or crop, 404 for an unknown or trashed item and for one without variants (not an image, SVG, GIF) |
| DELETE | `/media/:id` | – | `{ ok: true }`; deletes for good, also a trashed item; removes the public copy (if configured), then the blob, then the row, then sweeps the item's files once more, so a retry after a partial failure completes; a failed blob delete now fails the request instead of only logging it; 409 if a page references it — via a `ref` field (`hero`) or via an internal link in a `json` field (a block tree, e.g. `body`), see [Deleting what is used](#deleting-what-is-used) (`media.delete`); also deletes every image variant of that item |

**POST `/media`.** The body is `multipart/form-data` with a repeatable `file` field (send several
for a multi-file upload), an optional `folder`, and an optional `provenance` (`human`/`ai`/`mixed`/
`unknown`, or `{ origin, tool?, model?, at? }`; applies to every file in the request; defaults to
`unknown` if omitted). A request with no `file` field answers 400. One request carries at most
`http.multipart.maxFiles` files (default 20) and `maxFields` other fields (default 100); one more
answers 413 before any file is stored, so a bulk upload is split over several requests.

A single file returns `{ id, path, filename, folder, contentType, size, createdAt, updatedAt,
provenance, width, height, alt, title, description, textOrigin }` (needs `media.write`) — no internal field
(`key`, `checksum`, `status`, the folder+filename uniqueness column) ever leaves the API. Several
files return `{ items: [...same shape...], errors: [{ filename, status, message }], ids }` — each
file is checked independently (type, size, a 409 on a name conflict), and one failed file doesn't
stop the rest (partial success still answers 200); `ids` lists only the newly stored items.

The blob key is `<prefix><id>/<name>` (the `media/` prefix is configurable and separates media from
replication snapshots, the site export and `redirects.json`), so on disk e.g.
`data/blobs/media/3f2e…-…/photo.jpg`. The declared content type must be exactly one media type
(`type/subtype`, optionally with `;` parameters, no comma); a list such as `image/png, text/html` or
an empty type answers 415 (`UNSUPPORTED`). Only the lower-cased `type/subtype` is stored, plus the
`charset` of a `text/*` type when it is a token (`IMAGE/PNG; x=1` is stored as `image/png`,
`text/plain; Charset=UTF-8` as `text/plain; charset=utf-8`); a static host that types by extension
picks its own charset. `<name>` is `filename` transliterated (`ä` becomes `ae`, `ß` becomes `ss`, `é` becomes `e`) and reduced to letters, marks and digits of any script, `_` and `-`, with
one extension, taken from that stored type and never from the uploaded name (`Photo 1.JPG` sent as
`image/jpeg` becomes `Photo-1.jpg`; what stands behind the last dot and is no known file extension stays in the name, so
`Protokoll 12.03.2026` sent as `application/pdf` becomes `Protokoll-12-03-2026.pdf`), so that a static host deriving `Content-Type` from the extension
serves the type the upload was checked as; a type outside the list in
`@michaelthielemann/kestrel-contracts/helpers/mediaType` becomes `.bin` (`x.html` sent as `image/x-foo` becomes
`x-html.bin`) and is published as `application/octet-stream`. `<name>` is fixed at upload and never
changes again — renaming the item only changes the display `filename`, never the key or `path`, and a
name stored as `.bin` stays `.bin` even once the list holds its type. The one exception is a name
whose file may no longer be published as the type its extension names, such as an unsanitized SVG
(below): it is published as `<name with - for every .>.bin`. The
same display name in the same folder answers 409 (`details: { reason: "name-taken", collection: "media_items", field:
"location", filename }` with the stored name, and `shortened: true` when that lacks a part of the name that was sent; for
multi-file uploads, as an entry in `errors` rather than an HTTP status) — the same
bytes again are idempotent, as described below.

Rules: allows `image/*` (including SVG) and `application/pdf`, forbids `text/html` (415,
`UNSUPPORTED`); max. 5 MB (413, `PAYLOAD_TOO_LARGE`). While `stripImageMetadata` is on, an AVIF, HEIC,
HEIF, TIFF or JPEG XL image, and a JPEG, PNG, WebP or GIF that cannot be read to its end, is refused as
well (415, `UNSUPPORTED`, with a message that tells the editor to convert it) unless
`unstrippableImages` is `"store"`; see [Image metadata](../packages/media-default/README.md#image-metadata). `allowedTypes`/`deniedTypes` entries are patterns
matched against the stored `type/subtype`, ignoring parameters and case: `*` and `*/*` match every
type, `type/*` every type of that top-level type, anything else the one type it names, and an entry
that is none of these matches nothing; a type is accepted when it matches an allowed entry and no
denied one (`mediaTypeMatches`/`mediaTypeAllowed` in `@michaelthielemann/kestrel-contracts/helpers/mediaType`,
for any client that checks a type before uploading). **SVG** is sanitized on upload
(`sanitize.svg` before `media.upload`): `script`, `style` (its plain class rules and the `style` attributes
become presentation attributes, see `sanitize-svg`'s README), event handlers, `foreignObject`, `image`
and external `href`/`xlink:href` are removed, only internal references (`#id`) survive, and `_corrected` names
[what was removed](#removed-markup) from which file; the XML prolog and comments are dropped; > 2 MB → 413 (`PAYLOAD_TOO_LARGE`), no `<svg>` root → 400
(`VALIDATION`). Sanitized SVGs are served `inline` on `GET /media/:id/file` and `GET /media/:id/:name`
(`http.inlineTypes: ["image/svg+xml"]`), every other non-image type remains `attachment`. The two
are linked: `image/svg+xml` in `http.inlineTypes` without a module that registers `sanitize.svg`
aborts boot, and so does `publicCopy` with SVG uploads allowed unless every pipeline that runs
`media.upload` runs `sanitize.svg` before it, with no step in between that writes the uploaded files.
Each stored SVG records whether its bytes passed `sanitize.svg` that way — `media.upload` knows it
from the pipeline it runs in, never from the request. Only such an SVG is stored as `<name>.svg` and
served as `image/svg+xml`, on `GET /media/:id/:name`, on `GET /media/:id/file` and in the public
copy. Every other SVG — one uploaded through a pipeline without `sanitize.svg` while `publicCopy` was
off, for instance — is served like a type outside the list, as `<name>.bin` with
`application/octet-stream`, and stays so after `publicCopy` and `sanitize.svg` are turned on; each
write of its public copy logs a warning naming its id. So an unsanitized SVG is never served inline,
neither here nor from the public copy. `folder` is a path label (`2026/press`), not
a directory: segments only `[A-Za-z0-9._-]`, separated by `/`, leading/trailing `/` are stripped,
`.`/`..` → 400. `filename` starts out as the public name (see above) and is sanitized on rename
(basename only, characters outside `[A-Za-z0-9._-]` → `-`, leading `.`/`-` stripped, empty → `file`)
— the response can differ from the value that was sent, which `_corrected` says for an upload and a rename (see
[Corrected values](#corrected-values)); the UI should adopt the response value.
Image URL in the frontend: the item's own `path` — never build one from an id. A page references a
medium via `hero: "<media-id>"`.
`alt`, `title` and `description` are plain text and are validated as such: at most 2000 characters, otherwise 400
(`media/default: alt has 2005 characters, more than the 2000 allowed`, `details.reason` `too-long`). They are stored as sent, control characters included
(see [Corrected values](#corrected-values) for the two that are removed). Nothing is sanitized here — an HTML
sanitizer would corrupt legitimate text such as `5 < 6`; the frontend escapes on output.
`GET /media?locale=en` and `?ids=…&locale=en` return the texts in that language.
`provenance` states who produced the file (`human`, `ai`, `mixed`, `unknown`) — the frontend should
visibly flag `ai`/`mixed` (EU AI Act Art. 50) and send the origin with every upload. `tool` and `model` are texts, stored
as sent, and `at` is a number; another type is 400 and names the member. Without a provenance,
`{ origin: "unknown" }` is stored: a missing value is not proof that a human created the file. Rows
predating the field also read as `unknown`.
`textOrigin` is separate from `provenance` and describes the texts, not the file:
`{ alt, title, description }` for the answer's language, each `{ kind: "ai" | "mixed", tool, model }` or `null`.
A PATCH sends `textOrigin: { alt?: {...} }` with the text it describes (`tool` and `model` 1 to 200 characters, not blank,
otherwise 400); a text sent without one loses the origin stored for it in that language. An anonymous
caller receives it only where the field grant names `textOrigin` or `textOrigin.<field>`.

With `publicCopy` configured, `media-default` also keeps a copy of every ready original under
`<publicCopy.prefix><publicPath without its leading "/">/<id>/<name>` (e.g. `site/media/<id>/photo.jpg`
with the example instance's config) — the same tree `images-default` writes its variant copies into,
which is what a static export or a plain web server in front of the blob store serves directly, with
no backend involved. The copy is written by the request that makes the original visible (or, for a
variant, by the background job that places or renders it) and removed when the item is deleted; a
failed copy write fails that request like a failed blob write. Steps `media.syncPublic` and
`images.syncPublic` reconcile the copies with the stored items (used by an admin "repair public
media copies" action and a nightly cron); `media.reconcile` is unrelated and only ever looks at the
private blob prefix.

`media_items`'s internal uniqueness column (folder + display filename) means a name belongs to
exactly one item per folder: two uploads of the same name into the same folder at the same time end
as one item and one 409, never as two items sharing one name. Uploading is idempotent: same folder,
same filename and the same file return the item that is already there, with 200 and its
original `id` and `createdAt` — no second item, no second blob, no second set of variants, and no
`media.uploaded` event (`media.upload` ends the pipeline itself, so the `events.emit:media.uploaded`
step after it does not run, see [pipelines.md](pipelines.md#event-data)). Which files count as the same
depends on `stripImageMetadata` (default on). While it is on, a JPEG, PNG, WebP or GIF that differs from
the stored file only in the metadata that is removed on upload is answered as the existing item, because
it would be stored as the same bytes; this holds for an item that was stored without its metadata. With
the option off, the checksum of the file as `media.upload` receives it decides, and a file with other
bytes is a 409. For an SVG that is the file after `sanitize.svg`, with either setting: two SVGs that
differ only in what the sanitizer removes (prolog, comments, scripts, event handlers) are answered as
the existing item. The same name with a file that differs in more than that stays a 409 as well; the
details are in [Image metadata](../packages/media-default/README.md#image-metadata). Deleting an item removes its own copy and blob; nothing else shares
its id-based key.

Upload happens in phases: first the row with `status: "uploading"`, then the private blob, then (if
`publicCopy` is set) the public copy, then the row turns `ready`. If writing the blob fails, the row
stays at `status: "failed"` and the request answers with an error; a repeated upload of the same name
replaces that row (no lasting 409). Only `ready` items are visible: `GET /media` (including `?ids=`)
hides everything else, `GET /media/:id`, `GET /media/:id/file` and `GET /media/:id/:name` answer 404.
A reconciliation between the private blob store and `media_items` is available as the step
`media.reconcile` (`{ blobsWithoutRow, rowsWithoutBlob }`; with `delete: true`, blobs without a row
are deleted, rows never, and one the store refuses to delete fails the step after the others are gone, with its key in `details.keys`; a key counts as orphaned only when it has the shape `<prefix><id>/<name>`
and no item has that id, so variants stored under the same or a nested prefix are never touched); [`../examples/minimal`](../examples/minimal) doesn't wire up a route or a
cron for it yet.

No data migration: setup fails on start if a stored item's key is not `<prefix><id>/<name>`, naming
the first such item. A store from before this change must start empty.

**Trash.** `POST /media/trash` takes items out of the library without deleting them: `GET /media`
(also with `?ids=` and `?q=`) and the folder counts no longer list them, `GET /media/:id`,
`GET /media/:id/file`, `GET /media/:id/:name` and their variant URLs answer 404, `PATCH /media/:id`
answers 404, the public copies of the original and its variants are removed, and the item's name in
its folder is free for a new upload at once. Pages that show the item are re-rendered without it
(`media.trashed` marks them, as `media.deleted` does). `POST /media/trash/restore` undoes all of
that: same `id`, same `path` and variant URLs, same folder (recreated if it was removed), texts,
provenance and references; only when another upload took the name meanwhile does the display name
change, which the response reports in `renamed`. The pages are re-rendered with the item again
(`media.restored`). A page may still reference a trashed item and can be saved with it; it renders
without it meanwhile, and `GET /admin/references/broken` lists the place until the item is back. A new reference to a
trashed item in a `ref` field is refused (`DANGLING_REF`).

The example instance keeps trashed items for 30 days (`trashRetentionDays` on `media-default`); a
cron at 04:00 (`purgeExpiredMedia`) then deletes the expired ones for good, also those a page still references. `DELETE /media/:id` and `DELETE /media/folders/*path` stay
the final deletes. A trashed file still takes up storage, and a copy a browser or CDN cached under
`immutable` is not withdrawn by the trash. Every request body with `ids` takes 1 to 200 ids (400
otherwise), and every answer is per id, so a client working through a larger selection sends it in
blocks and shows each skipped id with its reason. A purge that stopped halfway (the store failed
mid-delete) is finished by sending the same `POST /media/trash/purge` again.

## Image variants

For every ready image (not SVG or any other XML image type, not GIF), `images-default` keeps a WebP
variant per *effective size*, at `/media/<id>/variants/<size>.<ext>`. It learns about media only
through `media@1`, which `media-default` provides, so an upload still in flight or an item being
deleted gets no variants and `POST /admin/images/retry-failed` with its id answers 404. Its path,
dimensions and format are decided from the original
right after upload — before any variant is actually rendered — so the first render needs no
republish: until it lands, the path answers with the original's own bytes and type instead of the
resized image. Apart from a format change, which moves the size to a new path and retires the old
one, `variants[].path` changes only in its `?v=`, once new bytes replace those the path or its
public copy already had (a re-crop, a changed size, a repair, a failed attempt whose bytes could
not be taken back, `images.syncPublic` rewriting a public copy of another byte size, or `images.syncPublic`
setting a variant pending again whose key holds bytes of another size than its row records), and that marks the pages that show the item for
a re-render (see [Focus and crop](#focus-and-crop)). `available` on the media item (`false` while any size still lacks its path, `true` once every
size has one) is what an editor UI should gate insertion on; a page or an admin view can otherwise
link every `variants[]` entry from the very first read. Generation is caught up by a resumable sync
job if needed, and the item's variants are deleted only on request. The original is never modified.

Default sizes (always generated unless the config replaces them): `thumb 320 · small 640 ·
medium 1024 · large 1600 · xl 2400` (each `inside`, WebP, quality 82). Additional sizes can be
registered via config or at runtime (`PUT /admin/images/sizes`); a registered size with the same
name as a config size but a different definition is rejected (409).

Sizes are code, not data: they are **not** persisted. Config sizes are rebuilt from the config on
every boot, registered sizes live only in the process that received them and are rebuilt from
scratch by every `images.register`. A host with its own sizes must therefore register them at boot
(see below); before that, the instance only knows the default/config sizes. Variants stay in the
database: variants for a size nobody declares any more are reported under `orphaned` by
`GET /admin/images/status`, and `POST /admin/images/prune` deletes them.

| Method | Path | Body | Response |
|---|---|---|---|
| PUT | `/admin/images/sizes` | `{ sizes: [{ name, width, height?, fit: "inside"\|"cover", format: "webp"\|"original", quality? }] }` (non-empty) | effective sizes after replacing the registered list (`images.write`); 400 on an empty list or an invalid definition, 409 on a name collision with a config size |
| GET | `/admin/images/sizes` | – | effective sizes (defaults/config merged with registered ones) (`images.read`) |
| POST | `/admin/images/sync` | – | starts or resumes a sync job, keeps running in the background; `{ id, state, total, done, failed, cursor, startedAt, updatedAt, finishedAt, error }` (`images.manage`); 409 `images: sync job <id> is running` if a fresh job is already running |
| GET | `/admin/images/status` | – | status of all sizes, the sync job, orphaned sizes and failed variants, see below (`images.read`) |
| POST | `/admin/images/prune` | `{ sizes: [name] }` | deletes the variants (blob + row), the public copy and every retired path of the named *orphaned* sizes, so their paths answer 404; `{ sizes, variants }` (`images.manage`); 400 if a name is still declared or has neither variants nor retired paths |
| POST | `/admin/images/retry-failed` | `{ id? }` | puts every variant that gave up back to `pending` with `attempts: 0` — all of them, or with `id` only that media item's — and does the work (the sizes of an original that cannot be decoded stay `failed` with `cannot decode` and are not counted): for one item right away, or in the background while another picture renders (`job: null`), for all of them by starting a sync job from the first media item; `{ variants, media, job }`, `{ variants: 0, media: 0, job: null }` when nothing had given up (`images.manage`); 404 for an `id` that is unknown or not ready |
| GET | `/media/:id/variants/:file` | – | variant image bytes; 404 only when `:file` is neither a size this item currently has nor a size it once had before a format change retired it, or the medium is unknown; otherwise, whenever no render is at that path yet — not planned, still pending, erroring, or permanently `failed` after `maxAttempts` tries — the original's own bytes and type are served instead, with header `x-kestrel-variant: original`; always `Cache-Control: no-store` (`media.read`, `identifyUser`) |

**GET `/admin/images/status`** returns `{ sizes: [{ …size, source, used, variants: { done, pending,
error, failed } }], job, orphaned: { sizes: [name], variants: n }, registrySeen, failed:
{ variants: n, recent: [{ mediaId, size, attempts, error, code, updatedAt }] } }` (needs `images.read`).

- `used`: registered in this process. Default sizes are still generated even though they're never
  marked `used`.
- `orphaned`: sizes that still have stored variants but that nothing currently declares.
- `registrySeen: false`: this process has never seen `register()` run, so `orphaned` reads as
  empty — there's no way yet to tell "no longer declared" apart from "not yet registered".
- `failed`: variants that gave up across all sizes, plus the twenty most recent failures with
  their last error text and its stable `code`: `undecodable` (the original cannot be decoded, retrying
  does not help), `render-timeout` (a render exceeded `renderTimeoutMs`), `render-crashed` (the process
  that rendered it crashed or was killed, with `isolation.process` of `images-default`),
  `render-over-memory` (that process went over `isolation.memoryLimitMb`), `content-mismatch` (the
  original's bytes do not match its media type), `render-failed` (the renderer raised an error),
  `empty-render` (the renderer produced no bytes), `storage-write-failed` (the render could not be
  written to the blobstore or its public copy), `attempts-exhausted` (`maxAttempts` renders were begun
  without one finishing) and `unknown` (a row stored before codes were recorded). Translate or rate a
  failure by its `code`, not by the English `error` text. The module exports the codes as
  `IMAGE_FAILURE_CODES`.

`GET /media/:id` and `GET /media` additionally return `available` and
`variants: [{ size, width, height, format, bytes, state, path, crop }]`; `path` is the public path
`/media/<id>/variants/<size>.<ext>`, followed by `?v=<token>` once a later render replaced bytes the
path already had, after a failed attempt whose bytes could not be taken back, after a format change of a variant that rendered before, once `images.syncPublic`
rewrote the variant's public copy at another byte size, or once it set the variant pending again because its key holds bytes of
another size than its row records, with a token that path is never given again (the file name never carries the
query), and `width`/`height` are the planned dimensions, present in
every state, not only once the render is `done`. `crop` is the part of the original, after its EXIF
orientation, that the bytes of the last finished render at `path` show, `{ left, top, width, height }`
in pixels, or `null` for the whole image (an `inside` size), the centred cut of the size's ratio (up
to a pixel per edge), or a path without a finished render. Two `done` entries with the same aspect
ratio and an equal `crop` show the same picture, up to cuts that differ by a few pixels across the
smaller one since the ratio test compares rounded dimensions, so a `srcset` combines only such entries; anonymous
callers do not receive `state` by default. After a database restore, entries list the `crop` of the
restored rows until the item renders again, which `images.syncPublic` starts where the stored bytes
differ in size from their row; it gives such an entry its next `?v=` at once, which can be one
handed out after the backup. The ratio test and the moments when the listing and the
bytes differ are in [Which variants show the same picture](../packages/images-default/README.md#which-variants-show-the-same-picture).
`variants[]` never lists a size whose path has no
object at all yet (still `planned`, internal to `images-default`) — every listed path always answers.
`available` is `false` for an eligible image with at least one such size still unplaced, `true`
otherwise (including for a non-image, an SVG or a GIF, which have no variants at all). A broken
original image only produces `state: "error"` (then `"failed"` after `maxAttempts`) on the affected
variant, whose path keeps answering with the original meanwhile — upload and sync keep running
unaffected. A cron job (every 5 minutes) calls `images.resume` and automatically continues a
paused/failed/stuck sync job and finishes any item a crash left mid-way, even without a manual
`POST /admin/images/sync`.

They also return `variantCounts: { done, pending, error, failed }`, the effective sizes tallied by
state: a size with no row yet, a row not yet placed, or a `done` row whose spec is outdated or
whose render was cut with another crop than the item's stored framing gives the size (a re-crop
under way, also one another process has not placed yet), counts as `pending`; a row for a size nobody declares any more is ignored. `variantCounts` is all zero for
an item with no eligible variants (not an image, SVG, GIF), the same as an empty `variants[]`. It
lets a client tell "no variants apply" apart from "still generating" without polling `variants[]`
itself.

A size whose format changes keeps its old path answering with the original's bytes until the item itself
is deleted — nothing that ever linked the old path is left with a dangling link, even without a republish.
A prune is the exception: it deletes the public copy and the retired paths of the size, so those paths answer 404 and free their storage;
a copy a browser or CDN already cached keeps answering until its entry expires. A prune that fails partway
is finished by repeating the same request.
Paths retired by a format change of a size that has no variant row left go with a prune of that size name.

A render that hangs is given up on after `renderTimeoutMs` (default 30000) and counts as a normal
failed attempt (`render timed out after <n>ms`); the render itself cannot be aborted, so it is left
to finish in the background and whatever it produces is dropped. A process that ends during a render
(a crash, a kill, a platform stop before the render finished) counts as an attempt too: a render counts
its attempt before it starts, and a variant whose attempts are used up then becomes `failed` with the error
`no attempts left; the last render did not finish`. An orderly shutdown waits for the render in flight and costs
nothing extra. After `maxAttempts` failures the
variant is `failed` and no longer retried — `POST /admin/images/retry-failed` is the way back. An original
with more pixels than `limitInputPixels` (default 52000000) is not decoded: its variants are `failed` with
`cannot decode`.
There is deliberately no cancel for a running sync job: it holds nothing, writes one idempotent
variant at a time and stops at the end of the library; shutdown pauses it at its cursor.

Embedded hosts (without HTTP) register sizes at boot directly via the pipeline API:
`kestrel.run("registerImageSizesBoot", { trigger: { kind: "event", name: "boot" }, payload: { sizes } })`
— the pipeline `registerImageSizesBoot` consists only of `images.register` and has no HTTP trigger,
so it's reachable only via `kestrel.run`.

### Focus and crop

`GET /media/:id` and `GET /media` also return `focus`, a rectangle `{ x, y, w, h }` normalised to
0..1 on the image as displayed (after its EXIF orientation), or `null`; anonymous callers read it
too, so a page can set `object-position` from its centre. A signed-in caller also gets
`framing: { focus, crops, width, height, ratios: [{ key, sizes, manual, fits, crop }] }`: the manual
crops keyed by reduced aspect ratio (`"16:9"`), the original's width and height after its EXIF
orientation, which the rectangles and pixel cuts refer to (`null` until the item is planned), and per ratio of the `cover` sizes the names of its sizes, whether
a manual crop is set, whether the focus lies within the cut, and the cut in pixels
(`{ left, top, width, height }`, `null` for the centre, up to a pixel per edge).

`PUT /media/:id/framing` with `{ focus?, crops? }` replaces both; a field left out is empty, so `{}`
removes the framing. Only `cover` sizes are cut by it, from the manual crop of their ratio, else
around the focus, else from the centre; the example's default sizes are all `inside`, so with them a
framing changes no variant. A size whose cut changes renders again at the same path: until then its
path keeps answering with the old variant, afterwards `variants[].path` ends in `?v=<token>` and the
pages showing the item are marked for a re-render. A changed focus marks them at once, also when no
variant renders again. While another picture renders, the request does not wait: it stores the crop and answers the
changed variants with `state: "pending"` and the counts in `variantCounts`, and they render in the background; read
`GET /media/:id` until none is pending. The token counts the variant's renders, so a crop set back, or a framing
reset to the centre, gets a new URL, not an earlier one. Ratio keys are exact, so a size of `1000x562`
gets a crop of its own, not the one of `"16:9"`. The `images-default` README, "Focus and crop", has
the rules, and `@michaelthielemann/kestrel-images-default/framing` computes the same cuts in the
browser.

## Static delivery (the second traffic light)

When a page is created or changed, `delivery-static` renders every language whose own `status` is
`published` through the site's renderer (`renderer@2`, a module the site brings) and stores the result in the blob store: `site/<slug>/index.html` (primary
language), `site/en/<slug>/index.html`, home page (`slug = home`) → `site/index.html` and
`site/en/index.html` respectively. Assets delivered by the renderer (`_assets/…`) land under
`site/_assets/…`. Languages that are no longer published are removed.

| Method | Path | Response |
|---|---|---|
| GET | `/admin/publish-status` | the state of the delivery in numbers over every type: `{ stale, failed, rendering, unknown, oldestStaleAt, abandoned, exports, undelivered, orphans, withheld, failures, removals }`; it names no entry (`pages.manage`) |
| GET | `/admin/publish-status/pages` | `{ failures: { total, outputs: [{ type, docId, locale, path, failedPath, failedAsset, what: render \| removal, error, reason, since, attemptsLeft }] }, withheld: { redirected, gone, outputs } }` – the pages whose render failed or whose file is still online, the 20 newest, and the redirected and gone ones, the first 20 of each; a project adds one such route per type (`pages.manage`) |
| GET | `/admin/publish-status/pages/:id` | `[{ locale, state: live \| error \| draft \| withheld, path, error, reason, failedPath, failedAsset, withheld, publishedAt, updatedAt, sourceUpdatedAt, stale, staleSince, staleFailed, staleError, staleReason, dependencies }]` (`pages.manage`) |
| POST | `/admin/publish-all/pages` | `{ documents, live, errors, withheld, redirects: { rules, skipped, skippedRules } }` – re-render everything, and afterwards also rewrite `redirects.json` and ask for an export of `sitemap.xml`, `robots.txt` and `llms.txt` (the pipeline chains `delivery.deliveredPaths`, `redirects.export` and `delivery.requestIndexes` onto `delivery.publishAll:pages`) (`pages.manage`) |

`sourceUpdatedAt` is the `updatedAt` of the document version behind the entry, or `null` when unknown; how a client
waits for the render of its own save is described in the
[`delivery-static` README](../packages/delivery-static/README.md).

`state`: `live` = delivered, `draft` = not published in that language, `error` = rendering or saving
failed (`error` names the cause; the last `live` output stays in place). A failed render also marks
the page for a re-render (`stale: true`, the cause in `staleError`), which runs after `backoffSeconds`,
up to `maxAttempts` times; a page without a public path (`error: "no public path"`, `reason: "no-path"`) and one with a value too large to look for what the site no longer declares (`reason: "value-too-large"`) are not marked.
`reason` and `staleReason` say as one word why `error` and `staleError` came about, such as `storage-full` or
`render-timeout`, as `reason` does in the list of a type and in each of `exports`; the field is left out when the cause is
not known. The words are listed in the `delivery-static` README, "Reasons".
A page that was taken offline but whose file the blob store did not delete is `error` too, with the address that is
still online in `path`; a page that moved stays `live` with `error` set while a file at its earlier address remains. Both
are `stale` and the deletion is repeated (see the `delivery-static` README, "A file the blob store does not delete").
`withheld` = the site does not show the address as a page; `withheld` then holds `{ reason: "redirected",
target, filesKept }` or `{ reason: "gone", filesKept }`, otherwise `null` (see the `delivery-static` README,
"Withheld addresses").

A page is also re-rendered when something it shows changes, without being saved itself: each render
records what it read (with `renderer-plain`, the paths of the pages it links to; with a renderer that
reads through this instance, also the settings, the documents and media it shows), and
`pageDependents`, `settingsDependents` and `mediaDependents` mark the published pages that read what
changed. The example's background loop renders them after the response; `stale` says a page waits
for that, `staleFailed`/`staleError` that it failed `maxAttempts` times, `dependencies` how much its
last render recorded (`null`: unknown, re-rendered on every change). `resumeStalePages` (every five
minutes) picks up whatever a stopped process left marked. See the `delivery-static` README,
"Dependent outputs", for the queue wiring. The example instance uses
`renderer-plain` (an HTML skeleton) and the filesystem blob store (`data/blobs/site/`); in
production: the site's own renderer + `blobstore-s3`.

`delivery-static` no longer knows about media: it stores rendered output byte for byte, and never
reads `media_items` or `images_variants`. A page reaches a medium through the `path` the media API
already returned as data — the same URL on the export as on the live backend — so there is nothing
for `delivery-static` to rewrite, and no spelling (`&#x2F;`, a client-recomputed URL, …) can escape a
rewrite that no longer happens. `media-default` and `images-default` keep the export in sync
themselves: set `publicCopy` on both (see [Media](#media) and [Image variants](#image-variants)) to
`{ prefix: "site/" }` matching `delivery-static`'s own `prefix`, so every file anonymous visitors may
read lands under the same `site/` tree the pages do. `reservedPaths` (typically
`["/api", "/admin", "/media"]`) keeps `delivery-static` from ever writing a page or an asset under a
path the origin — or a media module's public copy — owns; a publish whose slug collides with a
reserved path fails with `state: "error"` instead of writing the file. Kestrel itself does not
reject the save for a colliding slug; a consumer that wants the collision rejected earlier validates
it itself before the document reaches `content.create`/`content.update`.

### sitemap.xml, robots.txt, llms.txt and llms-full.txt

`delivery-static` writes four files next to `redirects.json` in the blob store (`site/sitemap.xml`,
`site/robots.txt`, `site/llms.txt`, `site/llms-full.txt`); nginx serves them statically. An origin without
nginx in front answers them with the same bytes and content type through `delivery.readIndexFile:<file>` (see
the delivery-static README, "Index files"); that step only reads, so it never starts an export. No editor
request writes them: after a page save, a page delete, a settings change and `publishAllPages`,
`delivery.requestIndexes` asks for an export, which in the example instance the background loop runs
about a second later, before its next batch of re-renders. `delivery.resumeStale` asks again when the
index files are behind (a failed, cut-off or missing export, a page or a request the last export did not
see, another configuration, or a file another process wrote late), so a lost or failed export is repaired
by the next recovery pass; a pass with nothing to do starts no export. A failed export is logged and
retried and never fails a save; its outcome (`at`, `entries`, `error`, `skipped`) is part of
`delivery.readStaleStatus` as `exports`. `PUT /redirects` and `POST /admin/publish-all/pages`
answer with 503 if `redirects.json` could not be written.

The source is every row of the publish traffic light that serves a file — `live`, or `error` with a
path, since a failed render keeps its previous output online (except that a failed blob write can leave earlier formats of the page already replaced, and that a file a late render of another page had replaced is removed, which leaves the row without a path) — for every type configured under
`types`: drafts are absent, and a language only appears once it is itself published. For each row,
the document is read with the values of its own language; with `fallback: true` an empty `seo`/title field is filled from
the default language while that is itself published, as in the pages.
`seo.noindex === true` excludes the page from `sitemap.xml`, both llms files and the search index (see below), so it is
not found by the site's own search either.

**These files name or contain every delivered page.** Kestrel knows no access rules per page, so a folder that only the
web server protects, with a password for example, is listed in `sitemap.xml` and `llms.txt` with its addresses, titles
and descriptions, and its full text is in `llms-full.txt` and the search index. Put every such folder into
`unlistedPaths` of `delivery-static`, for example `["/intern", "/en/staff"]`: its pages are delivered as before, and none
of these files lists them. An entry covers the path as it is served and everything below it by whole segments, a
language prefix included; one that matches no delivered page logs a warning. A changed list takes effect after the next
start without a save: about a second later when the boot pipeline runs `delivery.requestIndexes` or with
`dependencies.render: "background"`, and with `"events"` and only the `delivery.resumeStale` cron at its next run, up to
five minutes later. With `"events"` and neither of the two it waits for the next save, and boot warns.

A new site has neither `sitemap.xml` nor `llms.txt` until a page is rendered. With a new database over the same store,
`sitemap.xml`, `llms.txt` and the search index files keep each published page whose old file is still online until it is
rendered again or its render has failed `dependencies.maxAttempts` times, and lose a page that is withdrawn.
`llms-full.txt` lists rendered pages only and is removed while there is none.

`sitemap.xml`: one `<url>` per page with the absolute `<loc>` (`siteUrl` plus the path, `/` for the
home page and no trailing slash otherwise), `<lastmod>` from the document's `updatedAt` when the page
is `live`, and `hreflang` alternates plus `x-default` for a page published in several languages.
While no page is listed (every page `noindex`, or nothing published), `sitemap.xml` is removed and
`robots.txt` has no `Sitemap:` line. With `sitemap: false` or without `siteUrl` no sitemap is
written, and a `site/sitemap.xml` an earlier export wrote is removed; one the site placed itself is
left alone.

`robots.txt`: `User-agent: *`, then `Allow: /` or `Disallow: /` from `robots.policy` (without it:
`allow` when `NODE_ENV` is `production`, otherwise `disallow`, with a warning at boot), then the
lines of `robots.extra`, then a `Sitemap:` line when a sitemap is written. `robots: false` leaves
`site/robots.txt` alone. Crawlers only read the file at the root of the host, so a `siteUrl` with a
base path logs a warning at boot.

`llms.txt`: `# <settings.title>` (default language; empty → the host from `siteUrl`, otherwise
`Website`), a blockquote `> <settings.description>` (only if set), then a
`## <headings[type] ?? type>` section per type with
`- [<seo.title || title>](<siteUrl><path>): <seo.description>` per page, sorted by URL. Without
`siteUrl`, only paths appear in the file.

`llms-full.txt` only with `llms.full: true` (opt-in — this file bundles the entire site into one
document and reads every rendered page): per page `### <Title>`, `Source: <URL>`, the description,
then the stored HTML (`site/<path>/index.html`, which is why `full` requires the `html` format)
restricted to its `<main>` elements and converted to Markdown (headings pushed three
levels deeper, root-relative links and images made absolute with the origin of `siteUrl`, `#`
anchors lose their link, `script`/`style`/`nav` chrome outside `<main>` is absent; without a
`<main>`, the whole `<body>`, logged). It is exported after the re-renders, since it reads their
HTML. If `full` is off, an `llms-full.txt` an earlier export wrote is deleted, and one the site
placed itself is left alone. If the HTML for a page is missing,
the page is included without a body and logged.

Config (`delivery-static`, everything optional):
```ts
siteUrl: "https://example.org",       // absolute base, a base path is kept; without it: paths, no sitemap
unlistedPaths: ["/intern"],           // left out of all files below, for folders only the web server protects
sitemap: true,                        // false: no sitemap.xml, and the one an earlier export wrote is removed
robots: { policy: "allow", extra: ["Disallow: /preview/"] }, // false: leave robots.txt alone
llms: {
  full: false,                        // write llms-full.txt
  settings: { type: "settings", titleField: "title", descriptionField: "description" },
  titleField: "title", seoField: "seo",
  headings: { pages: "Pages" },       // section heading per type, default = type name
}
```
Boot checks: `siteUrl` must be an absolute `http` or `https` URL without query or fragment; if
`settings.type` exists in the model, it must be a `single` type with `titleField` (if the type is
absent entirely, only the fallback heading is used); `full` requires `"html"` in `formats`. If
`seoField` or `descriptionField` is missing from the model, only the filter or the blockquote is
skipped, respectively.

### Search index: `/_search/<locale>.json`

With `search: { enabled: true }` (off by default, on in the example) `delivery-static` writes one JSON file per language
next to the pages, `site/_search/de.json` and `site/_search/en.json` in the example, for a search that runs entirely in
the browser. nginx serves them statically; the example also answers them itself:

| Method | Path | Response |
|---|---|---|
| GET | `/_search/:file` | `<locale>.json` of a delivered language as `application/json; charset=utf-8`, public, with an `ETag` and `Cache-Control: no-cache`; 404 for any other name and before the first export |

```json
{ "version": 1, "locale": "de", "entries": [{ "url": "/leistungen", "title": "…", "description": "…", "headings": ["…"], "text": "…" }] }
```

`url` is the path from the root, `description` is absent when empty, and `headings` leaves out one that equals the
title. `text` is plain text from the `<main>` of the delivered page and may contain `<` or `&`: show it as text, never as
HTML. Ignore unknown fields, and treat a `version` other than `1` as no index.

The files list the same pages as `sitemap.xml` and the llms files. **`seo.noindex` therefore also takes a page out of the
site search**, not only out of search engines. A page that is unpublished, deleted, moved, redirected or set to
`noindex` leaves the files about a second after the save, before any waiting re-render; new and changed text follows
after the re-renders. `data-kestrel-search="off"` on an element keeps its text out, for blocks that repeat other pages;
on `<main>` it leaves the address, title and description of the page in the file. **A page that only the web server
protects, with a password for example, is in the file like any other** unless `unlistedPaths` names it (see below).
`search.maxTextChars` bounds the text per page and is worth setting above about 2,000 pages per language; a file above
`search.warnBytes` (4 MiB) logs a warning. The outcome of the last export is `exports.search` of
`delivery.readStaleStatus`. The sizes and the memory it takes are in the delivery-static README, "Search index".

### Collections as data: `/_data/<collection>/<locale>.json`

With a collection in `data.collections` (none by default, the published news in the example) `delivery-static` writes its
public entries as JSON next to the pages, `site/_data/news/de.json` and `site/_data/news/en.json` in the example, for a page
that shows, filters or searches them in the browser. nginx serves them statically; the example also answers them itself:

| Method | Path | Response |
|---|---|---|
| GET | `/_data/:collection/:file` | `<locale>.json`, and `<locale>.2.json` and up for a collection split by `itemsPerFile`, as `application/json; charset=utf-8`, public, with an `ETag` and `Cache-Control: no-cache`; built from the stored entries, so it never waits for an export; 404 for any other name |

```json
{ "version": 1, "collection": "news", "locale": "de", "total": 42, "files": 1, "revision": "9f2c4b0a77d1e358", "items": [{ "id": "…", "title": "…", "body": "…" }] }
```

`total` counts the entries over all `files`. `revision` is the same in every part of one export: when two parts differ in
it, start over once. An empty field is `null`, a date milliseconds, rich text sanitised HTML with resolved links. Ignore
unknown members, and treat a `version` other than `1` as no file.

```ts
data: {
  collections: {
    team: { liveWhen: { status: "published" }, fields: ["name", "role", "openingHours[].day", "department.name"], sort: ["name"] },
    departments: { liveWhen: {}, fields: ["name"] },
  },
}
```

**Everything under `/_data/` is public**, also a page's entries when only the web server protects the page, unless
`unlistedPaths` names its folder. A field is in the file only when `fields` names it, and boot stops for a field that does
not exist or must not be named. A withdrawn, trashed or deleted entry leaves the files about a second after the save, and
the pages that show it are rendered again. An entry with `seo.noindex` stays, as it stays in a public list; to hold one
back, give the collection a yes/no field and compare it in `liveWhen`. The outcome of the last export is `exports.data` of
`delivery.readStaleStatus`. Field types, sizes and the rules are in the delivery-static README, "Data files".

## Database replication (admin, permission `system.manage`)

The SQLite database is continuously replicated to the blob store (a snapshot per generation plus
WAL segments, cron every minute → data loss ≤ 60 s; snapshot daily, 48 h retention, all
configurable).

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/admin/replication/status` | – | `{ generation, lineage, shippedFrames, lastSyncAt, lastSnapshotAt, lastCheckpointAt, walBytes, segmentsSinceSnapshot, pendingRestore, newerGeneration, note, notes }` |
| GET | `/admin/replication/points` | – | `[{ generation, at, kind: snapshot \| wal, key }]` – restore points, chronological |
| POST | `/admin/replication/snapshot` | `{ expectedNewerGeneration? }` (a name or `null`) | `{ generation, bytes }` – a new generation immediately; with `expectedNewerGeneration`, 409 `NEWER_GENERATION` with `details: { generation, at, origin }` when the replica holds another newer generation than the named one, and nothing is written |
| POST | `/admin/replication/restore` | `{ generation?, at? }` (`at` in ms or ISO; omitted = latest) | `{ generation, at, file, restartRequired: true }` – rebuilds the DB at that point in time next to the live DB; **takes effect on the next start on the same disk** (the open DB can't be replaced while running); on an ephemeral disk such as Cloud Foundry the next start is a new instance that never sees the file, so the restore has no effect there; 404 if there's no snapshot before `at`; 403 `REAUTH_REQUIRED` when the session's password was last checked more than 300 seconds ago (see `POST /me/confirm-password`) |

UI suggestion: pick a point from `points` → `restore` → show a "restart required" notice;
`status.segmentsSinceSnapshot` counts the WAL segments the current generation has written or queued since its snapshot; a restore reads every one that reached the replica. `status.pendingRestore` shows that a restore is waiting. `status.newerGeneration` names the generation that a start on an empty disk restores now and would no longer restore after `POST /admin/replication/snapshot`, so ask before that request while it names one: `{ replicaChecked: true, listedAt, generation, at, origin }` with `origin` `other-process` or `placed-restore`, `{ replicaChecked: true, listedAt, generation: null }` when there is none, and `{ replicaChecked: false, reason }` with `listing-failed`, `listing-slow` or `local-start` when it is unknown; the listing behind it is at most a minute old. Send what it said as `expectedNewerGeneration` with the snapshot, the name or `null`, `null` also when it is unknown: the 409 then names a generation that came since or that the status could not see, and the client asks again with it. `reason` and `origin` can gain values. While `status.generation` is `null` there is no need to ask, since the first sync writes a snapshot over a newer generation anyway. `status.note` is `null` or the hint of the module's health, as English text: syncs
that have not succeeded for several intervals, a write-ahead log that cannot be written back, a snapshot the store does not take, a second process writing to the replica, a prepared restore or a lock
that could not be checked. `status.notes` lists the same hints one by one as `[{ code, text }]`, some with the facts of the text as further fields, empty when there is none, so a client can translate or rate a hint by its `code` instead of reading the text; `note` is the `text` values joined by `; `. The codes are `restore-prepared` (a restore waits for a restart on this disk), `restore-rejected` (the prepared restore failed its check at the start and was set aside; the note goes away with the next start), `restore-applied` (a restore `backup-blobstore` had prepared was applied by this module; a database that was there is kept; until the next start), `restore-superseded` (a restore of `backup-blobstore` was not applied, because one of `replication-sqlite` was prepared too; its file is kept; until the next start), `replica-unused` (the missing database was filled from the backup although the replica holds data, because `backup-blobstore` is set up first; until the next start), `empty-start` (the replica held no snapshot at start and the database started empty: expected on a first start, a wrong blobstore or prefix on any other), `sync-behind` (no sync has succeeded for several sync intervals), `write-back-failed` (the write-ahead log cannot be written back into the database file, for example on a full disk: syncs still ship every change, the log grows and snapshots pause; with the fields `since`, `reason`, a reason of `docs/contracts.md` § Storage reasons, `walBytes` and `shippedUntil`, the time up to which the replica holds every change or `null`), `snapshot-failed` (the store did not take the last snapshot, which is tried again at growing intervals of up to an hour: syncs still ship every change but fail; with the fields `since`, `reason` as above, `attempts`, `nextAttemptAt` and `shippedUntil`; `POST /admin/replication/snapshot` tries at once; a restart does not help, since a new process ships nothing before its first snapshot is stored), `other-writer` (another process writes into the same replica), `restore-elsewhere` (another process writes into the same replica, and a listing showed `origin.json`, which marks a placed restore, in a generation newer than the one this process had then; either process can be the one that is to go on, so ask which one is wanted before you offer to stop one or to take a snapshot), `database-size` (the database file is larger than `databaseSizeNoteBytes`), `local-start` (the process is a local start on a copy of the data, which neither restores nor replicates the database; on the deployed app `KESTREL_LOCAL_START` is set by mistake), `lock-check-failed` (the instance lock could not be checked), `lock-lost` (the instance lock is lost), `wal-lost` (the database file, its `-wal` or its `-shm` was removed or replaced under the process, which then refuses writes and ships what the replica lacks), `earlier-loss` (an earlier process lost files of the database and did not write its log back) and `files-check-failed` (those files could not be checked); the health is not ok with `lock-lost` and `wal-lost`. The module exports them as `REPLICATION_NOTE_CODES`; the fields per code are listed below. Show the notes to the operator, because changes since the last successful sync are lost
if the disk is lost. On a host with an ephemeral disk, offer no restore
here and point to `kestrel restore --backup <id>` of `kestrel-ops` instead (see `docs/operations.md`).

These codes carry the facts of their text as fields, so a client needs nothing out of the text. Every field is there
whenever its row says so, times are in ms, and the other codes have `code` and `text` only:

| Code | Fields |
|---|---|
| `restore-prepared`, `deferred: false` | prepared in this process: `preparedBy` (`replication`), `preparedFile`, `markerFile`, `generation`, `restoreTo` |
| `restore-prepared`, `deferred: true` | the start put it off because something else had the database open: `preparedBy`, `preparedFile`, `markerFile` |
| `restore-applied`, `replacedDatabase: true` | `file`, `previousFile` (where the replaced database is kept) |
| `restore-applied`, `replacedDatabase: false` | there was no database before: `file` |
| `restore-superseded` | `setAsideFile` |
| `restore-rejected` | `preparedBy` (`replication` or `backup`), `setAsideFile` |
| `replica-unused`, `replicaChecked: true` | `dataAt` (the time of the backup, or `null` where the store does not record it), `generation` (the newest one of the replica), `keptUntil` (the retention keeps it at least that long) |
| `replica-unused`, `replicaChecked: false` | the replica could not be listed: `dataAt` |
| `superseded-generation` | `generation` (the one the start restored), `supersededGeneration` (the one of another process that its process had written a snapshot over), `sealedAt` (when that process ended, or `null`), `keptUntil` (or `null` when the replica no longer holds it) |
| `write-back-failed` | `since`, `reason`, `failing` (`false` once writing works again and only a reader holds a part of the log), `walBytes`, `shippedUntil` (or `null`) |
| `snapshot-failed` | `since` (the first failed attempt), `reason`, `attempts`, `nextAttemptAt` (the first sync after it tries again), `shippedUntil` (or `null`) |

The files are paths on the server's disk. Leave them out for a reader who has no access to it.

## Content migrations (admin, permission `migrations.manage`)

When a consumer renames or nests a field or a block, existing documents still carry the old shape.
A migration `{ id, collection, up(document, locale) }` from the consumer's `migrations/` folder is
applied exactly once — per document and per language that holds a value or was saved, the result is
checked against the model and the JSON Schema, and the ledger entry is written only after success.
At boot: `mode: "apply"` applies whatever is pending (dev), `"check"` refuses to start on a database with documents and lists
what's pending (production; a deploy deliberately sets `apply`), `"off"` applies nothing, warns, and
leaves every delete a reference can forbid refused until the migration is applied; the routes
work in every mode. No `<type>.updated` event fires per document, but `migrations.applied` fires
once after a run (`{ migrations: [id], documents }`), and again by the next run or start, in every mode, when a process ended before it
was raised; a local start raises nothing and leaves it to the next start of the app. There is no `down` — the way back is a restore:
`kestrel restore --backup <id>`, or on a persistent disk a point-in-time restore from the replica.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/admin/migrations` | – | `{ applied: [{ id, appliedAt, documents, durationMs }], pending: [{ id, collection }] }` – ledger in chronological order, pending in config order |
| POST | `/admin/migrations/apply` | `{ dry?: true }` | applies pending migrations, or previews with `dry`, see below |

**POST `/admin/migrations/apply`** — body `{ dry?: true }`. `dry` belongs in the body: `?dry=true` in the
query answers `400 VALIDATION` instead of applying the migrations.

- Without `dry`: `{ applied: [LedgerEntry] }` (empty array if nothing was pending).
- With `dry: true`: `{ dry: true, changes: [{ id, documents }] }` — counts affected documents,
  including validation, but writes nothing.
- `409 CONFLICT` (`migrations: apply is running`) if a run is already in progress.
- `500 MIGRATION_FAILED` (`migrations: "<id>" failed on <collection>/<docId> locale <l>: <cause>`,
  with `details: { migration, document, locale?, problems? }`) on failure — documents already
  migrated stay migrated, and the ledger is unchanged.

For the UI: show the 500's error message verbatim (it names the migration, document and language);
offer "dry run" before "apply".

## Insights (admin, permission `insights.read`)

One view of the running instance for the admin's system page: what is wired (static), how it
runs and what it uses (live). The routes need a login and `insights.read` (401 anonymous, 403 without the
permission; the example's `admin` role has `*`, `editor` does not). The manifest carries the
*effective* value of every config variable (`value`), so an admin UI can list what every module is
actually configured with — which is why the routes stay behind `insights.read` and why a secret
never leaves the process: a redacted variable answers `value: null, redacted: true`. The live
numbers are per process and start at zero on every boot — behind two instances each answers for
itself. `recentFailures` merges two ring buffers of the last runs that ended with a status of 400 or
above, newest first: one for server-side failures (status 500 and above, and every run that is not
HTTP-triggered) and one for the rest. Each ring holds 50 by default (`recentFailures` in the module's
config, `0` turns both off), so the list has up to twice that many entries.
`requestId` is the `X-Request-Id` of the request the run goes back to, also for a run an event of that request
started, and `reason` the `details.reason` of the failure; neither names who sent the request, and what to do about
the cause stands in the server log only.
`message` is the same text the failing run returned to its caller, truncated at 500 characters;
an unexpected throw shows only `"<pipeline>/<step>: unexpected <ErrorName>"`, and a stack never
leaves the log. `warnings` carries the non-fatal conditions boot found (`BootWarning`, e.g. an
event trigger whose event no pipeline emits): `{ code, message, hint?, ...context }`. `message` says what is wrong
and why, `hint` what to do about it; a warning without a certain fix has none, so a client shows it only when it is
there. Every context field is a string, except `note: true` of a condition that is worth knowing and no fault, and `stopsDeploy: true` of a warning that is safe to start with but not to
deploy over production data; a client must render a `code` it does not recognize generically. A boot warning never
influences readiness or `health()`. A `host-warning` is one the host passed to `boot()` as `BootInput.warnings`; it
names its `check` and, where it concerns one, the `pipeline`. A `module-warning` additionally names the `module` and its `check`;
`revisions/default`, `references/default` and `links/default` report `write-without-revision`,
`write-without-reference-index` and `write-without-link-index` with the `pipeline` that changes documents of a type
they keep without their step for it, `references/default` `media-change-without-reference-recheck` with one that trashes,
restores or deletes files without `references.recheck`, and `write-without-reference-check` with one that saves a type
with a `ref` field without checking it, and `reference-index-outside-atomic-group` with one that changes a document and
the reference index in no common atomic group (see [Companions of a Content Write](pipelines.md#companions-of-a-content-write)).

`groups` lists the atomic groups of the pipelines: `group` is the ordinal inside the pipeline, `rollbacks` counts the
groups a failed step rolled back, `failed` those the store failed, by what it failed at, `hold…Ms` is how long a group
held the store with its commit or rollback, and `waitMaxMs` the longest wait for it. `maxMs` and `holdMaxMs` are the
longest since the start, where the percentiles cover the newest 1000.

`/admin/insights/load` answers the memory, CPU and event loop of the process: `recent` has one sample a minute for the
last hour, `sinceStart` the whole time since the start in at most 360 samples, both oldest first and empty in the first
minute. A minute that could not be measured is missing: the time since the `at` of the sample before is then
longer than `ms`. In `recent` that gap lies before the sample, which began at `at - ms`. In `sinceStart` a merged sample
may hold it anywhere between the two `at`; only its length is known, so a chart marks that whole stretch as incomplete.
A share is a part of the sample's length `ms`; `cpuShare` can be over 1 with several threads. `timedOutCalls`
counts the calls outside an atomic group that gave up waiting for the store in that time, `abortedGroups` the atomic groups
that did not begin or were aborted at the time limit; a merged sample adds them up. `waits` says how long
the calls outside an atomic group waited for the store, with `count` for all of them, and `groupShareOver50` counts the
minutes in which atomic groups held it for more than half of the time. The answer has up to 420 samples, so a client asks for it once a minute, not with every `stats`.

| Method | Path | Response |
|---|---|---|
| GET | `/admin/insights/manifest` | `{ generatedAt, core: { version }, contracts: ["persistence@2", …], modules: [Module], steps: [Step], pipelines: [Pipeline], triggers: { http: [{ method, path, pipeline }], events: [{ event, pipeline }], crons: [{ expression, pipeline, timezone? }] }, warnings: [BootWarning] }` — computed once at boot, `generatedAt` is the response time; `timezone` is absent without `cron.timezone`: the expression is read in the time zone of the process |
| GET | `/admin/insights/stats` | `{ generatedAt, process: { pid, startedAt, uptimeMs }, runs: { active, total, failed, errors }, pipelines: [{ name, count, failed, errors, p50Ms, p95Ms, maxMs, lastAt }], steps: [{ pipeline, step, count, failed, errors, p50Ms, p95Ms, maxMs }], events: [{ name, count, lastAt }], groups: [{ pipeline, group, count, rollbacks, failed: { begin, commit, rollback, timeout }, holdP50Ms, holdP95Ms, holdMaxMs, waitMaxMs }], recentFailures: [{ at, runId, requestId?, pipeline, trigger: { kind, name }, status, ms, code?, reason?, step?, message? }] }` |
| GET | `/admin/insights/load` | `{ limitBytes: number \| null, peakRssBytes, waits: { count, over10Ms, timedOut, totalMs, maxMs }, groupShareOver50, recent: [Sample], sinceStart: [Sample] }`, `Sample` being `{ at, ms, rssBytes, heapUsedBytes, externalBytes, cpuShare, loopShare, loopDelayP99Ms, loopDelayMaxMs, groupShare, busyShare, timedOutCalls, abortedGroups }` |

`Module`: `{ name: "authn/multi", use: "@michaelthielemann/kestrel-authn-multi", version: string | null (null when the package cannot be resolved from the boot root, and for path entries), provides, requires, optional: ["<contract>@<major>"], config: { schema: JsonSchema, variables: [{ path: "bootstrap.passwordHash", type, required, default?, secret, set, status, source?, value, redacted }] }, steps: ["authn.login", …], eventHook: boolean, emits: ["migrations.applied"] (events the module emits from a contract method, its static `emits` followed by the names its `emitsFromConfig` computed from the parsed config, `[]` for most modules) }`.
`type` is one of `string number integer boolean array object record enum union literal function unknown`. `required` is true only when neither the variable nor any of its ancestors is optional or
defaulted — `bootstrap.username` inside an optional `bootstrap` is *not* required, because leaving
`bootstrap` out is legal. `set` says whether the raw config carries the path itself; `status` is the
three-state version of it: `set` (same as `set: true`), `default` (the path is absent and the value
comes from the variable's own `.default()` or `.prefault()` or from an ancestor's — `default` then holds the effective
value, e.g. `archive.folder` → `"old_posts"` when `archive` is left out entirely) or `missing` (no
value at all). A parent that *is* spelled out in the config hands its children no default: only their
own `.default()` still applies. A parent left out whose `.default()` applies passes its value on as
written, so below it only what that value carries is `default` and every other child is `missing`,
even one with a `.default()` of its own; a `.prefault()` is parsed, so its children's own defaults
apply too.

When the module entry carries `defaults` (see [configuration](configuration.md#host-supplied-defaults)),
a path those values carry and `config` does not is `status: "default"` with `source` set to
`defaults.from`, and `default` holds the host's value; it takes precedence over the schema's own
default. `source` is absent on every other variable, including a path `config` sets over a host
default — that one is `set`, and its `default` still shows the host's value.

`value` is the effective value — what the config sets, otherwise the default, `null` when the status
is `missing`. It is a JSON snapshot, not the live object: a function, a class instance or a Buffer
becomes a type label (`"[function]"`, `"[URL]"`, `"[Buffer 4096 bytes]"`), a `Date` its ISO string, a
string longer than 200 characters is cut with `…[+n chars]`, an array beyond 20 items and an object
beyond 20 keys gain a `…[+n items]` / `"…": "[+n keys]"` marker, and nesting deeper than five levels
or a cycle reads `"[object]"` / `"[circular]"`. Filesystem paths are shown as they are.

`redacted: true` means the value is withheld and `value` is `null` (a `default` is left out too).
A variable is redacted when any of the following is true:

- its schema marks it secret (`writeOnly: true`, `format: "password"`, `x-secret: true` — which a
  zod `.describe("secret")` produces, also when `.optional()`, `.default()` or `.nullable()` and a
  further `.describe()` wrap it; a `.describe()` on the same node replaces the mark, so call
  `.describe("secret")` last there),
- its key name looks like a credential (`password`, `secret`, `token`, `credential(s)`,
  `authorization`, `passphrase`, `salt`, `dsn`, a connection string, or `key`/`keys` combined with
  `api`, `access`, `private`, `signing`, … — a bare `key` on its own is treated as an object name
  and stays visible),
- its value is a URL containing `user:password@`, or
- an ancestor field is redacted.

The same check runs everywhere a config value is emitted: in `value`, in `default` and in the
`default` of the JSON Schema. Anything the schema marks secret reads `"[redacted]"`, and so does
anything under a credential-like key or a URL with credentials. That covers object fields,
record values, array and tuple elements, and every member of a union or an intersection: a field
counts as secret when any member marks it. A `transform`, `preprocess` or `pipe` changes the value
so it can no longer be matched against the schema: when anything inside such a wrapper is secret,
the whole value reads `"[redacted]"` and the JSON Schema marks it `writeOnly`. `refine` and
`superRefine` keep the value and are looked through. The rows below such a wrapper, including every row of a
`configSchema` that is itself transformed, report the value as configured plus the declared
defaults instead of the transformed output. The JSON Schema leaves out the `default` of a
credential-like key. Its `enum` and `const` stay, because they are written by the module author,
not taken from config. Numbers and booleans are never redacted by name alone, so `minPasswordLength` keeps
its value.

A record whose keys are names a consumer chooses, such as lane, role or content type names, carries
`.meta({ keys: "names" })`: `z.record(z.string(), z.array(z.string())).meta({ keys: "names" })`. Its own keys are
then not judged by name, so a lane called `auth` or a field called `signature` stays readable, and a config
problem under such a key keeps its message. Everything else still applies: a value the schema marks secret, a URL
with credentials and a credential-like key one level further down read `"[redacted]"`. The mark survives
`.default()`, `.optional()` and `.describe()` in either order and has no effect on anything but a record.

A config that fails validation aborts the boot with `invalid config: <path>: <problem>`. For a
secret path, a path under a credential-like key or a path through a union or intersection, the
problem is only the validation code (`invalid_value`, `custom`, …). An enum mismatch names
only the expected values. Any other message is shown as the check wrote it, with URLs that carry
credentials replaced by `"[redacted]"`; a message a module author writes should not repeat the
value it rejects.
`Step`: `{ name: "content.list", module: "content/default", factory: boolean, description: StepDescription }` — a factory step's description is evaluated with the placeholder argument `<arg>`; a `describe()` that throws for it stops the boot, so the field is never `null`.
`Pipeline`: `{ name, steps: [{ spec: "content.list:pages", name: "content.list", module, description: StepDescription }] }` with the real arguments. `StepDescription` is the module's `describe()` entry: `summary`, `reads`, `writes`, `input`/`output`/`query` (JSON Schema), `errors`, `security`, `multipart`, `binary`.
Stats: `failed` counts every run or step whose outcome is not ok — 4xx included, so a 401 on `/me` is a failed run; `errors` is the 5xx share of that (thrown steps, `INTERNAL`, `TRANSIENT`). `p50Ms`/`p95Ms` are nearest-rank percentiles over the last 1000 samples per key, `count`/`failed` are unbounded. `step` in `steps` is the spec as written in the pipeline (`authz.require:pages.read`). `events` counts event-triggered runs per event name — an event nobody listens to is invisible. `ratelimit` is always `[]` in this release (no ratelimit contract exists yet); the field stays so a client can render it later.

## Admin

| Method | Path | Response |
|---|---|---|
| GET | `/admin/content/model` | `{ locales, defaultLocale, types: { [name]: { kind, fields: { [field]: type \| { type, required?, unique?, localized?, options?, to? } }, completeWhen? } } }` – the parsed `content-default` config, every logged-in user (no permission beyond the session); the host builds its admin schema from it |
| POST | `/admin/media/export` | `{ written, skipped, missing, conflicts }` – copies every medium to `data/export/<folder>/<filename>` (a readable layout for external tools; matches the blob keys without their `media/` prefix; name collisions → `-2`, `-3`; unchanged files are skipped) (`media.manage`); afterwards also exports every finished image variant to `data/export/<folder>/<filename>.<size>.<ext>` and adds `variants: { written, skipped }` to the response — the media counters are unaffected |
| POST | `/admin/media/strip-stored` | optional `{ limit, after }` | `{ ids, unchanged, failed, counts, next }` – removes the EXIF, GPS, XMP and IPTC data from the stored JPEG, PNG, WebP and GIF originals that still carry it and rewrites their public copies (`media.manage`); `ids` are the items it changed and are announced as `media.updated`, `failed` is `[{ id, message }]` for an item it could not clean, `copyFailed` appears when a public copy could not be written; `limit` (1–500) bounds the items looked at and `next` is the `after` of the following request; 409 while `stripImageMetadata` is off |
| GET | `/admin/references/broken` | `[{ fromType, fromId, field, locale, toTarget, toId, via, broken, checkedAt }]` – `via` names the origin: `"field"` (a `ref` field) or `"body"` (an internal link in a `json` field) (`pages.manage`) |
| POST | `/admin/references/rebuild` | `{ documents, entries }` (`system.manage`) |
| GET | `/admin/references/to/pages/:id`, `/admin/references/to/media/:id` | `{ referrers: [{ type, fields, id, via, locales }], total, hidden, refusals }` – documents that reference the target (`pages.manage`, also for the media endpoint; for delete dialogs); `total` counts them, `hidden` those the caller may not read, and `total: 0` means that nothing uses it; `via: "field" \| "body"`, a document can reference via both origins and then appears twice; `locales` lists the locales under which the document references the target, sorted and unique, and is `[]` when any of its references sits in a field that is not localized (the use holds in every language), so also for a type without locales |
| GET | `/admin/references/to/pages?ids=a,b,c`, `/admin/references/to/media?ids=a,b,c` | `{ referrers, total, hidden, refusals }`, each a map by id – batch variant of the route above, max. 200 ids, comma-separated; missing or empty `ids`, or more than 200 → 400 (`pages.manage`) |
| GET | `/admin/links/broken` | `[{ url, fromType, fromId, field, locale, ok, status, error, checkedAt }]` – external links that failed the nightly check (`?type=pages` filters) (`pages.manage`) |
| POST | `/admin/links/rebuild` | `{ documents, entries }` (`system.manage`) |

### Deleting what is used

`DELETE /pages/:id`, `DELETE /media/:id` and `DELETE /media/folders/*path` refuse with 409 while documents refer to what they
delete: `details: { reason: "referenced", consent: "breakReferences", total, hidden, referrers }`. The same request with
`?breakReferences=<total>` deletes it. With more referring documents than that number the answer is 409 again; a value that is no
whole number is 400. Afterwards links to it are served as text, pictures and `ref` fields come out empty, the stored content
is unchanged, and `GET /admin/references/broken` lists the places at once. A document that refers to something deleted can be
saved as before; only a new reference to something missing in a `ref` field is refused.

After an update that changes the content model, the reference index can still be built while the server answers, and
`POST /admin/references/rebuild` builds it on request. From then until it is complete,
`/admin/references/broken`, `/admin/references/to/…` and every delete a reference can forbid answer 503 (`TRANSIENT`) with
`Retry-After` and `details: { reason: "reference-index-building", done, total, retryAfterSeconds }`, in entries of the content model, plus `failed: true` after a failed
attempt. Where several processes work on one database, `cause` says what another one did (`other-process`, `stopped-halfway`,
`other-configuration` or `entries-outdated`), and `done` and `total` are 0. A client shows that the index is being built and how far it is, never that nothing refers to the item. While a content migration
is not applied, they answer 503 with `retryable: false`, without `Retry-After` and with
`details: { reason: "reference-index-migration-pending", migrations: ["<id>"] }`: a client names the migration and does not try again by itself.

After a change of the routes the new paths are computed while the server answers. Until they are complete, every save and
delete of a routed entry and every change of the mounts answers 503 (`TRANSIENT`) with `Retry-After` and
`details: { reason: "site-paths-building", done, total, retryAfterSeconds }`, in entries of the content model, plus `failed: true` after a
failed attempt; `done` and `total` are missing while another process computes them. Nothing of the refused call is stored. A client
shows that the paths are being computed and how far they are, keeps the input and sends it again.

A server that runs with other routes than the one that stored the paths, as the earlier release during an update without a stop,
answers the same calls with 503 (`TRANSIENT`), `Retry-After: 60` and `details: { reason: "site-routes-differ", retryAfterSeconds: 60 }`. An entry without
an address in any language is saved and deleted as usual. A client says that the address cannot be saved before the
update is finished or this server is restarted, and keeps the input; the same call succeeds then.

### Event queue

The example instance runs `events-direct` for inline delivery, so it wires no queue routes. A
deployment that swaps in `events-queue` (next to `events-inmemory`, never in place of it) gets
six admin steps to put behind triggers of its own; the paths below are a suggestion, the step
names and response shapes are not.

| Suggested route | Step | Response |
|---|---|---|
| GET `/admin/events/status` | `events.readQueueStatus` | `{ pending, running, dead, done24h, oldestPendingAt, worker: { running, lastTickAt, blocked }, lanes: { [lane]: { pending, running, oldestPendingAt, blocked } } }` – queue counters and the worker of this process; `blocked` is `{ id, event, pipeline, startedAt }` of a run of this process past `runTimeoutSeconds`, or `null` |
| GET `/admin/events/dead` | `events.listDead` | `{ items: [{ id, name, pipeline, attempts, error, reason, failure?, createdAt, availableAt, runId, requestId? }] }` – most recently failed first; `reason` is `abandoned`, `crashed` or `failed`; `failure` is `{ runId?, step?, code?, reason? }` of the run that failed last, to look up in the log, or without a `runId` why no run answered (`reason` `run-threw` or `pipeline-unknown`); `runId` and `requestId` are where the event came from (`?limit`, max 500) |
| POST `/admin/events/retry` | `events.retryDead:all` | `{ retried, skipped }` – requeues every dead-letter event with `attempts` reset; `skipped` counts the dead events left out because their abandoned run is still going |
| POST `/admin/events/dead/:id/retry` | `events.retryDead:one` | `{ retried: 1 }` – requeues one; 404 when there is no dead event with that id; 409 `RUN_ALIVE` while the abandoned run of that event is still going |
| GET `/admin/events/running` | `events.listRunning` | `{ items: [{ id, name, pipeline, lane, attempts, lockedAt, lockedBy, startedAt, createdAt, runId }] }` – the claimed rows of every process, oldest lock first (`?limit`, max 500); `startedAt` is `null` while the run has not started |
| POST `/admin/events/:id/abandon` | `events.abandon` | `{ abandoned: 1 }` – moves a pending or running event to the dead-letter state with the error `abandoned by an administrator`; 404 when there is no pending or running event with that id |

Every route in this table goes behind `authn.requireUser` and `authz.require:system.manage`: none of these steps checks a permission itself.

### Event delivery status

`events.readDeliveryStatus` is on both delivery modules, so a consumer wires one route regardless
of which one runs; `examples/minimal` puts it at `GET /admin/events/delivery`
(`system.manage`). It answers `{ dead, scope, since, lastDeadAt }`: the deliveries the module gave
up on. With `events-queue`, `scope` is `"store"` — the dead-letter count across every process, the
same number as `events.readQueueStatus.dead`, `since` is `null`. With `events-direct`, `scope` is
`"process"` — the failed deliveries of the process that answers, counted since it started at
`since`; another process of the same site has its own count, and a restart starts at 0. Neither
number reaches `health()`, `http.healthPath` or a host's readiness probe.

## Personal data

Page content belongs to the operator and is not personal data about the editor. What is personal is
the *reference*: who wrote something and who was logged in when.

| Where | What is stored | How it disappears |
|---|---|---|
| `authn_users` | username, scrypt password hash, roles, active, createdAt | `DELETE /users/:id` removes the row for good |
| `authn_sessions` | SHA-256 digest of the session token (the row id), user id, expiry | deleted with the user, on logout, on a role or password change, and by the hourly cleanup cron |
| `revisions_entries` | `author: { id, name }` per revision — the username as a snapshot of that moment | the `user.deleted` event moves every revision to `reassignTo` or anonymises it to `{ id: null, name: null }`; snapshots, count and order stay untouched |
| `workflow_history`, `workflow_schedules` | `actorId`/`actorName` and `scheduledById`/`scheduledByName` per transition, `byId`/`byName` per schedule — the username as a snapshot of that moment | the `user.deleted` event replaces them by `reassignTo` or anonymises them to `{ id: null, name: null }`; comments, states and times stay; pending schedules of the deleted account still run |
| `audit_entries` | `identityId` (who acted), the client address `ip` and route params (which may carry a user id) per login and logout; the ids of the objects an event is about, the roles of an event emitted `?with=result`; the attempted username of a failed sign-in | the same event anonymises them — `identityId` becomes `null`, params naming that user are dropped, their id leaves the list of ids, and so is the username of a sign-in attempt that names the deleted user's login name; event, time and `ip` remain until `audit.prune` deletes everything older than `retentionDays` (default 90, 365 in this instance) via the nightly cron |
| `mfa_factors` (`mfa-totp`) | `userId`, the sealed TOTP secret, the digests of the recovery codes | a pipeline on `user.deleted` that runs `mfa.forget` removes the row |
| `authn_recoveries` (`authn-multi`), `mfa_recoveries` (`mfa-totp`) | per applied `recovery` a digest of name and hash and the time; the account's `userId` only while its event is not sent yet | the id is cleared when the event is sent. Deleting the user clears a pending one in `authn_recoveries` at once; one in `mfa_recoveries`, or of an account removed otherwise, is cleared at the next start, and nothing is sent for it. While the accounts cannot be read, the event stays pending. `restore --to local --scrub-accounts` clears the id in both |
| `inbox_messages` (`inbox-default`) | per message the recipient's `userId`, the type, the time and whether it was read; for `workflow.missed` also the entry the person planned: its collection, id and locale, the transition, the planned time and the reason | the person removes it or it is the oldest beyond `maxPerUser`, which leaves the id of the event and the expiry and nothing about the person until `inbox.prune` deletes them at the expiry; `retentionDays` (30 by default) hides it and `inbox.prune` deletes it; or the `user.deleted` event deletes every message of the account |
| `bulk_jobs`, `bulk_entries` (`bulk-default`) | per job the `userId` of the account that started it, the action, the collection, the values the action was given (which may hold a comment), its state, when it started, last moved on and ended, and whether `bulk.finished` is still to be raised; per entry its id, the version it was selected in and its result, for one restored from the trash also its document, the translations left and the places of the texts the restore corrected, for another one the places of the values the job corrected, no title and no time | the person removes it, `bulk.advance` deletes it `retentionDays` (7 by default) after its end, or the `user.deleted` event deletes every job of the account once a pipeline runs `bulk.removeUser` |
| `events_queue` (`events-queue`) | the whole event envelope as `payload` once an event has a subscriber; every envelope carries `identity` (`{ id, claims: { username, roles } }`) and `ip` | `events.purgeDone`, once a cron pipeline runs it, deletes delivered rows after `retentionDays` (7 by default); a dead letter stays until it is delivered again |
| Replica generations (`replication-sqlite`) | copies of the whole database, password hashes and second factors included | a generation goes after `retentionSeconds` (48 hours by default); the newest is always kept |
| Backups (`kestrel-ops`) | the whole database, password hashes and second factors included | `backup prune` keeps the newest backups per kind (`retention`, optionally `maxAgeDays`), see `packages/ops/README.md`, "Retention and prune"; a deleted account lives on in every backup taken before |
| Log lines | run id, pipeline, step, duration, status; on an `http` line also the full client address `ip` and the `path`, which can name a user (`/users/:id`); on an `audit` line (`audit-persistence`) the event, its time, `identityId`, `ip` and the entry's params, which may carry a user id, never the attempted username | Kestrel writes them to the process output and keeps no copy; whoever collects that output decides how long they stay. Neither the anonymisation on `user.deleted` nor `retentionDays` reaches a line already written |

Page documents, media items, the reference and link indexes, delivery status and revision
*snapshots* hold no user id. A session token and a password hash appear in no event payload; the
replica generations and backups above are where they are stored outside the live tables.

Whoever holds `audit.read` (in this instance the admin role, through `*`) reads every audit entry through
`GET /admin/audit`, with its client address `ip` and, while `recordAttemptedUsername` is on (the default), the
username typed into a failed sign-in. An entry whose `identityId` is `cli` comes from `kestrel user` on the server
itself; `GET /admin/audit?identityId=cli` lists these. One with `recovery` comes from the `recovery` option of
`authn-multi` or `mfa-totp`, applied at a start.

**Access requests.** A copy of the data is `kestrel restore --to local <dir> --backup <id>` (with
`kestrel-ops`; without it, read the SQLite file directly). The rows of one person are in `authn_users`
(`id`, `username`), `audit_entries.identityId`, `revisions_entries.authorId`, `mfa_factors.userId` and
`inbox_messages.userId`; with `bulk-default` also `bulk_jobs.userId`; an `events_queue` row names the person inside its `payload`.

**How a deletion runs.** `DELETE /users/:id` deletes the user and their sessions and emits
`user.deleted` with `{ eventId, event, at, runId, identity, params, id, result: { ok: true, username,
reassignTo: { id, name } | null } }` — ids, the deleted user's login name and the target's username
snapshot, no secrets. With `events-queue` that payload stays in its table until `events.purgeDone` removes
the delivered event after `retentionDays`. Four pipelines listen to it: `removeUserInbox` runs
`inbox.removeUser`, which deletes the messages of the account, `reassignRevisionAuthor` runs
`authn.verifyUser:result.reassignTo` then `revisions.reassignAuthor`, `reassignWorkflowActor` runs
the same check then `workflow.reassignActor` for the workflow history and schedules, and `anonymizeAuditUser` runs `audit.anonymize`, which also drops
`result.username` from the sign-in entries that name it. When the target is gone by the time the event
is delivered, `reassignRevisionAuthor` and `reassignWorkflowActor` both fail and leave their rows as
they were; `POST /admin/users/:id/revisions/reassign` and `POST /admin/users/:id/workflow/reassign` run
them again. The audit log is only ever anonymised, never reassigned: a login
belongs to nobody else. With `mfa-totp`, add a pipeline on `user.deleted` that runs `mfa.forget`;
without it the factor's row stays.

**Both reassignment routes run `authn.verifyUser` first, each reading its own path.**
`authn.verifyUser` is a factory step: `authn.verifyUser:reassignTo` reads `payload.reassignTo` (the
manual retry route's request body), `authn.verifyUser:result.reassignTo` reads
`payload.result.reassignTo` (the event above). Neither falls back to the other. Either one confirms
the target exists and is active, then writes the canonical `{ id, name }` to `verifiedUser`, which
`revisions.reassignAuthor` requires: it declares `reads: ["verifiedUser"]`, not optional, so a
pipeline that runs it without a preceding `authn.verifyUser` fails to boot — an unknown or inactive
id can never reach a revision unverified. `authn.verifyUser` does not check who is calling, so the
manual route also runs `authn.requireUser` and `authz.require:users.manage` first. Verifying a user
reference this way needs a real user store, so it only works with `authn-multi`; `authn-single`'s
one fixed admin has no second user to reassign to.

**When one of them fails.** Each listener is a run of its own, so a failure shows up in
`GET /admin/insights/stats` under `recentFailures` with the pipeline, step, message and the id of the request that deleted the user. Both steps
are idempotent, so repeating them is safe: `POST /admin/users/:id/revisions/reassign` with
`{ "reassignTo": "<id>" }` (or `null` to anonymise) and `POST /admin/users/:id/audit/anonymize`,
both with `users.manage`. A repeat that finds nothing left to change answers `revisions: 0` or
`entries: 0`.

## What the frontend does not need to do

- Decide whether a page exists in a language: `/site/*` answers 404 where it does not, and `_translations` names the
  languages it has.
- Check path uniqueness, required fields, reference existence — the backend answers with 400 or 409
  and a field name; client-side validation is UX only.
- Build page URLs from slugs — `_paths` and `_links` carry them.
- Refresh the token — there is no refresh; log in again after a 401.

## What a site provides for delivery

A Kestrel module (step-only or a contract module) that fulfills `renderer@2`:

```ts
interface Renderer {
  formats(): string[];                                   // e.g. ["html"] or ["html", "pdf"]
  render(input: { type, id, locale?, path, format, document }): Promise<Result<
    | { kind: "rendered"; data: Uint8Array | string; contentType: string; extension: string;
        assets?: Array<{ path: string; data: Uint8Array | string; contentType: string }> }   // scripts, CSS – for hydration
    | { kind: "withheld"; reason: "redirected"; target: string }
    | { kind: "withheld"; reason: "gone" },
  RendererError>>;
}
```

`path` is the page's eventual path (`/en/kontakt`), `document` the resolved document. The contract test `@michaelthielemann/kestrel-contracts/renderer2.contract.test` must
pass. How rendering happens (Nitro `localFetch`, `renderToString`) is up to that module.

## Not in this instance

Registration, password reset, on-demand image sizing (beyond the configured named variants),
search, versioning.
