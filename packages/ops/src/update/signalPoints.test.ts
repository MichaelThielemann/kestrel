import { EventEmitter } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ok } from "@michaelthielemann/kestrel";
import type { ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { FakeApp } from "../fakeApp.fixture.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { jsonBytes } from "../layout.ts";
import { listGenerations, markerKey, namedByTimeAlone } from "../replica.ts";
import { restoreBackup } from "../restore.ts";
import { restoreAt } from "../restoreAt.ts";
import type { ObjectStore } from "../store.ts";
import { runUpdate } from "./command.ts";
import type { FakeUpdateTarget } from "./fakeUpdateTarget.fixture.ts";
import { createUpdateHarness, passTime, useVirtualTime, type UpdateHarness } from "./harness.fixture.ts";
import { latestDeployRun } from "./journal.ts";
import { UPDATE_PIN_PREFIX, updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import { nextCommand } from "./status.ts";
import type * as Storages from "./storages.ts";
import { OPEN_STATES, type UpdatePlan, type UpdateReceipt, type UpdateRun } from "./types.ts";

const storages = vi.hoisted(() => ({ list: [] as ModuleStorage[] }));
vi.mock("./storages.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Storages>()),
  releaseStorages: async () => storages.list,
}));
useVirtualTime();

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  storages.list = [];
  for (const h of harnesses.splice(0)) await h.dispose();
});

const RELEASE = { "@michaelthielemann/kestrel": "7.0.0", "@michaelthielemann/kestrel-replication-sqlite": "7.0.0" };
const ORIGINAL = `${PREFIXES.media}m1/harbour.jpg`;
const CHANGING: ReadonlySet<string> = new Set([
  "put",
  "stop",
  "setDroplet",
  "applyReleaseConfiguration",
  "restoreConfiguration",
  "start",
  "waitReady",
]);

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
        if (typeof name === "string" && called(name, ""))
          throw new Error(`the program of the platform ended in ${name}`);
        return Reflect.apply(member, of, args);
      };
    },
  });
}

const convertingOriginals = (): ModuleStorage => ({
  module: "media/default",
  version: "6.0.0",
  convertsFrom: "5.0.0",
  migrations: [
    {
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
    },
  ],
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
  symlinkSync(
    resolve(dirname(new URL(import.meta.url).pathname), "../../../persistence-sqlite"),
    join(scope, "kestrel-persistence-sqlite"),
  );
  const plan: UpdatePlan = {
    versions: { from: null, to: versionSet(RELEASE) },
    storage: migrating
      ? [
          {
            module: "media/default",
            id: "media-default:key-layout",
            kind: "auto",
            blobWrites: true,
            pending: 1,
            introducedIn: "6.0.0",
            stored: null,
          },
        ]
      : [],
    content: [],
    questions: [],
  };
  const hash = planHash(plan);
  const receipt: UpdateReceipt = {
    schema: "kestrel-ops/update-receipt@1",
    env: "prod",
    runId: "prep01",
    createdAt: 1,
    tool: { name: "@michaelthielemann/kestrel-ops", version: "0.0.0-test" },
    versions: plan.versions,
    planHash: hash,
    plan,
    rehearsal: {
      ok: true,
      checks: [{ name: "database-check", ok: true, detail: "" }],
      timings: {},
      peakRssBytes: null,
      fullMedia: false,
    },
  };
  await h.store.put(LOCATION + updateKeys.receipt("prod", hash, "prep01"), jsonBytes(receipt));
  const answers = join(h.root, "answers.json");
  const answer = (more: Record<string, string>): void =>
    writeFileSync(answers, JSON.stringify({ "unsealed-stop": "accept", "rollback-accepted": "prod", ...more }));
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
    const pins = (await h.store.list(`${LOCATION}backups/`))
      .map((info) => info.key)
      .filter((key) => key.includes(`/pins/${UPDATE_PIN_PREFIX}`));
    return pins.filter(
      (key) => !key.endsWith(".released.json") && !pins.includes(key.replace(/\.json$/, ".released.json")),
    );
  };
  const statusCommand = async (): Promise<string | undefined> =>
    /next: kestrel update (\w+) /.exec((await command("status")).output)?.[1];
  return { h, command, latest, heldPins, answer, statusCommand };
}

type App = Awaited<ReturnType<typeof runningApp>>;

const commandsIn = (text: string): string[] => [
  ...new Set([...text.matchAll(/update (resume|abort|rollback) --env prod --run /g)].map((match) => match[1] ?? "")),
];
const namedCommands = (output: string): string[] =>
  commandsIn(
    output
      .split("\n")
      .filter((line) => line.includes("interrupted by SIGINT"))
      .at(-1) ?? "",
  );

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

async function eachPosition(
  prepare: (app: App) => Promise<void>,
  command: string,
  { saving = false } = {},
): Promise<string[]> {
  const whole = await runningApp();
  await prepare(whole);
  const positions = (await whole.command(command)).calls.flatMap((call, index) =>
    saving || CHANGING.has(call.split(" ")[0] ?? "") ? [{ call, at: index + 1 }] : [],
  );
  expect(positions.length).toBeGreaterThan(20);
  const problems: string[] = [];
  for (const { call, at } of positions) {
    for (let index = 0, count = 1; index < count; index++) {
      const app = await runningApp();
      await prepare(app);
      const ended = await app.command(command, (_name, _detail, position) => position === at);
      const place = `${at} ${call.replace(/[0-9a-f]{12}/g, "<id>")}`;
      if (ended.code === 1 && !ended.output.includes("interrupted by SIGINT"))
        problems.push(`${place}: ${ended.output}`);
      const saved = saving && (await savePage(app));
      const printed = namedCommands(ended.output);
      const shown = await statusNames(app);
      if (printed.length > 0 && !shown.every((name) => printed.includes(name)))
        problems.push(`${place}: the message names ${printed.join(", ")}, the status ${shown.join(", ")}`);
      const named = [...new Set([...printed, ...shown])];
      count = named.length;
      const next = named[index];
      if (next !== undefined) {
        const followed = await app.command(next);
        if (followed.code !== 0 && followed.code !== 3)
          problems.push(`${place}: update ${next} ended with ${followed.code}: ${followed.output}`);
      }
      const { state } = await app.latest();
      const { outcome } = await app.h.target.probeReady();
      if (outcome !== "ready") problems.push(`${place}: the app is ${outcome} after update ${next ?? command}`);
      const held = await app.heldPins();
      if ((state === "rolled-back" || state === "aborted") && held.length > 0)
        problems.push(`${place}: ${state}, but still pinned: ${held.join(", ")}`);
      if (saved && !(app.h.target.app?.rows("pages") ?? []).some((row) => isDeepStrictEqual({ ...Object(row) }, KEPT)))
        problems.push(`${place}: the page saved after the start is gone after update ${next}`);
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
    expect(
      await eachPosition(async ({ h, command }) => {
        await expectDone(command("deploy"));
        h.target.app?.run(`INSERT INTO pages VALUES ('late', 'Late', 'Written after the deploy')`);
        await h.target.app?.sync();
      }, "rollback"),
    ).toEqual([]);
  });

  it("does so in update abort of a run whose new release started", async () => {
    expect(
      await eachPosition(async ({ command }) => {
        expect((await command("deploy", (name) => name === "waitReady")).code).toBe(1);
      }, "abort"),
    ).toEqual([]);
  });

  for (const [what, cut] of Object.entries(CUTOVER_BACKUP)) {
    it(`keeps what was saved since update abort started the previous release after a cutover backup that ${what}`, async () => {
      expect(
        await eachPosition(
          async ({ command }) => {
            expect((await command("deploy", cut)).code).toBe(1);
          },
          "abort",
          { saving: true },
        ),
      ).toEqual([]);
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
      expect(again.output).toContain(
        "the previous release was started, but its readiness check did not pass: answered 503",
      );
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

  it("waits in update abort for a previous release that still boots, also once the operator accepts one that is not ready, but not for a check this machine cannot make", async () => {
    for (const [found, accepted, waited] of [
      ["booting", false, 1],
      ["booting", true, 1],
      ["starting its instance", true, 1],
      ["ready", true, 1],
      ["unreachable", false, 1],
      ["unreachable", true, 0],
      ["forbidden", true, 0],
    ] as const) {
      const app = await runningApp();
      const { h, command, latest } = app;
      expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
      failOnce(app, (key) => key.endsWith(".released.json"));
      expect((await command("abort")).code).toBe(1);
      let waits = 0;
      if (found === "starting its instance") await h.target.endInstance(false);
      else h.target.release.ready = found;
      h.target.waitReady = async () => {
        waits += 1;
        if (found === "starting its instance") await h.target.startInstance();
        h.target.release.ready = "ready";
        return true;
      };
      app.answer(accepted ? { "unready-previous": "accept" } : {});
      const { code, output } = await command("abort");
      expect(code, output).toBe(0);
      expect(output, found).toContain(
        `aborted before the promotion: ${waited === 1 ? "the previous release runs on the unchanged replica" : "the previous release was started, but its readiness check did not pass: "}`,
      );
      expect(waits, found).toBe(waited);
      expect((await latest()).state).toBe("aborted");
    }
  });

  it("does so in a run whose rollback began and promoted nothing", async () => {
    const app = await runningApp();
    const { h, command, latest } = app;
    failOnce(app, async (key) => key.startsWith(`${PREFIXES.replica}gen/`) && (await latest()).cutoverBackup !== null);
    expect(
      (await command("deploy", (name, key) => name === "put" && key.endsWith("-rollback-started.json"))).code,
    ).toBe(1);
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
    expect(output).toMatch(
      /the previous release runs, but the update pin of the run is still held: .*the connection was reset; update abort --env prod --run \S+ ends the run/,
    );
    expect(await statusNames(app)).toEqual(["abort"]);
    expect(await savePage(app)).toBe(true);
    expect(
      namedCommands(
        (await command("abort", (name, key) => name === "put" && key.endsWith("-run-started.json"))).output,
      ),
    ).toEqual(["abort"]);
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
    for (const { kind, applied } of [
      { kind: "upgrade", applied: true },
      { kind: "restore", applied: false },
    ]) {
      for (const failing of [false, true]) {
        const { h, command, latest } = await runningApp();
        const { name } = (await listGenerations(h.store, PREFIXES.replica)).at(-1) ?? { name: "" };
        await h.store.put(
          markerKey(PREFIXES.replica, name, "origin"),
          jsonBytes({ kind, source: "prod-earlier", requestedAt: "", nonce: "n1" }),
        );
        if (applied)
          await h.store.put(markerKey(PREFIXES.replica, name, "applied"), jsonBytes({ generation: name, nonce: "n1" }));
        const put = h.store.put.bind(h.store);
        if (failing)
          h.store.put = async (key, data, options) =>
            key.endsWith("/db.sqlite")
              ? Promise.reject(new Error("the connection was reset"))
              : put(key, data, options);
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
    expect(
      (
        await command("deploy", (name, key) => {
          placing ||= key.endsWith("-promote-started.json");
          return placing && name === "put" && key.startsWith(`${PREFIXES.replica}gen/`) && key.endsWith("/snapshot.db");
        })
      ).code,
    ).toBe(1);
    expect((await latest()).promoted).toBeNull();
    const placed = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
    expect(placed?.files["origin.json"]).toBeUndefined();
    await expectDone(command("abort"));
    expect((await latest()).state).toBe("rolled-back");
    expect(h.target.app?.restoredFrom).not.toBe(placed?.name);
  });

  for (const next of ["abort", "resume", "rollback"]) {
    it(`leaves the previous release running once update ${next} followed a rollback whose placement it cut off, also when the deploy promoted nothing`, async () => {
      for (const [cut, ended] of [
        ["/snapshot.db.sha256", next === "abort" ? "aborted" : "rolled-back"],
        ["/snapshot.db", "rolled-back"],
        ["/origin.json", "rolled-back"],
      ] as const) {
        const app = await runningApp();
        const { h, command, latest, heldPins } = app;
        failOnce(app, (key) => key.endsWith("-promote-started.json"));
        expect(
          (
            await command(
              "deploy",
              (name, key) => name === "put" && key.startsWith(`${PREFIXES.replica}gen/`) && key.endsWith(cut),
            )
          ).code,
        ).toBe(1);
        const run = await latest();
        expect([run.state, run.promoted]).toEqual(["rolling-back", null]);
        expect(run.records.filter((r) => r.step === "re-promote")).toEqual([]);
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
    for (const { signalled, startable } of [
      { signalled: false, startable: true },
      { signalled: true, startable: true },
      { signalled: false, startable: false },
    ]) {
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
      const { code, output } = await command(
        "deploy",
        (name, key) => signalled && name === "head" && !failing && key.includes(`/pins/${UPDATE_PIN_PREFIX}`),
      );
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
      const { code, output } = await command(
        "rollback",
        (name, key) => signalled && name === "put" && key.endsWith("-start-skipped.json"),
      );
      expect(code, output).toBe(1);
      if (signalled) {
        expect(namedCommands(output)).toEqual(["resume"]);
        expect((await command("resume")).code).toBe(1);
      }
      const { state, records } = await latest();
      expect(state).toBe("rolled-back");
      expect(records.filter((r) => r.step === "rollback" && r.state === "done").map((r) => r.data.ended)).toEqual([
        "stopped",
      ]);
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
    expect((await latest()).records.slice(-3).map((r) => `${r.step} ${r.state}`)).toEqual([
      "run started",
      "resume started",
      "run-failed failed",
    ]);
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
      const heads = (await (await runningApp({ migrating: true })).command(command)).calls.filter(
        (call) => call === `head ${ORIGINAL}`,
      ).length;
      expect(heads).toBeGreaterThan(0);
      for (let nth = 1; nth <= heads; nth++) {
        const app = await runningApp({ migrating: true });
        let left = nth;
        const { code, output } = await app.command(
          command,
          (name, key) => name === "head" && key === ORIGINAL && --left === 0,
        );
        expect(code, output).toBe(1);
        expect(output).toMatch(/^error: (plan: |rehearsal: )?interrupted by SIGINT/m);
        expect(output).not.toMatch(/migrations?\b.* failed|could not look up/);
      }
    });
  }
});

interface Stood {
  cut: When;
  fails?: string;
  loses: "nothing" | "what it asked about";
  next: string;
  placement?: "cut off";
}

const REPLICA_SNAPSHOT: When = (name, key) =>
  name === "put" && key.startsWith(`${PREFIXES.replica}gen/`) && key.endsWith("/snapshot.db");

const STOOD: Record<string, Stood> = {
  "stopped before its cutover backup": {
    cut: (name, key) => name === "put" && key.endsWith("-seal-started.json"),
    loses: "nothing",
    next: "abort",
  },
  "finished its cutover backup": { cut: CUTOVER_BACKUP.finished, loses: "nothing", next: "abort" },
  "finished its migrations": {
    cut: (name, key) => name === "put" && key.endsWith("-migrate-done.json"),
    loses: "nothing",
    next: "abort",
  },
  "failed before its promotion": {
    fails: "-promote-started.json",
    cut: (name, key) => name === "put" && key.endsWith("-promote-failed.json"),
    loses: "nothing",
    next: "abort",
  },
  "began a rollback that promoted nothing": {
    fails: "-promote-started.json",
    cut: (name, key) => name === "put" && key.endsWith("-rollback-started.json"),
    loses: "nothing",
    next: "abort",
  },
  "ended in the middle of the promotion of the release": {
    cut: REPLICA_SNAPSHOT,
    loses: "nothing",
    next: "rollback",
    placement: "cut off",
  },
  "promoted the release": {
    cut: (name, key) => name === "put" && key.endsWith("-promote-done.json"),
    loses: "what it asked about",
    next: "rollback",
  },
  "ended in the middle of a rollback's promotion of the cutover state": {
    fails: "-promote-started.json",
    cut: REPLICA_SNAPSHOT,
    loses: "nothing",
    next: "resume",
    placement: "cut off",
  },
  "began a rollback that promoted the cutover state": {
    fails: "-promote-started.json",
    cut: (name, key) => name === "put" && key.endsWith("-re-promote-done.json"),
    loses: "what it asked about",
    next: "resume",
  },
};

async function startWithoutSync({ h }: App): Promise<void> {
  h.target.release.syncs = 0;
  await h.target.start();
  h.target.app?.run(`INSERT INTO pages VALUES (?, ?, ?)`, KEPT.id, KEPT.title, KEPT.body);
  h.target.release.syncs = Number.POSITIVE_INFINITY;
}

async function syncAgain({ h }: App): Promise<void> {
  if (h.target.app === null) throw new Error("no app runs");
  h.target.app.options.syncs = Number.POSITIVE_INFINITY;
  await h.target.app.sync();
}

async function restoreCutover({ h, latest }: App): Promise<void> {
  const { cutoverBackup } = await latest();
  if (cutoverBackup === null) throw new Error("the run has no cutover backup");
  const placedBefore = (await listGenerations(h.store, PREFIXES.replica)).at(-1)?.name;
  const { promoted } = await restoreBackup(
    await h.context({
      run: { runId: "restore", lastSeq: 0 },
      answers: { "unsealed-stop": "accept", "access-changes": "accept" },
    }),
    { backupId: cutoverBackup },
  );
  expect(promoted?.generation).not.toBe(placedBefore);
}

async function writeOverAnother({ h }: App): Promise<void> {
  if (h.target.app === null) throw new Error("no app runs");
  const another = new FakeApp({ store: h.store, dir: join(h.root, "another"), prefixes: PREFIXES, runtime: "6.0.0" });
  await passTime(1000);
  await another.start();
  await another.stop();
  const over = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
  expect(over?.files["sealed.json"]).toBeDefined();
  for (let listing = 1; listing <= 2; listing++) {
    await passTime(301_000);
    await h.target.app.sync();
  }
  const newest = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
  expect(newest?.name).not.toBe(over?.name);
  expect(newest?.files["supersedes.json"]).toBeDefined();
}

const BY_HAND: Record<string, (app: App) => Promise<void>> = {
  "that runs": async (app) => {
    await app.h.target.start();
    expect(await savePage(app)).toBe(true);
  },
  "that runs and has shipped nothing yet": startWithoutSync,
  "that was stopped by hand again": async (app) => {
    await app.h.target.start();
    expect(await savePage(app)).toBe(true);
    await app.h.target.stop();
  },
};

const RESTORED = "that runs on the cutover backup someone restored";

BY_HAND[RESTORED] = async (app) => {
  const { target } = app.h;
  await target.start().catch(() => target.endInstance(false));
  target.app?.run(`INSERT INTO pages VALUES ('draft', 'Draft', '')`);
  await target.app?.sync();
  await restoreCutover(app);
  expect(await savePage(app)).toBe(true);
};

describe("a start by hand while a run is open", { timeout: 300_000 }, () => {
  for (const [stood, { cut, fails, loses, next: after, placement }] of Object.entries(STOOD)) {
    for (const [started, byHand] of Object.entries(BY_HAND)) {
      if (started === RESTORED ? stood === "stopped before its cutover backup" : placement === "cut off") continue;
      const next = placement === "cut off" ? "abort" : after;
      it(`of an app ${started}, after the run ${stood}: update status names ${next}, and every command ${loses === "nothing" ? "it names keeps" : "asks before it discards"} what the app saved`, async () => {
        for (const first of ["resume", "rollback", "abort"]) {
          const app = await runningApp();
          const { h, command, latest, heldPins } = app;
          app.answer({ "stale-replica": "accept" });
          if (fails !== undefined) failOnce(app, (key) => key.endsWith(fails));
          expect((await command("deploy", cut)).code).toBe(1);
          await byHand(app);
          const inCutoverBackup =
            stood === "stopped before its cutover backup" && started === "that was stopped by hand again";
          if (!inCutoverBackup) expect(await app.statusCommand()).toBe(next);
          let asked = false;
          let name: string | undefined = first;
          for (let left = 4; name !== undefined && left > 0; left--) {
            const { code, output } = await command(name);
            asked ||=
              output.includes("pages: 1 newer row(s) dropped") &&
              /pre-restore backup \S+ written and verified/.test(output);
            name = code === 0 || code === 3 ? undefined : await app.statusCommand();
          }
          const { state } = await latest();
          expect(OPEN_STATES.has(state), `${first} left the run ${state}`).toBe(false);
          expect(await h.target.probeReady()).toEqual({ outcome: "ready", status: 200 });
          expect(state === "verified" ? [] : await heldPins()).toEqual([]);
          const kept = (h.target.app?.rows("pages") ?? []).some((row) => isDeepStrictEqual({ ...Object(row) }, KEPT));
          expect(kept || asked, `${first} dropped the page without a question`).toBe(true);
          if (first === "abort" && loses === "nothing") expect(kept).toBe(true);
        }
      });
    }
  }

  for (const [stood, { cut, fails, next, placement }] of Object.entries(STOOD)) {
    if (placement !== "cut off") continue;
    it(`of an app that crashes on that placement, after the run ${stood}: update status names ${next}, and update rollback and update abort roll back without a question`, async () => {
      for (const first of ["resume", "rollback", "abort"]) {
        const app = await runningApp();
        const { h, command, latest, heldPins } = app;
        app.answer({ "rollback-accepted": "not prod" });
        if (fails !== undefined) failOnce(app, (key) => key.endsWith(fails));
        expect((await command("deploy", cut)).code).toBe(1);
        await expect(h.target.start()).rejects.toThrow();
        await h.target.endInstance(false);
        expect(await h.target.status()).toEqual({ state: "started", instances: 0 });
        expect(await app.statusCommand()).toBe(next);
        const refused = first === "resume" && next === "rollback";
        const { code, output } = await command(first);
        expect(refused ? [1] : first === "resume" ? [3] : [0], output).toContain(code);
        if (refused) {
          expect(output).toContain(
            `no instance of the app runs; update rollback --env prod --run ${(await latest()).runId} brings the cutover state back`,
          );
          await expectDone(command("rollback"));
        }
        expect((await latest()).state).toBe("rolled-back");
        expect(await h.target.probeReady()).toEqual({ outcome: "ready", status: 200 });
        expect(await heldPins()).toEqual([]);
      }
    });
  }

  async function startedDuringPromotion(ships: "nothing yet" | "at once" | "above it"): Promise<App> {
    const app = await runningApp();
    const { h, command } = app;
    const put = h.store.put.bind(h.store);
    h.store.put = async (key, data, options) => {
      if (REPLICA_SNAPSHOT("put", key, 0)) {
        h.store.put = put;
        if (ships === "above it") await passTime(2000);
        await startWithoutSync(app);
        if (ships !== "nothing yet") await syncAgain(app);
      }
      return put(key, data, options);
    };
    expect((await command("deploy", REPLICA_SNAPSHOT)).code).toBe(1);
    return app;
  }

  const newestGeneration = async ({ h }: App): Promise<string | undefined> =>
    (await listGenerations(h.store, PREFIXES.replica)).at(-1)?.name;

  for (const found of ["ready", "booting", "not-ready", "forbidden", "unreachable"] as const) {
    it(`of an app that started while the deploy uploaded its promotion and is ${found} on the state before it: every command leaves it running, and update abort keeps what it saved once it is stopped by hand`, async () => {
      for (const first of ["resume", "rollback", "abort"]) {
        const app = await startedDuringPromotion("nothing yet");
        const { h, command, latest, heldPins } = app;
        app.answer({ "stale-replica": "accept" });
        h.target.release.ready = found;
        const placed = await newestGeneration(app);
        for (const name of [first, (await app.statusCommand()) ?? ""]) {
          const { code, output } = await command(name);
          expect(code, output).toBe(1);
          expect(output).toContain("stop the app by hand");
          expect(output).not.toContain("saved nothing");
          expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
        }
        expect(await newestGeneration(app)).toBe(placed);
        h.target.release.ready = "ready";
        if (h.target.app !== null) h.target.app.options.syncs = Number.POSITIVE_INFINITY;
        await passTime(2000);
        await h.target.stop();
        expect(await app.statusCommand()).toBe("abort");
        await expectDone(command("abort"));
        expect((await latest()).state).toBe("aborted");
        expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
        expect(await heldPins()).toEqual([]);
      }
    });
  }

  it("of an app that started while the deploy uploaded its promotion and shipped since: update abort keeps what it saved, also when its generation sorts before that promotion and is to be restored first", async () => {
    for (const ships of ["above it", "at once"] as const) {
      for (const stopped of [false, true]) {
        const app = await startedDuringPromotion(ships);
        const { h, command, latest } = app;
        const own =
          (await listGenerations(h.store, PREFIXES.replica)).filter((g) => !namedByTimeAlone(g.name)).at(-1)?.name ??
          "";
        expect(own === (await newestGeneration(app))).toBe(ships === "above it");
        const source = (await listGenerations(h.store, PREFIXES.replica))
          .filter((g) => !namedByTimeAlone(g.name))
          .at(-2)?.name;
        if (stopped) await h.target.stop();
        expect(await app.statusCommand()).toBe("abort");
        if (ships === "above it") {
          app.answer({ "rollback-accepted": "not prod" });
          const { code, output } = await command("rollback");
          expect(code, output).toBe(1);
          expect(output).toContain(`the app was started by hand on generation ${source} after run `);
          expect(output).toContain("pages: 1 newer row(s) dropped");
        } else {
          if (!stopped) {
            expect((await command("abort")).output).toContain("stop the app by hand");
            await h.target.stop();
          }
          for (const first of ["resume", "rollback", "abort"]) {
            const { code, output } = await command(first);
            expect(code, output).toBe(1);
            expect(output).toContain(`kestrel restore --generation ${own} --env prod`);
          }
          await restoreAt(
            await h.context({
              run: { runId: "restore", lastSeq: 0 },
              answers: { confirm: "yes", "access-changes": "accept", "unsealed-stop": "accept" },
            }),
            { generation: own },
          );
          expect(await app.statusCommand()).toBe("abort");
        }
        await expectDone(command("abort"));
        expect((await latest()).state).toBe("aborted");
        expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
      }
    }
  });

  for (const first of ["rollback", "abort"]) {
    it(`of an app that no instance of ran yet when update ${first} looked: what it saved until the stop is found and left to update abort`, async () => {
      const app = await startedDuringPromotion("nothing yet");
      const { h, command, latest } = app;
      const probe = h.target.probeReady.bind(h.target);
      const stop = h.target.stop.bind(h.target);
      h.target.probeReady = async () => ({ outcome: "unverifiable", status: null, reason: "no instance answers" });
      h.target.stop = async () => {
        Object.assign(h.target, { probeReady: probe, stop });
        await passTime(2000);
        if (h.target.app !== null) h.target.app.options.syncs = Number.POSITIVE_INFINITY;
        return stop();
      };
      const { code, output } = await command(first);
      expect(code, output).toBe(1);
      expect(output).toContain(
        `going on would discard what it saved; update abort --env prod --run ${(await latest()).runId} ends the run and keeps it`,
      );
      expect(commandsIn(output)).toEqual(["abort"]);
      expect(await app.statusCommand()).toBe("abort");
      await expectDone(command("abort"));
      expect((await latest()).state).toBe("aborted");
      expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
    });
  }

  it("of an app that started while a rollback read the cutover backup: what it saved is found once the rollback stopped it and left to update abort", async () => {
    for (const first of ["rollback", "resume", "deploy"]) {
      const app = await runningApp();
      const { h, command, latest } = app;
      if (first !== "rollback") failOnce(app, (key) => key.endsWith("-promote-started.json"));
      if (first !== "deploy")
        expect(
          (
            await command(
              "deploy",
              first === "resume"
                ? (name, key) => name === "put" && key.endsWith("-rollback-started.json")
                : CUTOVER_BACKUP.finished,
            )
          ).code,
        ).toBe(1);
      const put = h.store.put.bind(h.store);
      h.store.put = async (key, data, options) => {
        const written = await put(key, data, options);
        if (key.endsWith("-rollback-started.json")) {
          h.store.put = put;
          await h.target.start();
          await savePage(app);
        }
        return written;
      };
      const { code, output } = await command(first);
      expect(code, output).toBe(1);
      expect(output).toContain(
        `going on would discard what it saved; update abort --env prod --run ${(await latest()).runId} ends the run and keeps it`,
      );
      expect(commandsIn(output)).toEqual(["abort"]);
      expect(await app.statusCommand()).toBe("abort");
      await expectDone(command("abort"));
      expect((await latest()).state).toBe("aborted");
      expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
    }
  });

  const AFTER_ITS_STOP = {
    "wrote its pre-restore backup": (key) => key.includes("-pre-restore-") && key.endsWith("/db.sqlite"),
    "recorded that backup": (key) => key.endsWith("-rollback-guard-done.json"),
    "read the cutover backup": (key) => key.endsWith("-rollback-started.json"),
  } satisfies Record<string, (key: string) => boolean>;

  for (const [what, during] of Object.entries(AFTER_ITS_STOP)) {
    it(`of an app that started again while the rollback of a started release ${what}: that rollback ends there, and update resume asks before it discards what was saved`, async () => {
      for (const first of ["rollback", "abort", "deploy"]) {
        for (const stopped of [false, true]) {
          const app = await runningApp();
          const { h, command, latest } = app;
          if (first === "rollback") await expectDone(command("deploy"));
          if (first === "abort") expect((await command("deploy", (name) => name === "waitReady")).code).toBe(1);
          const put = h.store.put.bind(h.store);
          h.store.put = async (key, data, options) => {
            const written = await put(key, data, options);
            const staged = h.target.droplets.get(
              (first === "deploy" ? (await h.target.listDroplets()).at(-1)?.guid : undefined) ?? "",
            );
            if (key.endsWith("-swap-done.json") && staged !== undefined) staged.release.crashes = true;
            if (during(key)) {
              h.store.put = put;
              if (staged !== undefined) staged.release.crashes = false;
              await h.target.start();
              expect(await savePage(app)).toBe(true);
              if (stopped) await h.target.stop();
            }
            return written;
          };
          const { code, output } = await command(first);
          expect(code, output).toBe(1);
          expect(output).toMatch(
            /the app was started by hand after the rollback had stopped it, and it saved generation \S+ since/,
          );
          expect(output).not.toContain("discarded nothing");
          expect(commandsIn(output)).toEqual(["resume"]);
          expect(await app.statusCommand()).toBe("resume");
          const resumed = await command("resume");
          expect(resumed.code, resumed.output).toBe(first === "deploy" ? 3 : 0);
          expect(resumed.output).toContain("pages: 1 newer row(s) dropped");
          expect(resumed.output).toMatch(/pre-restore backup \S+ written and verified/);
          expect((await latest()).state).toBe("rolled-back");
          expect(await h.target.probeReady()).toEqual({ outcome: "ready", status: 200 });
        }
      }
    });
  }

  for (const [first, cut] of [
    ["rollback", true],
    ["rollback", false],
    ["abort", true],
    ["deploy", true],
    ["rollback before the promotion", true],
    ["rollback before the promotion", false],
    ["deploy before the promotion", true],
    ["deploy before the promotion", false],
  ] as const) {
    it(`of an app that ran while ${first.replace(/^deploy/, "the automatic rollback of a deploy").replace(/^(rollback|abort)/, "update $1")} uploaded the cutover state and saved a generation that sorts before it: the rollback ${cut ? "goes on with update resume" : "ends"} and names that generation, and the commands it names bring it back`, async () => {
      const app = await runningApp();
      const { h, command, latest } = app;
      const [name = "", early] = [first.split(" ")[0], first.endsWith("before the promotion")];
      if (first === "rollback") await expectDone(command("deploy"));
      if (first === "abort") expect((await command("deploy", (name) => name === "waitReady")).code).toBe(1);
      if (early && name === "deploy") failOnce(app, (key) => key.endsWith("-promote-started.json"));
      if (early && name === "rollback") {
        expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
        await h.target.start();
        await h.target.app?.sync();
      }
      const put = h.store.put.bind(h.store);
      let own = "";
      h.store.put = async (key, data, options) => {
        const staged =
          first === "deploy" ? h.target.droplets.get((await h.target.listDroplets()).at(-1)?.guid ?? "") : undefined;
        if (key.endsWith("-swap-done.json") && staged !== undefined) staged.release.crashes = true;
        const run = REPLICA_SNAPSHOT("put", key, 0) ? await latest() : null;
        if (run?.records.some((r) => r.step === "rollback" && r.state === "started") === true) {
          h.store.put = put;
          if (staged !== undefined) staged.release.crashes = false;
          await startWithoutSync(app);
          await syncAgain(app);
          own = (await newestGeneration(app)) ?? "";
          await h.target.stop();
        }
        return put(key, data, options);
      };
      let ended = await command(
        name,
        cut ? (name, key) => name === "put" && key.endsWith("-re-promote-done.json") : undefined,
      );
      if (cut) {
        expect(ended.code, ended.output).toBe(1);
        expect(await app.statusCommand()).toBe("resume");
        ended = await command("resume");
      }
      expect(ended.code, ended.output).toBe(name === "deploy" ? 3 : 0);
      expect((await latest()).state).toBe("rolled-back");
      expect(own).not.toBe("");
      expect(ended.output).toContain(
        `an app that ran after the stop saved generation ${own}, which sorts before the promoted generation `,
      );
      const restored = `kestrel restore --generation ${own} --env prod`;
      expect(ended.output).toContain(
        early
          ? `hint: run ${restored} once this rollback ended`
          : `hint: run update deploy --env prod with the release that was rolled back, whose data it holds, then ${restored}`,
      );
      await passTime(2000);
      if (!early) await expectDone(command("deploy"));
      await passTime(2000);
      await restoreAt(
        await h.context({
          run: { runId: "restore", lastSeq: 0 },
          answers: { confirm: "yes", "access-changes": "accept", "unsealed-stop": "accept" },
        }),
        { generation: own },
      );
      expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
    });
  }

  const CUT_PLACEMENT = {
    "in the middle of its placement": REPLICA_SNAPSHOT,
    "right after its placement": (name, key) =>
      name === "put" && key.startsWith(PREFIXES.replica) && key.endsWith("/origin.json"),
    "once it had recorded its placement": (name, key) => name === "put" && key.endsWith("-re-promote-done.json"),
  } satisfies Record<string, When>;

  for (const [what, cut] of Object.entries(CUT_PLACEMENT)) {
    for (const [during, stopped] of [
      ["rollback", true],
      ["rollback", false],
      ...(what === "in the middle of its placement" ? [] : [["resume", true] as const]),
    ] as const) {
      it(`of an app that ran while update ${during} uploaded the cutover state${stopped ? "" : " and still runs"}, when update rollback was cut off ${what}: update resume names the generation it saved, and a command only where that brings it back`, async () => {
        const app = await runningApp();
        const { h, command, latest } = app;
        await expectDone(command("deploy"));
        let own = "";
        const startDuringUpload = (): void => {
          const put = h.store.put.bind(h.store);
          h.store.put = async (key, data, options) => {
            if (REPLICA_SNAPSHOT("put", key, 0)) {
              h.store.put = put;
              await startWithoutSync(app);
              await syncAgain(app);
              own =
                (await listGenerations(h.store, PREFIXES.replica)).filter((g) => !namedByTimeAlone(g.name)).at(-1)
                  ?.name ?? "";
              if (stopped) await h.target.stop();
            }
            return put(key, data, options);
          };
        };
        app.answer({ "stale-replica": "accept" });
        if (during === "rollback") startDuringUpload();
        expect((await command("rollback", cut)).code).toBe(1);
        await passTime(2000);
        if (during === "resume") startDuringUpload();
        const { code, output } = await command("resume");
        expect(code, output).toBe(0);
        expect((await latest()).state).toBe("rolled-back");
        expect(own).not.toBe("");
        expect(output).toContain(
          `an app that ran after the stop saved generation ${own}, which sorts before the promoted generation `,
        );
        if (during === "resume" && what === "once it had recorded its placement") {
          expect(output).toContain("hint: enter again what is missing");
          expect(output).not.toContain("kestrel restore");
          return;
        }
        expect(output).toContain(
          `hint: run update deploy --env prod with the release that was rolled back, whose data it holds, then kestrel restore --generation ${own} --env prod`,
        );
        await passTime(2000);
        await expectDone(command("deploy"));
        await passTime(2000);
        await restoreAt(
          await h.context({
            run: { runId: "restore", lastSeq: 0 },
            answers: { confirm: "yes", "access-changes": "accept", "unsealed-stop": "accept" },
          }),
          { generation: own },
        );
        expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
      });
    }
  }

  for (const state of ["done", "skipped"]) {
    it(`of an app that ran while update resume uploaded the cutover state, when update rollback ended after its step restore-droplet was ${state}: kestrel restore, which update resume names, brings back what the previous release saved`, async () => {
      const app = await runningApp();
      const { h, command, latest } = app;
      if (state === "done") await expectDone(command("deploy"));
      else {
        expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
        await h.target.start();
        await h.target.app?.sync();
      }
      failOnce(app, (key) => key.endsWith("-start-started.json"));
      expect((await command("rollback")).code).toBe(1);
      expect(
        (await latest()).records.filter((r) => r.step === "restore-droplet" || r.step === "start").at(-1),
      ).toMatchObject({ step: "restore-droplet", state });
      await passTime(2000);
      const put = h.store.put.bind(h.store);
      let own = "";
      h.store.put = async (key, data, options) => {
        if (REPLICA_SNAPSHOT("put", key, 0)) {
          h.store.put = put;
          await startWithoutSync(app);
          await syncAgain(app);
          own = (await newestGeneration(app)) ?? "";
          await h.target.stop();
        }
        return put(key, data, options);
      };
      const { code, output } = await command("resume");
      expect(code, output).toBe(0);
      expect((await latest()).state).toBe("rolled-back");
      expect(output).toContain(`hint: run kestrel restore --generation ${own} --env prod once this rollback ended`);
      await passTime(2000);
      await restoreAt(
        await h.context({
          run: { runId: "restore", lastSeq: 0 },
          answers: { confirm: "yes", "access-changes": "accept", "unsealed-stop": "accept" },
        }),
        { generation: own },
      );
      expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
    });
  }

  it("of nobody leaves a rollback without a word about a generation of an app that ran after the stop, also when the release it stops saved something", async () => {
    for (const first of ["rollback", "deploy"]) {
      const app = await runningApp();
      const { command, latest } = app;
      if (first === "rollback") {
        await expectDone(command("deploy"));
        expect(await savePage(app)).toBe(true);
      } else failOnce(app, (key) => key.endsWith("-promote-started.json"));
      const { code, output } = await command(first);
      expect(code, output).toBe(first === "rollback" ? 0 : 3);
      expect((await latest()).state).toBe("rolled-back");
      expect(output).not.toContain("after the stop saved generation");
    }
  });

  it("of an app that ran while the deploy uploaded its promotion and saved a generation that sorts before it: the deploy names that generation, and update rollback and then kestrel restore bring it back, also when the run does not know the release before it", async () => {
    for (const [stopped, known] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      const app = await runningApp();
      const { h, command, latest } = app;
      const put = h.store.put.bind(h.store);
      let own = "";
      h.store.put = async (key, data, options) => {
        if (REPLICA_SNAPSHOT("put", key, 0)) {
          h.store.put = put;
          await startWithoutSync(app);
          await syncAgain(app);
          own = (await newestGeneration(app)) ?? "";
          if (stopped) await h.target.stop();
        }
        return put(key, data, options);
      };
      app.answer({ "stale-replica": "accept" });
      if (!known) h.target.reported = {};
      const { code, output } = await command("deploy");
      expect(code, output).toBe(stopped ? 0 : 1);
      const { promoted, runId, versions } = await latest();
      expect(versions?.from === null).toBe(!known);
      expect(own < (promoted?.generation ?? "")).toBe(true);
      expect(output).toContain(
        `an app that ran after the stop saved generation ${own}, which sorts before the promoted generation ${promoted?.generation}, so no release starts on it and the app lacks what was saved there`,
      );
      expect(output).toContain(
        `hint: run update rollback --env prod --run ${runId}, then kestrel restore --generation ${own} --env prod`,
      );
      await expectDone(command("rollback"));
      await passTime(2000);
      await restoreAt(
        await h.context({
          run: { runId: "restore", lastSeq: 0 },
          answers: { confirm: "yes", "access-changes": "accept", "unsealed-stop": "accept" },
        }),
        { generation: own },
      );
      expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
    }
  });

  it("of an app whose changes update rollback asked about does not stand in the way of update resume when the promotion of the cutover state was cut off", async () => {
    const app = await runningApp();
    const { h, command, latest } = app;
    expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
    await h.target.start();
    await savePage(app);
    const cut = await command("rollback", REPLICA_SNAPSHOT);
    expect(cut.code, cut.output).toBe(1);
    expect(cut.output).toContain("pages: 1 newer row(s) dropped");
    expect(await app.statusCommand()).toBe("resume");
    await expectDone(command("resume"));
    expect((await latest()).state).toBe("rolled-back");
    expect(await h.target.probeReady()).toEqual({ outcome: "ready", status: 200 });
  });

  it("does not follow a restore that was cut off with a start of the previous release in update abort, and names that restore, whose state it keeps once it is complete", async () => {
    const app = await runningApp();
    const { h, command, latest } = app;
    expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
    await h.target.start();
    await savePage(app);
    await h.target.stop();
    failOnce(app, (key) => key.startsWith(`${PREFIXES.replica}gen/`) && key.endsWith("/origin.json"));
    await expect(restoreCutover(app)).rejects.toThrow("the connection was reset");
    const starts = h.target.actions.filter((action) => action === "start").length;
    const { code, output } = await command("abort");
    expect(code, output).toBe(1);
    expect(output).toContain("is an unfinished placement of a restore that failed");
    expect(output).toContain("run that restore again");
    expect(h.target.actions.filter((action) => action === "start")).toHaveLength(starts);
    expect(OPEN_STATES.has((await latest()).state)).toBe(true);
    await expect(h.target.start()).rejects.toThrow();
    await h.target.endInstance(false);
    expect((await command("abort")).output).toContain("run that restore again");
    await restoreCutover(app);
    await savePage(app);
    await expectDone(command("abort"));
    expect((await latest()).state).toBe("aborted");
    expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
  });

  it("keeps an automatic rollback from beginning when the app was started in the middle of the deploy, also when it was stopped again before the promotion, and what it saved is kept", async () => {
    for (const [during, next, stopped] of [
      ["-migrate-done.json", "abort", false],
      ["-migrate-done.json", "abort", true],
      ["-promote-done.json", "rollback", false],
    ] as const) {
      const app = await runningApp();
      const { h, command, latest } = app;
      const put = h.store.put.bind(h.store);
      h.store.put = async (key, data, options) => {
        const written = await put(key, data, options);
        if (key.endsWith(during)) {
          h.store.put = put;
          await h.target.start();
          await savePage(app);
          if (stopped) await h.target.stop();
        }
        return written;
      };
      const { code, output } = await command("deploy");
      expect(code, output).toBe(1);
      expect(output).toContain(
        `and the automatic rollback did not begin: the app was started by hand after the run had stopped it, and going on would discard what it saved; update ${next} --env prod --run ${(await latest()).runId} `,
      );
      expect(output).not.toContain("which sorts before the promoted generation");
      if (!stopped) expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
      expect(await app.statusCommand()).toBe(next);
      app.answer({ "stale-replica": "accept" });
      const ended = await command(next);
      expect(ended.code, ended.output).toBe(0);
      if (next === "abort") expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
      else expect(ended.output).toContain("pages: 1 newer row(s) dropped");
    }
  });

  it("of the release that the deploy swapped in lets update resume verify it while it shipped nothing, and leaves it to update rollback after that", async () => {
    for (const shipped of [false, true]) {
      const app = await runningApp();
      const { h, command, latest } = app;
      expect((await command("deploy", (name, key) => name === "put" && key.endsWith("-swap-done.json"))).code).toBe(1);
      if (shipped) {
        await h.target.start();
        await savePage(app);
      } else await startWithoutSync(app);
      expect(await app.statusCommand()).toBe(shipped ? "rollback" : "resume");
      const waitReady = h.target.waitReady.bind(h.target);
      h.target.waitReady = async () => {
        await syncAgain(app);
        await h.target.app?.export(true);
        await h.target.app?.sync();
        return waitReady();
      };
      const { code, output } = await command("resume");
      expect(code, output).toBe(shipped ? 1 : 0);
      expect((await latest()).state).toBe(shipped ? "down" : "verified");
      expect(commandsIn(output)).toEqual(shipped ? ["rollback"] : []);
      expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
    }
  });

  it("asks before update rollback stops an app whose replica does not show yet what it saved, and lists that also once the replica dropped the generation it started on", async () => {
    const app = await runningApp();
    const { h, command } = app;
    expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
    const source = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
    await startWithoutSync(app);
    const refused = await command("rollback");
    expect(refused.code, refused.output).toBe(1);
    expect(refused.output).toContain('stopped: "stale-replica" needs an answer');
    expect(refused.output).toContain("nothing was stopped or changed");
    app.answer({ "stale-replica": "accept" });
    await syncAgain(app);
    for (const { key } of await h.store.list(`${PREFIXES.replica}gen/${source?.name}/`)) await h.store.delete(key);
    const { code, output } = await command("rollback");
    expect(code, output).toBe(0);
    expect(output).toContain("pages: 1 newer row(s) dropped");
  });

  it("is neither seen in a snapshot that the running app wrote over the generation of another process during update prepare or the deploy, nor missed when the app started by hand wrote such a one", async () => {
    for (const [cut, byHand, next] of [
      [CUTOVER_BACKUP.finished, BY_HAND["that runs"], "abort"],
      [CUTOVER_BACKUP.finished, BY_HAND[RESTORED], "abort"],
      [REPLICA_SNAPSHOT, BY_HAND[RESTORED], "abort"],
      [STOOD["promoted the release"]?.cut, BY_HAND["that runs"], "rollback"],
    ] as const) {
      const app = await runningApp();
      const { h, command, latest } = app;
      const put = h.store.put.bind(h.store);
      let during = "-plan-done.json";
      h.store.put = async (key, data, options) => {
        const written = await put(key, data, options);
        if (during !== "" && key.endsWith(during)) {
          during = "";
          await writeOverAnother(app);
        }
        return written;
      };
      await expectDone(command("prepare"));
      expect(during).toBe("");
      during = "-stage-done.json";
      expect((await command("deploy", cut)).code).toBe(1);
      expect(during).toBe("");
      expect(await app.statusCommand()).toBe("resume");
      await byHand?.(app);
      await writeOverAnother(app);
      expect(await app.statusCommand()).toBe(next);
      const ended = await command(next);
      expect(ended.code, ended.output).toBe(0);
      expect((await latest()).state).toBe(next === "abort" ? "aborted" : "rolled-back");
      if (next === "abort") expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
      else expect(ended.output).toContain("pages: 1 newer row(s) dropped");
    }
  });

  it("of nobody lets update resume finish a deploy during which the running app wrote its snapshot over the generation of another process", async () => {
    const app = await runningApp();
    await writeOverAnother(app);
    expect((await app.command("deploy", REPLICA_SNAPSHOT)).code).toBe(1);
    const { code, output } = await app.command("resume");
    expect(code, output).toBe(0);
    expect(output).not.toContain("after the stop saved generation");
    expect((await app.latest()).state).toBe("verified");
  });

  it("is not seen in a generation that an earlier update placed", async () => {
    const app = await runningApp();
    const { h, command, latest } = app;
    const [oldest] = await listGenerations(h.store, PREFIXES.replica);
    await h.store.put(
      `${PREFIXES.replica}gen/20200101T000000Z/snapshot.db`,
      (await h.store.get(oldest?.snapshot?.key ?? "")) ?? new Uint8Array(),
    );
    await h.store.put(
      markerKey(PREFIXES.replica, "20200101T000000Z", "origin"),
      jsonBytes({ kind: "upgrade", source: "prod-earlier", requestedAt: "", nonce: "n1" }),
    );
    expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
    expect(await app.statusCommand()).toBe("resume");
    await expectDone(command("resume"));
    expect((await latest()).state).toBe("verified");
  });

  it("reports a signal that ends the look for such an app before an automatic rollback as an interruption", async () => {
    const app = await runningApp();
    failOnce(app, (key) => key.endsWith("-promote-started.json"));
    let failed = false;
    const { code, output } = await app.command("deploy", (name, key) => {
      failed ||= key.endsWith("-promote-failed.json");
      return failed && name === "status";
    });
    expect(code, output).toBe(1);
    expect(output).toContain("the automatic rollback did not finish: interrupted by SIGINT; ");
    expect((await app.command("resume")).code).toBe(3);
    expect((await app.latest()).state).toBe("rolled-back");
  });

  it("asks before update rollback drops what the app saved, names update abort, which keeps it, and asks nothing when it saved nothing", async () => {
    for (const saves of [true, false]) {
      const app = await runningApp();
      const { h, command, latest } = app;
      expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
      const { runId } = await latest();
      await h.target.start();
      if (saves) await savePage(app);
      app.answer({ "rollback-accepted": "not prod" });
      const { code, output } = await command("rollback");
      expect(code, output).toBe(saves ? 1 : 0);
      if (!saves) continue;
      expect(output).toContain(
        `after run ${runId} had stopped it; rolling back discards what it wrote since then; update abort --env prod --run ${runId} ends the run and keeps it`,
      );
      expect(output).toContain("; the app was started again");
      expect(await app.statusCommand()).toBe("abort");
      await expectDone(command("abort"));
      expect(h.target.app?.rows("pages")).toContainEqual(KEPT);
    }
  });

  it("names update abort in the refusal of a new deploy as well, and what the journal names when the app cannot be read", async () => {
    const app = await runningApp();
    const { h, command, latest } = app;
    expect((await command("deploy", CUTOVER_BACKUP.finished)).code).toBe(1);
    await h.target.start();
    const { runId } = await latest();
    expect((await command("deploy")).output).toContain(`kestrel update abort --env prod --run ${runId} ends it`);
    const status = h.target.status.bind(h.target);
    h.target.status = async () => Promise.reject(new Error("the platform answered 500"));
    expect(await app.statusCommand()).toBe("resume");
    h.target.status = status;
  });
});
