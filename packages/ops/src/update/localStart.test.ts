import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { LocalBootConfig } from "../environments.ts";
import { Interrupt } from "../interrupt.ts";
import { Redactor } from "../redact.ts";
import { startLocally } from "./contentMigrations.ts";
import type { UpdateContext } from "./types.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
const tools: ChildProcess[] = [];
afterEach(() => {
  for (const tool of tools.splice(0)) tool.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RELEASE = `import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
setTimeout(() => process.exit(9), 50_000);
if (process.env.ON_SIGTERM === "goes on") process.on("SIGTERM", () => undefined);
writeFileSync(process.env.KESTREL_BOOT_REPORT, JSON.stringify({ schema: 1, localStart: true, warnings: [] }));
if (process.env.READY === "yes") await new Promise((done) => createServer((_req, res) => res.end()).listen(Number(process.env.PORT), "127.0.0.1", done));
appendFileSync("pids.txt", process.pid + " " + process.ppid + "\\n");
`;

const START_SCRIPT = `echo "$$ $PPID" >> pids.txt
"$NODE" release.mjs
echo "the release ended"
`;

const TOOL = `import { startLocally } from ${JSON.stringify(new URL("./contentMigrations.ts", import.meta.url).href)};
import { Redactor } from ${JSON.stringify(new URL("../redact.ts", import.meta.url).href)};
const { ctx, boot, input } = JSON.parse(process.argv[2]);
await startLocally({ ...ctx, redactor: new Redactor() }, boot, input);
`;

const UNREAPED = `sleep 0.3 &
echo "$$ $!" > unreaped.txt
exec setsid sleep 40
`;

const UNREAPED_SCRIPT = `/bin/sh unreaped.sh &
while ! [ -s unreaped.txt ]; do :; done
exec /bin/sh start.sh
`;

const COMMANDS = { "the release itself": ["node", "release.mjs"], "a start script": ["/bin/sh", "start.sh"] } as const;

function release(
  env: Record<string, string> = {},
  command: readonly string[] = COMMANDS["the release itself"],
  timeoutSeconds = 40,
) {
  const dir = tempDir("kestrel-ops-start-");
  dirs.push(dir);
  writeFileSync(join(dir, "release.mjs"), RELEASE);
  writeFileSync(join(dir, "start.sh"), START_SCRIPT);
  writeFileSync(join(dir, "unreaped.sh"), UNREAPED);
  writeFileSync(join(dir, "start-unreaped.sh"), UNREAPED_SCRIPT);
  writeFileSync(join(dir, "tool.mjs"), TOOL);
  const boot: LocalBootConfig = {
    command: [...command],
    dir: ".",
    env: { PORT: "{port}", NODE: process.execPath, ...env },
    readyPath: "/",
    timeoutSeconds,
  };
  const input = { database: join(dir, "db.sqlite"), blobsDir: join(dir, "blobs"), element: "content-migrations" };
  const ctx = { release: { dir }, host: {}, update: {}, runId: "run-1" };
  const processes = (): Array<{ pid: number; parent: number }> =>
    existsSync(join(dir, "pids.txt"))
      ? readFileSync(join(dir, "pids.txt"), "utf8")
          .trim()
          .split("\n")
          .map((line) => ({ pid: Number(line.split(" ")[0]), parent: Number(line.split(" ")[1]) }))
      : [];
  return {
    dir,
    started: (count: number) =>
      vi.waitFor(() => (expect(processes()).toHaveLength(count), processes()), { timeout: 20_000, interval: 20 }),
    start: (interrupt?: Interrupt) =>
      startLocally(
        boundaryCast<UpdateContext>(
          { ...ctx, redactor: new Redactor(), ...(interrupt === undefined ? {} : { interrupt }) },
          "host",
        ),
        boot,
        input,
      ),
    tool: () => {
      const tool = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", join(dir, "tool.mjs"), JSON.stringify({ ctx, boot, input })],
        { stdio: "ignore", detached: true },
      );
      tools.push(tool);
      return tool;
    },
  };
}

const isReapable = (pid: number): boolean =>
  process.platform === "linux" && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
const alive = ({ pid }: { pid: number }): boolean => {
  try {
    return process.kill(pid, 0) && !isReapable(pid);
  } catch {
    return false;
  }
};
const gone = (processes: Array<{ pid: number }>, timeout: number): Promise<void> =>
  vi.waitFor(() => expect(processes.filter(alive)).toEqual([]), { timeout, interval: 20 });

describe("a local start of the release", () => {
  it.each([
    ["the release itself", 1, "alone"],
    ["the release itself", 1, "with its process group"],
    ["a start script", 2, "alone"],
  ] as const)("ends with the tool when that is killed (%s, %s processes, %s)", async (command, count, how) => {
    const { tool, started } = release({}, COMMANDS[command]);
    const killed = tool();
    const processes = await started(count);
    expect(processes.filter(alive)).toHaveLength(count);
    if (killed.pid === undefined) throw new Error("the tool runs");
    process.kill(how === "alone" ? killed.pid : -killed.pid, "SIGKILL");
    await gone(processes, 5000);
  });

  it.each([
    ["the release itself", 1],
    ["a start script", 2],
  ] as const)("leaves no process once it was ready (%s)", async (command, count) => {
    const { start, started } = release({ READY: "yes" }, COMMANDS[command]);
    expect((await start()).bootMs).toBeGreaterThan(0);
    expect((await started(count)).filter(alive)).toEqual([]);
  });

  it("leaves no release that ignores SIGTERM, neither once it was ready nor when the tool is killed", async () => {
    const both = [
      ["the release itself", 1],
      ["a start script", 2],
    ] as const;
    const ready = both.map(async ([command, count]) => {
      const { start, started } = release({ ON_SIGTERM: "goes on", READY: "yes" }, COMMANDS[command]);
      await start();
      expect((await started(count)).filter(alive)).toEqual([]);
    });
    const waiting = both.map(async ([command, count]) => {
      const { tool, started } = release({ ON_SIGTERM: "goes on" }, COMMANDS[command]);
      const killed = tool();
      const processes = await started(count);
      killed.kill("SIGKILL");
      await gone(processes, 15_000);
    });
    await Promise.all([...ready, ...waiting]);
  });

  it.runIf(process.platform === "linux").each(["ends", "goes on"])(
    "waits for no process of the release that ended and is not reaped, as in a container whose first process reaps nothing (the server %s at SIGTERM)",
    async (onSigterm) => {
      const { dir, start, started } = release({ READY: "yes", ON_SIGTERM: onSigterm }, [
        "/bin/sh",
        "start-unreaped.sh",
      ]);
      const from = Date.now();
      await start();
      const took = Date.now() - from;
      const [parent = 0, ended = 0] = readFileSync(join(dir, "unreaped.txt"), "utf8").split(" ").map(Number);
      try {
        expect(readFileSync(`/proc/${ended}/stat`, "utf8")).toMatch(/\) Z /);
        expect((await started(2)).filter(alive)).toEqual([]);
        if (onSigterm === "ends") expect(took).toBeLessThan(8000);
      } finally {
        process.kill(parent, "SIGKILL");
      }
    },
  );

  it("ends at once when the run is interrupted", async () => {
    const { start, started } = release({}, COMMANDS["the release itself"], 10);
    const interrupt = new Interrupt();
    const run = start(interrupt).catch((error: unknown) => error);
    const processes = await started(1);
    interrupt.receive("SIGINT");
    expect(await run).toMatchObject({ name: "Interrupted", message: "interrupted by SIGINT" });
    expect(processes.filter(alive)).toEqual([]);
  });

  it("ends with the process that holds it", async () => {
    const { start, started } = release();
    const run = start().catch((error: unknown) => error);
    const [held] = await started(1);
    if (held === undefined || held.parent === process.pid) throw new Error("nothing holds the release");
    process.kill(held.parent, "SIGKILL");
    expect(await run).toMatchObject({
      message: "the local start of the release ended before it was ready (signal SIGKILL)",
    });
    await gone([held], 5000);
  });

  it("names a command that cannot be run", async () => {
    const { start, dir } = release({}, ["./missing"]);
    await expect(start()).rejects.toThrow(
      `the local start of the release ended before it was ready (spawn ${join(dir, "missing")} ENOENT)`,
    );
  });
});
