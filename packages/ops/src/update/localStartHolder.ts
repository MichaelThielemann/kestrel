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
 * left of the group, all of it with `SIGKILL` after 10 s, and exits.
 */
export const HOLDER_SCRIPT = `
const { spawn } = require("node:child_process");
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
    while (signalGroup(0) && Date.now() < until) await wait(20);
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
