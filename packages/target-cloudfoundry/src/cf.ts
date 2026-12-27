import { execFile } from "node:child_process";
import { OpsError } from "@michaelthielemann/kestrel-ops";
import { mayShowComplaint, shownComplaint } from "./complaint.ts";

/**
 * The exit code and standard output of one cf call. `complaint` is what a failed call wrote to standard error, masked
 * and cut by `shownComplaint`, and is there only for the calls `mayShowComplaint` allows: it belongs into the `output`
 * of an error, which reaches the terminal alone, and never into a message.
 */
export interface CfResult {
  code: number;
  stdout: string;
  complaint?: string | undefined;
}

/** Runs `cf` with `args`, without a shell. */
export type CfRunner = (args: readonly string[], options?: { timeoutMs?: number }) => Promise<CfResult>;

const MAX_OUTPUT = 32 * 1024 * 1024;

/** A cf call that did not finish: it ran out of time or ended by a signal. */
export class CfUnfinished extends OpsError {
  constructor(message: string) {
    super(message, 1, "target");
  }
}

/** The runner of the `cf` found on `PATH` in `env`, with colored and trace output switched off. `redact` masks the secrets the caller knows in what a failed call wrote, before anything of it is cut. */
export function cfRunner(env: NodeJS.ProcessEnv, redact?: (text: string) => string): CfRunner {
  return (args, options = {}) => {
    const timeoutMs = options.timeoutMs ?? 120_000;
    return new Promise((resolve, reject) => {
      execFile(
        "cf",
        [...args],
        {
          env: { ...env, CF_COLOR: "false", CF_TRACE: "false" },
          timeout: timeoutMs,
          maxBuffer: MAX_OUTPUT,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error === null) resolve({ code: 0, stdout });
          else if (error.code === "ENOENT")
            reject(
              new OpsError("the cf CLI is not on PATH, so the platform cannot be asked", 2, "target", {
                hint: "install it and log in with cf login",
              }),
            );
          else if (error.killed === true)
            reject(new CfUnfinished(`cf ${args[0] ?? ""} did not finish within ${Math.round(timeoutMs / 1000)} s`));
          else if (typeof error.code === "number")
            resolve({
              code: error.code,
              stdout,
              complaint: mayShowComplaint(args) ? shownComplaint(stderr, redact) : undefined,
            });
          else if (error.signal) reject(new CfUnfinished(`cf ${args[0] ?? ""} ended by ${error.signal}`));
          else reject(new OpsError(`cf ${args[0] ?? ""} could not run: ${error.code ?? "cause unknown"}`, 1, "target"));
        },
      );
    });
  };
}
