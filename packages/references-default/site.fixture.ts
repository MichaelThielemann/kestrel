import { randomUUID } from "node:crypto";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence, matchesFilter } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { ok, type Result } from "@michaelthielemann/kestrel/result";

const model: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: "text",
        parent: { type: "ref", to: "pages" },
        hero: { type: "ref", to: "media" },
        text: "richtext",
        body: "json",
      },
    },
    notes: { kind: "multi", fields: { text: "text" } },
  },
};
export const targets = { pages: { content: "pages" }, media: { media: true as const } };

export interface Hooks {
  get?: ((id: string) => Promise<void> | void) | undefined;
  list?: (() => Result<void, KestrelError<"TRANSIENT">>) | undefined;
}

export interface Site {
  content: Content;
  docs: Map<string, ContentDocument>;
  hooks: Hooks;
  add: (data?: Record<string, unknown>) => string;
}

export function site(count = 0): Site {
  const docs = new Map<string, ContentDocument>();
  const hooks: Hooks = {};
  const notNeeded = () => Promise.reject(new Error("not needed"));
  const add = (data: Record<string, unknown> = {}): string => {
    const id = typeof data.id === "string" ? data.id : randomUUID();
    docs.set(id, { createdAt: 1, updatedAt: 1, type: "pages", hero: "m1", ...data, id });
    return id;
  };
  const content: Content = {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    async get(type, id = "") {
      const doc = docs.get(id);
      await hooks.get?.(id);
      return ok(doc?.type === type ? { ...doc } : null);
    },
    async list(type, filter = {}, options = {}) {
      const failed = hooks.list?.();
      if (failed?.ok === false) return failed;
      const all = [...docs.values()].filter((doc) => doc.type === type && matchesFilter(doc, filter));
      if (options.sort?.id !== undefined) all.sort((a, b) => (a.id < b.id ? -1 : 1));
      const offset = options.offset ?? 0;
      return ok({
        items: all.slice(offset, options.limit === undefined ? undefined : offset + options.limit),
        total: all.length,
      });
    },
    create: notNeeded,
    set: notNeeded,
    update: notNeeded,
    remove: notNeeded,
    removeTranslation: notNeeded,
  };
  for (let i = 0; i < count; i += 1) add();
  return { content, docs, hooks, add };
}

/** A store that says it belongs to this process alone. */
export const soleStore = (): Persistence & { exclusive: true } => ({ ...createFakePersistence(), exclusive: true });

export interface Gate {
  open: () => void;
  waiting: Promise<void>;
}

export function gatesAt(hooks: Hooks, ...reads: number[]): Gate[] {
  const held = reads.map((at) => {
    let open = (): void => {};
    let arrive = (): void => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const waiting = new Promise<void>((resolve) => (arrive = resolve));
    return { at, open, arrive, opened, waiting };
  });
  let read = 0;
  hooks.get = async () => {
    read += 1;
    const gate = held.find(({ at }) => at === read);
    if (gate === undefined) return;
    gate.arrive();
    await gate.opened;
  };
  return held;
}

export function gateAt(hooks: Hooks, reads: number): Gate {
  return gatesAt(hooks, reads)[0]!;
}
