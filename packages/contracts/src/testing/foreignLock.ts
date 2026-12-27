import { spawn, type ChildProcess } from "node:child_process";
import { hostname } from "node:os";

const LOCK_MODULE = new URL(
  `../helpers/instance-lock.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`,
  import.meta.url,
).href;

const SCRIPT = [
  `import { acquireInstanceLock } from ${JSON.stringify(LOCK_MODULE)};`,
  'acquireInstanceLock(process.argv[1], { module: "foreign/holder" });',
  'process.stdout.write("held\\n");',
  "process.stdin.resume();",
  'process.stdin.on("end", () => process.exit(0));',
].join("\n");

/** A second process that holds the instance lock of a database file, for tests of code that must refuse or survive one. */
export interface ForeignLock {
  pid: number;
  host: string;
  /** Lets the process end on its own, which removes the lock files. */
  release(): Promise<void>;
  /** Ends the process with SIGKILL, which leaves the lock files behind. */
  kill(): Promise<void>;
}

const live = new Set<ChildProcess>();

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
}

/** Starts a process that takes the instance lock of `file` and holds it until it is released or killed. */
export async function holdForeignLock(file: string): Promise<ForeignLock> {
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", SCRIPT, file],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  live.add(child);
  child.once("exit", () => live.delete(child));
  await new Promise<void>((resolve, reject) => {
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("held\n")) resolve();
    });
    child.once("exit", (code, signal) =>
      reject(new Error(`the lock holder exited with ${String(code ?? signal)} before it held the lock`)),
    );
  });
  if (child.pid === undefined) throw new Error("the lock holder has no pid");
  return {
    pid: child.pid,
    host: hostname(),
    async release() {
      child.stdin?.end();
      await exited(child);
    },
    async kill() {
      child.kill("SIGKILL");
      await exited(child);
    },
  };
}

/** Ends every process `holdForeignLock` started and that still runs. */
export async function endForeignLocks(): Promise<void> {
  const running = [...live];
  for (const child of running) child.kill("SIGKILL");
  await Promise.all(running.map(exited));
}
