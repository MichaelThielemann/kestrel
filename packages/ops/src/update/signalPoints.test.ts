import { EventEmitter } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ok } from "@michaelthielemann/kestrel";
import type { ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { jsonBytes } from "../layout.ts";
import { listGenerations, markerKey } from "../replica.ts";
import type { ObjectStore } from "../store.ts";
import { runUpdate } from "./command.ts";
import type { FakeUpdateTarget } from "./fakeUpdateTarget.fixture.ts";
import { createUpdateHarness, useVirtualTime, type UpdateHarness } from "./harness.fixture.ts";
import { latestDeployRun } from "./journal.ts";
import { UPDATE_PIN_PREFIX, updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import { nextCommand } from "./status.ts";
import type * as Storages from "./storages.ts";
import { OPEN_STATES, type UpdatePlan, type UpdateReceipt, type UpdateRun } from "./types.ts";

const storages = vi.hoisted(() => ({ list: [] as ModuleStorage[] }));
vi.mock("./storages.ts", async (importOriginal) => ({ ...(await importOriginal<typeof Storages>()), releaseStorages: async () => storages.list }));
useVirtualTime();

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  storages.list = [];
  for (const h of harnesses.splice(0)) await h.dispose();
});

const RELEASE = { "@michaelthielemann/kestrel": "7.0.0", "@michaelthielemann/kestrel-replication-sqlite": "7.0.0" };
const ORIGINAL = `${PREFIXES.media}m1/harbour.jpg`;
const CHANGING: ReadonlySet<string> = new Set(["put", "stop", "setDroplet", "applyReleaseConfiguration", "restoreConfiguration", "start", "waitReady"]);

type Call = (name: string, detail: string) => boolean;

function watchedStore(store: ObjectStore, called: Call): ObjectStore {
  const after = async <T>(name: string, key: string, answer: Promise<T>): Promise<T> => {
    const value = await answer;
    called(name, key);
    return value;
  };
  return {
    id: store.id,
    locate: (key) => store.locate(key),
    list: (prefix) => after("list", prefix, store.list(prefix)),
    head: (key) => after("head", key, store.head(key)),
    get: (key) => after("get", key, store.get(key)),
    read: (key, options) => after("read", key, store.read(key, options)),
    put: (key, data, options) => after("put", key, store.put(key, data, options)),
    copy: (source, key, options) => after("copy", key, store.copy(source, key, options)),
    delete: (key) => after("delete", key, store.delete(key)),
  };
}

function watchedTarget(target: FakeUpdateTarget, called: Call): FakeUpdateTarget {
  return new Proxy(target, {
    get(of, name) {
      const member: unknown = Reflect.get(of, name, of);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]): Promise<unknown> => {
        if (typeof name === "string" && called(name, "")) throw new Error(`the program of the platform ended in ${name}`);
        return Reflect.apply(member, of, args);
      };
    },
  });
}

const convertingOriginals = (): ModuleStorage => ({
  module: "media/default",
  version: "6.0.0",
  convertsFrom: "5.0.0",
  migrations: [{
    id: "media-default:key-layout",
    introducedIn: "6.0.0",
    kind: "auto",
    blobWrites: true,
    summary: "copies the originals",
    detect: async (ctx) => {
      const found = await ctx.blobOps.head(ORIGINAL);
      if (!found.ok) return found;
      const moved = await ctx.db.count("moved", {}).catch(() => null);
      return ok({ pending: moved !== null && moved.ok && moved.value > 0 ? 0 : 1, sample: [] });
    },
    plan: async () => ok({ counts: { originals: 1 }, notes: [] }),
    apply: async (ctx) => {
      const copied = await ctx.blobOps.copy(ORIGINAL, `${PREFIXES.media}m1/original`);
      if (!copied.ok && !copied.error.message.includes("exists")) return copied;
      const prepared = await ctx.db.ensureCollection("moved", { value: "string" });
      if (!prepared.ok) return prepared;
      const noted = await ctx.db.createOne("moved", { value: "moved" });
      return noted.ok ? ok({ counts: { originals: 1 }, notes: [] }) : noted;
    },
  }],
});

interface Ended {
  code: number;
  output: string;
  calls: string[];
  after: string[];
}

type When = (name: string, detail: string, position: number) => boolean;

async function runningApp({ migrating = false } = {}) {
  const h = createUpdateHarness({ from: { renders: false }, to: { runtime: "7.0.0" } });
  harnesses.push(h);
  await h.target.start();
  await h.target.app?.seed();
  storages.list = migrating ? [convertingOriginals()] : [];
  const scope = join(h.releaseDir, "node_modules", "@michaelthielemann");
  mkdirSync(scope, { recursive: true });
  symlinkSync(resolve(dirname(new URL(import.meta.url).pathname), "../../../persistence-sqlite"), join(scope, "kestrel-persistence-sqlite"));
  const plan: UpdatePlan = {
    versions: { from: null, to: versionSet(RELEASE) },
    storage: migrating ? [{ module: "media/default", id: "media-default:key-layout", kind: "auto", blobWrites: true, pending: 1, introducedIn: "6.0.0", stored: null }] : [],
    content: [],
    questions: [],
  };
  const hash = planHash(plan);
  const receipt: UpdateReceipt = { schema: "kestrel-ops/update-receipt@1", env: "prod", runId: "prep01", createdAt: 1, tool: { name: "@michaelthielemann/kestrel-ops", version: "0.0.0-test" }, versions: plan.versions, planHash: hash, plan, rehearsal: { ok: true, checks: [{ name: "database-check", ok: true, detail: "" }], timings: {}, peakRssBytes: null, fullMedia: false } };
  await h.store.put(LOCATION + updateKeys.receipt("prod", hash, "prep01"), jsonBytes(receipt));
  const answers = join(h.root, "answers.json");
  const answer = (more: Record<string, string>): void => writeFileSync(answers, JSON.stringify({ "unsealed-stop": "accept", "rollback-accepted": "prod", ...more }));
  answer({});
  const command = async (name: string, when: When = () => false, delayMs = 0): Promise<Ended> => {
    const signals = new EventEmitter();
    const calls: string[] = [];
    const after: string[] = [];
    let sent = false;
    let output = "";
    const print = (text: string): void => {
      output += text;
    };
    const called: Call = (call, detail) => {
      if (sent) after.push(`${call} ${detail}`);
      if (sent || !when(call, detail, calls.push(`${call} ${detail}`))) return false;
      sent = true;
      if (delayMs === 0) signals.emit("SIGINT");
      else setTimeout(() => signals.emit("SIGINT"), delayMs);
      return true;
    };
    const code = await runUpdate([name, "--env", "prod", "--yes", "--answers", answers], {
      cwd: h.root,
      env: {},
      stdout: print,
      stderr: print,
      targets: { "fake-update": () => watchedTarget(h.target, called) },
      stores: () => watchedStore(h.store, called),
      stateRoot: join(h.root, "state"),
      poll: h.poll,
      project: { versions: RELEASE, lockfileSha256: null },
      checkDatabase: async () => ({ problems: [], refusal: null }),
      signals,
      clock: Date.now,
    });
    return { code, output, calls, after };
  };
  const latest = async (): Promise<UpdateRun> => {
    const run = await latestDeployRun({ backups: h.store, location: LOCATION, poll: h.poll }, "prod");
    if (run === null) throw new Error("no deploy run");
    return run;
  };
  const heldPins = async (): Promise<string[]> => {
    const pins = (await h.store.list(`${LOCATION}backups/`)).map((info) => info.key).filter((key) => key.includes(`/pins/${UPDATE_PIN_PREFIX}`));
    return pins.filter((key) => !key.endsWith(".released.json") && !pins.includes(key.replace(/\.json$/, ".released.json")));
  };
  return { h, command, latest, heldPins, answer };
}

type App = Awaited<ReturnType<typeof runningApp>>;

const commandsIn = (text: string): string[] => [...new Set([...text.matchAll(/update (resume|abort|rollback) --env prod --run /g)].map((match) => match[1] ?? ""))];
const namedCommands = (output: string): string[] => commandsIn(output.split("\n").filter((line) => line.includes("interrupted by SIGINT")).at(-1) ?? "");

async function statusNames(app: App): Promise<string[]> {
  const run = await app.latest();
  return OPEN_STATES.has(run.state) ? commandsIn(nextCommand(run, "update deploy") ?? "") : [];
}

const KEPT = { id: "kept", title: "Kept", body: "Saved after the start" };

async function savePage({ h }: App): Promise<boolean> {
  if (h.target.app === null) return false;
  h.target.app.run(`INSERT INTO pages VALUES (?, ?, ?)`, KEPT.id, KEPT.title, KEPT.body);
  await h.target.app.sync();
  return true;
}

async function eachPosition(prepare: (app: App) => Promise<void>, command: string, { saving = false } = {}): Promise<string[]> {
  const whole = await runningApp();
  await prepare(whole);
  const positions = (await whole.command(command)).calls.flatMap((call, index) => (saving || CHANGING.has(call.split(" ")[0] ?? "") ? [{ call, at: index + 1 }] : []));
  expect(positions.length).toBeGreaterThan(20);
  const problems: string[] = [];
  for (const { call, at } of positions) {
    for (let index = 0, count = 1; index < count; index++) {
      const app = await runningApp();
      await prepare(app);
      const ended = await app.command(command, (_name, _detail, position) => position === at);
      const place = `${at} ${call.replace(/[0-9a-f]{12}/g, "<id>")}`;
      if (ended.code === 1 && !ended.output.includes("interrupted by SIGINT")) problems.push(`${place}: ${ended.output}`);
      const saved = saving && (await savePage(app));
      const printed = namedCommands(ended.output);
      const shown = await statusNames(app);
      if (printed.length > 0 && !shown.every((name) => printed.includes(name))) problems.push(`${place}: the message names ${printed.join(", ")}, the status ${shown.join(", ")}`);
      const named = [...new Set([...printed, ...shown])];
      count = named.length;
      const next = named[index];
      if (next !== undefined) {
        const followed = await app.command(next);
        if (followed.code !== 0 && followed.code !== 3) problems.push(`${place}: update ${next} ended with ${followed.code}: ${followed.output}`);
      }
      const { state } = await app.latest();
      const { outcome } = await app.h.target.probeReady();
      if (outcome !== "ready") problems.push(`${place}: the app is ${outcome} after update ${next ?? command}`);
      const held = await app.heldPins();
      if ((state === "rolled-back" || state === "aborted") && held.length > 0) problems.push(`${place}: ${state}, but still pinned: ${held.join(", ")}`);
      if (saved && !(app.h.target.app?.rows("pages") ?? []).some((row) => isDeepStrictEqual({ ...Object(row) }, KEPT))) problems.push(`${place}: the page saved after the start is gone after update ${next}`);
      await harnesses.pop()?.dispose();
    }
  }
  return problems;
}

const expectDone = async (ended: Promise<Ended>): Promise<void> => {
  const { code, output } = await ended;
  expect(code, output).toBe(0);
};

const CUTOVER_BACKUP = {
  "was cut off": (name, key) => name === "put" && key.endsWith("/db.sqlite"),
  finished: (name, key) => name === "put" && key.endsWith("-cutover-backup-done.json"),
} satisfies Record<string, When>;

function failOnce({ h }: App, fails: (key: string) => boolean | Promise<boolean>): void {
  const put = h.store.put.bind(h.store);
  let failing = true;
  h.store.put = async (key, data, options) => {
    if (failing && (await fails(key))) {
      failing = false;
      throw new Error("the connection was reset");
    }
    return put(key, data, options);
  };
}

describe("a signal at any step of an update command", { timeout: 300_000 }, () => {
  it("names only commands that go on and leave the app running, and leaves no closed run with a pin, wherever it arrives in update rollback", async () => {
    expect(await eachPosition(async ({ h, command }) => {
      await expectDone(command("deploy"));
      h.target.app?.run(`INSERT INTO pages VALUES ('late', 'Late', 'Written after the deploy')`);
      await h.target.app?.sync();
    }, "rollback")).toEqual([]);
  });

  it("does so in update abort of a run whose new release started", async () => {
    expect(await eachPosition(async ({ command }) => {
      expect((await command("deploy", (name) => name === "waitReady")).code).toBe(1);
    }, "abort")).toEqual([]);
  });

  for (const [what, cut] of Object.entries(CUTOVER_BACKUP)) {
    it(`keeps what was saved since update abort started the previous release after a cutover backup that ${what}`, async () => {
      expect(await eachPosition(async ({ command }) => {
        expect((await command("deploy", cut)).code).toBe(1);
      }, "abort", { saving: true })).toEqual([]);
    });

    it(`does so when that release was not ready in time after a cutover backup that ${what}`, async () => {
      const app = await runningApp();
      const { h, command, latest, heldPins } = app;
      expect((await command("deploy", cut)).code).toBe(1);
      const previous = h.target.droplets.get((await latest()).previousDroplet ?? "");
      if (previous === undefined) throw new Error("no previous droplet");
      previous.release.ready = "not-ready";
      const { code, output } = await command("abort");
      expect(code, output).toBe(1);
      expect(output).toContain("did not become ready within ");
      expect(commandsIn(output)).toEqual(["abort"]);
      expect(await statusNames(app)).toEqual(["abort"]);
      const again = await command("abort");
      expect(again.code, again.output).toBe(1);
      expect(again.output).toContain("the previous release was started, but its readiness check did not pass: answered 503");
      expect(commandsIn(again.output)).toEqual(["abort"]);
      expect((await latest()).state).not.toBe("aborted");
      previous.release.ready = "ready";
      expect(await savePage(app)).toBe(true);
      for (const refused of ["resume", "rollback"]) {
        const ended = await command(refused);
        expect(ended.code, ended.output).toBe(1);
        expect(commandsIn(ended.output)).toEqual(["abort"]);
      }
      await expectDone(command("abort"));
      expect((await latest()).state).toBe("aborted");
      expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
      expect(await heldPins()).toEqual([]);
    });
  }

  it("reports no release as running that update abort started and that crashed since, and ends the run once that is accepted", async () => {
    const app = await runningApp();
    const { h, command, latest, heldPins } = app;
    expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
    failOnce(app, (key) => key.endsWith(".released.json"));
    expect((await command("abort")).code).toBe(1);
    await h.target.endInstance(false);
    const { code, output } = await command("abort");
    expect(code, output).toBe(1);
    expect(output).toContain("its readiness check did not pass: no instance answers");
    expect(output).toContain('"unready-previous": "accept" in --answers');
    expect(commandsIn(output)).toEqual(["abort"]);
    expect(await statusNames(app)).toEqual(["abort"]);
    app.answer({ "unready-previous": "accept" });
    const accepted = await command("abort");
    expect(accepted.code, accepted.output).toBe(0);
    expect(accepted.output).toContain("its readiness check did not pass: no instance answers");
    expect(accepted.output).not.toContain("the previous release runs");
    expect((await latest()).state).toBe("aborted");
    expect(await heldPins()).toEqual([]);
  });

  it("ends a run from a machine that cannot reach the readiness check of the previous release only once that is accepted", async () => {
    for (const ready of ["unreachable", "forbidden"] as const) {
      const app = await runningApp();
      const { h, command, latest } = app;
      expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
      const previous = h.target.droplets.get((await latest()).previousDroplet ?? "");
      if (previous === undefined) throw new Error("no previous droplet");
      previous.release.ready = ready;
      for (const attempt of ["the first", "the second"]) expect((await command("abort")).code, attempt).toBe(1);
      app.answer({ "unready-previous": "accept" });
      await expectDone(command("abort"));
      expect((await latest()).state).toBe("aborted");
    }
  });

  it("does so in a run whose rollback began and promoted nothing", async () => {
    const app = await runningApp();
    const { h, command, latest } = app;
    failOnce(app, async (key) => key.startsWith(`${PREFIXES.replica}gen/`) && (await latest()).cutoverBackup !== null);
    expect((await command("deploy", (name, key) => name === "put" && key.endsWith("-rollback-started.json"))).code).toBe(1);
    expect((await latest()).state).toBe("rolling-back");
    const { code, output } = await command("abort", (name) => name === "waitReady");
    expect(code, output).toBe(1);
    expect(commandsIn(output)).toEqual(["abort"]);
    expect(await statusNames(app)).toEqual(["abort"]);
    expect(await savePage(app)).toBe(true);
    expect((await command("resume")).code).toBe(1);
    await expectDone(command("abort"));
    expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
  });

  it("ends the run when it arrives once update abort started the previous release", async () => {
    for (const arrives of ["-start-started.json", "-start-done.json"]) {
      const { command, latest, heldPins } = await runningApp();
      expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
      expect(await heldPins()).toHaveLength(1);
      await expectDone(command("abort", (name, key) => name === "put" && key.endsWith(arrives)));
      expect((await latest()).state).toBe("aborted");
      expect(await heldPins()).toEqual([]);
    }
  });

  it("leaves the run to update abort when a pin cannot be released once that release started", async () => {
    const app = await runningApp();
    const { h, command, latest, heldPins } = app;
    expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
    failOnce(app, (key) => key.endsWith(".released.json"));
    const { code, output } = await command("abort");
    expect(code, output).toBe(1);
    expect(output).toMatch(/the previous release runs, but the update pin of the run is still held: .*the connection was reset; update abort --env prod --run \S+ ends the run/);
    expect(await statusNames(app)).toEqual(["abort"]);
    expect(await savePage(app)).toBe(true);
    expect(namedCommands((await command("abort", (name, key) => name === "put" && key.endsWith("-run-started.json"))).output)).toEqual(["abort"]);
    await expectDone(command("abort"));
    expect((await latest()).state).toBe("aborted");
    expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
    expect(await heldPins()).toEqual([]);
  });

  it("asks in update abort before it rolls back again over a release that a rollback started, also when the deploy promoted nothing", async () => {
    const app = await runningApp();
    const { h, command, latest } = app;
    failOnce(app, (key) => key.endsWith("-promote-started.json"));
    expect((await command("deploy", (name) => name === "waitReady")).code).toBe(1);
    const run = await latest();
    expect([run.state, run.promoted]).toEqual(["rolling-back", null]);
    expect(await savePage(app)).toBe(true);
    const { code, output } = await command("abort");
    expect(code, output).toBe(0);
    expect(output).toContain("pages: 1 newer row(s) dropped");
    expect(output).toMatch(/pre-restore backup \S+ written and verified/);
    expect((await latest()).state).toBe("rolled-back");
    expect(h.target.app?.rows("pages")).not.toContainEqual(KEPT);
  });

  it("takes no generation of an earlier update or restore for one the run placed", async () => {
    for (const { kind, applied } of [{ kind: "upgrade", applied: true }, { kind: "restore", applied: false }]) {
      for (const failing of [false, true]) {
        const { h, command, latest } = await runningApp();
        const { name } = (await listGenerations(h.store, PREFIXES.replica)).at(-1) ?? { name: "" };
        await h.store.put(markerKey(PREFIXES.replica, name, "origin"), jsonBytes({ kind, source: "prod-earlier", requestedAt: "", nonce: "n1" }));
        if (applied) await h.store.put(markerKey(PREFIXES.replica, name, "applied"), jsonBytes({ generation: name, nonce: "n1" }));
        const put = h.store.put.bind(h.store);
        if (failing) h.store.put = async (key, data, options) => (key.endsWith("/db.sqlite") ? Promise.reject(new Error("the connection was reset")) : put(key, data, options));
        const deployed = await command("deploy", failing ? undefined : CUTOVER_BACKUP.finished);
        expect(deployed.code, deployed.output).toBe(failing ? 3 : 1);
        if (!failing) await expectDone(command("abort"));
        expect((await latest()).state).toBe(failing ? "rolled-back" : "aborted");
        expect((await h.target.status()).state).toBe("started");
      }
    }
  });

  it("starts no previous release on a generation whose placement it cut off", async () => {
    const { h, command, latest } = await runningApp();
    let placing = false;
    expect((await command("deploy", (name, key) => {
      placing ||= key.endsWith("-promote-started.json");
      return placing && name === "put" && key.startsWith(`${PREFIXES.replica}gen/`) && key.endsWith("/snapshot.db");
    })).code).toBe(1);
    expect((await latest()).promoted).toBeNull();
    const placed = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
    expect(placed?.files["origin.json"]).toBeUndefined();
    await expectDone(command("abort"));
    expect((await latest()).state).toBe("rolled-back");
    expect(h.target.app?.restoredFrom).not.toBe(placed?.name);
  });

  for (const next of ["abort", "resume", "rollback"]) {
    it(`leaves the previous release running once update ${next} followed a rollback whose placement it cut off, also when the deploy promoted nothing`, async () => {
      for (const [cut, ended] of [["/snapshot.db.sha256", next === "abort" ? "aborted" : "rolled-back"], ["/snapshot.db", "rolled-back"]] as const) {
        const app = await runningApp();
        const { h, command, latest, heldPins } = app;
        failOnce(app, (key) => key.endsWith("-promote-started.json"));
        expect((await command("deploy", (name, key) => name === "put" && key.startsWith(`${PREFIXES.replica}gen/`) && key.endsWith(cut))).code).toBe(1);
        const run = await latest();
        expect([run.state, run.promoted]).toEqual(["rolling-back", null]);
        const placed = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
        expect(placed?.files["origin.json"]).toBeUndefined();
        const { code, output } = await command(next);
        expect([0, 3], output).toContain(code);
        expect((await latest()).state).toBe(ended);
        expect(await h.target.probeReady()).toEqual({ outcome: "ready", status: 200 });
        expect(await heldPins()).toEqual([]);
      }
    });
  }

  for (const next of ["abort", "resume"]) {
    it(`leaves no pin on a cutover backup it ended once update ${next} is done`, async () => {
      const { command, latest, heldPins } = await runningApp();
      expect((await command("deploy", (name, key) => name === "put" && key.endsWith("/db.sqlite"))).code).toBe(1);
      expect(await heldPins()).toHaveLength(1);
      await expectDone(command(next));
      const { state, cutoverBackup } = await latest();
      expect(state).toBe(next === "abort" ? "aborted" : "verified");
      expect(await heldPins()).toEqual(next === "abort" ? [] : [expect.stringContaining(`/${cutoverBackup}/pins/`)]);
    });
  }

  it("leaves no pin on a cutover backup that failed once the deploy is rolled back, with or without a signal in between or a previous release to start", async () => {
    for (const { signalled, startable } of [{ signalled: false, startable: true }, { signalled: true, startable: true }, { signalled: false, startable: false }]) {
      const { h, command, latest, heldPins } = await runningApp();
      const put = h.store.put.bind(h.store);
      let failing = true;
      h.store.put = async (key, data, options) => {
        if (failing && key.endsWith("/db.sqlite")) {
          failing = false;
          if (!startable) h.target.droplets.delete((await latest()).previousDroplet ?? "");
          throw new Error("the connection was reset");
        }
        return put(key, data, options);
      };
      const { code, output } = await command("deploy", (name, key) => signalled && name === "head" && !failing && key.includes(`/pins/${UPDATE_PIN_PREFIX}`));
      expect(output).toContain("the connection was reset");
      expect(code, output).toBe(signalled || !startable ? 1 : 3);
      if (signalled) {
        expect((await latest()).state).toBe("rolling-back");
        expect(namedCommands(output)).toEqual(["resume"]);
        expect((await command("resume")).code).toBe(3);
      }
      expect((await latest()).state).toBe("rolled-back");
      expect((await h.target.status()).state).toBe(startable ? "started" : "stopped");
      expect(await heldPins()).toEqual([]);
    }
  });

  it("leaves no pin on the cutover backup once a rollback found no previous release to start, with or without a signal before the release", async () => {
    for (const signalled of [false, true]) {
      const { h, command, latest, heldPins } = await runningApp();
      h.target.dropletBits = false;
      await expectDone(command("deploy"));
      expect(await heldPins()).toHaveLength(1);
      const { code, output } = await command("rollback", (name, key) => signalled && name === "put" && key.endsWith("-start-skipped.json"));
      expect(code, output).toBe(1);
      if (signalled) {
        expect(namedCommands(output)).toEqual(["resume"]);
        expect((await command("resume")).code).toBe(1);
      }
      const { state, records } = await latest();
      expect(state).toBe("rolled-back");
      expect(records.filter((r) => r.step === "rollback" && r.state === "done").map((r) => r.data.ended)).toEqual(["stopped"]);
      expect((await h.target.status()).state).toBe("stopped");
      expect(await heldPins()).toEqual([]);
    }
  });

  it("ends a command at once that has not opened its journal record yet, and reads no journal for it", async () => {
    const { h, command, latest } = await runningApp();
    expect((await command("deploy", (name) => name === "setDroplet")).code).toBe(1);
    const run = await latest();
    const { code, output, after } = await command("resume", (name, key) => name === "list" && key.endsWith("/locks/"));
    expect(code).toBe(1);
    expect(output).toContain("error: interrupted by SIGINT");
    expect(after.filter((call) => call.startsWith(`list ${LOCATION}runs/`))).toEqual([]);
    expect((await latest()).records).toEqual(run.records);
    expect((await h.target.status()).state).toBe("stopped");
  });

  it("ends update resume where it reads whether the app still stands, also when it arrives shortly after the program it ended", async () => {
    const { command, latest } = await runningApp();
    await expectDone(command("deploy"));
    expect((await command("rollback", (name) => name === "setDroplet")).code).toBe(1);
    const { code, output } = await command("resume", (name) => name === "status", 20);
    expect(code, output).toBe(1);
    expect(output).toContain("error: interrupted by SIGINT; update run ");
    expect(namedCommands(output)).toEqual(["resume"]);
    expect((await latest()).records.slice(-3).map((r) => `${r.step} ${r.state}`)).toEqual(["run started", "resume started", "run-failed failed"]);
    await expectDone(command("resume"));
  });

  it("leaves a run open whose storage migration it ends, and update resume finishes it", async () => {
    const { h, command, latest } = await runningApp({ migrating: true });
    let migrating = false;
    const { code, output } = await command("deploy", (name, key) => {
      migrating ||= key.endsWith("-migrate-started.json");
      return migrating && name === "head" && key === ORIGINAL;
    });
    expect(code, output).toBe(1);
    expect(output).toContain("error: interrupted by SIGINT; the app is stopped, ");
    expect(output).not.toContain("rolling back");
    expect((await latest()).state).toBe("down");
    expect((await h.target.status()).state).toBe("stopped");
    await expectDone(command("resume"));
    expect((await latest()).state).toBe("verified");
  });

  it("names no new release when it arrives before the rollback of a deploy that never started it", async () => {
    const { h, command, latest } = await runningApp();
    h.target.setDroplet = async () => Promise.reject(new Error("the platform is busy"));
    let failed = false;
    const { code, output } = await command("deploy", (name, key) => {
      failed ||= key.endsWith("-swap-failed.json");
      return failed && name === "get" && key.endsWith("-run-started.json");
    });
    expect(code, output).toBe(1);
    expect(output).toContain("; nothing was rolled back yet; update resume --env prod --run ");
    expect((await latest()).state).toBe("down");
    expect((await h.target.status()).state).toBe("stopped");
  });

  for (const command of ["deploy", "prepare"]) {
    it(`reports no failed storage migration when it ends the one update ${command} plans or rehearses`, async () => {
      const heads = (await (await runningApp({ migrating: true })).command(command)).calls.filter((call) => call === `head ${ORIGINAL}`).length;
      expect(heads).toBeGreaterThan(0);
      for (let nth = 1; nth <= heads; nth++) {
        const app = await runningApp({ migrating: true });
        let left = nth;
        const { code, output } = await app.command(command, (name, key) => name === "head" && key === ORIGINAL && --left === 0);
        expect(code, output).toBe(1);
        expect(output).toMatch(/^error: (plan: |rehearsal: )?interrupted by SIGINT/m);
        expect(output).not.toMatch(/migrations?\b.* failed|could not look up/);
      }
    });
  }
});
