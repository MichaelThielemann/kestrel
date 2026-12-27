import { MemoryBucket, memoryStore } from "../memoryStore.ts";
import { CloudFoundryRun, RUN_LOCATION, type SignalledCall, type StandInRelease } from "./cloudFoundryRun.fixture.ts";
import { latestDeployRun } from "./journal.ts";

/** What {@link signalledCommands} runs. */
export interface SignalledCommands {
  /** How the newer release behaves; default as the older one. */
  release?: Partial<StandInRelease>;
  /** The `kestrel update` command lines, each with the call during which the terminal sends SIGINT, if any. */
  commands: Array<{ args: string[]; signal?: SignalledCall }>;
}

/** How a command of {@link signalledCommands} ended, with the newest deploy run and the platform as they are then. */
export interface SignalledResult {
  code: number;
  output: string;
  state: string | null;
  runId: string | null;
  /** The records this command added to the run, as `<step> <state>`. */
  records: string[];
  app: "STARTED" | "STOPPED";
  /** The version of the current droplet. */
  release: string;
}

/**
 * Runs `commands` one after the other against an app on the stub platform, for which a newer release is prepared. The
 * process that calls it leads a process group of its own, since a signal goes to that whole group.
 */
export async function signalledCommands({ release = {}, commands }: SignalledCommands): Promise<SignalledResult[]> {
  const run = await CloudFoundryRun.create(memoryStore(new MemoryBucket("kestrel-test")), { version: "6.0.0" });
  try {
    run.addRelease({ version: "6.0.1", ...release });
    if (commands[0]?.args[0] !== "prepare") await run.update(["prepare"]);
    const results: SignalledResult[] = [];
    for (const { args, signal } of commands) {
      const { code, stdout, stderr } = await run.update(args, {
        json: false,
        answers: { "rollback-accepted": "prod" },
        ...(signal === undefined ? {} : { signal }),
      });
      const latest = await latestDeployRun(
        { backups: run.store, location: RUN_LOCATION, poll: { delayMs: 20, attempts: 150 } },
        "prod",
      );
      const earlier = results
        .filter((result) => result.runId === latest?.runId)
        .flatMap((result) => result.records).length;
      results.push({
        code,
        output: stdout + stderr,
        state: latest?.state ?? null,
        runId: latest?.runId ?? null,
        records: (latest?.records ?? []).slice(earlier).map((r) => `${r.step} ${r.state}`),
        app: run.api.state,
        release: run.current().version,
      });
    }
    return results;
  } finally {
    await run.dispose();
  }
}
