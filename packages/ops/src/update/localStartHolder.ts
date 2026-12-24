/** What the process that holds a local start gets: the release it starts, with exactly this environment. */
export interface HeldRelease {
  command: string;
  args: string[];
  dir: string;
  env: Record<string, string>;
}

/** What the process that holds a local start reports: the process id of the release, then how it ended. */
export type HolderMessage = { pid: number } | { ended: string };

/**
 * The script of the process that holds a local start, for `node -e` with an IPC channel. It starts the
 * {@link HeldRelease} it gets in a process group of its own, whose stderr is its own, and reports a
 * {@link HolderMessage}. Once the channel closes or the release ended, it ends the release with `SIGTERM`, then what is
 * left of the group, all of it with `SIGKILL` after 10 s, and exits. A process of the group that ended and is not
 * reaped, as in a container whose first process reaps nothing, does not count as left where `/proc` shows it.
 */
export const HOLDER_SCRIPT = `
const { spawn } = require("node:child_process");
const { readdirSync, readFileSync } = require("node:fs");
const GRACE_MS = 10000;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const tell = (message) => new Promise((done) => (process.connected ? process.send(message, () => done()) : done()));
let stop = () => process.exit();
process.once("message", ({ command, args, dir, env }) => {
  const release = spawn(command, args, { cwd: dir, env, stdio: ["ignore", "ignore", "inherit"], detached: true });
  const signalGroup = (signal) => {
    try {
      return process.kill(-release.pid, signal);
    } catch {
      return false;
    }
  };
  const statOf = (pid) => {
    try {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    } catch {
      return [];
    }
  };
  const onlyZombies = () => {
    try {
      const states = readdirSync("/proc").filter((name) => Number(name) > 0).map(statOf).filter((stat) => Number(stat[2]) === release.pid).map((stat) => stat[0]);
      return states.length > 0 && states.every((state) => state === "Z");
    } catch {
      return false;
    }
  };
  const ended = new Promise((done) => {
    const end = (how) => tell({ ended: how }).then(done);
    release.once("exit", (code, signal) => end(signal === null ? "exit code " + code : "signal " + signal));
    release.once("error", (cause) => end(cause.message));
  });
  const endGroup = async () => {
    const until = Date.now() + GRACE_MS + 1000;
    release.kill("SIGTERM");
    setTimeout(() => signalGroup("SIGKILL"), GRACE_MS);
    await ended;
    signalGroup("SIGTERM");
    while (signalGroup(0) && !onlyZombies() && Date.now() < until) await wait(20);
    process.exit();
  };
  let ending;
  stop = () => (ending ??= endGroup());
  if (release.pid !== undefined) tell({ pid: release.pid });
  ended.then(() => stop());
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop());
process.once("disconnect", () => stop());
`;
