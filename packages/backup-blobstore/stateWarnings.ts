const COMPARE =
  "names and clocks do not prove which state is the right one, so compare the content of both when something is missing";

const useVersion = (key: string, version: string): string =>
  `call backup.restore with the key ${version} and restart on the same disk, or copy it and its checksum over ${key} and ${key}-sha256 and start again on an empty disk`;

/** How to make the file `key` of the store, downloaded before, a backup that a start restores: the check and the checksum to write. */
export const repairByHand = (key: string): string =>
  `check it with SQLite's integrity_check, then write {"sha256": <hex of the file>, "size": <bytes>} over ${key}-sha256; with signingKey, set requireSignatures: false for that start, since this checksum has no signature`;

/** The warning of a restore that took the version `restored`, named after a later time than the version `holds`, which has the state of `key`. */
export const statesDiffer = (key: string, holds: string, restored: string): string =>
  `backup/blobstore: the latest backup ${key} and its newest kept version hold different states, as after an upload that failed and arrived later or two processes that back up at the same time, so ${restored} was restored; ${COMPARE}; ${holds} has the state of ${key} until the rotation removes it: to use it, ${useVersion(key, holds)}`;

/** The warning of a restore that took the version `restored`, whose state the checksum of `key` names, because nothing vouches for what `key` holds. */
export const unknownLatest = (key: string, restored: string): string =>
  `backup/blobstore: the latest backup ${key} matches neither its checksum nor a kept version, as after damage, an upload that failed and arrived later or two processes that back up at the same time, so ${restored} was restored, the newest kept version, whose state the checksum of ${key} names; the next backup.run replaces ${key}, which can be the only copy of its state: unless one ran since, keep a copy of ${key} now; ${COMPARE}; to use the copy, ${repairByHand(key)}, write the copy over ${key} and start again on an empty disk`;

/** The warning of a restore that took `key` although its newest kept version `newest` holds another state. */
export const newestDiffers = (key: string, newest: string): string =>
  `backup/blobstore: the latest backup ${key} was restored, but ${newest}, the newest kept version, holds another state, as after two processes that backed up at the same time, uploads that failed and arrived later, a backup.run that stopped after it wrote the version, or another version copied over the latest backup; ${COMPARE}; to use that version, ${useVersion(key, newest)}`;
