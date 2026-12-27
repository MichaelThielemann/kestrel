import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createReferencesDefault, INDEX, type IndexEntry, type References } from "./impl.ts";
import { site, targets } from "./site.fixture.ts";

const RUNS = 300;
const STEPS = 4_000;
const FILES = ["f0", "f1", "f2"];
const CALLS = [
  "findMany",
  "findOne",
  "count",
  "createOne",
  "createMany",
  "updateOne",
  "updateMany",
  "deleteMany",
] as const;

function seeded(seed: number): (below: number) => number {
  let state = seed + 1;
  return (below) => {
    state = Math.imul(state ^ (state >>> 15), 1 | state) >>> 0;
    state = (state + 0x6d2b79f5) >>> 0;
    const mixed = Math.imul(state ^ (state >>> 7), 61 | state) >>> 0;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

const inGroup = new AsyncLocalStorage<true>();

type Release = "earlier" | "next";
interface Process {
  release: Release;
  refs: References;
  calls: Array<() => void>;
  open: number;
}

async function run(seed: number): Promise<string[]> {
  const pick = seeded(seed);
  vi.spyOn(Math, "random").mockImplementation(() => pick(1_000) / 1_000);
  const one = <T>(of: readonly T[]): T => of[pick(of.length)]!;
  const { docs, content, add } = site();
  const db = createFakePersistence();
  db.acquireTimeoutMs = 1e9;
  const processes = new Set<Process>();
  const wrong: string[] = [];
  let changes = 0;
  let killed = false;
  let mixed = false;

  const change = (): Record<string, unknown> => ({
    hero: null,
    photo: one([null, ...FILES]),
    body: { image: one(FILES) },
  });
  const pages = ["a", "c", "e"].map((id) => add({ ...change(), id, type: "pages" }));
  const people = ["b", "d"].map((id) => add({ ...change(), id, type: "people" }));
  const usersOf = (release: Release, file: string): string[] =>
    release === "earlier"
      ? []
      : [...docs.values()]
          .filter(({ type, body, photo }) => (type === "pages" && isRecord(body) ? body.image : photo) === file)
          .map(({ id }) => id)
          .sort();

  const start = (release: Release): Process => {
    const calls: Process["calls"] = [];
    const turn = (): Promise<void> =>
      inGroup.getStore() === true ? Promise.resolve() : new Promise((resolve) => calls.push(resolve));
    const gated = CALLS.map((name) => {
      const call = boundaryCast<(...args: unknown[]) => Promise<unknown>>(Reflect.get(db, name), "host");
      return [name, async (...args: unknown[]) => (await turn(), call(...args))] as const;
    });
    const store = boundaryCast<Persistence>({ ...db, ...Object.fromEntries(gated) }, "host");
    const model = content.model();
    const people = { kind: "multi" as const, fields: { photo: { type: "ref" as const, to: "media" } } };
    const read: Content = {
      ...content,
      model: () => (release === "earlier" ? model : { ...model, types: { ...model.types, people } }),
      get: async (...args) => (await turn(), content.get(...args)),
      list: async (...args) => (await turn(), content.list(...args)),
    };
    const image = release === "earlier" ? { type: "string" } : { type: "string", "x-kestrel-ref": "media" };
    const refs = createReferencesDefault(
      { targets, schemas: { "pages.body": { schema: { type: "object", properties: { image } } } } },
      read,
      store,
      () => 1,
      createFakeMedia(),
    );
    const started: Process = { release, refs, calls, open: 0 };
    refs.watchReads({ outdated: () => begin(started, () => refs.reconcile()), pending: () => {} });
    mixed ||= release === "earlier";
    processes.add(started);
    return started;
  };

  const begin = (by: Process, work: () => Promise<unknown>): void => {
    by.open += 1;
    void work()
      .catch((thrown: unknown) => wrong.push(`threw ${String(thrown)}`))
      .finally(() => (by.open -= 1));
  };

  const ask = async ({ refs, release }: Process): Promise<void> => {
    const file = one(FILES);
    const before = changes;
    const expected = usersOf(release, file);
    const answer = await refs.referrers("media", file);
    if (!answer.ok || before !== changes) return;
    const found = answer.value.map(({ id }) => id);
    const missing = expected.filter((id) => !found.includes(id));
    if (missing.length > 0)
      wrong.push(`${release} answers that ${missing.length} of ${expected.length} entries do not use ${file}`);
  };

  const rebuild = async ({ refs }: Process): Promise<void> => {
    const rebuilt = await refs.rebuild();
    if (!rebuilt.ok && !mixed) wrong.push(`a rebuild fails beside its own release alone: ${rebuilt.error.message}`);
  };

  const settle = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  const save = async (by: Process): Promise<void> => {
    const type = by.release === "earlier" ? "pages" : one(["pages", "people"]);
    const id = one(type === "pages" ? pages : people);
    docs.set(id, { ...docs.get(id)!, ...change() });
    changes += 1;
    let done = false;
    const saved = inGroup.run(true, () => by.refs.index(type, id)).finally(() => (done = true));
    for (let turn = 0; !done; turn += 1) {
      if (turn === STEPS) throw new Error(`seed ${seed}: a save does not come to an end`);
      await settle();
      if (!done) vi.advanceTimersByTime(50);
    }
    expectOk(await saved);
  };

  let running: Process | null = null;
  const step = async (): Promise<void> => {
    const waiting = [...processes].filter(({ calls }) => calls.length > 0);
    if (running === null || !waiting.includes(running) || pick(12) === 0)
      running = waiting.length === 0 ? null : one(waiting);
    if (running === null) vi.advanceTimersByTime(50);
    else running.calls.shift()?.();
    await settle();
  };

  begin(start("next"), async () => expectOk(await [...processes][0]!.refs.reconcile()));
  for (let turn = 0; turn < 250; turn += 1) {
    const by = one([...processes]);
    const action = pick(80);
    if (action < 2 && processes.size < 4) {
      const started = start(one(["earlier", "next"]));
      begin(started, () => started.refs.reconcile());
    } else if (action === 2) begin(by, () => rebuild(by));
    else if (action === 3 && processes.size > 1) killed = processes.delete(by);
    else if (action < 6) await save(by);
    else if (action < 9) begin(by, () => ask(by));
    else if (action === 9) vi.advanceTimersByTime(6_000);
    else await step();
  }
  const finish = async (): Promise<void> => {
    for (let turn = 0; [...processes].some(({ open }) => open > 0); turn += 1) {
      if (turn === STEPS) throw new Error(`seed ${seed} does not come to an end`);
      await step();
    }
  };
  await finish();

  processes.clear();
  const last = start("next");
  begin(last, async () => expectOk(await last.refs.reconcile()));
  await finish();
  for (const file of FILES) {
    const found = expectOk(await db.findMany<IndexEntry>(INDEX, { toId: file })).items.map(({ fromId }) => fromId);
    const users = usersOf("next", file);
    const missing = users.filter((id) => !found.includes(id));
    if (missing.length > 0) wrong.push(`the complete index lacks ${missing.length} users of ${file}`);
    if (!killed && found.length > users.length)
      wrong.push(`the complete index holds ${found.length} users of ${file} instead of ${users.length}`);
  }
  return wrong;
}

describe("processes of two releases that build, save, ask and stop in any order", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("never answer that a file in use is not used, and leave no reference over unless one of them stops halfway", async () => {
    const failed: string[] = [];
    for (let seed = 0; seed < RUNS; seed += 1) failed.push(...(await run(seed)).map((what) => `seed ${seed}: ${what}`));
    expect(failed).toEqual([]);
  }, 60_000);
});
