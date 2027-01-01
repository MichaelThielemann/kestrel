import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { checksumDocument, checksumKey, versionKey } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const KEY = "backups/db";
const SIGNING_KEY = "a-signing-key-of-at-least-thirty-two-characters";
const OLDER = versionKey(KEY, Date.UTC(2026, 0, 1));
const NEWER = versionKey(KEY, Date.UTC(2026, 0, 2));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

async function startWith(
  objects: Record<string, [content: string, summed: string]>,
  signingKey?: string,
  byHand: Record<string, string> = {},
) {
  const dir = tempDir("kestrel-backup-states-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = createFakeBlobstore();
  for (const [objectKey, [content, summed]] of Object.entries(objects)) {
    expectOk(await store.put(objectKey, bytes(content)));
    const signed = signingKey === undefined ? undefined : { signingKey, key: KEY, objectKey };
    expectOk(await store.put(checksumKey(KEY, objectKey), checksumDocument(bytes(summed), signed)));
  }
  for (const [objectKey, content] of Object.entries(byHand)) {
    expectOk(await store.put(objectKey, bytes(content)));
    expectOk(await store.put(checksumKey(KEY, objectKey), checksumDocument(bytes(content))));
  }
  const warnings: string[] = [];
  const deps: Deps = {
    get: <T>(): T => boundaryCast<T>(store, "host"),
    find: <T>(): T | undefined => undefined,
    logger: { ...silentLogger, warn: (message) => void warnings.push(message) },
    root: dir,
    bootStartedAt: Date.now(),
    eventTriggers: [],
  };
  const file = join(dir, "site.db");
  const config = { file, source: `${file}.snapshot`, key: KEY, versions: 3, signingKey };
  const requireSignatures = Object.keys(byHand).length === 0;
  const instance = await module.setup(configSchema.parse({ ...config, requireSignatures }), deps);
  cleanups.push(() => module.teardown?.(instance));
  return { found: readFileSync(file, "utf8"), health: module.health?.(instance), warnings };
}

it.each([undefined, SIGNING_KEY])(
  "a start that took the newest version for a latest backup nothing vouches for says so in its health, with signingKey %s",
  async (signingKey) => {
    const started = await startWith({ [KEY]: ["late", "two"], [NEWER]: ["two", "two"] }, signingKey);
    expect(started.found).toBe("two");
    expect(started.health).toEqual({ ok: true, note: expect.stringContaining(`${NEWER} was restored`) as unknown });
    const note = started.health?.ok === true ? (started.health.note ?? "") : "";
    expect(note).toContain(`keep a copy of ${KEY} now`);
    expect(note).toContain(`over ${KEY}-sha256`);
    expect(note).toContain("requireSignatures: false");
    expect(note).toContain("This note goes away with the next start");
    expect(started.warnings).toEqual([expect.stringContaining(`${NEWER} was restored`)]);
  },
);

it("a start that took a later named version than the one with the state of the latest backup names both in its health", async () => {
  const started = await startWith({ [KEY]: ["one", "two"], [OLDER]: ["one", "one"], [NEWER]: ["two", "two"] });
  expect(started.found).toBe("two");
  expect(started.health).toEqual({ ok: true, note: expect.stringContaining(`${NEWER} was restored`) as unknown });
  expect(started.health).toMatchObject({
    note: expect.stringContaining(`${OLDER} has the state of ${KEY}`) as unknown,
  });
});

it("a start from a latest backup that differs from the newest version names that version in its health", async () => {
  const started = await startWith({ [KEY]: ["one", "one"], [NEWER]: ["two", "two"] });
  expect(started.found).toBe("one");
  expect(started.health).toEqual({
    ok: true,
    note: expect.stringContaining(
      `${KEY} was restored, but ${NEWER}, the newest kept version, holds another state`,
    ) as unknown,
  });
});

it("a start from a latest backup that the newest version confirms has no note", async () => {
  const started = await startWith({ [KEY]: ["two", "two"], [OLDER]: ["one", "one"], [NEWER]: ["two", "two"] });
  expect(started).toEqual({ found: "two", health: { ok: true }, warnings: [] });
});

it("a copy written back with a checksum made by hand is restored with requireSignatures: false, as the note says", async () => {
  const started = await startWith({ [NEWER]: ["two", "two"] }, SIGNING_KEY, { [KEY]: "late" });
  expect(started.found).toBe("late");
});
