import { randomUUID } from "node:crypto";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Events } from "../events.ts";
import type { Document, Persistence, PersistenceError } from "../persistence2.ts";

/** The collection fields an applied-recovery row needs so that its event can be sent later. */
export const RECOVERY_EVENT_FIELDS = { userId: "string", eventId: "string", announced: "boolean" } as const;

/** What an applied-recovery row keeps about its event. A row without `announced` counts as announced; `userId` is kept only while the event is pending. */
export interface RecoveryEventRow extends Document {
  appliedAt: number;
  userId?: string | null;
  eventId?: string | null;
  announced?: boolean | null;
}

/** The fields to store with a recovery that was just applied to the account `userId`. */
export function pendingRecoveryEvent(userId: string): { userId: string; eventId: string; announced: false } {
  return { userId, eventId: randomUUID(), announced: false };
}

/** Removes the account id from the applied-recovery rows of `userId` and marks them as done, so that nothing is sent for a deleted account. */
export async function dropRecoveryEvents(db: Persistence, collection: string, userId: string): Promise<Result<void, PersistenceError>> {
  const dropped = await db.updateMany<RecoveryEventRow>(collection, { userId }, { userId: null, announced: true });
  return isErr(dropped) ? dropped : ok();
}

export interface RecoveryAnnouncement {
  db: Persistence;
  /** Where the events are raised; without it nothing is sent and only the rows of deleted accounts are cleared. */
  events?: Events | undefined;
  /** The ids of the stored accounts, or `undefined` when they cannot be read, which leaves every row open. */
  accounts: () => Promise<ReadonlySet<string> | undefined>;
  /** The collection of applied-recovery rows. */
  collection: string;
  /** The event to raise for each open row. */
  event: string;
  /** The module name that log lines start with. */
  module: string;
  logger: Logger;
}

const SETTLE_WAIT_MS = 1000;

async function sendOpenRows({ db, events, accounts, collection, event, module, logger }: RecoveryAnnouncement): Promise<void> {
  const later = "the next start tries again";
  const open = await db.findMany<RecoveryEventRow>(collection, { announced: false }, { sort: { appliedAt: "asc" } });
  if (isErr(open)) {
    logWarn(logger, `${module}: could not read the recoveries whose ${event} event is still to be sent (${open.error.code}); ${later}`);
    return;
  }
  if (open.value.items.length === 0) return;
  const stored = await accounts();
  if (stored === undefined) {
    logWarn(logger, `${module}: could not read the accounts, so the ${event} events of recoveries stay pending; ${later}`);
    return;
  }
  for (const row of open.value.items) {
    if (typeof row.userId !== "string") continue;
    if (!stored.has(row.userId)) {
      const dropped = await dropRecoveryEvents(db, collection, row.userId);
      if (isErr(dropped)) logWarn(logger, `${module}: could not clear the recovery of a deleted account (${dropped.error.code}); ${later}`);
      continue;
    }
    if (events === undefined) continue;
    try {
      await events.emit(event, { eventId: row.eventId, event, at: row.appliedAt, identity: { id: "recovery" }, params: {}, id: row.userId, ip: null });
    } catch (error) {
      logWarn(logger, `${module}: the ${event} event of a recovery could not be sent; ${later}`, { userId: row.userId, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const marked = await db.updateOne<RecoveryEventRow>(collection, row.id, { announced: true, userId: null });
    if (isErr(marked)) logWarn(logger, `${module}: sent the ${event} event of a recovery but could not record that (${marked.error.code}); ${later}`, { userId: row.userId });
  }
}

/**
 * Clears the rows of accounts that are gone and raises `event` for every other applied recovery not announced yet, with
 * the actor `recovery`, the account id and the time of the recovery, and marks each row once its `emit` resolved. It never rejects and the caller does not wait for it.
 * Returns the function `teardown` calls: it waits for the sending to end, at most one second.
 */
export function announceRecoveries(announcement: RecoveryAnnouncement): () => Promise<void> {
  const sending = sendOpenRows(announcement).catch((error: unknown) => {
    logWarn(announcement.logger, `${announcement.module}: could not send the ${announcement.event} events of recoveries; the next start tries again`, { error: error instanceof Error ? error.message : String(error) });
  });
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const given = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SETTLE_WAIT_MS);
    });
    await Promise.race([sending, given]);
    clearTimeout(timer);
  };
}
