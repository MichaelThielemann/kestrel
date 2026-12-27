import { describe, expect, it } from "vitest";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "../errors.ts";
import type { Events } from "../events.ts";
import type { Persistence } from "../persistence2.ts";
import { createFakePersistence } from "../testing/fakePersistence.ts";
import { expectOk } from "../testing/result.ts";
import {
  announceRecoveries,
  pendingRecoveryEvent,
  RECOVERY_EVENT_FIELDS,
  type RecoveryAnnouncement,
} from "./events.recovery.ts";
import { storageFailure } from "./storage-reason.ts";

const COLLECTION = "recoveries";
const full = storageFailure("persistence: could not write", Object.assign(new Error("disk full"), { code: "ENOSPC" }));
const cause = {
  error: "persistence: could not write: no space left",
  cause: "disk full (ENOSPC)",
  code: "TRANSIENT",
  reason: "storage-full",
  hint: "free space or raise the quota",
};

async function warned(
  broken: Partial<Persistence>,
  more: Partial<RecoveryAnnouncement> = {},
): Promise<Array<{ message: string; data: unknown }>> {
  const db = createFakePersistence();
  expectOk(await db.ensureCollection(COLLECTION, { appliedAt: "number", ...RECOVERY_EVENT_FIELDS }));
  expectOk(await db.createOne(COLLECTION, { id: "r1", appliedAt: 1, ...pendingRecoveryEvent("account-1") }));
  const lines: Array<{ message: string; data: unknown }> = [];
  const keep = (message: string, data?: unknown): void => void lines.push({ message, data });
  const logger: Logger = { step() {}, info: keep, warn: keep, error: keep };
  const events: Events = { emit: async () => {}, on: () => () => {} };
  await announceRecoveries({
    db: { ...db, ...broken },
    events,
    accounts: async () => ok(new Set(["account-1"])),
    collection: COLLECTION,
    event: "user.passwordSet",
    module: "probe",
    logger,
    ...more,
  })();
  return lines;
}

describe("the warnings of a recovery whose event stays pending", () => {
  it("name the cause and its fix when the recoveries cannot be read", async () => {
    expect(await warned({ findMany: async () => err(full) })).toEqual([
      {
        message:
          "probe: could not read the recoveries whose user.passwordSet event is still to be sent; the next start tries again",
        data: expect.objectContaining(cause) as unknown,
      },
    ]);
  });

  it("name the cause and its fix when the accounts cannot be read", async () => {
    expect(await warned({}, { accounts: async () => err(full) })).toEqual([
      {
        message:
          "probe: could not read the accounts, so the user.passwordSet events of recoveries stay pending; the next start tries again",
        data: expect.objectContaining(cause) as unknown,
      },
    ]);
  });

  it("name the cause but no account when the row of a deleted account cannot be cleared", async () => {
    const lines = await warned({ updateMany: async () => err(full) }, { accounts: async () => ok(new Set()) });
    expect(lines).toEqual([
      {
        message: "probe: could not clear the recovery of a deleted account; the next start tries again",
        data: expect.objectContaining(cause) as unknown,
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("account-1");
  });

  it("name the cause when the event was sent but not recorded", async () => {
    expect(await warned({ updateOne: async () => err(full) })).toEqual([
      {
        message:
          "probe: sent the user.passwordSet event of a recovery but could not record that; the next start tries again",
        data: expect.objectContaining({ ...cause, userId: "account-1" }) as unknown,
      },
    ]);
  });

  it("name the error of a refused event", async () => {
    const events: Events = {
      emit: async () => Promise.reject(new Error("the queue is read-only")),
      on: () => () => {},
    };
    expect(await warned({}, { events })).toEqual([
      {
        message: "probe: the user.passwordSet event of a recovery could not be sent; the next start tries again",
        data: expect.objectContaining({ userId: "account-1", error: "the queue is read-only" }) as unknown,
      },
    ]);
  });
});
