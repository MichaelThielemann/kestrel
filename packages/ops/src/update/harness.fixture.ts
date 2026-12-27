import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { resolveEnvironment } from "../areas.ts";
import { updateSettings, loadEnvironments, type UpdateSettings } from "../environments.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { Journal } from "../journal.ts";
import { hex } from "../layout.ts";
import { MemoryBucket, memoryStore } from "../memoryStore.ts";
import type { FailureNotes } from "../errors.ts";
import type { Output } from "../output.ts";
import type { PollOptions } from "../replica.ts";
import { Redactor } from "../redact.ts";
import type { ObjectStore } from "../store.ts";
import { createWorkspace } from "../workspace.ts";
import { fakeRelease, FakeUpdateTarget, type FakeRelease } from "./fakeUpdateTarget.fixture.ts";
import { RUN_STEP } from "./journal.ts";
import { defaultSteps } from "./steps.ts";
import type { DatabaseCheck, HostFacts, UpdateContext, UpdateRun, UpdateSteps } from "./types.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

/** Options of {@link createUpdateHarness}. */
export interface UpdateHarnessOptions {
  /** The release the app runs before the update; default runtime 6.0.0. */
  from?: Partial<FakeRelease>;
  /** The release the update deploys; default runtime 7.0.0. */
  to?: Partial<FakeRelease>;
  /** The store; default an in-memory bucket. */
  store?: ObjectStore;
  production?: boolean;
  /** The `update` block of the environment, merged over the defaults; the waits default to one second. */
  update?: Partial<UpdateSettings>;
}

const READS_WITHOUT_A_WAIT = 1000;
let readsSinceWait = 0;

function virtualClock(): number {
  readsSinceWait += 1;
  if (readsSinceWait > READS_WITHOUT_A_WAIT)
    throw new Error(
      `the clock was read more than ${READS_WITHOUT_A_WAIT} times without a wait in between: a loop reads it until a time that only a wait brings`,
    );
  return Date.now();
}

/**
 * Lets every test of the file run on a `Date` that only waits move: the contexts of an {@link UpdateHarness} wait with
 * {@link passTime}, so a window of the tool ends after the waits it counts, never because the machine is slow, and takes
 * no time. It starts on a full second: generations and backups are named by the second, and two names would otherwise
 * fall into the same one in some runs only. Their clock throws in a loop that reads it without waiting, which would
 * neither end nor let the test time out. A test of a wait that something else ends calls `vi.useRealTimers()` before it builds its harness. So does a test of
 * code that waits on timers of its own or for a child process, such as `startLocally` in `contentMigrations.ts`: its
 * waits take their real time, but the `Date` it compares with its deadline stands still.
 */
export function useVirtualTime(): void {
  beforeEach(() => {
    readsSinceWait = 0;
    vi.useFakeTimers({ toFake: ["Date"], now: Math.floor(Date.now() / 1000) * 1000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

/** Moves the `Date` of {@link useVirtualTime} on by `ms`. */
export async function passTime(ms: number): Promise<void> {
  readsSinceWait = 0;
  vi.advanceTimersByTime(Math.ceil(ms));
  await new Promise((done) => setImmediate(done));
}

/** What {@link UpdateHarness.context} varies per command. */
export interface ContextOptions {
  /** The update run the command works on; a new run with this process's id when absent. */
  run?: Pick<UpdateRun, "runId" | "lastSeq">;
  /** The command the run's opening record names, such as `update deploy`; written only for a new run. */
  command?: string;
  steps?: Partial<UpdateSteps>;
  /** The facts of the host; default none. */
  host?: HostFacts;
  answers?: Record<string, string>;
  yes?: boolean;
  /** The check of a database copy; default: one that finds nothing. */
  checkDatabase?: DatabaseCheck;
}

/** Lines a context wrote, by stream. */
export interface CollectedOutput {
  info: string[];
  warn: string[];
  error: string[];
  /** The fixes printed below lines of any stream. */
  hints: string[];
}

/** A project with an environment `prod` on a {@link FakeUpdateTarget}, and contexts for update commands against it. */
export interface UpdateHarness {
  root: string;
  bucket: MemoryBucket | null;
  store: ObjectStore;
  target: FakeUpdateTarget;
  /** The directory the update stages; the target knows it as the `to` release. */
  releaseDir: string;
  output: CollectedOutput;
  /** How the contexts read the store again. */
  poll: PollOptions;
  /** A context for one command; for a new run it records the opening `run` record first. */
  context(options?: ContextOptions): Promise<UpdateContext>;
  dispose(): Promise<void>;
}

/** Builds an {@link UpdateHarness}; the app is stopped until a test starts it. */
export function createUpdateHarness(options: UpdateHarnessOptions = {}): UpdateHarness {
  const root = tempDir("kestrel-ops-update-");
  const releaseDir = join(root, "release");
  const toRelease = fakeRelease({ runtime: "7.0.0", ...options.to });
  mkdirSync(releaseDir, { recursive: true });
  const bucket = options.store === undefined ? new MemoryBucket("kestrel-test") : null;
  const store = options.store ?? memoryStore(bucket ?? new MemoryBucket("kestrel-test"));
  const target = new FakeUpdateTarget({
    store,
    dir: join(root, "app"),
    prefixes: PREFIXES,
    current: fakeRelease(options.from),
    releases: { [releaseDir]: toRelease },
  });
  const update = {
    sealTimeoutSeconds: 1,
    syncWindowSeconds: 1,
    renderTimeoutSeconds: 1,
    readyTimeoutSeconds: 1,
    ...options.update,
  };
  const environments = {
    environments: {
      prod: {
        production: options.production ?? true,
        target: { adapter: "fake-update" },
        storage: { bucket: "kestrel-test" },
        app: {
          replicaPrefix: PREFIXES.replica,
          mediaPrefix: PREFIXES.media,
          deliveryPrefix: PREFIXES.delivery,
          derivedPrefixes: [PREFIXES.derived],
        },
        backups: { prefix: LOCATION },
        update: { ...update, release: { dir: "release" } },
      },
    },
  };
  writeFileSync(join(root, "kestrel.environments.json"), JSON.stringify(environments, null, 2));
  const output: CollectedOutput = { info: [], warn: [], error: [], hints: [] };
  const workspaces: Array<{ dispose(): void }> = [];
  const poll: PollOptions = { delayMs: 5, attempts: 200, ...(vi.isFakeTimers() ? { sleep: passTime } : {}) };
  return {
    root,
    bucket,
    store,
    target,
    releaseDir,
    output,
    poll,
    async context(ctxOptions = {}) {
      const environment = loadEnvironments(root).prod;
      if (environment === undefined) throw new Error("the harness environment is missing");
      const { env } = resolveEnvironment(environment, ctxOptions.host ?? {});
      const runId = hex(6);
      const redactor = new Redactor();
      const workspace = createWorkspace(join(root, "state"), runId);
      workspaces.push(workspace);
      const run = ctxOptions.run ?? { runId, lastSeq: 0 };
      const journal = new Journal(
        run.runId,
        store,
        LOCATION,
        redactor,
        Date.now,
        workspace.path("journal.jsonl"),
        run.lastSeq,
      );
      const collect =
        (lines: string[]) =>
        (line: string, notes?: FailureNotes): void => {
          lines.push(redactor.apply(line));
          if (notes?.hint !== undefined) output.hints.push(redactor.apply(notes.hint));
        };
      const out: Output = { info: collect(output.info), warn: collect(output.warn), error: collect(output.error) };
      const ctx: UpdateContext = {
        envName: "prod",
        env,
        app: store,
        backups: store,
        location: LOCATION,
        target,
        out,
        answers: { answers: ctxOptions.answers ?? {}, yes: ctxOptions.yes ?? true },
        clock: vi.isFakeTimers() ? virtualClock : Date.now,
        redactor,
        workspace,
        runId,
        journal,
        tool: { name: "@michaelthielemann/kestrel-ops", version: "0.0.0-test" },
        project: { versions: {}, lockfileSha256: null },
        poll,
        readyTimeoutMs: 1000,
        update: updateSettings(environment),
        release: { dir: releaseDir, projectDir: root, versions: toRelease.versions, lockfileSha256: null },
        host: ctxOptions.host ?? {},
        checkDatabase: ctxOptions.checkDatabase ?? (async () => ({ problems: [], refusal: null })),
        run: { id: run.runId },
        steps: { ...defaultSteps(), ...ctxOptions.steps },
      };
      if (ctxOptions.run === undefined)
        await journal.record(RUN_STEP, "started", {
          command: ctxOptions.command ?? "update deploy",
          env: "prod",
          phase: (ctxOptions.command ?? "update deploy").split(" ")[1] ?? "deploy",
        });
      return ctx;
    },
    async dispose() {
      await target.idle();
      if ((await target.status()).state === "started") await target.stop();
      await target.idle();
      for (const workspace of workspaces) workspace.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
