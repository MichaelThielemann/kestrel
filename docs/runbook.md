# Runbook

The everyday operations of a deployed instance, with the exact commands. The tool is `kestrel-ops`;
[`operations.md`](operations.md) is the reference. Every command takes `--env <name>`, which is optional when `kestrel.environments.json` names one
environment. Where an update stands and what to do next is not listed here: `kestrel update status --env <env>` prints
the newest deploy run and every run that is still open, each ending with `next:`, the command to run.

## Check that things are in order

```
kestrel status --env prod
```

Exit 0 means no problem. Exit 1 names each one: a stale replica, a backup that is too old, a lock or an
update run no process works on any more, a clock that differs from the store's, a second instance, a backup location the
app can delete in. Set `app.replicaMaxAgeHours` and `backups.maxAgeHours` so that the first two are problems and not
warnings.

## Deploy

```
kestrel update prepare --env prod              # on a workstation, for a version or storage change
node .kestrel-ops/run.mjs deploy --env prod    # in the deploy job
```

`prepare` checks the environment, rehearses the migrations on a copy of the newest replica generation and writes the
receipt a deploy that changes package versions or has a storage migration pending needs; an ordinary deploy runs
without it. The deploy stages the release before it stops the app, then takes the verified cutover backup, promotes
the database, starts the new release and verifies it. The app is down from the stop to that start. On exit 0 the new release runs; accept it with
`kestrel update accept --env prod --run <id>`. On any other exit, `kestrel update status --env prod` names the
state and the next command.

## Check a backup

```
kestrel backup list --env prod
kestrel backup verify <id> --env prod
```

`list` shows each backup with `verified`, `FAILED verification`, `unverified` or `incomplete`, and the runs that pin it.
`verify` reads everything the backup holds again and records the result; exit 1 names the failing part or key. A
backup counts as a restore point only when it is `verified`.

## Restore an earlier state

```
kestrel backup list --env prod
kestrel restore --backup <id> --env prod
```

Pick the newest verified backup from before the damage: a backup holds the state of its moment, and a restore takes
the app back to it, which discards what was written since. The restore verifies the backup and checks that the replica
of the running app can be rebuilt, stops the app, compares the stopped state with the backup and shows what it would
drop and bring back, takes a `pre-restore` backup of the stopped state, promotes the backup's database, copies back
changed originals and starts the app. It asks for the `access-changes` answer in a production environment. A backup of
another Kestrel major is refused unless the `other-major` answer accepts it, and so is one taken with another value of
a key the stored data depends on, such as the one that seals second factors, unless the `secrets-changed` answer
accepts it.

When the damage is younger than the replica's reach (`retentionSeconds` of `replication-sqlite`, 48 hours by
default), the replica holds the state from just before it:

```
kestrel restore --at 2026-11-27T14:59:00Z --env prod
```

It rebuilds the database the replica held at that time before it stops the app; when that fails, the app keeps
running. From there it runs the same way, but leaves originals and the delivery prefix as they are: outputs of pages
created or moved after that time stay online until they are removed, and originals deleted for good since then stay
missing.

## Roll back an update

```
kestrel update rollback --env prod --run <id>
```

The command checks the cutover backup and the replica while the app runs; when one of them cannot be used, the
message ends in `nothing was stopped or changed`. Then the app stops, the state from before the update comes back
together with the previous release, and the app starts again. What editors wrote since the update is lost; the
command names it and asks for the `rollback-accepted` answer when the new release wrote anything, and always after a
run was accepted. `kestrel update status --env prod` shows the run id and whether the rollback left the app stopped,
in which case it names the deploy of the previous release.

When the replica cannot be read, what is lost cannot be named and the backup of the current state holds no database.
Take a new snapshot of the running app with `replication.snapshot` and run the command again; without one it goes on
only with the answers `unreadable-current` and `rollback-accepted`.

When nothing shows that the replica is current, the command asks `stale-replica` before it stops the app: either nobody
saved anything and the release has run for more than 24 hours or is older than 7, or the replication stands still and a stop
could lose what was saved. Take a new snapshot with
`replication.snapshot` and run the command again right away; it does not ask then.

## A deploy failed and the new release still runs

The new release serves from its start on, also while the deploy verifies it. When its verification fails and it already
wrote stored content, the deploy does not roll back: it ends with exit 1, the run reads `halted`, and the
message lists the tables the release wrote to.

```
kestrel update status --env prod
```

names the next command. While the new release runs, it is `update resume`, which verifies the release again:

```
kestrel update resume --env prod --run <id>
```

When the message says that the replica is damaged or shows nothing recent, take a new snapshot of the running app with
`replication.snapshot` first. When it names the clock or an object of the cutover backup, that has to be put right first.

Once the verification passes, `update accept` ends the run and keeps everything the new release saved:

```
kestrel update accept --env prod --run <id>
```

When the release cannot be made to pass, [roll back the update](#roll-back-an-update). That command shows what would be
lost, asks, and takes a backup before it goes back.

## Break a lock

A process that was killed leaves its lock behind, and the next writing command refuses with the run that holds it.
Check first that the process no longer runs, then run the command again with the break:

```
echo '{ "break-lock": "accept" }' > break-lock.json
kestrel update resume --env prod --run <id> --break-lock --answers break-lock.json
```

`--break-lock` works the same for `backup create`, `backup prune` and `restore`. A lock whose heartbeat is older than
30 minutes is reported by `kestrel status`; one older than two hours no longer blocks anything.
