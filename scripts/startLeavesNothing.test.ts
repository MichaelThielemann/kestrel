import dns from "node:dns";
import { copyFileSync, readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { connect, Socket } from "node:net";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Blobstore } from "../packages/contracts/src/blobstore.ts";
import { defineModule, definePipeline, ok, type RunStartEvent } from "../packages/core/src/index.ts";
import type { Context } from "../packages/core/src/context.ts";
import { MemoryBucket, memoryStore } from "../packages/ops/src/memoryStore.ts";
import { blobstoreOf } from "../packages/ops/src/replica.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";
import { bootExample, CONVERTED_EVENT, type Added } from "./exampleRelease.ts";
import { cli, copyFixture, PROJECT, query } from "./upgradeFixtureCopy.ts";

const BEFORE_THE_NIGHTLY_CHECK = new Date(2027, 1, 1, 2, 59, 30).getTime();
const NIGHT_MS = 120_000;
const MAIL = "192.0.2.10:25";
const HOOK = "192.0.2.20:80";
const DUE = "8c7242e5-2159-4f15-9047-672c8b70c191";

const delivered = (send: () => Promise<unknown>) => async (ctx: Context) => {
  await send().catch(() => undefined);
  return ok(ctx);
};

const outside = defineModule({
  name: "outside/world",
  provides: [],
  requires: [],
  configSchema: z.object({}),
  setup: async () => ({}),
  steps: () => ({
    mail: delivered(
      () =>
        new Promise((done, fail) =>
          connect({ host: "192.0.2.10", port: 25 }).once("error", fail).once("connect", done),
        ),
    ),
    call: delivered(() => fetch("http://192.0.2.20/converted", { method: "POST" })),
  }),
  describe: () => ({
    mail: { summary: "sends a mail", reads: [], writes: [] },
    call: { summary: "calls a webhook", reads: [], writes: [] },
  }),
});

const added: Added = {
  modules: { outside },
  pipelines: [
    definePipeline({ name: "mailEditors", steps: ["outside.mail"] }),
    definePipeline({ name: "callWebhook", steps: ["outside.call"] }),
  ],
  triggers: [
    { event: CONVERTED_EVENT, pipeline: "mailEditors" },
    { event: CONVERTED_EVENT, pipeline: "callWebhook" },
  ],
};

interface Night {
  network: string[];
  writes: string[];
  runs: RunStartEvent[];
  db: string;
}

function trapNetwork(seen: string[]): () => void {
  const lookup = vi.spyOn(dns.promises, "lookup").mockImplementation((host: string) => {
    seen.push(host);
    return Promise.reject(new Error("no network"));
  });
  const connected = vi.spyOn(Socket.prototype, "connect").mockImplementation(function (
    this: Socket,
    ...args: unknown[]
  ) {
    const [first] = args;
    const target: unknown = Array.isArray(first) ? first[0] : first;
    seen.push(`${String(Reflect.get(Object(target), "host"))}:${String(Reflect.get(Object(target), "port"))}`);
    process.nextTick(() => this.destroy(new Error("no network")));
    return this;
  });
  syncBuiltinESMExports();
  return () => {
    lookup.mockRestore();
    connected.mockRestore();
    syncBuiltinESMExports();
  };
}

function recorded(blobs: Blobstore, writes: string[]): Blobstore {
  return {
    ...blobs,
    put: (key, ...rest) => (writes.push(`put ${key}`), blobs.put(key, ...rest)),
    remove: (key) => (writes.push(`remove ${key}`), blobs.remove(key)),
    move: (from, to) => (writes.push(`move ${from}`), blobs.move(from, to)),
  };
}

async function night(source: { db: string; blobs: string }, localStart: boolean): Promise<Night> {
  const found: Night = {
    network: [],
    writes: [],
    runs: [],
    db: join(tempDir("kestrel-leaves-nothing-"), "kestrel.db"),
  };
  copyFileSync(source.db, found.db);
  const store = memoryStore(new MemoryBucket("live"));
  for (const entry of readdirSync(source.blobs, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    await store.put(relative(source.blobs, file), new Uint8Array(readFileSync(file)));
  }
  const release = trapNetwork(found.network);
  vi.useFakeTimers({
    now: BEFORE_THE_NIGHTLY_CHECK,
    shouldAdvanceTime: true,
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  try {
    const kestrel = await bootExample(found.db, recorded(blobstoreOf(store), found.writes), {
      localStart,
      beside: "converts",
      added,
    });
    kestrel.observe({ runStart: (run) => void found.runs.push(run) });
    await kestrel.start();
    await vi.advanceTimersByTimeAsync(NIGHT_MS);
    vi.useRealTimers();
    await kestrel.stop();
  } finally {
    vi.useRealTimers();
    release();
  }
  return found;
}

const byTrigger =
  (kind: string) =>
  ({ runs }: Night): string[] => [
    ...new Set(runs.filter(({ trigger }) => trigger.kind === kind).map(({ pipeline }) => pipeline)),
  ];
const dueNews = ({ db }: Night): string[] =>
  query(db, `SELECT "status__de" AS status FROM news WHERE "id" = '${DUE}'`)
    .map(({ status }) => String(status))
    .filter((status) => status !== "draft");

describe("a start of the release on a copy, with work of its own and a night of scheduled runs before it", () => {
  let local: Night;
  let live: Night;

  beforeAll(async () => {
    const copy = copyFixture("6.1.0", tempDir("kestrel-leaves-nothing-source-"));
    expect((await cli(["migrate", "--root", PROJECT, "--db", copy.db, "--blobs-dir", copy.blobs, "--json"])).code).toBe(
      0,
    );
    const db = new DatabaseSync(copy.db);
    db.prepare(`UPDATE workflow_schedules SET "at" = ? WHERE "documentId" = ?`).run(
      BEFORE_THE_NIGHTLY_CHECK - 1000,
      DUE,
    );
    db.exec(`UPDATE links_index SET "checkedAt" = NULL`);
    db.close();
    local = await night(copy, true);
    live = await night(copy, false);
  }, 120_000);
  afterAll(() => vi.useRealTimers());

  it.each([
    ["sends no mail", ({ network }) => network.filter((to) => to === MAIL)],
    ["calls no webhook", ({ network }) => network.filter((to) => to === HOOK)],
    [
      "sends no request of a module, such as the check of the links to other sites",
      ({ network }) => network.filter((to) => to === "example.com"),
    ],
    ["writes nothing into the store of the live app", ({ writes }) => writes],
    ["runs nothing that is scheduled", byTrigger("cron")],
    ["delivers no event", byTrigger("event")],
    ["publishes nothing whose time has come", dueNews],
  ] satisfies ReadonlyArray<[string, (night: Night) => string[]]>)(
    "%s, which the live start does",
    (_what, evidence) => {
      expect(evidence(live)).not.toEqual([]);
      expect(evidence(local)).toEqual([]);
    },
  );

  it("connects to no other address either, and leaves the schedule as it was", () => {
    expect(local.network).toEqual([]);
    expect(
      query(local.db, `SELECT "state", "claimedUntil" FROM workflow_schedules WHERE "documentId" = '${DUE}'`),
    ).toEqual([{ state: "pending", claimedUntil: 0 }]);
    expect(query(local.db, "SELECT text FROM notices")).toEqual([{ text: "converted" }]);
  });
});
