import { spawn } from "node:child_process";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createDirectorySync } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import { messageOf, OpsError } from "../errors.ts";
import { EMBEDDED_SECRET_LENGTH, fixedText, literal, Redactor } from "../redact.ts";
import { secretEnvNames, secretValues } from "../secrets.ts";
import { tables } from "../sqlite.ts";
import { HOLDER_SCRIPT, type HeldRelease, type HolderMessage } from "./localStartHolder.ts";
import { reportedStart } from "./bootReport.ts";
import { putBackState, warnUndelivered, warnUnlisted } from "./startedWork.ts";
import type { UpdateContext } from "./types.ts";

/** The variable every local start of the release gets, which makes the release start no scheduler and no event consumer. */
export const LOCAL_START_ENV = "KESTREL_LOCAL_START";

/** The variable that makes a host write the report of its boot into the file it names, after the boot and before it answers its ready path with 200. */
export const BOOT_REPORT_ENV = "KESTREL_BOOT_REPORT";

/** The copy {@link runContentMigrations} keeps of `database` while the release is started on it. */
export const untouchedCopy = (database: string): string => `${database}.unstarted`;

/** The table the content migrations record each applied migration in. */
export const CONTENT_LEDGER = "content_migrations";

/** What {@link runContentMigrations} works on. */
export interface ContentMigrationInput {
  /** The database copy the content migrations change in place; it already holds the release's storage shape. */
  database: string;
  /** A local directory that stands in for the blob store during the local start. */
  blobsDir: string;
  /** Content migration ids the plan expects; the local start runs no others. */
  expected: readonly string[];
  /** The tables that hold only instance state. They and the login sessions have the rows of before the local start again after it. */
  instanceState: readonly string[];
  /** A file with the same rows as `database` that nobody changes; without it the start gets a copy made beside `database`. */
  before?: string;
}

/** What a local start of the release applied. */
export interface ContentMigrationResult {
  /** False when nothing was pending and no local start ran. */
  ran: boolean;
  applied: string[];
  /** Milliseconds from the start of the local process until it reported ready. */
  bootMs: number | null;
  /** The names of the events that start raised and no consumer gets, since the release keeps them in memory only. */
  undelivered: string[];
}

/** The ids the content-migration ledger of `file` holds; none when the database has no ledger. */
export function ledgerIds(file: string): string[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!tables(db).includes(CONTENT_LEDGER)) return [];
    return boundaryCast<Array<{ id: string }>>(
      db.prepare(`SELECT "id" FROM "${CONTENT_LEDGER}" ORDER BY "id"`).all(),
      "host",
    ).map((row) => row.id);
  } finally {
    db.close();
  }
}

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

/** The fix for an environment without a local start of the release. */
export const LOCAL_BOOT_HINT = fixedText`set update.localBoot of the environment (command, dir, env, readyPath)`;

function executable(command: string, dir: string): string {
  if (command === "node") return process.execPath;
  if (command.includes("/") || command.includes("\\")) return isAbsolute(command) ? command : resolve(dir, command);
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (entry !== "" && existsSync(join(entry, command))) return join(entry, command);
  }
  throw new OpsError(
    `update.localBoot.command: ${command} is not found on PATH, so the release cannot be started on this machine`,
    2,
    "update.localBoot.command",
    { hint: fixedText`install it, or give its path` },
  );
}

const fill = (value: string, places: Readonly<Record<string, string>>): string =>
  value.replace(/\{(database|blobs|port|build)\}/g, (_, name: string) => places[name] ?? "");

const PORT_TRIES = 5;

const STDERR_KEPT = 8000;

const saysTaken = (stderr: string, port: number): boolean =>
  stderr.split("\n").some((line) => /EADDRINUSE|port in use/.test(line) && new RegExp(`:${port}(?!\\d)`).test(line));

function lastOutput(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !/^(?:}?|Node\.js v\S+)$/.test(line));
  const last = lines.slice(-3);
  const error = lines.filter((line) => /\b\w*Error(?: \[\w+\])?: /.test(line) && !line.startsWith("[cause]: ")).at(-1);
  return (error === undefined || last.includes(error) ? last : [error, ...last]).join(" | ");
}

async function statusOf(url: string): Promise<number | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    await response.body?.cancel();
    return response.status;
  } catch {
    return null;
  }
}

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const MISSING_HINT = fixedText`check that update.localBoot.env switches the content migrations to apply, and that the migrations module is given the list of the project's migration files`;

interface LocalProcess {
  ended: () => string | null;
  portTaken: () => boolean;
  booted: () => boolean;
  outputRead: Promise<void>;
}

async function ready(
  url: string,
  started: number,
  timeoutSeconds: number,
  local: LocalProcess,
  element: string,
): Promise<boolean> {
  for (;;) {
    const ended = local.ended();
    if (ended !== null) await Promise.race([local.outputRead, wait(1000)]);
    if (local.portTaken()) return false;
    if (ended !== null)
      throw new OpsError(`the local start of the release ended before it was ready (${ended})`, 1, element, {
        hint: fixedText`its last output names the cause; the command of update.localBoot on a copy of the data shows all of it`,
      });
    const status = await statusOf(url);
    const late = Date.now() > started + timeoutSeconds * 1000;
    if (status === 200 && (late || local.booted())) return !local.portTaken();
    if (late)
      throw new OpsError(
        `the local start of the release did not answer ${url} with 200 within ${timeoutSeconds} s (update.localBoot.timeoutSeconds); its last answer was ${status === null ? "none" : `status ${status}`}`,
        1,
        element,
        {
          hint: fixedText`look at what the release logs at its start; when it only takes longer, raise update.localBoot.timeoutSeconds`,
        },
      );
    await wait(200);
  }
}

type LocalBoot = NonNullable<UpdateContext["update"]["localBoot"]>;

/** What {@link startLocally} runs the release on. */
export interface LocalStartInput {
  database: string;
  /** A local directory that stands in for the blob store. */
  blobsDir: string;
  /** The journal element a refusal names. */
  element: string;
}

/** A local start that became ready and was stopped again. */
export interface LocalStart {
  /** Milliseconds from the start of the process until it was ready. */
  bootMs: number;
  /** The address that answered with 200. */
  url: string;
  /** The file {@link BOOT_REPORT_ENV} named, which is missing when the release wrote no report. */
  report: string;
}

/** The statement that another process answers the ready path of `start`, whose release is stopped; `null` when its address does not answer with 200 any more. */
export async function answeredByAnother(start: LocalStart): Promise<string | null> {
  return (await statusOf(start.url)) === 200
    ? `${start.url} still answers with 200 after the release was stopped, so another process answers there: one that took the port, or a server the start command left running`
    : null;
}

/**
 * Starts the release on this machine through `update.localBoot`, with an environment of exactly the host's
 * `localBootEnv` and the `localBoot.env` values (placeholders `{database}`, `{blobs}`, `{port}` and `{build}` filled
 * in, `localBoot.env` winning, {@link BOOT_REPORT_ENV} and {@link LOCAL_START_ENV} last), never a variable of this
 * process's environment, waits until it answers its ready path with 200 and stops it. A 200 counts once the release
 * wrote its boot report, since before that another process answers on the port; without a report it counts when
 * `localBoot.timeoutSeconds` are over, and `answeredByAnother` tells the causes apart. A release that says another
 * process took its port meanwhile is started again on another one, up to 5 starts in all. Returns the start that became
 * ready; refuses with exit 1 when the process ends before it is ready, is not ready in time or finds its port taken at
 * every start, and throws `Interrupted` when a signal arrives. No process of the release is left afterwards, also when
 * this process is killed: a process in between holds the release in a process group of its own and ends it, with
 * `SIGTERM` and after 10 s with `SIGKILL`, as soon as the connection to this process closes.
 */
export async function startLocally(ctx: UpdateContext, boot: LocalBoot, input: LocalStartInput): Promise<LocalStart> {
  createDirectorySync(input.blobsDir);
  const report = join(dirname(input.database), "boot-report.json");
  let port = 0;
  for (let start = 0; start < PORT_TRIES; start += 1) {
    port = await freePort();
    const url = `http://127.0.0.1:${port}${boot.readyPath}`;
    rmSync(report, { force: true });
    const bootMs = await startOn(port, url, report, ctx, boot, input);
    if (bootMs !== null) return { bootMs, url, report };
  }
  throw new OpsError(
    `the local start of the release found its port taken by another process ${PORT_TRIES} times in a row, the last time port ${port}`,
    1,
    input.element,
    {
      hint: fixedText`run the command again; when it fails the same way, look for a program that opens many ports on this machine`,
    },
  );
}

function endGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    void 0;
  }
}

async function startOn(
  port: number,
  url: string,
  report: string,
  ctx: UpdateContext,
  boot: LocalBoot,
  input: LocalStartInput,
): Promise<number | null> {
  const dir = resolve(ctx.release.dir, boot.dir);
  const places = {
    database: input.database,
    blobs: input.blobsDir,
    port: String(port),
    build: `kestrel-ops-local-${ctx.runId}`,
  };
  const env: Record<string, string> = { ...ctx.host.localBootEnv };
  for (const [name, value] of Object.entries(boot.env)) env[name] = fill(value, places);
  Object.assign(env, { [BOOT_REPORT_ENV]: report, [LOCAL_START_ENV]: "1" });
  const [command = "", ...args] = boot.command;
  const started = Date.now();
  const release: HeldRelease = {
    command: executable(command, dir),
    args: args.map((arg) => fill(arg, places)),
    dir,
    env,
  };
  const holder = spawn(process.execPath, ["-e", HOLDER_SCRIPT], {
    env: {},
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    detached: true,
  });
  holder.send(release, () => undefined);
  let pid: number | null = null;
  let ended: string | null = null;
  const secrets = new Redactor();
  for (const value of secretValues(env, secretEnvNames(ctx.host, ctx.update)))
    for (const part of [value, ...value.split("\n").filter((line) => line.length >= EMBEDDED_SECRET_LENGTH)])
      secrets.add(part);
  const masked = (text: string): string => ctx.redactor.apply(secrets.apply(text));
  let stderr = "";
  let portTaken = false;
  holder.stderr?.setEncoding("utf8");
  holder.stderr?.addListener("data", (chunk: string) => {
    stderr += chunk;
    portTaken ||= saysTaken(stderr, port);
    if (stderr.length > STDERR_KEPT) stderr = masked(stderr).slice(-STDERR_KEPT);
  });
  const outputRead = new Promise<void>((done) => holder.once("close", () => done()));
  holder.addListener("message", (told) => {
    const message = boundaryCast<HolderMessage>(told, "json");
    if ("pid" in message) pid = message.pid;
    else ended = message.ended;
  });
  const released = new Promise<void>((done) => {
    holder.once("exit", (code, signal) => {
      ended ??= signal === null ? `exit code ${code ?? "?"}` : `signal ${signal}`;
      if (signal !== null && pid !== null) endGroup(pid);
      done();
    });
    holder.once("error", (cause) => {
      ended ??= messageOf(cause);
      done();
    });
  });
  try {
    const answered = ready(
      url,
      started,
      boot.timeoutSeconds,
      { ended: () => ended, portTaken: () => portTaken, booted: () => existsSync(report), outputRead },
      input.element,
    );
    const listens = await (ctx.interrupt?.race(answered) ?? answered);
    return listens ? Date.now() - started : null;
  } catch (error) {
    const last = lastOutput(masked(stderr));
    if (last !== "" && error instanceof OpsError)
      throw new OpsError(`${error.message}; its last output: ${last}`, error.exitCode, error.element, {
        cause: error,
        ...(error.hint === undefined ? {} : { hint: error.hint }),
      });
    throw error;
  } finally {
    if (holder.connected) holder.disconnect();
    await released;
  }
}

/**
 * Applies the release's pending content migrations by starting the release on this machine on `input.database`
 * through `update.localBoot`, with an environment of exactly the host's `localBootEnv` and the `localBoot.env` values
 * (placeholders `{database}`, `{blobs}`, `{port}` and `{build}` filled in, `localBoot.env` winning), never a variable
 * of this process's environment, and stops it once ready. Nothing runs when nothing is pending. `{build}` is a build
 * identity of the local start's own, so the production start renders every output again. Refuses with exit 2 when
 * content migrations are pending and `update.localBoot` is not configured, and with exit 1 when the start applied a
 * migration the plan does not name or did not apply one it names. Everything else the release wrote during the start
 * stays in the database, except its instance state: the live start writes that again from the migrated documents, while a
 * row of the local start would tell of files and addresses it did not have.
 */
export async function runContentMigrations(
  ctx: UpdateContext,
  input: ContentMigrationInput,
): Promise<ContentMigrationResult> {
  const before = new Set(ledgerIds(input.database));
  const pending = input.expected.filter((id) => !before.has(id));
  if (pending.length === 0) return { ran: false, applied: [], bootMs: null, undelivered: [] };
  const boot = ctx.update.localBoot;
  if (boot === undefined)
    throw new OpsError(
      fixedText`content migrations ${pending.join(", ")} are pending, and update.localBoot of ${literal(ctx.envName)} names no local start of the release to apply them with`,
      2,
      "update.localBoot",
      { hint: LOCAL_BOOT_HINT },
    );
  const untouched = input.before ?? untouchedCopy(input.database);
  if (input.before === undefined) copyFileSync(input.database, untouched);
  const start = await startLocally(ctx, boot, {
    database: input.database,
    blobsDir: input.blobsDir,
    element: "content-migrations",
  });
  const after = ledgerIds(input.database).filter((id) => !before.has(id));
  const unplanned = after.filter((id) => !input.expected.includes(id));
  if (unplanned.length > 0)
    throw new OpsError(
      `the local start applied content migrations the plan does not name: ${unplanned.join(", ")}; the plan is older than the release or than the stored data`,
      1,
      "content-migrations",
      { hint: fixedText`run update prepare again for this release` },
    );
  const missing = pending.filter((id) => !after.includes(id));
  const foreign = missing.length > 0 ? await answeredByAnother(start) : null;
  if (foreign !== null)
    throw new OpsError(
      `the local start ended without applying ${missing.join(", ")}, so the stored documents are not converted: ${foreign}`,
      1,
      "content-migrations",
      {
        hint: fixedText`run the command again, which starts the release on another port; when it fails the same way, ${MISSING_HINT}`,
      },
    );
  if (missing.length > 0)
    throw new OpsError(
      `the local start became ready without applying ${missing.join(", ")}, so the stored documents are not converted`,
      1,
      "content-migrations",
      { hint: MISSING_HINT },
    );
  const { named, undelivered } = reportedStart(start.report);
  warnUnlisted(ctx, input.database, untouched, input.instanceState, named);
  putBackState(input.database, untouched, input.instanceState);
  warnUndelivered(ctx, undelivered, fixedText`the content migrations ${after.join(", ")}`);
  if (input.before === undefined) rmSync(untouched, { force: true });
  return { ran: true, applied: pending.filter((id) => after.includes(id)), bootMs: start.bootMs, undelivered };
}
