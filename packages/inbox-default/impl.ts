import { isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";

export const MESSAGES = "inbox_messages";

const DAY_MS = 86_400_000;
const CAP_BATCH = 500;

export interface InboxConfig {
  retentionDays: number;
  maxPerUser: number;
  types: string[];
}

/** A value a message keeps beside its type: nothing nested, so a message never carries more than the step names. */
export type MessageParam = string | number | boolean;

export interface NewMessage {
  userId: string;
  type: string;
  params: Record<string, MessageParam>;
  /** Names the event the message came from; a second message with the same value is not stored. */
  sourceEventId: string;
}

/** A message as its owner sees it: never the recipient or the event it came from. */
export interface InboxMessage {
  id: string;
  type: string;
  params: Record<string, MessageParam>;
  createdAt: number;
  read: boolean;
}

export interface InboxPage {
  items: InboxMessage[];
  /** Every live message of the user, not only those on the page. */
  total: number;
  /** The live messages of the user not read yet. */
  unread: number;
}

/** Which of a user's messages a call reaches: the listed ids, or every one. */
export type Selection = { ids: readonly string[] } | { all: true };

export interface InboxDeps {
  db: Persistence;
  now?: () => number;
}

export interface Inbox {
  /** Stores one message and empties the user's oldest beyond `maxPerUser` as `remove` does; answers `duplicate` when `sourceEventId` was stored before, until that message would have expired. */
  deliver(message: NewMessage): Promise<Result<"stored" | "duplicate", PersistenceError>>;
  list(userId: string, options: { limit: number; offset: number }): Promise<Result<InboxPage, PersistenceError>>;
  unread(userId: string): Promise<Result<number, PersistenceError>>;
  /** Marks the selected messages of the user read and answers how many changed. */
  markRead(userId: string, selection: Selection): Promise<Result<number, PersistenceError>>;
  /** Empties the selected messages of the user for good and answers how many went: of a row stay its id, `sourceEventId`, which goes on refusing the event, and `expiresAt`, when `prune` deletes it. One that names no event is deleted. */
  remove(userId: string, selection: Selection): Promise<Result<number, PersistenceError>>;
  /** Deletes every message of the user. */
  removeUser(userId: string): Promise<Result<number, PersistenceError>>;
  /** Deletes the messages past their expiry, of every user, and what `remove` left of them. */
  prune(): Promise<Result<number, PersistenceError>>;
}

interface MessageRow extends Document {
  userId: string;
  type: string;
  params: Record<string, MessageParam>;
  createdAt: number;
  expiresAt: number;
  read: boolean;
  sourceEventId: string;
}

const EMPTIED = { userId: null, type: null, params: null, createdAt: null, read: null };

function viewOf(row: MessageRow): InboxMessage {
  return { id: row.id, type: row.type, params: row.params, createdAt: row.createdAt, read: row.read };
}

export async function createInbox(config: InboxConfig, deps: InboxDeps): Promise<Inbox> {
  const { db } = deps;
  const clock = deps.now ?? Date.now;

  const prepared = await db.ensureCollection(
    MESSAGES,
    {
      userId: "string",
      type: "string",
      params: "json",
      createdAt: "number",
      expiresAt: "number",
      read: "boolean",
      sourceEventId: { type: "string", unique: true },
    },
    { indexes: [["userId", "createdAt"], ["expiresAt"]] },
  );
  if (isErr(prepared)) throw new Error(`inbox/default: cannot prepare "${MESSAGES}": ${prepared.error.message}`);

  const live = (userId: string): Record<string, unknown> => ({ userId, expiresAt: { gt: clock() } });
  const selected = (userId: string, selection: Selection): Record<string, unknown> => ({
    ...live(userId),
    ...("all" in selection ? {} : { id: { in: [...selection.ids] } }),
  });

  const empty = async (filter: Record<string, unknown>): Promise<Result<number, PersistenceError>> => {
    const deleted = await db.deleteMany(MESSAGES, { ...filter, sourceEventId: null });
    if (isErr(deleted)) return deleted;
    const emptied = await db.updateMany(MESSAGES, filter, EMPTIED);
    return isErr(emptied) ? emptied : ok(deleted.value + emptied.value);
  };

  const trim = async (userId: string): Promise<Result<void, PersistenceError>> => {
    for (;;) {
      const excess = await db.findMany<MessageRow>(
        MESSAGES,
        { userId },
        { sort: { createdAt: "desc" }, offset: config.maxPerUser, limit: CAP_BATCH, withTotal: false },
      );
      if (isErr(excess)) return excess;
      if (excess.value.items.length === 0) return ok(undefined);
      const removed = await empty({ userId, id: { in: excess.value.items.map((row) => row.id) } });
      if (isErr(removed)) return removed;
      if (excess.value.items.length < CAP_BATCH) return ok(undefined);
    }
  };

  return {
    async deliver(message) {
      const at = clock();
      const created = await db.createOne<MessageRow>(MESSAGES, {
        userId: message.userId,
        type: message.type,
        params: message.params,
        createdAt: at,
        expiresAt: at + config.retentionDays * DAY_MS,
        read: false,
        sourceEventId: message.sourceEventId,
      });
      if (isErr(created)) return created.error.code === "CONFLICT" ? ok("duplicate") : created;
      const trimmed = await trim(message.userId);
      if (isErr(trimmed)) return trimmed;
      return ok("stored");
    },

    async list(userId, options) {
      const page = await db.findMany<MessageRow>(MESSAGES, live(userId), {
        sort: { createdAt: "desc" },
        limit: options.limit,
        offset: options.offset,
        withTotal: true,
      });
      if (isErr(page)) return page;
      const unread = await db.count(MESSAGES, { ...live(userId), read: false });
      if (isErr(unread)) return unread;
      return ok({ items: page.value.items.map(viewOf), total: page.value.total, unread: unread.value });
    },

    unread(userId) {
      return db.count(MESSAGES, { ...live(userId), read: false });
    },

    markRead(userId, selection) {
      return db.updateMany<MessageRow>(MESSAGES, { ...selected(userId, selection), read: false }, { read: true });
    },

    remove(userId, selection) {
      return empty(selected(userId, selection));
    },

    removeUser(userId) {
      return db.deleteMany(MESSAGES, { userId });
    },

    prune() {
      return db.deleteMany(MESSAGES, { expiresAt: { lte: clock() } });
    },
  };
}
