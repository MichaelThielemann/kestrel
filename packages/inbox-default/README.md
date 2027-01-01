# inbox/default
Short messages for one signed-in user, read and removed by that user alone: a finished import, a failed export, a
password reset by someone else. A message is a type and a few parameters, never finished text; the client words it
in its own languages. The module provides no contract and knows no other module: the event-to-message mapping is the
argument of the `inbox.deliver` step, and the pipelines that call it decide which events produce messages at all.

Lasting states of the system (delivery, replication, failed events, image variants) are not messages. They describe the
system rather than one person, last until they are fixed and concern everyone with the right to see them; read them
where the system reports them, not here.

## Steps

- `inbox.deliver:<type>?to=<path>&params=<paths>&unlessActor=true` runs in a pipeline an event triggers. It stores
  one message of `<type>` for the user whose id sits at `to` in the event data (`userId` for an event a module raises
  on its own, `id` for an event of an `events.emit` step) and copies only the members `params` lists, comma
  separated, as the message's parameters, each under its path as written (`counts.failed`). A value that is not a
  string of at most 256 characters, a finite number or a boolean is left out. With `unlessActor=true` it stores
  nothing when the event's own `identity` is the recipient, so a change someone makes to their own account produces
  no message; an event without an identity stores one. A repeat of the same event stores nothing, and a user's
  oldest messages beyond `maxPerUser` are removed. `to` and `params` may not start at `identity`, `ip` or `params`:
  a message names the event, never who raised it or from where. The boot fails for a type outside `types` and for any
  argument that breaks these rules.
- `inbox.list` answers `{ items, total, unread }`: the caller's messages that have not expired, newest first, with
  `limit` (default 20, at most 100) and `offset` from the query. An item is `{ id, type, params, createdAt, read }`.
- `inbox.unread` answers `{ unread }`.
- `inbox.markRead` takes `{ ids }` (at most 200) or `{ all: true }` and marks those messages read. It answers
  `{ changed, unread }`.
- `inbox.remove` takes `{ ids }` or `{ all: true }` and removes those messages at once and for good; what stays is under
  "What is stored". It answers `{ removed, unread }`.
- `inbox.removeUser` deletes every message of the user whose id the event data holds in `id`; run it on
  `user.deleted`. It refuses a run no event started.
- `inbox.prune` deletes every message past its expiry and what is left of a removed one; run it daily.

Every step that answers a caller reads `identity` only. No step takes a user id from the request, so no one, an
administrator included, can read, count, change or remove another person's messages by id or by any other member. An
id that belongs to another user changes nothing. A request without a signed-in caller answers 401, a body that names
neither `ids` nor `all`, or both, 400.

## What is stored

One collection, `inbox_messages`, one row per message:

| Member | Content |
|---|---|
| `userId` | The recipient. |
| `type` | One of the configured `types`. |
| `params` | The parameters the step copied: strings, numbers, booleans. |
| `createdAt`, `expiresAt` | Milliseconds; `expiresAt` is `createdAt` plus `retentionDays`. |
| `read` | Whether the user marked it read: yes or no, never a time. |
| `sourceEventId` | The type and event id the message came from; unique, so a redelivered event stores nothing twice until the message expires. |

Nothing else about the user is stored: no time of reading, no actor, no address. The module raises no event and writes
no audit entry. A message that has expired is hidden at once and deleted by `inbox.prune`.

A message the user removes, and one pushed out beyond `maxPerUser`, is emptied at once: of its row only the id, `sourceEventId` and
`expiresAt` stay, with no recipient, no parameters, no read state and no time of removal. So a redelivery of its event does not bring it
back. No step lists, counts or changes such a row, and `inbox.prune` deletes it when the message would have expired.
`sourceEventId` names the event and not the person; where another module keeps the event under that id, such as the audit
log, its own record says whom it concerned. `inbox.removeUser` deletes the messages of the account with their rows; what the user had removed before names no one and goes with `inbox.prune`.
An event delivered only after the `user.deleted` of its recipient stores a message for the deleted account, which nobody can
read and `inbox.prune` deletes after `retentionDays`.

## Config

`types` (required) lists the message types the instance may store, such as `transfer.finished`; a name is lower-case
words separated by dots. `retentionDays` (default 30) is how long a message lasts, read or not. `maxPerUser` (default
100) is how many messages one user holds.

```ts
{ use: "@michaelthielemann/kestrel-inbox-default", config: { types: ["account.updated"], retentionDays: 30 } }
// GET  /admin/inbox          authn.requireUser > authz.requireRole > inbox.list
// POST /admin/inbox/read     authn.requireUser > authz.requireRole > inbox.markRead
// event user.updated         inbox.deliver:account.updated?to=id&unlessActor=true
// event user.deleted         inbox.removeUser
// cron                       inbox.prune
```

The messages concern a person's own account and jobs, and with `workflow.missed` of `workflow-default` an entry the person
planned a transition of: `params` then holds the entry, the planned time and the reason. A project that stores them keeps
a per-user record, so settle who may know about it, such as a staff representation or a data-protection officer, before
turning it on.

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-inbox-default` – module `inbox/default`: provides no contract; requires `persistence@2`.

| Config | Type | Required | Default |
|---|---|---|---|
| `retentionDays` | integer | no | `30` |
| `maxPerUser` | integer | no | `100` |
| `types` | array | yes | – |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `inbox.deliver:<arg>` | Store a <arg> message for the user whose id the event data holds in <to>. A repeat of the same event stores nothing and the user's oldest messages beyond 100 go; refuses a run no event started | `payload` | `result` | object | { delivered: "stored" \| "duplicate" \| "skipped", reason?: string, … } | 400 a run no event started, or event data without an eventId | – | no |
| `inbox.list` | The caller's messages that have not expired, newest first, with the total and the unread count; only the signed-in caller's own, whatever the request names | `identity`, `payload` | `result` | ?limit: integer, offset: integer | { items: object[], total: number, unread: number, … } | 401 no signed-in caller | – | yes |
| `inbox.unread` | How many of the caller's messages are unread and have not expired; only the signed-in caller's own, whatever the request names | `identity` | `result` | – | { unread: number, … } | 401 no signed-in caller | – | yes |
| `inbox.markRead` | Mark the caller's messages named in `ids`, or every one with `all: true`, as read; only the signed-in caller's own, whatever the request names. Ids of other users' messages change nothing | `identity`, `payload` | `result` | { ids?: string[], all?: true } | { changed: number, unread: number, … } | 400 neither ids nor all, or both, or more than 200 ids; 401 no signed-in caller | – | yes |
| `inbox.remove` | Delete the caller's messages named in `ids`, or every one with `all: true`, at once and for good, except the id of the event, which goes on refusing a repeat, and the expiry; only the signed-in caller's own, whatever the request names. Ids of other users' messages change nothing | `identity`, `payload` | `result` | { ids?: string[], all?: true } | { removed: number, unread: number, … } | 400 neither ids nor all, or both, or more than 200 ids; 401 no signed-in caller | – | yes |
| `inbox.removeUser` | Delete every message of the user whose id the event data holds in `id`, e.g. on user.deleted; refuses a run no event started | `payload` | `result` | object | { removed: number, … } | 400 a run no event started, or event data without a user id | – | no |
| `inbox.prune` | Delete the messages of every user that have expired, and what is left of the removed ones at the same time | – | `result` | – | { removed: number, … } | – | – | no |

Pipelines in `examples/minimal` using these steps:

- **inboxAccountUpdated** (event user.updated): **`inbox.deliver:account.updated?to=id&unlessActor=true`**
- **inboxMessages** (GET /admin/inbox): `authn.requireUser` → `authz.requireRole` → **`inbox.list`**
- **inboxNewsMissed** (event workflow.missed): `workflow.loadMissed:news` → `authn.checkRecipient:userId?permission=news.manage` → **`inbox.deliver:workflow.missed?to=userId&params=collection,id,locale,transition,plannedAt,blocked.code,blocked.details.locale,blocked.details.total,blocked.details.latenessSeconds`**
- **inboxUnread** (GET /admin/inbox/unread): `authn.requireUser` → `authz.requireRole` → **`inbox.unread`**
- **markInboxRead** (POST /admin/inbox/read): `authn.requireUser` → `authz.requireRole` → **`inbox.markRead`**
- **pruneInbox** (cron 20 3 * * *): **`inbox.prune`**
- **removeInboxMessages** (POST /admin/inbox/remove): `authn.requireUser` → `authz.requireRole` → **`inbox.remove`**
- **removeUserInbox** (event user.deleted): **`inbox.removeUser`**

<!-- kestrel-docs:end -->
