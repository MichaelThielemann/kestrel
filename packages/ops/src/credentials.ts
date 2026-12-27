import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixedText, type Redactor } from "./redact.ts";
import { messageOf, OpsError } from "./errors.ts";

/** Where a credential comes from: an environment variable, or the standard output of a command run without a shell. */
export type CredentialSource = { env: string } | { command: string[] };

/** Runs a credential command; injectable for tests. */
export type CommandRunner = (argv: readonly string[]) => Promise<string>;

const MAX_OUTPUT = 1024 * 1024;

/** The runner of credential commands: without a shell, ended after `timeoutMs` (default 60 s), at most 1 MiB of output. Its errors say why a command failed, never what it printed. */
export function commandRunner(options: { timeoutMs?: number } = {}): CommandRunner {
  const timeoutMs = options.timeoutMs ?? 60_000;
  return (argv) =>
    new Promise((resolve, reject) => {
      const [file, ...args] = argv;
      if (file === undefined) {
        reject(new Error("empty command"));
        return;
      }
      execFile(file, args, { timeout: timeoutMs, maxBuffer: MAX_OUTPUT, encoding: "utf8" }, (error, stdout) => {
        if (!error) resolve(stdout);
        else if (error.code === "ENOENT") reject(new Error("not found on PATH"));
        else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(new Error("printed more than 1 MiB"));
        else if (error.killed === true) reject(new Error(`did not finish within ${timeoutMs / 1000} s`));
        else if (typeof error.code === "number") reject(new Error(`exited with ${error.code}`));
        else
          reject(
            new Error(
              error.signal ? `ended by ${error.signal}` : `could not run: ${String(error.code ?? "cause unknown")}`,
            ),
          );
      });
    });
}

const runCommand = commandRunner();

/** Resolves a credential, registers it with the redactor and returns it. The value is never logged, not even in an error. */
export async function resolveCredential(
  source: CredentialSource,
  label: string,
  redactor: Redactor,
  env: NodeJS.ProcessEnv,
  run: CommandRunner = runCommand,
): Promise<string> {
  let value: string;
  if ("env" in source) {
    const found = env[source.env];
    if (found === undefined || found === "")
      throw new OpsError(`${label}: environment variable ${source.env} is not set`, 2, undefined, {
        hint: fixedText`set it for this command`,
      });
    value = found;
  } else {
    try {
      value = (await run(source.command)).replace(/\r?\n$/, "");
    } catch (cause) {
      throw new OpsError(
        `${label}: the command ${source.command[0] ?? ""} failed (${messageOf(cause)})`,
        2,
        undefined,
        {
          cause,
          hint: fixedText`run that command by itself; its output is not shown here, since it may hold the credential`,
        },
      );
    }
    if (value === "")
      throw new OpsError(
        `${label}: the command ${source.command[0] ?? ""} printed nothing where the credential was expected`,
        2,
      );
  }
  redactor.add(value);
  return value;
}

/** Hands `content` to `use` as a file readable only by the current user, removed afterwards whatever happens. */
export async function withSecretFile<T>(content: string, use: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "kestrel-ops-"));
  const file = join(dir, "secret");
  try {
    await writeFile(file, content, { mode: 0o600 });
    return await use(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
