export interface PresenceConfig {
  /** How long an entry lasts after its last touch. */
  ttlSeconds: number;
  /** The most entries held at once; a new entry beyond it pushes out the one touched longest ago. */
  maxEntries: number;
}

export interface Presence {
  /** Marks `identity`, shown as `name`, as present on `record` until `ttlSeconds` from now, and returns the names of every other identity present on `record`, sorted. */
  touch(record: string, identity: string, name: string): string[];
  /** The names of every identity but `identity` present on `record`, sorted. Marks no one and changes no entry. */
  peek(record: string, identity: string): string[];
  /** Removes the entry of `identity` on `record`; `false` when there was none. */
  leave(record: string, identity: string): boolean;
  /** Removes every entry of `identity`, returning how many there were. */
  leaveAll(identity: string): number;
  /** The number of entries held, expired ones not yet dropped included. */
  size(): number;
  /** Drops every entry. */
  clear(): void;
}

interface Entry {
  record: string;
  identity: string;
  name: string;
  expiresAt: number;
}

function entryKey(record: string, identity: string): string {
  return JSON.stringify([record, identity]);
}

/**
 * An in-memory presence table. Entries are kept in the order of their last touch, so with one lifetime for all of them
 * the first entry is always the one to expire, and to be pushed out, first.
 */
export function createPresenceMemory(config: PresenceConfig, now: () => number = () => performance.now()): Presence {
  const entries = new Map<string, Entry>();
  const byRecord = new Map<string, Map<string, Entry>>();

  const remove = (key: string, entry: Entry): void => {
    entries.delete(key);
    const present = byRecord.get(entry.record);
    if (present === undefined) return;
    present.delete(entry.identity);
    if (present.size === 0) byRecord.delete(entry.record);
  };

  const dropExpired = (t: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt > t) return;
      remove(key, entry);
    }
  };

  const evictOldest = (): void => {
    const first = entries.entries().next();
    if (first.done !== true) remove(first.value[0], first.value[1]);
  };

  const othersOn = (record: string, identity: string, t: number): string[] =>
    [...(byRecord.get(record)?.values() ?? [])]
      .filter((other) => other.identity !== identity && other.expiresAt > t)
      .map((other) => other.name)
      .sort((a, b) => a.localeCompare(b));

  return {
    touch(record, identity, name) {
      const t = now();
      dropExpired(t);
      const key = entryKey(record, identity);
      const existing = entries.get(key);
      if (existing !== undefined) remove(key, existing);
      while (entries.size >= config.maxEntries) evictOldest();
      const entry: Entry = { record, identity, name, expiresAt: t + config.ttlSeconds * 1000 };
      entries.set(key, entry);
      const present = byRecord.get(record) ?? new Map<string, Entry>();
      present.set(identity, entry);
      byRecord.set(record, present);
      return othersOn(record, identity, t);
    },
    peek: (record, identity) => othersOn(record, identity, now()),
    leave(record, identity) {
      const key = entryKey(record, identity);
      const entry = entries.get(key);
      if (entry === undefined) return false;
      remove(key, entry);
      return true;
    },
    leaveAll(identity) {
      let removed = 0;
      for (const [key, entry] of entries) {
        if (entry.identity !== identity) continue;
        remove(key, entry);
        removed += 1;
      }
      return removed;
    },
    size: () => entries.size,
    clear() {
      entries.clear();
      byRecord.clear();
    },
  };
}
