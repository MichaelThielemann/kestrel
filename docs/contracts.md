# Contracts

A contract is a TypeScript interface plus a `defineContract(name, methods)` object with a
versioned name. It describes a *capability*, never *data*. The compiler checks the interface,
boot checks the method list (is every method present?).

The standard contracts live in the package `@michaelthielemann/kestrel-contracts`. A consumer
may define its own contracts with the same `defineContract`; the core treats them identically.

## Rules

- Name: `<capability>@<major>`, e.g. `persistence@2`. A new major version = a new contract.
- Domain-neutral. No words like `user`, `page`, `email` in the contract.
- Every contract has exactly one file `<name>.ts` and one test `<name>.contract.test.ts`
  (in the package under `packages/contracts/src/`). The file stem is `<capability>` for `@1` and
  `<capability><N>` for `@N` from 2 on (`persistence2.ts`, `persistence2.contract.test.ts`, subpath
  `.../persistence2.contract.test`), so a new major sits beside the frozen file of the old one. A
  `### Breaking` entry that removes a frozen file names the stem (`persistence2.ts`). The package also holds step sets and shared
  runtime helpers that are not contracts; see "What else lives in the contracts package" below.
- The package exports each shared suite by name
  (`@michaelthielemann/kestrel-contracts/<name>.contract.test`), listed in the package's `exports`
  and in the `files` of its `tsconfig.json`. Every other `*.test.ts` in the package is its own unit
  test: it is not built, not published and not importable.
- New contracts only when a different *implementation* is needed, not different *fields*.
  `blobstore@1` is its own contract (different technology), `user-persistence@1` is not.
- Contracts don't change once frozen. A capability that needs a different shape becomes a new
  major (`persistence@2`) that is a contract of its own. `persistence@2` replaces `persistence@1`, which
  the contracts package no longer ships from 7.0 on: it adds secondary indexes to `ensureCollection` and
  carries `withTotal` of `findMany` from the start. `renderer@2` and `insights@2` replace their `@1` the same
  way. Every change to a frozen contract is a new contract (`name@N+1`).
- A frozen contract freezes its methods, their meaning and the types its own file defines. A core
  type it returns by reference, such as `Manifest` from `insights@2`'s `manifest()`, belongs to the
  core and grows additively with the core's major; an implementation that passes the core's value
  through needs no change.
- A contract's shared suite states its meaning in executable form. A suite may tighten that
  meaning only in a major release of the contracts package, and only to close a leak of
  unpublished data; it never weakens one. `site@1`'s suite did so in 6.0.0: a provider falls back
  only from a published default locale, narrows `_translations` to the locales that pass the
  filter, and finds a locale only by its own slug there: a translation without a slug of its own is
  never served, and no path, link or answer uses another locale's slug for it. A provider may refuse
  to save such a translation as published (`site-default`'s routed mode does). One deliberate exception,
  outside the contract: in `site-default`'s routed mode a published document keeps its path under an
  ancestor that is not published, so the ancestor's slug in that locale — and only that slug — appears
  as a segment of that path; no other field of the ancestor is served, and no slug of another locale
  ever appears in a path. Boot cannot tell a
  provider written against the looser suite, so a provider runs the new major's suite before it
  widens its dependency range to that major.
- The query vocabulary types (`Filter`, `Condition`, `FindOptions`, `Page`) live in
  `contracts/query.ts` and are shared by `persistence@2`, `content@1` and `site@1`, so no contract
  file has to import another one for them. `PageWithoutTotal` sits beside them; `FindManyOptions`
  (`FindOptions` plus `withTotal`) is declared in `persistence2.ts`, because `query.ts` is frozen and
  its `FindManyOptions` keeps the `persistence@1` meaning, where an omitted `withTotal` counts.
- **Every async contract method returns `Promise<Result<T, E>>`**, never a rejection. Absence
  stays inside `Ok` (`Result<T | null, E>` — a `findOne`/`resolve`/`get` that finds nothing is
  not an error); only the *mutation* of something that must exist (`updateOne`, `move`)
  answers `NOT_FOUND`. `throw` is reserved for wiring errors: an unknown type/field/collection/
  format, an invalid key, `create` on a single-kind type. Synchronous methods (`model`,
  `validate`, `pathOf`, `formats`, `targets`, `check`, `on`) are unaffected. Every contract
  declares its `E` as the smallest possible code union plus `TRANSIENT` (any IO can fail
  transiently); an implementation may return fewer codes than the union, never more.
  `TRANSIENT` means "could not be carried out for a reason outside the call"; only `retryable` says
  whether the same call can succeed without a change. A provider that knows a repetition is useless
  (a full disk, a refused credential) answers `TRANSIENT` with `retryable: false`, and a caller that
  repeats calls reads `retryable`, never the code or the status.
  `packages/contracts/src/errors.ts` re-exports `KestrelError`, `CoreCode`, `failure`,
  `customFailure`, `Result`, `ok`, `err`, `isErr`, so a contract file needs only one import
  path. Details, the code list and the builder functions: `pipelines.md` § Errors as values.

## Example: `contracts/persistence2.ts`

```ts
import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import { type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter, FindOptions, Page, PageWithoutTotal } from "@michaelthielemann/kestrel-contracts/query";

export type { Condition, Filter, FindOptions, Page, PageWithoutTotal } from "@michaelthielemann/kestrel-contracts/query";

export interface FindManyOptions extends FindOptions {
  withTotal?: boolean;   // `true` counts and returns `total`; `false` or omitted returns the page alone
}

export type FieldType = "string" | "number" | "boolean" | "json";
export interface FieldDefinition { type: FieldType; unique?: boolean }   // unique: a second non-null value is CONFLICT with details.field
export type Schema = Record<string, FieldType | FieldDefinition>;

export interface Document { id: string; [field: string]: unknown }

export type NewDocument<T extends Document> = Omit<T, "id"> & { id?: string };   // no id → UUID

/** An ordered list of declared field names; the provider may use it to answer filters and sorts on a prefix of it faster. */
export type IndexDeclaration = readonly string[];
export interface CollectionOptions { indexes?: readonly IndexDeclaration[]; retiredFields?: readonly string[] }   // indexes never change a result, only its cost; retiredFields are fields outside the schema the caller gave up

export type StoredValue = string | number;   // as the store holds it: a text, the JSON text of a json value, a number, 0 or 1 of a boolean

export type PersistenceError = KestrelError<"CONFLICT" | "NOT_FOUND" | "TRANSIENT">;

export interface Persistence {
  ensureCollection(name: string, schema: Schema, options?: CollectionOptions): Promise<Result<void, PersistenceError>>;   // throws when stored rows already violate a new unique field, or for an index naming `id`, an unknown field, no field or a field twice
  createOne<T extends Document>(collection: string, data: NewDocument<T>): Promise<Result<T, PersistenceError>>;   // CONFLICT: id or a unique value already exists
  createMany<T extends Document>(collection: string, data: NewDocument<T>[]): Promise<Result<T[], PersistenceError>>;   // all or nothing
  findOne<T extends Document>(collection: string, filter: Filter): Promise<Result<T | null, PersistenceError>>;   // nothing found is Ok(null), never an Err
  findMany<T extends Document>(collection: string, filter: Filter, options: FindManyOptions & { withTotal: true }): Promise<Result<Page<T>, PersistenceError>>;   // `total` counts every match, not only those on the page
  findMany<T extends Document>(collection: string, filter: Filter, options?: FindManyOptions & { withTotal?: false | undefined }): Promise<Result<PageWithoutTotal<T>, PersistenceError>>;   // no count over the matches, no `total`
  findMany<T extends Document>(collection: string, filter: Filter, options?: FindManyOptions): Promise<Result<PageWithoutTotal<T> & { total?: number }, PersistenceError>>;   // `withTotal` known only at run time
  count(collection: string, filter: Filter): Promise<Result<number, PersistenceError>>;
  updateOne<T extends Document>(collection: string, id: string, patch: Partial<Omit<T, "id">>): Promise<Result<T, PersistenceError>>;   // NOT_FOUND: id does not exist; CONFLICT: a unique value already exists
  updateMany<T extends Document>(collection: string, filter: Filter, patch: Partial<Omit<T, "id">>): Promise<Result<number, PersistenceError>>;
  deleteOne(collection: string, id: string): Promise<Result<void, PersistenceError>>;   // a missing id is Ok, not NOT_FOUND
  deleteMany(collection: string, filter: Filter): Promise<Result<number, PersistenceError>>;
  undeclaredFields(collection: string): Promise<Result<string[], PersistenceError>>;   // the fields still stored outside the schema, retired or not; none is Ok([])
  readUndeclared(collection: string, id: string): Promise<Result<Record<string, StoredValue>, PersistenceError>>;   // NOT_FOUND: id does not exist; a field without a value is left out
  takenUndeclared(collection: string, id: string, values: Readonly<Record<string, StoredValue | null>>): Promise<Result<string[], PersistenceError>>;   // the names writeUndeclared would refuse, since another document holds the value of a field that was unique
  writeUndeclared(collection: string, id: string, values: Readonly<Record<string, StoredValue | null>>): Promise<Result<void, PersistenceError>>;   // NOT_FOUND: id does not exist; CONFLICT: a taken value; null clears a field, one not named keeps its value
}

export const PERSISTENCE = defineContract<Persistence>()("persistence@2", [
  "ensureCollection", "createOne", "createMany", "findOne", "findMany", "count",
  "updateOne", "updateMany", "deleteOne", "deleteMany",
  "undeclaredFields", "readUndeclared", "takenUndeclared", "writeUndeclared",
]);
```

A raw value in a `Condition` means equality; every condition within a filter is AND-combined
(`{ like: string }` follows SQL semantics: `%` any number of characters, `_` one character).

`findMany` counts only on request. A caller that needs the number of every match, not only those on the requested
page, passes `withTotal: true` and reads it as `total`; without it the page has no `total` and the provider runs no
count, which spares a scan over a large collection when the caller only walks pages. The compiler finds every read of
`total` that lacks the option.

`ensureCollection` takes the secondary indexes of a collection in `options.indexes`: lists of declared field names
(`createdAt` and the like are declared fields; `id` is not one and is indexed already). The module that owns a
collection declares them; no provider configuration does. An index never changes a result, only its cost, and a
provider that has no use for it may ignore it. A call that passes `indexes` makes the list the complete set for the
fields named in its `schema`: an index declared earlier and absent now is dropped when every field of it is in that
`schema`, and `indexes: []` declares that the collection has none. A call without `indexes` says nothing about
indexes and leaves all of them as they are, so a tool that calls `ensureCollection` with a partial schema never
removes an index of the owner. Naming `id`, a field outside `schema`, an empty list or a field twice within one list
is a wiring error (`throw`); two identical lists are one index.

`retiredFields` lists fields outside `schema` that the caller has given up. The provider keeps their stored values
and does not report them as unexpected, so a provider that warns about stored fields the schema no longer names stays
silent about these; declaring one in `schema` again makes the values readable again. A name that is also in `schema`
is a wiring error (`throw`); a name without a stored field is ignored. The module that owns a collection decides what
it retires; no provider configuration does.

A document can hold values in fields the schema no longer names. `readUndeclared` gives them out as the store holds them and
`writeUndeclared` writes them back in that form, so a module that takes a document out and puts it back later loses none of
them; declared again, such a field reads the value it held. A field that was `unique` in the last schema that named it stays
so: `writeUndeclared` answers `CONFLICT` for a value another document holds, and `takenUndeclared` names such values before. Every other method treats these fields as unknown. A provider that
drops a field with its declaration answers no names, and a name that is no undeclared field is a wiring error (`throw`).

`E = PersistenceError` is everywhere `CONFLICT | NOT_FOUND | TRANSIENT`; only `createOne`/
`createMany`/`updateOne`/`updateMany`/`writeUndeclared` answer `CONFLICT`, only `updateOne`, `readUndeclared` and `writeUndeclared` answer `NOT_FOUND`, every method can return
`TRANSIENT` (e.g. `SQLITE_BUSY`). An unknown collection, an unknown field, `id` inside the
schema, a non-string for a string column all stay `throw` — wiring errors, not a `Result`.
A provider that cannot hold a value the contract allows, and would give it back changed, refuses the write before it
stores anything: `TRANSIENT` with `retryable: false` and `details: { reason: "text-not-storable", collection, field,
character, position }`. In `persistence-sqlite` that is a text with U+0000 or with a surrogate without its partner in a
`string` field; the contract test accepts a provider that returns both unchanged as well.

Deliberately not included: transactions, joins, `upsert`, a free-form query language. Whatever
only one technology can do is not a neutral contract. More capability = its own contract (e.g.
`search@1`), not more methods here.

## Example: `contracts/authn.ts`

```ts
import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import { type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";

export interface Identity {
  id: string;
  /** Arbitrary extra data that authz may evaluate later. */
  claims: Record<string, unknown>;
}

// Only importing this contract puts token/identity on the context.
declare global {
  namespace Kestrel {
    interface ContextExtensions { token?: string; identity?: Identity }
  }
}

export interface Session {
  token: string;
  identity: Identity;
}

export type AuthnError = KestrelError<"TRANSIENT">;

export interface Authn {
  /** Creates a session and returns it, or Ok(null). Never Err on wrong credentials. */
  login(credentials: Record<string, string>): Promise<Result<Session | null, AuthnError>>;
  /** Resolves a session token. */
  resolve(token: string): Promise<Result<Identity | null, AuthnError>>;
  logout(token: string): Promise<Result<void, AuthnError>>;
}

export const AUTHN = defineContract<Authn>()("authn@1", ["login", "resolve", "logout"]);
```

Wrong credentials are `Ok(null)`, never an `Err` — here, an `Err` means exclusively "could not
be checked" (`TRANSIENT`), never "checked and rejected".

## Example: `contracts/authz.ts`

```ts
export type AuthzError = KestrelError<"TRANSIENT">;

export interface Authz {
  /** resource is optional: `admin-only` ignores it, a policy submodule might evaluate e.g. ownership. */
  can(identity: Identity, permission: string, resource?: Record<string, unknown>): Promise<Result<boolean, AuthzError>>;
}

export const AUTHZ = defineContract<Authz>()("authz@1", ["can"]);
```

A step's `anonymous: "required"` (on `StepDescription`) marks its output as also published without
an access check: whichever module attaches to the booted instance is responsible for checking, for
every pipeline that runs such a step, that an anonymous caller actually passes it. `authz-roles`
does this at `attach()` and fails boot otherwise. `authz@1` itself carries no anonymous verdict, so
this is a residual gap: another `authz@1` provider has to perform the same check itself, or the flag
goes unchecked for that provider.

A step's `narrows` (on `StepDescription`) declares that the step only removes members from `result`:
`shape` says where the items of the answer are (`item`, `list` for `{ items, total }`, `array`,
`file`), and `answers` lists, per audience label, the member paths that audience keeps of one item.
Boot accepts it as the declaration of the step's `result` write, the folded output schema passes
through the step unchanged, and under `validateOutput` the answer after the step must be a
member-wise subset of the answer it received (no new member, no changed value), which the step that
wrote it has already checked against that schema. The core never evaluates the labels or the paths; `kestrel openapi` documents one
answer per label.

`authz-roles` uses it for field grants. `anonymousFields` (resource → field paths) and `fields` (role
→ resource → field paths) say which members of an answer a caller keeps, and its step
`authz.fields:<resource>?shape=<shape>`, last in a pipeline, cuts the answer to them: a caller
without an identity, or with one that holds no configured role, keeps the anonymous grant and never
everything; any other signed-in caller keeps everything when one of its roles has no grant for the
resource, otherwise the union of its roles' grants and the anonymous one. For `?shape=list` the step also answers
`400 VALIDATION` when the request's `sort` names a field the caller's grant does not name whole,
leaving `id`, `createdAt` and `updatedAt` always sortable. At `attach()` boot fails
when a pipeline an anonymous caller reaches over HTTP does not end with the step or its resource has
no anonymous grant, when the declared output does not fit the shape parameter or `?shape=item` cuts
a list whose granted paths only its elements declare, when a grant names a
field no pipeline of its resource declares, and when an answer a step ends the run with before the
step carries a member the anonymous grant or a role's grant does not cover. Such an early answer is
always a declared one: a step that ends the run without declaring `terminalOutput` fails the run. Like
`anonymous: "required"`, this is `authz-roles`' own check: another `authz@1` provider has neither the
step nor the checks, so under it every caller receives the whole answer.

### Fields a write must leave as they are

`keptFields` (`@michaelthielemann/kestrel-contracts/keptFields`) is a context extension: `except` names the fields a run
may change, and every other field of the entry it writes keeps its value. `authz.keepFields:<resource>` of `authz-roles`
sets it for a caller kept to a field grant; without it a run may change every field. `whole` says that a step put a
stored record into the payload that is written as it is, such as `content.loadTrash` and `revisions.applyCopy`.

A step that writes an entry, or that answers something about one, honours it with the functions of
`helpers/kept-fields`, so no module needs to know roles or merges by itself:

| Function | What it does |
|---|---|
| `refusedSentFields` | the refusal (`kept-field`) of a request that sends a field the run must not change |
| `heldFields` | the stored values to put under the sent ones, so that a replacing write keeps them |
| `partedGaps` | the empty required fields, parted into those an answer may name and the others |
| `keptFailure`, `refusedKept` | the refusals that name no field in the answer (`kept-required`, `kept-invalid`, `kept-undeclared`) and give the names, and the words of the check, to the log |
| `withoutKept`, `withoutKeptCorrections` | values and corrections without the fields an answer must not name |
| `withheldNotice`, `WITHHELD_NOTICE` | the member `notice` that says that fields are left out of an answer, the same for every entry, and its schema |

A step that reads an entry and answers it in a form of its own, such as an earlier version, honours it as well: it leaves the
fields out, and says so with `withheldNotice`, never with a name.

A step of your own reads `ctx.keptFields` and does not have to declare it: the boot would otherwise ask for a step that
writes it in projects without field grants.

## Contract test: `contracts/persistence2.contract.test.ts`

Every implementation calls this function with a factory.

```ts
import { describe, it, expect, beforeEach } from "vitest";
import { expectOk, expectErr } from "./testing/result.ts";
import type { Persistence } from "./persistence2.ts";

export function persistenceContractTests(make: () => Promise<Persistence>) {
  describe("persistence@2", () => {
    let db: Persistence;
    beforeEach(async () => {
      db = await make();
      expectOk(await db.ensureCollection("things", { name: "string", n: "number" }));
    });

    it("createOne then findOne", async () => {
      expectOk(await db.createOne("things", { id: "a", name: "x", n: 1 }));
      expect(expectOk(await db.findOne("things", { name: "x" }))).toEqual({ id: "a", name: "x", n: 1 });
    });

    it("createOne with an existing id is a conflict", async () => {
      expectOk(await db.createOne("things", { id: "a", name: "x", n: 1 }));
      expectErr(await db.createOne("things", { id: "a", name: "y", n: 2 }), "CONFLICT");
    });

    it("findMany filters, sorts and pages", async () => {
      expectOk(await db.createMany("things", [{ name: "a", n: 1 }, { name: "b", n: 2 }, { name: "c", n: 3 }]));
      const page = expectOk(await db.findMany("things", { n: { gte: 2 } }, { sort: { n: "desc" }, limit: 1 }));
      expect(page.total).toBe(2);
      expect(page.items.map((d) => d.name)).toEqual(["c"]);
    });
    // ... full suite in the repository
  });
}
```

Called from the submodule (`packages/persistence-sqlite/impl.test.ts`):

```ts
import { persistenceContractTests } from "@michaelthielemann/kestrel-contracts/persistence2.contract.test";
import { createPersistenceSqlite } from "./impl.ts";

persistenceContractTests(async () => createPersistenceSqlite({ file: ":memory:" }));
```

## List of contracts (expected for the CMS)

| Contract | Capability | `E` (async, `Result<T, E>`) | Typical submodules |
|---|---|---|---|
| `authn@1` | Who you are | `KestrelError<"TRANSIENT">` — wrong credentials are `Ok(null)`, never `Err` | `single` (one user from config), `multi` (users + sessions in persistence) |
| `accounts@1` | Whether a caller may change an account: `mayChange(identity, id)` is true for its own account, for one whose rights it has and for one that does not exist; without an identity the rights of an anonymous caller count. The caller has the rights of its stored account at the time of the call; one without an active account is refused | `KestrelError<"UNAUTHENTICATED" | "TRANSIENT">` | `multi` (beside `authn@1`) |
| `authz@1` | Are you allowed to (role/capability, optionally object-scoped) | `KestrelError<"TRANSIENT">` | `roles` |
| `rights@1` | Compare what identities may do: `covers(identity, other)` is true when `identity` has every permission and sees every field `other` does; a role the provider does not know is covered only by an identity that may do everything. `listRoles()` names the configured roles, `rolesWith(permissions)` those that grant all of them | `KestrelError<"TRANSIENT">` | `roles` (beside `authz@1`) |
| `persistence@2` | Store/find documents with secondary indexes the owning module declares (raw storage for modules) | `KestrelError<"CONFLICT" \| "NOT_FOUND" \| "TRANSIENT">` | `sqlite` |
| `content@1` | Typed documents from a config-declared model: `single`/`multi`, field types, validation, timestamps. Generic document CRUD, no website vocabulary | `KestrelError<"VALIDATION" \| "NOT_FOUND" \| "CONFLICT" \| "TRANSIENT">` | `default` (on persistence) |
| `content-locales@1` | Which languages of a document something was saved in: `storedLocales(type, id?)` names those `_translations` reports and those only begun. `amend(type, id, patch, { locale?, expectedUpdatedAt? })` is `update` for a change nobody makes in an editor, such as a content migration, and counts as no save of a language; in one that `storedLocales` named already a changed text is a change as with `update`, so the translations based on it are stale. With `expectedUpdatedAt` it writes only while that is the stored `updatedAt`, else it answers `CONFLICT` with `details: { reason: "stale", updatedAt }`. `amend` goes from module to module: no step, no pipeline argument and no HTTP route offers it, since a write that a request makes is a save | `ContentError`, as `content@1`; `storedLocales` of a document that does not exist is `Ok(null)` | `default` (beside `content@1`) |
| `site@1` | Website vocabulary over `content@1`: `resolve` (path → document per `SiteRules`), `pathOf` (document → path), `resolveLinks` (internal references → public paths) | `KestrelError<"TRANSIENT">` — an unresolvable path is `Ok(null)` | `default` (on content) |
| `blobstore@1` | Bytes by key: `put(key, bytes, { contentType? })` (the type is a write-time hint for stores that serve objects directly), `get` → bytes, `remove`, `move`, `list(prefix)` → `{ key, size }` | `KestrelError<"NOT_FOUND" \| "TRANSIENT">` — `move` from a missing key is `NOT_FOUND`, `get`/`remove` of a missing key is `Ok` | `filesystem`, `s3` |
| `media@1` | Read the ready files a media provider stores: `file`, `files`, `load` (file and bytes), `scan` (by type pattern, creation time, resumable cursor), `count`. Readiness is the provider's: only a file whose bytes are all stored and whose removal has not begun is visible, and a removal ends readiness before any byte goes | `KestrelError<"TRANSIENT">` — an unknown or not-ready id is `Ok(null)`; a `scan` limit outside 1–500 throws | `default` (`media-default`: upload into blobstore, metadata in persistence, plus its own steps) |
| `media-view@1` | What a visitor may see of files, in one language: `viewsOf(ids, { locale? })` → public path, `alt`, `title`, `description`, whether a person or an AI made the file and had a part in each text, never with which tool or model; `checksumsOf(ids)` → the SHA-256 of the stored bytes and of earlier bytes that show the same, and whether the file was ever `replaced`, for a module that keeps something made from a file. Only visible files are answered: none in the trash and none that `media@1` does not report as ready. What `media@1` says of a file (name, type, size, dimensions) is not repeated | `KestrelError<"VALIDATION" \| "TRANSIENT">` — an unknown language is `VALIDATION`, also without ids; an unknown or hidden id is left out | `default` (`media-default`) |
| `images@1` | The sizes a provider renders of pictures: `picturesOf(ids)` → focus, displayed dimensions of the original, and per size its dimensions, format, path and crop. A size is listed while its path answers a picture and its dimensions are known; whether that is already the finished render is not said. The order of the sizes is the provider's, and the same at every call while nothing changed | `KestrelError<"TRANSIENT">` — an unknown id, a file without sizes, a picture that cannot be read and a hidden one are left out | `default` (`images-default`: size registry, generation on upload, resumable sync, prune and delivery by path as its own steps; requires `media@1`) |
| – (steps only) | Backup of a SQLite snapshot into blobstore, restore on start | – | `backup-blobstore` |
| – (steps only) | Continuous SQLite replication (snapshots + WAL segments), point-in-time restore on a persistent disk | – | `replication-sqlite` |
| – (steps only) | Reference integrity for `ref` fields | – | `references-default` |
| – (steps only) | Find, check, report external links | – | `links-default` |
| – (steps only) | Redirects: validate rules, resolve within the site pipeline, export `redirects.json` | – | `redirects-default` |
| – (steps only) | Sanitize uploaded SVGs | – | `sanitize-svg` |
| `events@1` | Emit/listen to events; synchronous; listener errors → AggregateError | no `Result`: `emit` throws an `AggregateError` | `inmemory` (the bus only; delivering event-trigger pipelines is a separate module, `events-direct` or `events-queue`, neither of which provides this contract) |
| `renderer@2` | Render a document into a format (`formats()`, `render()` with assets), or answer that its address is redirected or gone | `KestrelError<"TRANSIENT" \| "RENDER_FAILED">` — both contract-specific or core codes, status 503/500 respectively | `plain` (reference); a site brings its own, built on its frontend framework |
| – (steps only) | Static delivery: render, store in blobstore, per-language status | – | `delivery-static` |
| `validate@1` | Check a payload field against a schema: `targets()` (`"<collection>.<field>"`), `check(target, value)` → `{ ok, problems: [{ path, message }] }` | no `Result`: synchronous, no `Promise` | `jsonschema` (ajv; HTML sanitization stays a step) |
| `completeness@1` | Find the required places inside a stored value that hold nothing (missing, `null`, `""`, `[]`): `targets()` (`"<collection>.<field>"`), `gaps(target, value, limit)` → `{ paths, total }`, paths as JSON Pointers from the value down in the order of the value, the members an object lacks last and by name. Whether the field itself may be empty is the content model's, a wrong type is `validate@1`'s; a target the provider does not know throws, so a wrong name never reads as "nothing missing". `withoutEmptyTexts(target, value)` answers the value with `null` for each empty text at a place the provider knows as a text that may be `null`, `withoutUndeclared(target, value)` the value without what the schema no longer declares, a hidden block whose `hidden` is not declared left out as a whole: `{ value }`, the same value when it has nothing to leave out, or `{ unread: { cause, fix } }` for one too large to be looked into; `undeclared(target, value, limit)` names these parts instead, `{ places: [{ path, kind: "type" \| "member", name }], total, unhidden }`, `unhidden` counting the hidden blocks whose mark is one of them | no `Result`: synchronous, no `Promise` | `jsonschema` (`validate-jsonschema`, beside `validate@1`) |
| `revisions@1` | Append-only version history per (collection, document, locale): `record` a full snapshot, `list`/`read`, `label`, `head`, `prune`, `remove`. Branching follows from `parentId` alone; no merge | `KestrelError<"NOT_FOUND" \| "TRANSIENT">` — an unknown revision in `read` is `Ok(null)`, only `record` with an unknown parent and `label` answer `NOT_FOUND` | `default` (on persistence; content optional, only for the default locale) |
| `insights@2` | One view of the running instance: `manifest()` (what is wired), `stats()` (how it runs) and `load()` (what the process uses: memory, CPU, event loop, waits for a store) | no `Result`: synchronous | `default` (reads the core's manifest, run observer and module usage, and measures the process) |
| `migrations@1` | Manage content migrations (`{ id, collection, up }`): `list`/`check` (pending/applied), `apply` (also `dry`) — applies every migration to every document and every stored language exactly once, logs to a ledger | `KestrelError<"CONFLICT" \| "TRANSIENT" \| "MIGRATION_FAILED">` — `MIGRATION_FAILED` (500) carries `details: { migration, document, locale?, reason?, problems? }` | `default` (on content, persistence, events; validate optional) |
| `workflow@1` | A state machine per collection over an `enum` status field of the documents: `definitions` (expanded, one live state each, a permission per transition), `status` (the state read from the field, the transitions it allows with the reason a condition blocks one, the schedules), `history` (newest first), `schedule`/`unschedule` a transition for a later time. Running a transition, running due schedules and cleanup are the steps of `WORKFLOW_STEPS`, not methods; the permission of a transition is checked by `authz.require` in its pipeline, never by the provider | `KestrelError<"NOT_FOUND" \| "CONFLICT" \| "VALIDATION" \| "TRANSIENT">` — an unknown target in `status` is `Ok(null)`, in `history` an empty page; only `schedule` answers `NOT_FOUND` | `default` (on content and persistence; events for schedules) |

`blobstore@1.move(from, to)` against a missing `from` key fails with an error message that
contains `not found` (pinned by the contract test) — an adapter must not let a technical error
(e.g. `NoSuchKey`) through untranslated. Every other failure of an IO call is an `Err(TRANSIENT)` with a
[storage reason](#storage-reasons), never a rejection. That holds for a refused request as well: a store that answers
"missing" (`Ok(null)`, or `Ok` for `remove`) where it refuses turns a refused deletion into a finished one, and the file
of a withdrawn page stays online unnoticed.

## Storage reasons

`helpers/storage-reason` turns an error of the file system, of S3 or of SQLite into one of fourteen words, which stands in
`details.reason` of the failure and never changes its name. `retryable` is fixed per reason: where it is `false`, the
same call fails until somebody removes the cause. The hint goes to the log line only.

| Reason | `retryable` | Typical signs | Hint |
|---|---|---|---|
| `storage-access-denied` | no | `EACCES`, `EPERM`, `AccessDenied`, 403 | give the server's account or access key the right to read, write, list and delete there |
| `storage-credentials-rejected` | no | `InvalidAccessKeyId`, `SignatureDoesNotMatch`, 401 | enter a valid access key and check the server's clock |
| `storage-credentials-expired` | yes | `ExpiredToken` | enter a valid access key, check the server's clock and the rotation of the key |
| `storage-full` | no | `ENOSPC`, `EDQUOT`, `SQLITE_FULL`, `QuotaExceeded`, `XMinioAdminBucketQuotaExceeded`, 507 | free space or raise the quota |
| `storage-name-too-long` | no | `ENAMETOOLONG`, `KeyTooLongError` | shorten the address of the page or the name of the file or folder |
| `storage-read-only` | no | `EROFS`, `SQLITE_READONLY` | mount the storage writable |
| `storage-unreachable` | yes | `ECONNREFUSED`, `ENOTFOUND`, a timeout, 502, 504 | check the endpoint and the network |
| `storage-missing` | no | `ENOENT`, `ENOTDIR`, `NoSuchBucket` | create the bucket or folder, or correct the setting that names it |
| `storage-misconfigured` | no | `PermanentRedirect`, `AuthorizationHeaderMalformed`, `EPROTO`, a certificate that is refused, 301 | correct the region, the endpoint and the TLS setup of the store |
| `storage-unsupported` | no | `NotImplemented`, 501 | use a storage that supports the operation the log line names |
| `storage-busy` | yes | `EBUSY`, `EMFILE`, `SQLITE_BUSY`, `SlowDown`, `OperationAborted`, 429, 500, 503 | wait |
| `storage-io-failed` | no | `EIO`, `SQLITE_IOERR`, which SQLite also answers for an exhausted quota or a file size limit | free space or raise the quota; check the disk; run `PRAGMA integrity_check` on a database |
| `storage-damaged` | no | `SQLITE_CORRUPT`, `SQLITE_NOTADB`, `SQLITE_IOERR_DATA`, `SQLITE_IOERR_CORRUPTFS` | check the disk; run `PRAGMA integrity_check` on a database |
| `storage-unknown` | no | anything else | – |

No file can be under a name or a key that is longer than the storage allows, so `blobstore@1.get` of one answers `Ok(null)`
and `remove` answers `Ok` in the two stores; `put` fails with `storage-name-too-long`. A file system takes 255 bytes for one
name and about 4096 for a whole path, S3 takes 1024 bytes for a whole key with the prefix of the store, and MinIO also
limits one part of a key to 255 bytes. A refused write of the file system store leaves no empty folder behind.

Node has no name for `EDQUOT`: a write over a disk quota ends with the code `UNKNOWN` or `Unknown system error` and the
number, which is -122 on Linux and -69 on macOS, and its message names no cause. `storageReasonOf` reads the `errno` of
such an error. For a message of your own, `storageErrorText(error)` puts the cause in front, as in
`no space left (UNKNOWN: unknown error, write)`, and answers the message of a `KestrelError` as it is.
`errorCodeOf(error)` of `@michaelthielemann/kestrel/logger` answers the `code` of an error, and for such a number the name
the system has. SQLite reports the same situation as `SQLITE_IOERR`.

`mkdir` with `recursive` hides its cause: a folder that the quota, a read-only mount or a failing disk keeps from being
created ends with `ENOENT`, which reads as `storage-missing`. `createDirectory(path)` and `createDirectorySync(path)` of
`helpers/directory` create the same folders and throw the error that names the cause.

What a failure means for the stored data stands in the message, since the hint does not leave the log: `storage-io-failed`
reads "read or write failed; the stored data may be intact", `storage-damaged` "storage damaged; part of the stored data may be
unreadable". Restore a backup only when `PRAGMA integrity_check` reports damage: it replaces everything written since the
backup was made.

A provider answers a failed IO call with `storageFailure(what, cause, { call, details })`, which builds the `TRANSIENT`
failure with the reason, its text, `retryable`, the hint and the cause. A visitor or an editor can read the message, so
`what` names no key and no path (`blobstore/s3: could not write the file`); `call` names them (`PutObject "media/a.jpg"`)
and goes to the log line only, in front of the causes. Only the error of the IO call goes through it: a wiring error or a
bug of the provider still throws. `storageReasonOf(cause)` reads a `details.reason` along the `cause` chain before it
looks at error codes, so a provider for another kind of storage sets the reason itself.

Two questions of a caller have their own answer in the helpers.

A loop over entries that all use the same store runs in `createEntryLoop` of `helpers/entry-failure`. A failure with the
code `TRANSIENT`, or a `retryable` one, has its cause outside the entry (`causedOutsideEntry`); any other failure belongs
to the entry, which counts as failed, and the loop goes on. A `retryable` failure from outside halts the loop at its
place. After one that no retry heals, the loop tries the next entry, and the next one that reaches the store decides: when
its write succeeds, the store refused only the first, which counts as failed with its reason; when it is refused for good
too, the loop halts, keeps its place at the first, and neither loses an attempt. Without a further entry the first counts
as failed.

A writer that has to clean up after a failed `put` asks `wroteNothing(error)`. Only `storage-access-denied`,
`storage-credentials-rejected`, `storage-read-only`, `storage-missing` and `storage-name-too-long` can say for certain
that no object was left, and
only when the error shows a single attempt: a client that repeats a call by itself reports the last answer, while an
attempt before it may have stored the object and lost its answer.

## What else lives in the contracts package

Not every file under `packages/contracts/src/` is a contract plus its test. The package also holds:

- **Step sets** (`stepSet.ts`, the `StepSet` type; `helpers/stepSet.ts`, `defineStepSet`/`stepSets`):
  `StepSet` is the declaration that every module in a role (e.g. `authn`) registers the same steps
  with the same context reads and writes, frozen together with the step sets it types.
  `defineStepSet`/`stepSets` are the builder functions behind it and may change independently.
  `authn.steps.ts` declares `AUTHN_STEPS` (`authn.login`, `authn.identifyUser`, `authn.requireUser`,
  `authn.loadIdentity`, `authn.logout`); `events.steps.ts` declares `EVENT_DELIVERY_STEPS`
  (`events.emit`, `events.relay`, `events.readDeliveryStatus`), registered by every event delivery
  module (`events-direct`, `events-queue`), never by the bus module (`events-inmemory`), plus the
  frozen payload and status shapes those steps carry: `EventIdentity`, `EventEnvelope`,
  `DeliveryStatus`, `RelayEntry`, `RelayReport` and their JSON schemas; `workflow.steps.ts` declares
  `WORKFLOW_STEPS` (`workflow.guard`, `workflow.apply`, `workflow.status`, `workflow.history`,
  `workflow.schedule`, `workflow.unschedule`, `workflow.emitDue`, `workflow.applyScheduled`,
  `workflow.remove`, `workflow.reassignActor`), registered by every `workflow@1` provider, plus
  `WORKFLOW_STEP_ACCESS`, the context paths each of them reads and writes. The step-set files stay at
  the package's top level: they declare frozen surface, not a helper. `helpers/steps.ts` collects
  all step sets into `STEP_SETS`.
- **Shared event runtime logic** (`helpers/events.envelope.ts`): `eventEnvelope` builds the payload
  an `events.emit` step hands to the bus; `eventOrigin` reads the run and the request back out of it, for
  the input and the log lines of the event run, and `failedRunData` names the log keys of an event run that
  failed; `withEventIdentity` guarantees `eventId`/`event`/`at` on
  data raised through `events@1`, run once per emit by each delivery module before any subscribed
  pipeline sees it; `relaySummary` folds per-pipeline delivery outcomes into one status, and
  `mergeRelayReport` adds that summary as `_events` on a result. All build on the frozen shapes
  declared in `events.steps.ts` and may change independently of them.
- **A shared suite for a capability that is not itself a contract** (`atomic.contract.test.ts`):
  `atomicScopeTests(make)` is the suite every `persistence@2` provider that also exposes an
  `AtomicScope` (the atomic-group hook from `@michaelthielemann/kestrel/atomic`) must pass. It is
  exported the same way a contract's suite is (`@michaelthielemann/kestrel-contracts/atomic.contract.test`)
  even though `atomic` names a core capability, not a `contracts` file.
- **`links.ts`** declares the frozen `content@1` underpinning (`INTERNAL_REF`, `InternalRef`,
  `LinkTarget`) at the package's top level; **`helpers/links.ts`**'s `collectInternalRefs` is its
  runtime counterpart and may change independently. **`helpers/persistence.owned`,
  `helpers/mediaType`, `helpers/storage-reason`, `helpers/directory`, `helpers/entry-failure`, `helpers/completeness`, `helpers/empty-text-conditions`, `helpers/value-rules`, `helpers/field-bounds`, `helpers/length-limits`, `helpers/identifiers`, `helpers/corrections`, `helpers/corrections.texts`, `helpers/markup`, `helpers/json-depth`, `helpers/declared`, `helpers/undeclared-loss`, `helpers/trash-restore`, `helpers/text-characters`, `helpers/blocks`, `helpers/content-schema`, `helpers/guards`, `helpers/content-locale`, `helpers/step-argument`, `helpers/json-schema`, `helpers/schema-marks`, `helpers/schema-walk`, `helpers/html-allowlist`, `helpers/session-headers`, `helpers/instance-lock`, `helpers/process-lock`, `helpers/local-start`, `helpers/restore-sidecar`, `helpers/database-file`, `helpers/prepared-restore`, `helpers/private-file`,
  `helpers/recipient`, `helpers/account-rights`, `helpers/deleteRefusals`, `helpers/events.recovery`, `helpers/fixed-word`, `helpers/live-when`, `helpers/migrations`, `helpers/shape-migrations`, `helpers/background-work`, `helpers/entry-rows`, `helpers/wal-database`, `helpers/paging`, `helpers/password`, `helpers/persistence`, `helpers/persistence.masked`, `helpers/renderer`, `helpers/session`, `helpers/transfer` and `helpers/user-names`**, documented in
  `packages/contracts/README.md`, are helpers shared by modules — not contracts either.
- **The core of a module that works through stored jobs**, each entry in a run of its own (`transfer-default`,
  `bulk-default`):
  **`helpers/jobs.steps`** moves the jobs on step by step, **`helpers/jobs.advancing`** runs one pass at a time,
  **`helpers/jobs.hold`** gives a job to one process, **`helpers/jobs.entries`** raises, claims, ends and releases an entry,
  and **`helpers/jobs.pipelines`** derives pipelines from booted ones and compares them at boot. They write only through
  `persistence@2` and know a module's collections by the names it gives them; which jobs a pass takes, when a run counts
  as lost, what becomes of a refused entry and whether an entry carries a time is the module's choice. Not contracts.
- **Content writes in a booted manifest** (`helpers/content-writes.ts`): `isContentWrite` tells a stored document
  from a read by a `content@1` step's `describe()` (`storesDocument: false` marks a step that writes `result` and may answer
  `409` without storing one), `contentChangeOf` sorts a step into a save, a removal or a
  translation removal, and `missingWriteCompanions` lists the pipelines that change a type without a module's
  companion step for it, shaped for `kestrel.warn`, with the step to add in `hint`; `splitWriteCompanions` lists those that
  run the companion, but not in one atomic group with the change. `revisions-default`, `references-default` and `links-default`
  warn from `attach` with it; a pure helper, not a contract.
- **Texts with HTML in a booted manifest**: a `content@1` provider declares a field that holds HTML with `format: "html"` in
  the `input` and `output` of its steps, as `content-default` does for `richtext` (`FIELD_SCHEMA` in `helpers/content-schema.ts`).
  `validate-jsonschema` asks for the cleaning of such a text, and takes every text of a provider that does not come with
  Kestrel for HTML.

## Reads a render can see

`delivery-static` re-renders a published page when something its last render read changes. It learns what a render
read through `@michaelthielemann/kestrel/reads`: `observeReads(fn)` runs `fn` in a read scope and returns the reads
noted inside it, `noteRead(read)` records one, and `unobserved(fn)` hides the reads of lookups a provider makes on its
own behalf. A `content@1` or `site@1` provider (and any provider a renderer reads through) should note what it
answers: `content-default` notes a `document` read per `get` of a multi type (also when the answer is `null`), a
`type` read per single type, and a `query` read plus one `document` read per returned item for `list`;
`site-default` notes the document `resolve` answered with (or the slug lookup that found nothing) and one `path`
read per link `resolveLinks` resolved, with its locale and rules. A provider that notes nothing still works, but the
pages that read from it refresh only on their own publish.

A provider must keep no process-wide in-flight dedupe or memo of reads: the scope lives in the async context of the
render, so a cached answer shared between two callers attributes one render's reads to the other render, or to
none. `noteRead` outside a scope, inside `unobserved`, or after the scope's function settled records nothing, and
concurrent scopes never see each other's reads. Inside a scope it keeps a plain JSON copy of the read, so a provider
can pass its own filter or rules objects as they are. Reads made in another process, over a socket, or answered from a
cache kept across requests are not observed.

## Content is configuration, not modules

`content@1` knows no "Page". What makes up a website is declared by the consumer in the model:

```ts
{ use: "@michaelthielemann/kestrel-content-default", config: {
  locales: ["de", "en"], defaultLocale: "de",
  types: {
    settings: { kind: "single", fields: { title: { type: "text", required: true, localized: true }, navigation: "json" } },
    pages:    { kind: "multi",  fields: {
      slug:   { type: "slug", required: true, unique: true, localized: true },
      title:  { type: "text", required: true, localized: true },
      body:   { type: "json", localized: true },                       // the page builder's block tree
      status: { type: "enum", options: ["draft", "finished", "published"], required: true },
    } },
  },
}}
```

Field types: `text richtext number boolean date slug json enum ref`. Per field: `required`,
`unique`, `localized`, `options` (enum), `to` (ref).

`_translations` of a document says per locale whether the language has a version of its own: its required localized fields
hold a value, and a required text may be empty once the language was saved. It does not say that nothing is missing.

`content@1` writes carry no precondition: `set`, `update` and `removeTranslation` take only the
locale. `content-default`'s write steps take `?expectedUpdatedAt=` and refuse a stale write with
`CONFLICT` (`details.reason: "stale"`); see its README. `amend` of `content-locales@1` takes the same value as an option. `media.update` of `media-default` takes the same parameter.

**References**: `{ type: "ref", to: "media" }` stores an ID. `content@1` only validates the
format; the steps-only module `references-default` takes care of the rest with its own index
(`references_index`):

- `references.check:<type>` runs before `content.create`/`content.update` and confirms the target
  exists, except for a reference the stored document already holds. With `?origin=trash` or `?origin=revision`, for what
  comes back, it lets a missing target pass.
- `references.index:<type>` runs afterwards and adds the reference to the index.
- `references.unindex:<type>` runs after `content.remove` and removes it from the index.
  Both also keep the mark `broken` of the references to that document.
- `references.recheck:<target>` does that for files after a `media.*` step moved or deleted them.
- `references.guard:<target>` reads the index before deletion and answers 409 if something still
  refers to the target, unless the request agrees with `breakReferences=<n>` to leave that many documents with a broken
  reference.
- `references.referrers:<target>` and `referrersMany` list who refers to an entry. With `?deletedBy=<pipeline>`
  they also answer `refusals`, what the delete of that pipeline refuses over, and `site.refusals:<type>` adds the
  child pages and mounted collections `site.indexPath` refuses over. The shape is the helper
  `helpers/deleteRefusals`, not a contract. With `?locale=`, `content.translationRefusals`,
  `workflow.translationRefusals` and `site.translationRefusals` answer under `translation` what the removal of that
  one translation is refused for.
- `references.scan` checks every reference again via cron.
- `references.report` lists them.
- `references.rebuild` reindexes every document in place and drops the entries of documents that no
  longer exist. From its call until it succeeds, the guards and every other step that reads the index
  refuse with 503 (`details.reason` `reference-index-building`), also after a restart in between and in every other
  process on the same database. With a
  `migrations@1` provider they also refuse while a migration is not applied (`reference-index-migration-pending`), and
  from the end of a migration until the index knows what it wrote.

Targets are declared by its config: content types by name, everything else (media) by persistence
collection.

Two origins are indexed, distinguished by the `via` field of each index row: `"field"` for
`ref` fields, `"body"` for internal references **inside the block tree** — every
`kestrel:<type>:<id>` and every `{ type: "internal", collection, id }` inside a `json` field
(all languages), i.e. exactly what `site.resolveLinks` later rewrites into paths. A `<type>`
that is not a configured target is ignored. Only `ref` fields are checked for existence on save (`DANGLING_REF`); a body
reference to a target that does not exist is stored as written, while deleting the target is refused for as long
as a body references it. A ready media file whose type matches none of the patterns its field accepts (the
`accept` config of a `ref` field, `x-kestrel-accept` next to the marker in a `json` field's schema) is refused on
save (`MEDIA_TYPE_NOT_ACCEPTED`). `references.referrers`/`referrersMany`/`report`
include `via` in their output; a row without `via` reads as `"field"`.

A bare id inside a `json` field — a block's image field holding `"a1b2"` or `["a1b2", "c3d4"]` —
names no target, so the index sees it only when the field has a JSON Schema in the module's
`schemas` config (`{ "pages.body": "schemas/pages.body.json" }`, a path relative to the project
root or an inline schema). Every non-empty string at a position whose schema carries
`"x-kestrel-ref": "<target>"` is indexed with `via: "body"`:

```json
{ "type": "object", "properties": { "image": { "type": "string", "x-kestrel-ref": "media" },
  "gallery": { "type": "array", "items": { "type": "string", "x-kestrel-ref": "media" } } } }
```

The walk follows a `$ref` by JSON Pointer or `$anchor` (a marker next to a `$ref` counts), every `allOf` member, every
`oneOf`/`anyOf` branch the value can match, or every one when a stored block fits none any more, and descends
`properties`, `patternProperties`, `additionalProperties`, `prefixItems` and `items`, so nested blocks and repeaters are covered. A marker at any other place, such as under `then`,
stops the boot. A schema file is read at setup, and with `watch: true` again whenever its modification time changes. The
index rebuilds itself at boot whenever the extraction config — targets, `ref` and `json` fields,
locales, the walked part of each schema — differs from the one it was built with, so documents
written before a schema was configured are indexed without a manual `references.rebuild`.

**Hidden blocks.** A node of the block tree may carry `hidden: true` next to `id`, `type`, `props` and `slots`. The
block stays in the stored body, in its revisions, in the references index and in a transfer file that mirrors an
editor's read; it is left out wherever the tree is delivered. `true` is the only stored form: a block that is shown
again loses the key rather than storing `false`, and `false`, `"true"` or any other value counts as visible. A hidden
node is left out with its whole subtree, whatever its children carry.

- `@michaelthielemann/kestrel-contracts/helpers/blocks` is the shared rule, with no dependencies: `HIDDEN_BLOCK_KEY`
  (`"hidden"`), `HIDDEN_BLOCK_SCHEMA` (`{ "const": true }`, the fragment a node schema declares for the key),
  `isHiddenBlock(node)`, `omitHiddenBlocks(nodes)` (the tree without hidden nodes, at any depth of `slots`) and
  `omitHiddenBlocksIn(document, fields)` (the same for each named field of a document that holds an array). Neither
  function changes its input. `countHiddenBlocks(nodes)` counts the blocks `omitHiddenBlocks` leaves out (a hidden
  block once, not the hidden blocks inside it) and `hiddenBlockCounts(document, fields)` does so per named field.
  `blockFieldProblem(model, type, field)` is the check the modules below run on the
  fields they are given: it names a missing type or field and a field that is not `json`, else answers `null`.
  `hiddenBlockArgument(arg)` reads the argument of `OMIT_HIDDEN_BLOCKS_STEP` (`"site.omitHiddenBlocks"`) into its type
  and fields, or names what is wrong with it. A handler that forwards pages outside the site, such as to an external
  search, uses them as well.
- `site.omitHiddenBlocks:<type>?field=<name>[,<name>…]` in `site-default` applies the rule to the `result` of a read:
  one document, or each item of a `{ items }` list. It takes only `field`, once, which names one or more `json` fields
  of the type; an unknown type, field or argument key, a repeated `field` and a field that is not `json` fail the boot. It runs with or
  without `routes`. A public read carries it right after the step that reads the document (`site.resolve`,
  `content.get`, `content.list`), before `site.resolveLinks` — boot fails when it comes later, since `_links` would
  then name targets that only hidden blocks link to — and before `site.attachPaths` and the field cut
  (`authz.fields`). No pipeline carries it by default, and a read an editor loads a document from to save it must
  never carry it: the save would drop the hidden blocks. A signed-in visitor of the public site gets the same answer
  as anyone else.
- `delivery-static` gives the renderer the document without hidden blocks for each type that names its block fields
  in `omitHiddenBlocks` (`types: { pages: { omitHiddenBlocks: ["body"] } }`); a type without it passes every block on. The
  filter runs before `site.resolveLinks`, so it covers `renderer-plain`, which writes the whole document into the
  page, and any other renderer that reads `input.document`.
- `transfer-default` exports hidden blocks by default. A content export route that names its block fields
  (`blockFields: ["body"]`) lets each export leave them out with `omitHiddenBlocks: true` on `transfer.startExport`; the
  manifest then marks the collection with `hiddenBlocksOmitted: ["body"]`. An export whose read pipeline carries
  `site.omitHiddenBlocks` always leaves them out of the fields that step names, sets the same marker and warns at boot
  (`module-warning`, check `export-omits-hidden-blocks`). Importing a marked file counts, per entry, the hidden blocks
  of the stored document in the marked fields (`problems.hiddenBlocks`); an overwrite skips such an entry with reason
  `hidden-blocks` unless `transfer.confirm` carries `removeHiddenBlocks: true`. `transfer.check` with
  `omitHiddenBlocks: true` treats a file without the marker the same way: it drops the hidden blocks of the incoming
  documents from the `blockFields` of each collection's export route and protects the stored ones as for a marked
  file, and answers `400` when no collection of the file names `blockFields`. A marked file cannot update a
  document's visible blocks and keep its hidden ones, and media used only by hidden blocks stay in the file.

Hidden means not delivered, not confidential. A medium used only in a hidden block keeps its public URL and stays
readable by id; revisions keep the block's text for every account that may read them; an event handler receives the
document as saved, hidden blocks included; and a read pipeline without the step serves them to whoever may call it.

A slot can arrive empty: when every child of a slot is hidden, the delivered node keeps the slot as an empty array.
A block that renders a slot handles an empty one, as it would a slot the editor left empty.

**i18n** is part of the model, not a module: `localized` fields are stored per language,
`required`/`unique` apply per language. Reading with `locale` is **strict** — a missing
translation is `null`, the frontend decides what to do. `fallback: true` (step argument
`?fallback=true`) fills in from `defaultLocale` and names the origin per field in `_locales`.
Website routing is not `content@1`'s job but `site@1`'s (`site-default`, activated after
`content-default`): `site.resolve:pages?home=home&status=published` on a
wildcard route (`GET /site/*path`): `/`, `/<slug>`, `/<lang>`, `/<lang>/<slug>` — the primary
language without a prefix. A page holds the values of its own language; `&fallback=true` in that step, and `fallback: true`
in `delivery-static`, fill its empty fields from the default language. `content@1`'s own `fallback: true` fills a field from `defaultLocale`
unconditionally, since `content@1` carries no notion of "published"; every module that builds a
public view on top of it adds that on top, through `@michaelthielemann/kestrel-contracts/helpers/content-locale`'s
`publishedLocale`: it only uses `content@1`'s fallback once the default locale's own values pass the
given filter too, and narrows `_translations` to the locales that pass it themselves. `site@1`,
`delivery-static` and `content-default`'s own `get`/`list` steps (whenever their step argument
carries a fixed filter) all apply this the same way, using `narrowListTranslations` for a list page
so the narrowing is batched, not per item.

**Status** is an `enum` field the consumer defines. The rule "public only shows published" is a
pipeline concern: `content.list:pages?status=published` — a fixed filter in the step argument
that the client cannot override. That same step refuses to also carry `?fallback=true`: fallback is
status-unaware by contract, so a filtered read must never use it; combining them fails to boot,
naming the step and pointing at `site.resolve` instead.

The step argument `sortable=<field,field>` of `content.list` is no filter: it names the fields a client may sort by (fields
of the type or the system fields `id`, `createdAt`, `updatedAt`, each only when listed), and any other `sort` is `VALIDATION`. A name that is not a field of the
type fails the boot with `step-argument`. `content/default` refuses a model with a field named `sortable` or `filter`, because both are step arguments of `content.list` and neither is a fixed filter.

The step argument `filter=<field,field>` of `content.list` lets a request filter by the named fields (`?field=value`, `?field[eq]=`, `?field[in]=a,b`, and `[gte]` / `[lte]` for numbers, dates and the system timestamps; one operator per field), next to `sortable`. A fixed filter of the argument cannot be overridden. `content.list` also reports the fields it filtered on, system fields excepted, in `searchedFields` on the context, as a search does, so `authz.fields?shape=list` after it refuses a filter by a field the caller's grant does not name whole.

A type only becomes its own module once it needs *behavior* (media: upload into `blobstore@1`).
